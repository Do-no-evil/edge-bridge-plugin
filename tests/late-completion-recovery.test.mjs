/**
 * 长任务超时之后的完成收集与回传恢复。
 *
 * 守两条线：
 *   1) 已接受、锚点齐备的原生回合，业务超时是软的——回合照常跑完、正常收尾、
 *      产物按原基线收集、回传照常排队；
 *   2) 已经落成 timeout 的老任务，只要精确锚点证明回合完成了，就把真正的最终
 *      摘要、工具痕迹和可归属产物写进持久证据（late_completion），再据此生成
 *      一次回传；原 timeout 历史、幂等性、归属不安全时的拒绝都要成立。
 *
 * 全部用临时目录、注入的 nativeApi 和假发送器；没有真实 AionUi、飞书或网络。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { TaskManager } from '../src/tasks.mjs';
import { BrowserReturnBroker, completionProof } from '../src/browser-return.mjs';
import { collectArtifactsWithStatus } from '../src/artifacts.mjs';
import { isReturnMessage } from '../extensions/chatgpt-aion-return/return-template.mjs';

const CHAT = 'chatgpt_late_recovery_1234';
const CONV = 'native_conv_late_1234';
const TURN = 'turn_late_1234';
const MSG = 'msg_late_1234';
const PROJECT = 'late_recovery_project';

function makeFixture(t, readProgress, { timeoutSeconds = 60, baseline = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'late-recovery-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root],
    execution: { backend: 'aionui', timeoutSeconds, maxTimeoutSeconds: 7200, maxConcurrentPerWorkspace: 1 },
    aionui: { pollIntervalMs: 500 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  const manager = new TaskManager(cfg, {
    inspectNativeConversation: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, workspace, agent: 'codex' }),
    submitNativeMessage: async ({ conversationId }) => ({
      ok: true, conversation_id: conversationId, turn_id: TURN, msg_id: MSG, runtime_state: 'running',
    }),
    readNativeTurnProgress: readProgress,
  });
  manager._schedule = () => {};
  return {
    root, workspace, cfg, manager,
    submit(extra = {}) {
      const { task } = manager.submit({
        backend: 'aionui',
        conversation_id: CONV,
        workspace,
        prompt: 'produce the late deliverables',
        project_key: PROJECT,
        idempotency_key: `late-${Math.random()}`,
        ...extra,
      });
      if (baseline) {
        task.artifact_baseline = { status: 'complete', files: [] };
        task.artifact_baseline_status = 'complete';
        task.artifact_baseline_at = new Date().toISOString();
      }
      manager.store.save(task);
      const queue = manager.queues.get(task.workspace) || [];
      const index = queue.indexOf(task.id);
      if (index >= 0) queue.splice(index, 1);
      return task;
    },
  };
}

function idleProgress(overrides = {}) {
  return {
    ok: true,
    conversation_id: CONV,
    turn_id: TURN,
    runtime_state: 'idle',
    awaiting_approval: false,
    pending_confirmation_count: 0,
    turn_confirmed: true,
    status: 'finish',
    last_assistant_text: '迟到的最终答复：全部完成。',
    turn_tool_calls: [{ name: 'write_file', status: 'success' }, { name: 'bash', status: 'error' }],
    ...overrides,
  };
}

function timedOutTask(fixture, { baseline = 'complete' } = {}) {
  const task = fixture.submit();
  task.status = 'timeout';
  task.timed_out = true;
  task.accepted_native_conversation_id = CONV;
  task.accepted_native_turn_id = TURN;
  task.accepted_native_msg_id = MSG;
  task.started_at = new Date(Date.now() - 120_000).toISOString();
  task.finished_at = new Date(Date.now() - 60_000).toISOString();
  task.aionui_status = {
    ...(task.aionui_status || {}),
    turn_id: TURN,
    msg_id: MSG,
    state: 'running',
    timeout_reason: 'execution_timeout',
    timeout_at: task.finished_at,
  };
  task.artifact_baseline = baseline === null
    ? null
    : { status: baseline, files: baseline === 'complete' ? [] : [] };
  task.artifact_baseline_status = baseline;
  fixture.manager.store.save(task);
  return task;
}

async function waitUntil(predicate, timeoutMs = 4_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition timed out');
}

// ---------------------------------------------------------------------------
// 1. 软超时：已接受的回合不被判成 timeout，跑完后正常收尾并带真实产物
// ---------------------------------------------------------------------------
test('an accepted anchored turn outlives the business timeout and completes with real artifacts', async (t) => {
  let current = { ok: true, conversation_id: CONV, turn_id: TURN, runtime_state: 'running', turn_confirmed: false };
  const fixture = makeFixture(t, async () => current, { timeoutSeconds: 10 });
  const task = fixture.submit();
  task.timeout_seconds = 0.05;
  fixture.manager.store.save(task);

  const running = fixture.manager._run(task);
  const softened = await waitUntil(() => {
    const stored = fixture.manager.store.get(task.id);
    return stored?.aionui_status?.soft_timeout ? stored : null;
  }, 3_000);
  assert.equal(softened.status, 'running', '业务超时不再把已接受的回合判成 timeout');
  assert.equal(softened.aionui_status.timeout_reason, 'execution_timeout_soft');
  assert.equal(softened.aionui_status.soft_timeout.status, 'extended');
  assert.equal(softened.timed_out, false);

  // 原生回合在超时之后才真正产出文件。
  const artifact = path.join(fixture.workspace, 'report-final.md');
  fs.writeFileSync(artifact, '# final report\nreal bytes\n');
  const future = new Date(Date.now() + 1000);
  fs.utimesSync(artifact, future, future);
  current = idleProgress();
  await running;

  const done = fixture.manager.store.get(task.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.summary, '迟到的最终答复：全部完成。');
  assert.equal(done.artifact_collection_status, 'ready');
  assert.equal(done.artifacts.length, 1);
  assert.equal(done.artifacts[0].path, 'report-final.md');
  assert.equal(done.artifacts[0].size, fs.statSync(artifact).size);
  assert.equal(done.aionui_turn_tools.length, 2);
});

// ---------------------------------------------------------------------------
// 2. 重启恢复：已接受回合按锚点重连，不重发；软超时状态跨进程保留
// ---------------------------------------------------------------------------
test('restart reattaches the same accepted turn without a second submit', async (t) => {
  let sent = 0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'late-restart-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root],
    execution: { backend: 'aionui', timeoutSeconds: 60, maxTimeoutSeconds: 7200, maxConcurrentPerWorkspace: 1 },
    aionui: { pollIntervalMs: 500 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  const progress = {
    ok: true, conversation_id: CONV, turn_id: TURN, runtime_state: 'running', turn_confirmed: false,
  };
  const nativeApi = {
    inspectNativeConversation: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, workspace, agent: 'codex' }),
    submitNativeMessage: async ({ conversationId }) => {
      sent += 1;
      return { ok: true, conversation_id: conversationId, turn_id: TURN, msg_id: MSG };
    },
    readNativeTurnProgress: async () => ({ ...progress }),
  };
  const first = new TaskManager(cfg, nativeApi);
  first._schedule = () => {};
  const { task } = first.submit({ backend: 'aionui', conversation_id: CONV, workspace, prompt: 'long job' });
  task.status = 'running';
  task.accepted_native_conversation_id = CONV;
  task.accepted_native_turn_id = TURN;
  task.accepted_native_msg_id = MSG;
  task.native_send_attempted = true;
  task.aionui_status = { state: 'running', soft_timeout: { since: new Date().toISOString(), polls: 2, status: 'extended' } };
  first.store.save(task);

  const second = new TaskManager(cfg, nativeApi);
  second._schedule = () => {};
  const recovered = second.store.get(task.id);
  assert.equal(recovered.resume_remote, true, '重启后标记为重新挂接监控');
  progress.runtime_state = 'idle';
  progress.turn_confirmed = true;
  progress.status = 'finish';
  progress.last_assistant_text = 'restart completed the turn';
  second._schedule = () => {};
  await second._run(recovered);
  const done = second.store.get(task.id);
  assert.equal(sent, 0, '同一个已接受回合绝不发第二次消息');
  assert.equal(done.status, 'completed');
  assert.equal(done.summary, 'restart completed the turn');
  assert.equal(done.history.some((item) => item.note === 'reattached_to_aionui_session'), true);
});

// ---------------------------------------------------------------------------
// 3. 老 timeout 任务：精确锚点恢复，无需 get_task，证据持久且不覆盖
// ---------------------------------------------------------------------------
test('a legacy timeout recovers late completion evidence without get_task and never rewrites it', async (t) => {
  let reads = 0;
  const fixture = makeFixture(t, async () => {
    reads += 1;
    return idleProgress();
  });
  const task = timedOutTask(fixture);
  const artifact = path.join(fixture.workspace, 'drawing.svg');
  fs.writeFileSync(artifact, '<svg>late drawing</svg>');
  const mtime = new Date(Date.now() - 30_000);
  fs.utimesSync(artifact, mtime, mtime);

  const swept = await fixture.manager.sweepLateCompletions({ maxPerSweep: 10 });
  assert.equal(swept, 1);
  assert.equal(reads, 1);
  const stored = fixture.manager.store.get(task.id);
  assert.equal(stored.status, 'timeout', '任务终态仍是 timeout，不伪装成 completed');
  assert.equal(stored.summary, null, '任务上的 summary 保持超时那一刻的样子');
  const late = stored.aionui_status.late_completion;
  assert.equal(late.status, 'ready');
  assert.equal(late.summary, '迟到的最终答复：全部完成。');
  assert.equal(late.turn_tools.length, 2);
  assert.equal(late.artifacts.length, 1);
  assert.equal(late.artifacts[0].path, 'drawing.svg');
  assert.equal(late.preserved_timeout.status, 'timeout');
  assert.equal(late.preserved_timeout.timeout_reason, 'execution_timeout');

  const view = fixture.manager.view(stored);
  assert.equal(view.effective_status, 'late_completed');
  assert.equal(view.late_completion.summary, '迟到的最终答复：全部完成。');
  assert.equal(view.result_source, 'late_completion', '顶层成果改从完成证据取');
  assert.deepEqual(view.summary, '迟到的最终答复：全部完成。');
  assert.deepEqual(view.artifacts.map((item) => item.path), ['drawing.svg']);
  assert.equal(view.artifact_collection_status, 'ready');
  // 任务记录本身没有被改写：超时那一刻的空清单原样保留。
  assert.deepEqual(stored.artifacts, []);
  assert.equal(stored.summary, null);

  // 后续会话状态、再次 reconcile、扫一轮都不能覆盖已落盘的证据。
  const before = JSON.stringify(late);
  stored.aionui_status.reconciliation = { status: 'runtime_observed', runtime_state: 'running' };
  fixture.manager.store.save(stored);
  await fixture.manager.reconcileTimedOutAionUiTask(task.id);
  await fixture.manager.sweepLateCompletions({ maxPerSweep: 10 });
  assert.equal(JSON.stringify(fixture.manager.store.get(task.id).aionui_status.late_completion), before);
  assert.equal(reads, 2, '已经有结论的任务不再被重复扫');
});

test('late completion is refused when a baseline is missing instead of guessing artifacts', async (t) => {
  const fixture = makeFixture(t, async () => idleProgress());
  const task = timedOutTask(fixture, { baseline: null });
  fs.writeFileSync(path.join(fixture.workspace, 'unattributed.txt'), 'who wrote this?');
  await fixture.manager.reconcileTimedOutAionUiTask(task.id);
  const late = fixture.manager.store.get(task.id).aionui_status.late_completion;
  assert.equal(late.status, 'scan_incomplete');
  assert.equal(late.artifact_collection_reason, 'baseline_missing');
  assert.deepEqual(late.artifacts, []);
  assert.equal(late.summary, '迟到的最终答复：全部完成。', '回合本身的完成事实仍然成立');
  // 回合确实完成了，但产物无法归属：正文如实写没有登记交付物，不把整个工作区
  // 的后续写入算给旧任务。
  const proof = completionProof(fixture.manager.store.get(task.id), {
    project_key: PROJECT, aionui_conversation_id: CONV,
  });
  assert.equal(proof.eligible, true);
  assert.equal(proof.outcome, 'late_completed');
  assert.deepEqual(proof.late_completion.artifacts, []);
  assert.equal(proof.late_completion.status, 'scan_incomplete');
});

test('late completion refuses attribution when a later task already ran in the same workspace', async (t) => {
  const fixture = makeFixture(t, async () => idleProgress());
  const task = timedOutTask(fixture);
  const later = fixture.submit();
  later.status = 'completed';
  // 真实启动过（started_at 在旧任务超时之后）才算污染风险；只排队不启动的
  // 任务不构成归属拒绝。
  later.created_at = new Date(Date.now() - 30_000).toISOString();
  later.started_at = new Date(Date.now() - 20_000).toISOString();
  fixture.manager.store.save(later);
  fs.writeFileSync(path.join(fixture.workspace, 'later-task.txt'), 'belongs to the later task');
  await fixture.manager.reconcileTimedOutAionUiTask(task.id);
  const late = fixture.manager.store.get(task.id).aionui_status.late_completion;
  assert.equal(late.status, 'attribution_refused');
  assert.equal(late.artifact_collection_reason, 'later_task_in_same_conversation');
  assert.deepEqual(late.artifacts, []);
});

test('a queued-but-never-started later task does not veto artifact attribution', async (t) => {
  const fixture = makeFixture(t, async () => idleProgress());
  const task = timedOutTask(fixture);
  const later = fixture.submit();
  later.status = 'queued';
  later.created_at = new Date(Date.now() - 10_000).toISOString();
  later.started_at = null;
  fixture.manager.store.save(later);
  await fixture.manager.reconcileTimedOutAionUiTask(task.id);
  const late = fixture.manager.store.get(task.id).aionui_status.late_completion;
  // 只排队、从未启动的后续任务不构成工作区污染：收集照常进行。
  // 这个 fixture 的工作区没有新文件，所以结论是 none（没有可归属的产物），
  // 而不是 attribution_refused。
  assert.equal(late.status, 'none');
  assert.equal(late.artifact_collection_reason, null);
  assert.equal(late.attribution.later_workspace_task, null);
});

test('approval or scope mismatch never produces late completion evidence', async (t) => {
  let current = idleProgress({ awaiting_approval: true, pending_confirmation_count: 1, runtime_state: 'waiting_confirmation' });
  const fixture = makeFixture(t, async () => current);
  const task = timedOutTask(fixture);
  await fixture.manager.reconcileTimedOutAionUiTask(task.id);
  assert.equal(fixture.manager.store.get(task.id).aionui_status.late_completion, undefined);
  assert.equal(fixture.manager.store.get(task.id).aionui_status.reconciliation.status, 'awaiting_approval');

  current = idleProgress({ conversation_id: 'native_conv_other_1234', turn_id: 'turn_other_1234' });
  await fixture.manager.reconcileTimedOutAionUiTask(task.id);
  const stored = fixture.manager.store.get(task.id);
  assert.equal(stored.aionui_status.reconciliation.status, 'scope_mismatch');
  assert.equal(stored.aionui_status.late_completion, undefined);
});

// ---------------------------------------------------------------------------
// 4. 回传：同一任务同一完成代际只排一次，且不吞掉迟到首次成果
// ---------------------------------------------------------------------------
function brokerFixture(t, task) {
  class FakeManager extends EventEmitter {
    constructor() {
      super();
      const tasks = new Map([task].filter(Boolean).map((item) => [item.id, item]));
      this.store = {
        get: (id) => tasks.get(id) || null,
        all: () => [...tasks.values()],
        tasks,
      };
    }

    put(next, emit = true) {
      this.store.tasks.set(next.id, next);
      if (emit) this.emit('task', { task_id: next.id, status: next.status });
    }
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'late-return-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const cfg = { dataDir, allowedWorkspaceRoots: [fs.realpathSync(os.tmpdir())] };
  const manager = new FakeManager();
  manager.store.bindExplicitProjectSession = () => ({ ok: true, created: true });
  const broker = new BrowserReturnBroker({
    cfg,
    manager,
    sidebarDirectory: async () => ({ available: false, projects: [], conversations: [] }),
    identityDirectory: async () => ({ available: false, conversations: [] }),
  });
  t.after(() => broker.close());
  broker.state.bindings[CHAT] = {
    chatgpt_conversation_id: CHAT,
    project_key: PROJECT,
    aionui_conversation_id: CONV,
    binding_id: 'bind_late_recovery_0001',
    binding_revision: 1,
    status: 'active',
    anchor_task_id: task?.id || null,
    created_at: new Date(Date.now() - 60_000).toISOString(),
    updated_at: new Date(Date.now() - 60_000).toISOString(),
  };
  broker._persist();
  // communication-compact-r2：presence 心跳带 client_version = 新版扩展在线，
  // 投递走精简格式。没有这条时 Bridge 保守回退旧八项格式（另有专项测试）。
  broker.state.presence[CHAT] = {
    chatgpt_conversation_id: CHAT, visible: true, client_version: '0.0.0-test',
    first_seen_at: new Date(Date.now() - 60_000).toISOString(),
    updated_at: new Date().toISOString(),
  };
  // 绑定建好之后再观察一次任务：真实路径里绑定先存在、任务事件后到。
  if (task) manager.put(task);
  return { broker, manager };
}

function lateTask(task) {
  return {
    ...task,
    project_key: PROJECT,
    conversation_id: CONV,
    accepted_native_conversation_id: CONV,
    chatgpt_conversation_id: CHAT,
    agent: 'codex',
    aionui_user_action_required: false,
  };
}

test('one late completion queues exactly one return with the recovered artifacts', async (t) => {
  const base = {
    id: 'task_late000001', backend: 'aionui', status: 'timeout', prompt: 'draw it',
    created_at: new Date(Date.now() - 300_000).toISOString(),
    updated_at: new Date(Date.now() - 200_000).toISOString(),
    finished_at: new Date(Date.now() - 200_000).toISOString(),
    accepted_native_turn_id: TURN, accepted_native_msg_id: MSG,
    aionui_status: {
      state: 'running', turn_id: TURN, msg_id: MSG, awaiting_approval: false,
      late_completion: {
        status: 'ready',
        generation: `${TURN}\0${MSG}\0late`,
        turn_id: TURN, msg_id: MSG, message_anchor_verified: true,
        anchored_at: new Date(Date.now() - 60_000).toISOString(),
        summary: '最终答复',
        artifacts: [{ path: 'drawing.svg', size: 21, sha256: 'a'.repeat(64), format: 'svg' }],
      },
    },
  };
  const { broker, manager } = brokerFixture(t, lateTask(base));
  manager.put(lateTask(structuredClone(base)));
  manager.put(lateTask(structuredClone(base)));
  const events = Object.values(broker.state.events).filter((event) => event.task_id === base.id);
  assert.equal(events.length, 1, '同一完成代际只有一条事件');
  assert.equal(events[0].status, 'queued');
  assert.equal(events[0].reason, undefined);
  // 精简正文（R2）：成果行带自报摘录与事实证据；交付物清单进 get_task。
  assert.match(events[0].message, /成果：1 个交付物已登记；Agent 自报：最终答复/u);
  assert.equal(events[0].message.includes('drawing.svg'), false, '路径清单不进精简正文');
  assert.equal(isReturnMessage(events[0].message, PROJECT, base.id), true);
});

test('a lost late_completion (unreadable runtime) still keeps the verified completion', async (t) => {
  const task = lateTask({
    id: 'task_late000002', backend: 'aionui', status: 'timeout', prompt: 'draw it',
    created_at: new Date(Date.now() - 300_000).toISOString(),
    updated_at: new Date(Date.now() - 200_000).toISOString(),
    finished_at: new Date(Date.now() - 200_000).toISOString(),
    accepted_native_turn_id: TURN, accepted_native_msg_id: MSG,
    aionui_status: {
      // 运行时后来读不到了：没有 reconciliation，state 也不是 idle。
      state: 'unknown', turn_id: TURN, msg_id: MSG, awaiting_approval: false,
      late_completion: {
        status: 'none', generation: `${TURN}\0${MSG}\0late`,
        turn_id: TURN, msg_id: MSG, message_anchor_verified: true,
        anchored_at: new Date(Date.now() - 60_000).toISOString(),
        summary: 'done', artifacts: [],
      },
    },
  });
  const proof = completionProof(task, { project_key: PROJECT, aionui_conversation_id: CONV });
  assert.equal(proof.eligible, true);
  assert.equal(proof.outcome, 'late_completed');

  // 锚点对不上就不行：这是唯一能把证据归给这条任务的东西。
  const wrong = structuredClone(task);
  wrong.aionui_status.late_completion.msg_id = 'msg_somebody_else';
  assert.equal(completionProof(wrong, { project_key: PROJECT, aionui_conversation_id: CONV }).eligible, false);
});

test('a late completion never re-sends over a delivered final result and fails closed on uncertain', async (t) => {
  const task = lateTask({
    id: 'task_late000003', backend: 'aionui', status: 'timeout', prompt: 'draw it',
    created_at: new Date(Date.now() - 300_000).toISOString(),
    updated_at: new Date(Date.now() - 200_000).toISOString(),
    finished_at: new Date(Date.now() - 200_000).toISOString(),
    accepted_native_turn_id: TURN, accepted_native_msg_id: MSG,
    aionui_status: {
      state: 'idle', turn_id: TURN, msg_id: MSG, awaiting_approval: false,
      late_completion: {
        status: 'ready', generation: `${TURN}\0${MSG}\0late`,
        turn_id: TURN, msg_id: MSG, message_anchor_verified: true,
        anchored_at: new Date(Date.now() - 60_000).toISOString(),
        artifacts: [{ path: 'drawing.svg', size: 21 }],
      },
    },
  });
  const { broker } = brokerFixture(t, task);
  const first = Object.values(broker.state.events)[0];
  assert.ok(first);
  first.status = 'sent';
  // seen 过期之后再观察同一回合：不能把 sent 改回 queued 再发一遍。
  delete broker.state.seen[first.event_id];
  broker._observeTask(task);
  broker._observeTask(task);
  assert.equal(Object.values(broker.state.events).filter((event) => event.task_id === task.id).length, 1);
  assert.equal(broker.state.events[first.event_id].status, 'sent');

  const uncertainTask = lateTask({
    ...structuredClone(task),
    id: 'task_late000004',
  });
  const second = brokerFixture(t, uncertainTask);
  const queued = Object.values(second.broker.state.events)[0];
  queued.status = 'uncertain';
  delete second.broker.state.seen[queued.event_id];
  second.broker._observeTask(uncertainTask);
  assert.equal(second.broker.state.events[queued.event_id].status, 'uncertain', '旧的不确定发送保持原样，不自动重试');
});

test('persisted late completion supersedes the earlier wrapper_timeout reminder once', async (t) => {
  const task = lateTask({
    id: 'task_late000005', backend: 'aionui', status: 'timeout', prompt: 'draw it',
    created_at: new Date(Date.now() - 300_000).toISOString(),
    updated_at: new Date(Date.now() - 200_000).toISOString(),
    finished_at: new Date(Date.now() - 200_000).toISOString(),
    accepted_native_turn_id: TURN, accepted_native_msg_id: MSG,
    aionui_status: { state: 'running', turn_id: TURN, msg_id: MSG, awaiting_approval: false },
  });
  const { broker, manager } = brokerFixture(t, task);
  manager.put(structuredClone(task));
  const reminder = Object.values(broker.state.events).find((event) => event.status === 'needs_attention');
  assert.equal(reminder?.reason, 'wrapper_timeout');

  const late = structuredClone(task);
  late.aionui_status.late_completion = {
    status: 'ready', generation: `${TURN}\0${MSG}\0late`,
    turn_id: TURN, msg_id: MSG, message_anchor_verified: true,
    anchored_at: new Date().toISOString(),
    artifacts: [{ path: 'drawing.svg', size: 21 }],
  };
  manager.put(late);
  const events = Object.values(broker.state.events).filter((event) => event.task_id === task.id);
  assert.equal(events.filter((event) => event.status === 'queued').length, 1);
  const superseded = events.find((event) => event.status === 'skipped');
  assert.equal(superseded.reason, 'superseded_by_confirmed_completion');
});

// ---------------------------------------------------------------------------
// 5. 收集口径：仍走既有基线/白名单/哈希，不把工作区里更早的文件算进来
// ---------------------------------------------------------------------------
test('late artifact collection keeps the normal baseline, allowlist and hash semantics', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'late-artifacts-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const before = path.join(workspace, 'preexisting.txt');
  fs.writeFileSync(before, 'was here before the task');
  const cfg = {
    dataDir: path.join(root, 'data'),
    allowedWorkspaceRoots: [root],
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  const { snapshotWorkspaceFiles } = await import('../src/artifacts.mjs');
  const baseline = snapshotWorkspaceFiles({ workspace, cfg });
  const added = path.join(workspace, 'new-output.md');
  fs.writeFileSync(added, 'task output');
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'not in workspace');
  const collection = collectArtifactsWithStatus({
    workspace, sinceMs: Date.now() - 60_000, hints: [], cfg, taskId: 'task_late_hash',
    taskStatus: 'completed', baseline,
  });
  assert.equal(collection.status, 'ready');
  assert.deepEqual(collection.artifacts.map((item) => item.path), ['new-output.md']);
  assert.match(collection.artifacts[0].sha256, /^[a-f0-9]{64}$/u);
  assert.equal(collection.artifacts.some((item) => item.path === 'preexisting.txt'), false);
  assert.equal(collection.artifacts.some((item) => item.path.includes('outside')), false);
});
