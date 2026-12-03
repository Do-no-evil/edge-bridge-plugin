import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TaskManager } from '../src/tasks.mjs';
import { BROWSER_RETURN_ORIGIN, createBrowserReturnPairingCode, createBrowserReturnServer } from '../src/browser-return.mjs';

// 验收：同一个 AionUi 项目下的两条 Claude 原生会话，分别绑定两条 ChatGPT 对话，
// 并行派发、分别回传；然后解绑其中一条并重新绑定，确认不会串线。
//
// 场景来自现场故障：project-sessions.json 按 (项目, 目录, Agent) 只有一格，第二条
// 会话的绑定必然报「这个项目已经路由到另一条会话」，而那一格还留着一条早已解绑
// 的对话跑过的历史记录，谁也顶不掉。

const CHAT_A = 'chatgpt_conversation_A1234567';
const CHAT_B = 'chatgpt_conversation_B1234567';
const CONV_A = 'aionui_conv_A1234';
const CONV_B = 'aionui_conv_B1234';
const PROJECT_NAME = 'demo-research';
const PROJECT_ID = 'project_01a1ce7a-1076-73e2-b546-603f89eff13e';

function tempWorkspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-routing-'));
  const workspace = fs.realpathSync(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return workspace;
}

function sidebarFor(workspace, conversations) {
  return async () => ({
    available: true,
    projects: [{ project_id: PROJECT_ID, project_name: PROJECT_NAME, workspace }],
    conversations: conversations.map((id, index) => ({
      id,
      name: `会话 ${id}`,
      project_id: PROJECT_ID,
      project_name: PROJECT_NAME,
      backend: 'claude',
      assistant_name: null,
      workspace,
      modified_at: conversations.length - index,
    })),
  });
}

function nativeApi(workspace, turns) {
  return {
    inspectNativeConversation: async ({ conversationId }) => ({
      ok: true, conversation_id: conversationId, workspace, agent: 'claude',
    }),
    submitNativeMessage: async ({ conversationId, content }) => {
      const turnId = `turn_${turns.size + 1}`;
      const msgId = `msg_${turns.size + 1}`;
      turns.set(turnId, { conversationId, msgId, content });
      return { ok: true, conversation_id: conversationId, turn_id: turnId, msg_id: msgId };
    },
    readNativeTurnProgress: async ({ conversationId, turnId, msgId }) => ({
      ok: true, conversation_id: conversationId, turn_id: turnId, msg_id: msgId,
      turn_confirmed: true, runtime_state: 'idle', status: 'finish',
      last_assistant_text: `result of ${turns.get(turnId).content}`,
    }),
  };
}

