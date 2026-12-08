// RUIJIE-170（2026-12-08）：不同 issue 的 mika 任务互相阻塞的回归用例。
// 只测调度器：_run 换成桩，只记录哪些任务被派发。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TaskManager } from '../src/tasks.mjs';

function setup(t, execution = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-lanes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root],
    execution: { backend: 'aionui', timeoutSeconds: 10, maxTimeoutSeconds: 60, maxConcurrentPerWorkspace: 1, ...execution },
    aionui: { pollIntervalMs: 50 },
    multica: { pollIntervalMs: 2000 },
  };
  const manager = new TaskManager(cfg, {});
  const started = [];
  manager._run = async (task) => {
    started.push(task.id);
    task.status = 'running';
    manager.running.set(task.id, task);
  };
  let seq = 0;
  const enqueue = (fields) => {
    seq += 1;
    const task = {
      id: `task_${seq}`,
      status: 'queued',
      workspace,
      backend: 'aionui',
      created_at: new Date(Date.now() + seq).toISOString(),
      ...fields,
    };
    manager.store.save(task);
    if (!manager.queues.has(workspace)) manager.queues.set(workspace, []);
    manager.queues.get(workspace).push(task.id);
    return task;
  };
  const mika = (issue) => ({ target_type: 'mika', multica_issue_id: issue, conversation_id: issue });
  return { manager, started, enqueue, mika, cfg };
}

test('mika tasks on different issues in the same workspace run in parallel', (t) => {
  const { manager, started, enqueue, mika } = setup(t);
  const a = enqueue(mika('issue-pax8'));
  const b = enqueue(mika('issue-feiniu'));
  manager._schedule();
  assert.deepEqual(started, [a.id, b.id]);
});

test('mika tasks on the same issue stay serial, and do not block other issues behind them', (t) => {
  const { manager, started, enqueue, mika } = setup(t);
  const r1 = enqueue(mika('issue-feiniu'));
  const r2 = enqueue(mika('issue-feiniu'));
  const other = enqueue(mika('issue-pax8'));
  manager._schedule();
  assert.deepEqual(started, [r1.id, other.id], '同 issue 的 R2 要等 R1；后面的别的 issue 不能被它挡住');

  const view = manager.view(manager.store.get(r2.id));
  assert.equal(view.status, 'queued');
  assert.equal(view.queue.reason, 'same_lane_busy');
  assert.deepEqual(view.queue.blocked_by, [r1.id]);

  r1.status = 'completed';
  manager.running.delete(r1.id);
  manager._schedule();
  assert.deepEqual(started, [r1.id, other.id, r2.id]);
});

test('the global concurrency cap holds across lanes', (t) => {
  const { manager, started, enqueue, mika } = setup(t, { maxConcurrent: 2 });
  enqueue(mika('i1'));
  enqueue(mika('i2'));
  const third = enqueue(mika('i3'));
  manager._schedule();
  assert.equal(started.length, 2);
  const view = manager.view(manager.store.get(third.id));
  assert.equal(view.queue.reason, 'global_limit');
  assert.equal(view.queue.max_concurrent, 2);
});

test('non-mika tasks keep the per-workspace serial behaviour', (t) => {
  const { manager, started, enqueue } = setup(t);
  const first = enqueue({ conversation_id: 'c1' });
  enqueue({ conversation_id: 'c2' });
  manager._schedule();
  assert.deepEqual(started, [first.id]);
});

test('after a restart, a timed-out mika round whose remote run may still be active keeps its issue lane', (t) => {
  const { manager, started, enqueue, mika } = setup(t);
  // 重启后的样子：R5 被 _recoverStale 落成 timeout，远端 run 还没给出终态。
  const r5 = enqueue({
    ...mika('issue-feiniu'),
    status: 'timeout',
    multica_run_id: 'run-r5',
    finished_at: new Date().toISOString(),
    aionui_status: { reconciliation: { status: 'awaiting_run_terminal' } },
  });
  manager.queues.get(r5.workspace).splice(0, 1);
  const r6 = enqueue(mika('issue-feiniu'));
  const other = enqueue(mika('issue-pax8'));
  manager._schedule();
  assert.deepEqual(started, [other.id], '同 issue 的 R6 不能和远端还在跑的 R5 撞车');
  const view = manager.view(manager.store.get(r6.id));
  assert.equal(view.queue.reason, 'remote_run_still_active');
  assert.deepEqual(view.queue.blocked_by, [r5.id]);

  // 迟到观察拿到远端终态后放行。
  r5.aionui_status = { reconciliation: { status: 'run_ended_unsuccessfully' } };
  manager._schedule();
  assert.deepEqual(started, [other.id, r6.id]);
});

test('a remote-busy round older than the late-watch window no longer holds the lane', (t) => {
  const { manager, started, enqueue, mika } = setup(t);
  const stale = enqueue({
    ...mika('issue-feiniu'),
    status: 'timeout',
    multica_run_id: 'run-old',
    finished_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    aionui_status: { reconciliation: { status: 'run_active' } },
  });
  manager.queues.get(stale.workspace).splice(0, 1);
  const next = enqueue(mika('issue-feiniu'));
  manager._schedule();
  assert.deepEqual(started, [next.id]);
});

test('restart recovery rebuilds the queue oldest-first, so the same issue resumes in submit order', async (t) => {
  const { manager, enqueue, mika, cfg } = setup(t);
  const r6 = enqueue(mika('issue-feiniu'));
  const r7 = enqueue(mika('issue-feiniu'));
  manager.store.get(r6.id).created_at = new Date(Date.now() - 60_000).toISOString();
  manager.store.save(manager.store.get(r6.id));

  // 等价于进程重启：同一个 dataDir 重新 new 一个 Manager。
  const restarted = new TaskManager(cfg, {});
  const started = [];
  restarted._run = async (task) => {
    started.push(task.id);
    task.status = 'running';
    restarted.running.set(task.id, task);
  };
  assert.deepEqual(restarted.queues.get(r6.workspace), [r6.id, r7.id]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, [r6.id], '重启后先派 R6，R7 继续排队');
});
