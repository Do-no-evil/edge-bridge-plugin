/**
 * R2：真实 MCP 契约下的协同监控。
 *
 * 用真实的 TaskManager.submit() / routeResolver / 绑定视图与 MCP `callTool`，
 * 只把执行调度、绑定解析和飞书发送替换掉。守的是「派发即登记、续派继承、
 * 正常收束不报、突然停住会报」这条主线。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { TaskManager } from '../src/tasks.mjs';
import { CollaborationWatchdog } from '../src/collaboration-watchdog.mjs';
import { resolveRoute } from '../src/routing.mjs';
import { callTool, MCP_TOOLS } from '../src/mcp.mjs';

const CHAT = '6afd065a-4c34-83ee-babe-ee8338e27e75';
const CONV = '160edef8';
const PROJECT = 'collab-watch-project';
const BINDING = 'bind_111111111111111111111111';

function fixture(t, { enabled = true, graceSeconds = 900 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-watch-mcp-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root],
    execution: {
      backend: 'aionui', timeoutSeconds: 10, maxTimeoutSeconds: 60, maxConcurrentPerWorkspace: 1,
    },
    aionui: { pollIntervalMs: 500 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
    collaborationStallNotifications: {
      enabled, cliPath: '/fake/lark-cli', pollIntervalMs: 10_000, graceSeconds, retryCount: 1, retryBaseMs: 1,
    },
  };
  const manager = new TaskManager(cfg, {});
  manager._schedule = () => {};
  const bindings = {
    [CHAT]: {
      chatgpt_conversation_id: CHAT,
      binding_id: BINDING,
      binding_revision: 1,
      identity: {
        backend_type: 'claude', agent_id: '2d23ff1c', native_conversation_id: CONV, target_type: 'claude', workspace,
      },
      project_key: PROJECT,
      aionui_conversation_id: CONV,
      status: 'active',
    },
  };
  manager.routeResolver = (input) => resolveRoute({
    bindings,
    sidebarEntries: [{ id: CONV, backend: 'claude', agent_id: '2d23ff1c', workspace }],
    ...input,
  });
  manager.browserReturn = {
    describeBindingsForMcp: ({ chatgpt_conversation_id: chatId } = {}) => {
      const binding = bindings[chatId];
      if (!binding) return { ok: true, bindings: [], bound_count: 0 };
      return {
        ok: true,
        bound_count: 1,
        bindings: [{
          chatgpt_conversation_id: CHAT,
          binding_id: binding.binding_id,
          binding_revision: binding.binding_revision,
          status: binding.status,
        }],
      };
    },
    conversationTitleFor: () => null,
  };
  let clock = Date.parse('2026-11-27T00:00:00Z');
  const calls = [];
  const watchdog = new CollaborationWatchdog({
    cfg,
    manager,
    now: () => clock,
    sendCard: async (input) => {
      calls.push(input);
      return { ok: true, send_status: 'sent', message_id: `om_${calls.length}` };
    },
  });
  manager.collaborationWatchdog = watchdog;
  const advance = (ms) => { clock += ms; };
  const submit = (extra = {}) => {
    const { task } = manager.submit({
      backend: 'aionui',
      prompt: 'do the work',
      chatgpt_conversation_id: CHAT,
      ...extra,
    });
    // 只验证派发目标与登记，不真的执行。
    const queue = manager.queues.get(task.workspace) || [];
    const index = queue.indexOf(task.id);
    if (index >= 0) queue.splice(index, 1);
    return task;
  };
  return { cfg, manager, watchdog, calls, advance, submit, bindings, workspace };
}

function finish(task, { status = 'completed', at = '2026-11-27T00:00:00.000Z' } = {}) {
  task.status = status;
  task.finished_at = at;
  return task;
}

test('submit_task 带 collaboration_watch 时真实 MCP 返回登记结果', async (t) => {
  const f = fixture(t);
  const result = await callTool('submit_task', {
    prompt: '继续按计划推进',
    chatgpt_conversation_id: CHAT,
    collaboration_watch: true,
  }, { cfg: f.cfg, manager: f.manager });
  const body = result.structuredContent;
  assert.equal(body.ok, true, '派发成功');
  assert.equal(body.collaboration_watch, true);
  assert.equal(body.collaboration_watch_origin, 'caller');
  assert.equal(body.collaboration_watch_monitor.registered, true);
  assert.equal(body.collaboration_watch_monitor.intended, true);
  assert.equal(f.watchdog.getDiagnostics(body.task_id).records[0].auto, true);
});

test('普通单次任务不默认开启监控，旧调用方照常兼容', async (t) => {
  const f = fixture(t);
  const result = await callTool('submit_task', {
    prompt: '一次性检查',
    chatgpt_conversation_id: CHAT,
  }, { cfg: f.cfg, manager: f.manager });
  const body = result.structuredContent;
  assert.equal(body.ok, true);
  assert.equal(body.collaboration_watch, null, '没表达意图就是 null');
  assert.equal(body.collaboration_watch_monitor, undefined);
  assert.equal(f.watchdog.getDiagnostics(body.task_id).records.length, 0);
  f.advance(60 * 60_000);
  await f.watchdog.tick();
  assert.equal(f.calls.length, 0);
});

test('后续轮次只传 parent_task_id 时继承监控意图；换了绑定代际就不继承', async (t) => {
  const f = fixture(t);
  const parent = f.submit({ collaboration_watch: true });
  finish(parent);
  f.watchdog.trackTask(f.manager.view(parent));

  const child = f.submit({ parent_id: parent.id });
  assert.equal(child.collaboration_watch, true, '同一绑定代际自动继承');
  assert.equal(child.collaboration_watch_origin, 'parent_task');

  // 解绑重绑同一会话：binding_id 不变，revision 变。
  f.bindings[CHAT].binding_revision = 2;
  const parent2 = f.submit({ collaboration_watch: true });
  finish(parent2);
  // 让父任务留在上一代绑定：直接改记录，模拟「旧代际的意图」。
  parent2.route_binding_revision = 1;
  f.bindings[CHAT].binding_revision = 3;
  const child2 = f.submit({ parent_id: parent2.id });
  assert.equal(child2.collaboration_watch ?? null, null, '跨绑定代际不继承旧意图');
});

test('显式 collaboration_watch:false 能在一个已继承的链里关掉', async (t) => {
  const f = fixture(t);
  const parent = f.submit({ collaboration_watch: true });
  finish(parent);
  const child = f.submit({ parent_id: parent.id, collaboration_watch: false });
  assert.equal(child.collaboration_watch, false);
  assert.equal(child.collaboration_watch_origin, 'caller');
  assert.equal(f.watchdog.trackTask(f.manager.view(child)).registered, false);
});

test('派发即登记：没有 report 也在停住时提醒；普通收束则不提醒', async (t) => {
  const f = fixture(t, { graceSeconds: 300 });
  // 真实因果链由 browser-return 注入；这里给同一份形状：Agent 结束、回传未送达。
  f.manager.causalChainFor = () => ({
    levels: [
      { level: 'agent_turn', state: 'done' },
      { level: 'tool_success', state: 'unknown' },
      { level: 'business_goal', state: 'unknown' },
      { level: 'return_sent', state: 'failed' },
      { level: 'chatgpt_replied', state: 'unknown' },
      { level: 'next_dispatched', state: 'unknown' },
    ],
    summary: 'return_not_delivered',
    stage_since: '2026-11-27T00:00:00.000Z',
  });
  const stuck = f.submit({ collaboration_watch: true });
  f.watchdog.trackTask(f.manager.view(stuck));
  finish(stuck);
  f.advance(6 * 60_000);
  await f.watchdog.tick();
  assert.equal(f.calls.length, 1, 'ChatGPT 停在 report 之前也能提醒');
  assert.match(JSON.stringify(f.calls[0].card), /Agent 已结束，回传还没送达/u);

  // 正常收束：调用方用 completed 明确结束，不提醒。
  const done = f.submit({ collaboration_watch: true });
  f.watchdog.trackTask(f.manager.view(done));
  finish(done);
  const closed = await f.watchdog.report({ task_id: done.id, state: 'completed' });
  assert.equal(closed.ok, true);
  f.advance(30 * 60_000);
  await f.watchdog.tick();
  assert.equal(f.calls.length, 1, '明确收束之后不再提醒');
});

test('自动登记不会被迟到的显式 completed 顶掉，反之亦然', async (t) => {
  const f = fixture(t);
  const task = f.submit({ collaboration_watch: true });
  f.watchdog.trackTask(f.manager.view(task));
  const closed = await f.watchdog.report({ task_id: task.id, state: 'completed' });
  assert.equal(closed.ok, true);
  // 再跑一次自动登记：不能把 completed 改回 continuation_expected。
  const again = f.watchdog.trackTask(f.manager.view(task));
  assert.equal(again.registered, false);
  assert.equal(again.reason, 'already_recorded');
  assert.equal(f.watchdog.getDiagnostics(task.id).records[0].state, 'completed');
});

test('监控登记失败不影响派发，并在返回里如实说明', async (t) => {
  const f = fixture(t);
  // 绑定视图读不到：登记会失败，但任务必须照常派发。
  const saved = f.manager.browserReturn.describeBindingsForMcp;
  f.manager.browserReturn.describeBindingsForMcp = () => { throw new Error('snapshot not ready'); };
  const result = await callTool('submit_task', {
    prompt: '任务本身必须成功',
    chatgpt_conversation_id: CHAT,
    collaboration_watch: true,
  }, { cfg: f.cfg, manager: f.manager });
  const body = result.structuredContent;
  assert.equal(body.ok, true, '派发不受监控登记失败影响');
  assert.equal(body.status, 'queued');
  assert.equal(body.collaboration_watch_monitor.registered, false);
  assert.equal(body.collaboration_watch_monitor.code, 'binding_lookup_failed');
  f.manager.browserReturn.describeBindingsForMcp = saved;
});

test('关闭开关时派发照常，但明确说没登记', async (t) => {
  const f = fixture(t, { enabled: false });
  const result = await callTool('submit_task', {
    prompt: '开关关着',
    chatgpt_conversation_id: CHAT,
    collaboration_watch: true,
  }, { cfg: f.cfg, manager: f.manager });
  const body = result.structuredContent;
  assert.equal(body.ok, true);
  assert.equal(body.collaboration_watch, true);
  assert.equal(body.collaboration_watch_monitor.registered, false);
  assert.equal(body.collaboration_watch_monitor.reason, 'disabled');
  assert.equal(f.watchdog.getDiagnostics(body.task_id).records.length, 0);
});

test('submit_task 的 collaboration_watch 只接受布尔值', async (t) => {
  const f = fixture(t);
  const result = await callTool('submit_task', {
    prompt: 'x', chatgpt_conversation_id: CHAT, collaboration_watch: 'yes',
  }, { cfg: f.cfg, manager: f.manager });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.result ?? result), /collaboration_watch/u);
  assert.equal(f.manager.store.all().length, 0, '参数不合法不得派发');
});

test('任务视图把监控意图暴露给调用方', async (t) => {
  const f = fixture(t);
  const task = f.submit({ collaboration_watch: true });
  const view = f.manager.view(task);
  assert.equal(view.collaboration_watch, true);
  assert.equal(view.collaboration_watch_origin, 'caller');
  assert.ok(view.collaboration_watch_at);
  const plain = f.submit();
  assert.equal(f.manager.view(plain).collaboration_watch, null);
});

test('submit_task 的 schema 声明了可选 collaboration_watch，且不是必填', () => {
  const tool = MCP_TOOLS.find((item) => item.name === 'submit_task');
  assert.equal(tool.inputSchema.properties.collaboration_watch.type, 'boolean');
  assert.deepEqual(tool.inputSchema.required, ['prompt']);
});