async function fixture(t) {
  const workspace = tempWorkspace(t);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-routing-data-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const turns = new Map();
  const cfg = {
    dataDir,
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [workspace],
    execution: { backend: 'aionui', timeoutSeconds: 10, maxTimeoutSeconds: 60, maxConcurrentPerWorkspace: 4 },
    aionui: { pollIntervalMs: 20 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  const manager = new TaskManager(cfg, nativeApi(workspace, turns));
  const server = createBrowserReturnServer({
    cfg,
    manager,
    extensionOrigin: BROWSER_RETURN_ORIGIN,
    port: 0,
    sidebarDirectory: sidebarFor(workspace, [CONV_A, CONV_B]),
    identityDirectory: async () => ({ available: false, conversations: [] }),
    applyPermission: async () => ({ ok: true, backend: 'claude', mode: 'full-access' }),
  });
  await new Promise((resolve, reject) => {
    server.server.once('error', reject);
    server.server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.broker.close();
    if (server.server.listening) server.server.close(resolve);
    else resolve();
  }));
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;

  const { code } = createBrowserReturnPairingCode(cfg);
  const paired = await fetch(`${baseUrl}/v1/pair`, {
    method: 'POST',
    headers: { origin: BROWSER_RETURN_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(paired.status, 200);
  const { device_token: token } = await paired.json();

  async function call(route, { method = 'GET', body } = {}) {
    const headers = { origin: BROWSER_RETURN_ORIGIN, authorization: `Bearer ${token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${baseUrl}${route}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  const bind = (chatId, conversationId) => call('/v1/bindings', {
    method: 'POST',
    body: { chatgpt_conversation_id: chatId, project_key: PROJECT_NAME, aionui_conversation_id: conversationId },
  });

  return { cfg, manager, workspace, tokens: turns, bind, call, server };
}

test('two ChatGPT conversations bind two Claude sessions of one project and receive their own returns', async (t) => {
  const f = await fixture(t);

  const first = await f.bind(CHAT_A, CONV_A);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.binding.aionui_conversation_id, CONV_A);
  assert.equal(first.body.project_session.slot_outcome, 'owned');

  const second = await f.bind(CHAT_B, CONV_B);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.binding.aionui_conversation_id, CONV_B);
  // 两条绑定同时在册，各自指向自己的原生会话。
  assert.equal(f.server.broker.state.bindings[CHAT_A].status, 'active');
  assert.equal(f.server.broker.state.bindings[CHAT_B].status, 'active');

  // 并行派发：两条任务同项目、同 Agent、不同 ChatGPT 对话。
  const taskA = f.manager.submit({
    backend: 'aionui', prompt: '任务 A', project_key: PROJECT_NAME,
    chatgpt_conversation_id: CHAT_A, workspace: f.workspace,
  }).task;
  const taskB = f.manager.submit({
    backend: 'aionui', prompt: '任务 B', project_key: PROJECT_NAME,
    chatgpt_conversation_id: CHAT_B, workspace: f.workspace,
  }).task;

  assert.equal(taskA.conversation_id, CONV_A);
  assert.equal(taskB.conversation_id, CONV_B);
  assert.equal(taskA.agent, 'claude');
  assert.equal(taskB.agent, 'claude');

  const doneA = await f.manager.waitForTerminal(taskA.id, 10_000);
  const doneB = await f.manager.waitForTerminal(taskB.id, 10_000);
  assert.equal(doneA.status, 'completed', doneA.error || '');
  assert.equal(doneB.status, 'completed', doneB.error || '');

  // 每条任务都真的落在自己的会话里，正文也对得上。
  const turnContents = [...f.tokens.values()];
  assert.equal(turnContents.find((turn) => turn.conversationId === CONV_A).content.includes('任务 A'), true);
  assert.equal(turnContents.find((turn) => turn.conversationId === CONV_B).content.includes('任务 B'), true);

  // 回传各回各的对话。
  const eventsA = await f.call(`/v1/events?conversation_id=${CHAT_A}`);
  const eventsB = await f.call(`/v1/events?conversation_id=${CHAT_B}`);
  assert.deepEqual(eventsA.body.events.map((event) => event.task_id), [taskA.id]);
  assert.deepEqual(eventsB.body.events.map((event) => event.task_id), [taskB.id]);
  assert.match(eventsA.body.event.message, new RegExp(`原生会话 ${CONV_A}`, 'u'));
  assert.match(eventsB.body.event.message, new RegExp(`原生会话 ${CONV_B}`, 'u'));
});

test('unbinding one conversation releases its registration and rebinding still routes to the right session', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.bind(CHAT_A, CONV_A)).status, 200);
  assert.equal((await f.bind(CHAT_B, CONV_B)).status, 200);

  // 第一条对话解绑：它的登记与默认位一起释放，第二条不受影响。
  const removed = await f.call(`/v1/bindings/${CHAT_A}`, { method: 'DELETE' });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(f.server.broker.state.bindings[CHAT_A].status, 'removed');
  assert.equal(f.server.broker.state.bindings[CHAT_B].status, 'active');
  assert.equal(f.manager.store.getProjectSession(PROJECT_NAME, f.workspace, 'claude'), null);
  assert.equal(f.manager.store.listProjectSessions(PROJECT_NAME, f.workspace).length, 0);

  // 第二条对话照常派发到它自己的会话。
  const stillBound = f.manager.submit({
    backend: 'aionui', prompt: '解绑后 B 继续', project_key: PROJECT_NAME,
    chatgpt_conversation_id: CHAT_B, workspace: f.workspace,
  }).task;
  assert.equal(stillBound.conversation_id, CONV_B);

  // 第一条对话重新绑定到自己的会话：没有继承任何旧记录，也没有被第二条挡住。
  const rebound = await f.bind(CHAT_A, CONV_A);
  assert.equal(rebound.status, 200, JSON.stringify(rebound.body));
  assert.equal(rebound.body.binding.aionui_conversation_id, CONV_A);
  assert.equal(rebound.body.binding.status, 'active');
  assert.equal(f.server.broker.state.bindings[CHAT_B].aionui_conversation_id, CONV_B);
  assert.equal(f.server.broker.state.bindings[CHAT_B].status, 'active');

  const afterRebind = f.manager.submit({
    backend: 'aionui', prompt: '重绑后 A', project_key: PROJECT_NAME,
    chatgpt_conversation_id: CHAT_A, workspace: f.workspace,
  }).task;
  assert.equal(afterRebind.conversation_id, CONV_A);

  const done = await f.manager.waitForTerminal(afterRebind.id, 10_000);
  assert.equal(done.status, 'completed', done.error || '');
  const eventsA = await f.call(`/v1/events?conversation_id=${CHAT_A}`);
  assert.deepEqual(eventsA.body.events.map((event) => event.task_id), [afterRebind.id]);
  const eventsB = await f.call(`/v1/events?conversation_id=${CHAT_B}`);
  assert.equal(eventsB.body.events.some((event) => event.task_id === afterRebind.id), false);
});

test('two chats on one project stay isolated: bound dispatch works, chat-less dispatch refuses to guess', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.bind(CHAT_A, CONV_A)).status, 200);
  assert.equal((await f.bind(CHAT_B, CONV_B)).status, 200);

  // 同一个项目里，明确对话的派发照旧按自己的会话走，项目默认位不影响。
  const bound = f.manager.submit({
    backend: 'aionui', prompt: '对话 B 的任务', project_key: PROJECT_NAME,
    chatgpt_conversation_id: CHAT_B, workspace: f.workspace,
  }).task;
  assert.equal(bound.conversation_id, CONV_B);
  assert.equal(bound.project_conversation_reused, false);
  assert.equal((await f.manager.waitForTerminal(bound.id, 10_000)).status, 'completed');

  // 只给 project_key、不说来自哪条对话：两条绑定都指向这个项目，凭项目名无法
  // 判断任务属于哪条对话。这里必须拒绝，不能挑一条绑定或挑默认位把任务送出去
  // ——那正是过去「项目里有 Claude 绑定，别的对话的任务也进了 Claude」的形状。
  assert.throws(() => f.manager.submit({
    backend: 'aionui', prompt: '只给 project_key', project_key: PROJECT_NAME, workspace: f.workspace,
  }), /binding_ambiguous/u);

  // 拒绝之后两条绑定都还在，各自的会话没有被改写。
  assert.equal(f.server.broker.state.bindings[CHAT_A].aionui_conversation_id, CONV_A);
  assert.equal(f.server.broker.state.bindings[CHAT_B].aionui_conversation_id, CONV_B);
  assert.equal(f.server.broker.state.bindings[CHAT_A].status, 'active');
  assert.equal(f.server.broker.state.bindings[CHAT_B].status, 'active');
});

test('the same native session still refuses a second chat that has real work in it', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.bind(CHAT_A, CONV_A)).status, 200);

  // 让 CONV_A 真跑一条任务，再让第二条对话来抢同一个会话。
  const task = f.manager.submit({
    backend: 'aionui', prompt: 'A 的既有工作', project_key: PROJECT_NAME,
    chatgpt_conversation_id: CHAT_A, workspace: f.workspace,
  }).task;
  await f.manager.waitForTerminal(task.id, 10_000);

  const stolen = await f.bind(CHAT_B, CONV_A);
  assert.equal(stolen.status, 409, JSON.stringify(stolen.body));
  assert.equal(stolen.body.error, 'aionui_conversation_already_bound');
  assert.equal(f.server.broker.state.bindings[CHAT_A].status, 'active');
  assert.equal(f.server.broker.state.bindings[CHAT_B], undefined);
});
