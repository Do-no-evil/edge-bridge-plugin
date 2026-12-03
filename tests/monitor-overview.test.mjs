/**
 * monitor_overview：一次返回 Aion 与 Mika 两侧的统一状态行。
 *
 * 判定结论只有一份引擎（BridgeWatch）。这里守的是三件事：
 *   1. 两侧绑定都能列出来，目标/标识按绑定分叉，不把 issue UUID 当会话名；
 *   2. BridgeWatch 的结论发布后原样采用，不另写一套规则；
 *   3. BridgeWatch 不在/结论过期时如实降级成 unknown，绝不画成「空闲」。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { callTool } from '../src/mcp.mjs';
import { BROWSER_RETURN_ORIGIN, createBrowserReturnServer } from '../src/browser-return.mjs';

const CHAT_AION = 'chatgpt_conversation_aion_0001';
const CHAT_MIKA = 'chatgpt_conversation_mika_0002';
const CONV_AION = 'aionui_conv_aion_0001';
const ISSUE_ID = '01a231f6-2713-7c52-bcbe-e02e7e5943da';

class FakeTaskManager extends EventEmitter {
  constructor(tasks = []) {
    super();
    const taskMap = new Map(tasks.map((task) => [task.id, task]));
    this.store = {
      get: (id) => taskMap.get(id) || null,
      all: () => [...taskMap.values()],
      tasks: taskMap,
    };
  }
}

function binding({ chatId, conversationId, projectKey, identity = null }) {
  return {
    chatgpt_conversation_id: chatId,
    binding_id: `bind_${chatId.slice(-4).padStart(24, '0')}`,
    binding_revision: 1,
    project_key: projectKey,
    aionui_conversation_id: conversationId,
    status: 'active',
    auto_submit: true,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    ...(identity ? { identity } : {}),
  };
}

async function fixture(t, { bindings, tasks = [], titles = {}, now = () => Date.now() } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-overview-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const cfg = { dataDir, allowedWorkspaceRoots: [fs.realpathSync(os.tmpdir())] };
  const manager = new FakeTaskManager(tasks);
  const server = createBrowserReturnServer({
    cfg,
    manager,
    extensionOrigin: BROWSER_RETURN_ORIGIN,
    now,
    port: 0,
    // 一律不读本机真实 AionUi。
    sidebarDirectory: async () => ({ available: false, projects: [], conversations: [] }),
    identityDirectory: async () => ({ available: false, conversations: [] }),
  });
  // 直接写台账，跳过配对流程——本用例只关心读侧。
  server.broker.state.bindings = Object.fromEntries(
    bindings.map((item) => [item.chatgpt_conversation_id, item]),
  );
  server.broker.state.conversation_titles = Object.fromEntries(
    Object.entries(titles).map(([chatId, title]) => [chatId, {
      title, observed_at: new Date().toISOString(), source: 'extension',
    }]),
  );
  t.after(() => server.broker.close());
  return { cfg, manager, broker: server.broker };
}

function publishAttention(cfg, { conversations, generatedAt = new Date() }) {
  const file = path.join(cfg.dataDir, 'browser-return', 'attention.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    generated_at: generatedAt.toISOString(),
    attention_count: conversations.filter((item) => item.level >= 3).length,
    conversations,
  }));
}

function ctxFor(f) {
  return { manager: { browserReturn: f.broker }, cfg: {} };
}

function payloadOf(result) {
  assert.equal(result.isError === true, false);
  return JSON.parse(result.content[0].text);
}

const MIKA_IDENTITY = {
  target_type: 'mika',
  backend_type: 'mika',
  workspace: '/Users/example/chatgpt-aion-bridge/workspaces/l4-acceptance',
  multica: {
    issue_id: ISSUE_ID,
    workspace_id: 'bfeb8276-4200-4429-92fa-358ddb83b2ea',
    project_id: null,
    issue_identifier: 'CWH-7',
  },
  verified_from: 'multica_cli',
  verified_at: '2026-12-01T14:16:06.834Z',
};

test('monitor_overview lists both targets with the identifier each side really has', async (t) => {
  const f = await fixture(t, {
    bindings: [
      binding({ chatId: CHAT_AION, conversationId: CONV_AION, projectKey: 'project_alpha' }),
      binding({
        chatId: CHAT_MIKA,
        conversationId: ISSUE_ID,
        projectKey: 'mika-issue-2e7e5943da',
        identity: MIKA_IDENTITY,
      }),
    ],
    titles: { [CHAT_AION]: '整理会议纪要', [CHAT_MIKA]: '做一次链路验收' },
  });
  publishAttention(f.cfg, {
    conversations: [
      { chatgpt_conversation_id: CHAT_AION, level: 1, kind: 'running', evidence: '第 2 轮 · 已执行 3 分钟', since: new Date(Date.now() - 180_000).toISOString() },
      { chatgpt_conversation_id: CHAT_MIKA, level: 3, kind: 'replyNoContinuation', evidence: '回复完成于 8 分钟前，没有下一轮', since: new Date(Date.now() - 480_000).toISOString() },
    ],
  });

  const payload = payloadOf(await callTool('monitor_overview', {}, ctxFor(f)));
  assert.equal(payload.ok, true);
  assert.equal(payload.source, 'bridgewatch');
  assert.equal(payload.counts.total, 2);
  assert.equal(payload.counts.aion, 1);
  assert.equal(payload.counts.mika, 1);
  assert.equal(payload.counts.running, 1);
  assert.equal(payload.counts.stalled, 1);

  // 停滞排在执行中前面，与菜单同序。
  assert.equal(payload.conversations[0].target, 'mika');
  const mika = payload.conversations[0];
  assert.equal(mika.chatgpt_conversation_id, CHAT_MIKA);
  assert.equal(mika.title, '做一次链路验收');
  assert.equal(mika.target_identifier, 'CWH-7', 'mika 用 issue 标识，不用 issue UUID');
  assert.equal(mika.status, 'replyNoContinuation');
  assert.equal(mika.status_label, '协同停滞');
  assert.ok(mika.duration_seconds >= 470, `持续时长应由 since 算出，得到 ${mika.duration_seconds}`);

  const aion = payload.conversations[1];
  assert.equal(aion.target, 'aion');
  assert.equal(aion.title, '整理会议纪要');
  assert.equal(aion.status, 'running');
  assert.equal(aion.status_label, '执行中');
  // AionUi 会话名此刻读不到：如实 null，不拿 issue/project 编一个。
  assert.equal(aion.target_identifier, null);
});

test('monitor_overview never presents unreadable state as idle', async (t) => {
  const f = await fixture(t, {
    bindings: [
      binding({ chatId: CHAT_AION, conversationId: CONV_AION, projectKey: 'project_alpha' }),
      binding({
        chatId: CHAT_MIKA,
        conversationId: ISSUE_ID,
        projectKey: 'mika-issue-2e7e5943da',
        identity: MIKA_IDENTITY,
      }),
    ],
  });
  // 没有 attention.json：BridgeWatch 没在跑。
  const payload = payloadOf(await callTool('monitor_overview', {}, ctxFor(f)));
  assert.equal(payload.source, 'bridge_fallback');
  assert.equal(payload.counts.unknown, 2);
  assert.equal(payload.counts.idle, 0);
  for (const item of payload.conversations) {
    assert.equal(item.status, 'unknown');
    assert.equal(item.attention_level, null);
  }

  // 过期结论（3 分钟前）：同样不能用。
  publishAttention(f.cfg, {
    generatedAt: new Date(Date.now() - 180_000),
    conversations: [
      { chatgpt_conversation_id: CHAT_MIKA, level: 0, kind: 'idle', evidence: '', since: null },
    ],
  });
  const stale = payloadOf(await callTool('monitor_overview', {}, ctxFor(f)));
  assert.equal(stale.source, 'bridge_fallback');
  assert.equal(stale.counts.idle, 0, '过期结论不能把一条对话画成空闲');
  assert.equal(stale.conversations.find((item) => item.target === 'mika').status, 'unknown');
});

test('monitor_overview reports a running task as running even without BridgeWatch', async (t) => {
  const f = await fixture(t, {
    bindings: [binding({ chatId: CHAT_AION, conversationId: CONV_AION, projectKey: 'project_alpha' })],
    tasks: [{
      id: 'task_running_0001',
      backend: 'aionui',
      project_key: 'project_alpha',
      conversation_id: CONV_AION,
      accepted_native_conversation_id: CONV_AION,
      status: 'running',
      aionui_status: { state: 'running', awaiting_approval: false },
    }],
  });
  const payload = payloadOf(await callTool('monitor_overview', {}, ctxFor(f)));
  const [only] = payload.conversations;
  assert.equal(only.status, 'running', 'Bridge 自己能核实的「任务在跑」必须报出来');
  assert.equal(only.source, 'bridge_fallback');
  assert.match(only.evidence, /任务在跑/u);
});

test('monitor_overview target filter returns one side only', async (t) => {
  const f = await fixture(t, {
    bindings: [
      binding({ chatId: CHAT_AION, conversationId: CONV_AION, projectKey: 'project_alpha' }),
      binding({
        chatId: CHAT_MIKA,
        conversationId: ISSUE_ID,
        projectKey: 'mika-issue-2e7e5943da',
        identity: MIKA_IDENTITY,
      }),
    ],
  });
  publishAttention(f.cfg, { conversations: [] });
  const payload = payloadOf(await callTool('monitor_overview', { target: 'mika' }, ctxFor(f)));
  assert.equal(payload.conversations.length, 1);
  assert.equal(payload.conversations[0].target, 'mika');
  assert.equal(payload.counts.shown, 1);
});

test('monitor_overview exposes no raw ledger fields', async (t) => {
  const f = await fixture(t, {
    bindings: [
      binding({ chatId: CHAT_AION, conversationId: CONV_AION, projectKey: 'project_alpha' }),
    ],
  });
  publishAttention(f.cfg, { conversations: [] });
  const payload = payloadOf(await callTool('monitor_overview', {}, ctxFor(f)));
  const [only] = payload.conversations;
  for (const forbidden of [
    'binding_id', 'events', 'aionui_status', 'latestTask', 'pendingEvent',
    'prompt', 'summary', 'permission_preset',
  ]) {
    assert.equal(Object.hasOwn(only, forbidden), false, `不应返回原始台账字段 ${forbidden}`);
  }
});
