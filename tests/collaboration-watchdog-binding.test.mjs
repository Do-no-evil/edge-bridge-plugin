/**
 * 协同提醒 × 真实绑定台账的对接测试。
 *
 * 这里不造假绑定视图：直接构造 browser-return 的绑定台账，让 watchdog 走它
 * 真正的只读入口 `describeBindingsForMcp()`，验证核验、换代、解绑三条路径。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { createBrowserReturnServer } from '../src/browser-return.mjs';
import { bindingIdFor } from '../src/routing.mjs';
import { CollaborationWatchdog } from '../src/collaboration-watchdog.mjs';

const CHAT = 'chatgpt_conversation_liveA1';
const CONV = 'aionui_conv_liveA1';
const TASK = 'task_20261127T010000_aaaaaa';

class FakeTaskManager extends EventEmitter {
  constructor(tasks = []) {
    super();
    const map = new Map(tasks.map((task) => [task.id, task]));
    this.store = { get: (id) => map.get(id) || null, all: () => [...map.values()], tasks: map };
  }
}

async function fixture(t, { bindingRevision = 1, status = 'active' } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'bridge-collab-binding-'));
  t.after(async () => rm(dataDir, { recursive: true, force: true }));
  const workspace = path.join(dataDir, 'workspace');
  await mkdir(workspace, { recursive: true });
  const cfg = {
    dataDir,
    allowedWorkspaceRoots: [workspace],
    collaborationStallNotifications: {
      enabled: true, pollIntervalMs: 10_000, graceSeconds: 60, retryCount: 1, retryBaseMs: 1,
    },
  };
  const bindingId = bindingIdFor(CHAT, CONV);
  const task = {
    id: TASK,
    status: 'completed',
    workspace,
    project_key: 'demo',
    chatgpt_conversation_id: CHAT,
    route_binding_id: bindingId,
    // 任务记录停在它派发时的那一代（1）；台账那边由参数决定，用来模拟换代。
    route_binding_revision: 1,
    parent_id: null,
    aionui_status: { awaiting_approval: false },
  };
  const manager = new FakeTaskManager([task]);
  const { broker } = createBrowserReturnServer({
    cfg, manager, port: 0,
    now: () => Date.parse('2026-11-27T02:00:00Z'),
    sidebarDirectory: async () => ({ available: false, projects: [], conversations: [] }),
    identityDirectory: async () => ({ available: false, conversations: [] }),
  });
  t.after(() => broker.close());
  broker.state.bindings[CHAT] = {
    chatgpt_conversation_id: CHAT,
    binding_id: bindingId,
    binding_revision: bindingRevision,
    aionui_conversation_id: CONV,
    project_key: 'demo',
    status,
    identity: { backend_type: 'codex', workspace, verified_from: 'sidebar' },
  };
  manager.browserReturn = broker;

  let clock = Date.parse('2026-11-27T02:00:00Z');
  const calls = [];
  const watchdog = new CollaborationWatchdog({
    cfg,
    manager,
    now: () => clock,
    sendCard: async (input) => { calls.push(input); return { ok: true, send_status: 'sent', message_id: 'om_x' }; },
  });
  return {
    cfg, workspace, manager, broker, watchdog, calls, bindingId,
    advance: (ms) => { clock += ms; },
  };
}

test('走真实绑定视图：登记、核验、到点提醒', async (t) => {
  const f = await fixture(t);
  const reported = await f.watchdog.report({ task_id: TASK, state: 'waiting_user', question: '要继续吗？' });
  assert.equal(reported.ok, true);
  assert.equal(reported.binding_revision, 1);
  assert.equal(reported.notification, 'sent');
  assert.equal(f.calls.length, 1);
  assert.match(JSON.stringify(f.calls[0].card), new RegExp(`https://chatgpt\\.com/c/${CHAT}`, 'u'));
});

test('真实台账里换代后：旧登记作废、新登记被拒', async (t) => {
  const f = await fixture(t, { bindingRevision: 2 });
  // 任务记录停在上一代（1），台账已经是 2。
  const rejected = await f.watchdog.report({ task_id: TASK, state: 'waiting_user', question: 'x' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'binding_target_changed');
  assert.equal(f.calls.length, 0);

  // 先把任务记录对齐到当前代，登记成功后再让台账换代：提醒必须作废。
  f.manager.store.get(TASK).route_binding_revision = 2;
  await f.watchdog.report({ task_id: TASK, state: 'continuation_expected' });
  f.broker.state.bindings[CHAT].binding_revision = 3;
  f.advance(10 * 60_000);
  await f.watchdog.tick();
  assert.equal(f.calls.length, 0);
  assert.equal(f.watchdog.getDiagnostics(TASK).records[0].resolution, 'binding_changed');
});

test('真实台账里解绑后：登记被拒，已有登记作废', async (t) => {
  const f = await fixture(t);
  await f.watchdog.report({ task_id: TASK, state: 'continuation_expected' });
  f.broker.state.bindings[CHAT].status = 'removed';
  const rejected = await f.watchdog.report({ task_id: TASK, state: 'waiting_user', question: 'x' });
  assert.equal(rejected.ok, false);
  // 解绑之后只读视图里就没有这条绑定了：如实报「未绑定」，而不是「已暂停」。
  assert.equal(rejected.code, 'chatgpt_conversation_not_bound');
  f.advance(10 * 60_000);
  await f.watchdog.tick();
  assert.equal(f.calls.length, 0);
  assert.match(f.watchdog.getDiagnostics(TASK).records[0].resolution, /^binding_unverified/u);
});
