import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ExtensionController } from '../extensions/chatgpt-aion-return/background/controller.js';
import { UI_MESSAGE } from '../extensions/chatgpt-aion-return/shared/protocol.js';
import { createBrowserReturnPairingCode, createBrowserReturnServer } from '../src/browser-return.mjs';
import { TaskManager } from '../src/tasks.mjs';

/**
 * 首轮派发的完整链路：真实 Bridge broker（真 HTTP）+ 真实 TaskManager.submit()
 * + 真实扩展后台控制器。
 *
 * 这条用例盯的是用户提出的成功标准：**在插件里绑定之后，ChatGPT 只提出工作
 * 目标就能准确派发首轮任务**，不需要模型填任何技术 ID。所以这里一律不给
 * chatgpt_conversation_id / conversation_id / project_key / agent / workspace，
 * 也不替模型「补」一个 —— 给了就证明不了这条路径。
 *
 * 唯一被打桩的是执行调度：本用例只验证任务被派到哪个 Agent、哪个原生会话、
 * 哪个工作目录，不真的往 AionUi 发送。
 */

const EXTENSION_ID = 'b'.repeat(32);
const ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const CLAUDE_CHAT = '6afd065a-4c34-83ee-babe-ee8338e27e75';
const CODEX_CHAT = '6afe56c3-2e64-83ee-92cb-929ba2f88762';
const CLAUDE_CONV = '160edef8';
const CODEX_CONV = 'a219fb6b';

function makeManager(t, workspace) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'first-round-dispatch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root, workspace],
    execution: {
      backend: 'aionui', timeoutSeconds: 10, maxTimeoutSeconds: 60, maxConcurrentPerWorkspace: 1,
    },
    aionui: { pollIntervalMs: 500 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  const manager = new TaskManager(cfg, {});
  manager._schedule = () => {};
  return { manager, cfg };
}

function submitOnly(manager, options) {
  const { task } = manager.submit(options);
  const queue = manager.queues.get(task.workspace);
  const index = queue.indexOf(task.id);
  if (index >= 0) queue.splice(index, 1);
  return task;
}

const SIDEBAR = (workspace) => async () => ({
  available: true,
  projects: [{ project_id: 'project_01a1ce7a-1076-73e2-b546-603f89eff13e', project_name: 'bridge', workspace }],
  conversations: [
    { id: CLAUDE_CONV, name: 'Claude 会话', project_id: 'project_01a1ce7a-1076-73e2-b546-603f89eff13e', project_name: 'bridge', backend: 'claude', workspace },
    { id: CODEX_CONV, name: 'Codex 会话', project_id: 'project_01a1ce7a-1076-73e2-b546-603f89eff13e', project_name: 'bridge', backend: 'codex', workspace },
  ],
  teams: [],
});

async function startBridge(t, manager, cfg, workspace) {
  const server = createBrowserReturnServer({
    cfg, manager, extensionOrigin: ORIGIN, port: 0,
    sidebarDirectory: SIDEBAR(workspace),
    identityDirectory: async () => ({ available: false, conversations: [] }),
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
  return { server, broker: server.broker, baseUrl: `http://127.0.0.1:${server.server.address().port}` };
}

function fakeChrome(token) {
  const store = { bridgeDeviceToken: token };
  return {
    storage: {
      local: {
        async get(key) {
          if (key === null) return structuredClone(store);
          if (Array.isArray(key)) return Object.fromEntries(key.filter((k) => k in store).map((k) => [k, structuredClone(store[k])]));
          return { [key]: structuredClone(store[key]) };
        },
        async set(value) { Object.assign(store, structuredClone(value)); },
        async setAccessLevel() {},
      },
    },
    alarms: { async create() {}, onAlarm: { addListener() {} } },
    tabs: { async get() { return { id: 7, url: `https://chatgpt.com/c/${CLAUDE_CHAT}` }; }, async query() { return []; } },
    scripting: { async executeScript() { return []; } },
    runtime: { id: EXTENSION_ID, getURL: (name) => `chrome-extension://${EXTENSION_ID}/${name}` },
    _store: store,
  };
}

test('after binding, a first round dispatched with no ids lands on the bound Agent and session', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'first-round-ws-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const { manager, cfg } = makeManager(t, workspace);
  const { server, broker, baseUrl } = await startBridge(t, manager, cfg, workspace);
  manager.browserReturn = broker;
  manager.browserReturn.warm?.();

  // 用户在扩展里绑定：这条 ChatGPT 对话 → Claude 原生会话。
  const { code } = createBrowserReturnPairingCode(cfg);
  const paired = await fetch(`${baseUrl}/v1/pair`, {
    method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const { device_token: token } = await paired.json();
  const bound = await fetch(`${baseUrl}/v1/bindings`, {
    method: 'POST',
    headers: { origin: ORIGIN, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ chatgpt_conversation_id: CLAUDE_CHAT, aionui_conversation_id: CLAUDE_CONV }),
  });
  assert.equal(bound.status, 200, await bound.clone().text());
  assert.equal((await bound.json()).binding.identity.backend_type, 'claude');

  // 用户在 ChatGPT 里发出工作目标。扩展内容脚本看到用户气泡，上报。
  const controller = new ExtensionController(fakeChrome(token), { bridgeUrl: baseUrl });
  const reported = await controller.handleMessage({
    type: UI_MESSAGE.USER_TURN,
    conversationId: CLAUDE_CHAT,
    messageId: 'msg-goal-0001abcd',
    reason: 'user_message_added',
  }, { tab: { id: 7, url: `https://chatgpt.com/c/${CLAUDE_CHAT}` } });
  assert.equal(reported.ok, true);
  assert.equal(reported.bound, true);

  // 模型按新 schema 只传 prompt。没有 chat id、没有会话、没有 Agent、没有目录。
  const task = submitOnly(manager, { backend: 'aionui', prompt: '整理这一轮的目标并开始' });
  assert.equal(task.agent, 'claude', '不能落到 Codex');
  assert.equal(task.conversation_id, CLAUDE_CONV);
  assert.equal(task.chatgpt_conversation_id, CLAUDE_CHAT);
  assert.equal(task.chatgpt_conversation_source, 'user_turn_window');
  assert.equal(task.chatgpt_conversation_confidence, 'user_message_observed');
  assert.equal(task.project_key, 'bridge');
  assert.equal(task.workspace, workspace);

  // 窗口被这一次派发用掉：同一句话不会再解释第二次调用。
  assert.equal(broker.state.user_turns[CLAUDE_CHAT].consumed_by_task_id, task.id);

  // 第二轮：只传 parent_task_id，身份全部继承。
  const next = submitOnly(manager, {
    backend: 'aionui', prompt: '接着上一轮继续', parent_id: task.id,
  });
  assert.equal(next.chatgpt_conversation_id, CLAUDE_CHAT);
  assert.equal(next.chatgpt_conversation_source, 'parent_task');
  assert.equal(next.agent, 'claude');
  assert.equal(next.conversation_id, CLAUDE_CONV);
  assert.equal(next.project_key, 'bridge');

  void server;
});

test('two bound conversations cannot cross: the user turn decides, not the visible tab', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'first-round-ws2-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const { manager, cfg } = makeManager(t, workspace);
  const { broker, baseUrl } = await startBridge(t, manager, cfg, workspace);
  manager.browserReturn = broker;
  manager.browserReturn.warm?.();

  const { code } = createBrowserReturnPairingCode(cfg);
  const { device_token: token } = await (await fetch(`${baseUrl}/v1/pair`, {
    method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  })).json();
  const auth = { origin: ORIGIN, authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  for (const [chat, conv] of [[CLAUDE_CHAT, CLAUDE_CONV], [CODEX_CHAT, CODEX_CONV]]) {
    const response = await fetch(`${baseUrl}/v1/bindings`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ chatgpt_conversation_id: chat, aionui_conversation_id: conv }),
    });
    assert.equal(response.status, 200, await response.clone().text());
  }

  const controller = new ExtensionController(fakeChrome(token), { bridgeUrl: baseUrl });
  const tabOf = (chat) => ({ tab: { id: 7, url: `https://chatgpt.com/c/${chat}` } });

  // 用户在 Claude 那条对话里发了目标；同时 Codex 那条标签是可见的（切过去读东西）。
  await controller.handleMessage({
    type: UI_MESSAGE.USER_TURN, conversationId: CLAUDE_CHAT, messageId: 'msg-goal-claude1',
  }, tabOf(CLAUDE_CHAT));
  await controller.handleMessage({ type: UI_MESSAGE.PRESENCE, visible: true }, tabOf(CODEX_CHAT));

  const task = submitOnly(manager, { backend: 'aionui', prompt: '只跑在 Claude 这条' });
  assert.equal(task.chatgpt_conversation_id, CLAUDE_CHAT, '可见标签不能抢走用户输入对话的身份');
  assert.equal(task.agent, 'claude');
  assert.equal(task.conversation_id, CLAUDE_CONV);
});

test('unbinding before the round is dispatched refuses it instead of falling back', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'first-round-ws3-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const { manager, cfg } = makeManager(t, workspace);
  const { broker, baseUrl } = await startBridge(t, manager, cfg, workspace);
  manager.browserReturn = broker;
  manager.browserReturn.warm?.();

  const { code } = createBrowserReturnPairingCode(cfg);
  const { device_token: token } = await (await fetch(`${baseUrl}/v1/pair`, {
    method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  })).json();
  const auth = { origin: ORIGIN, authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  await fetch(`${baseUrl}/v1/bindings`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ chatgpt_conversation_id: CLAUDE_CHAT, aionui_conversation_id: CLAUDE_CONV }),
  });

  const controller = new ExtensionController(fakeChrome(token), { bridgeUrl: baseUrl });
  const tab = { tab: { id: 7, url: `https://chatgpt.com/c/${CLAUDE_CHAT}` } };
  await controller.handleMessage({ type: UI_MESSAGE.USER_TURN, conversationId: CLAUDE_CHAT }, tab);
  const unbound = await controller.handleMessage({ type: UI_MESSAGE.UNBIND }, tab);
  assert.equal(unbound.confirmed, true);
  // 解绑之后窗口还在（用户输入确实发生过），但绑定没了：不能派，更不能新建 Codex。
  assert.ok(broker.state.bindings[CLAUDE_CHAT]);
  assert.equal(broker.state.bindings[CLAUDE_CHAT].status, 'removed');

  assert.throws(
    () => manager.submit({ backend: 'aionui', prompt: '解绑后的一轮' }),
    // 用户输入窗口还在，但它指向的对话已经没有绑定：如实拒绝，不新建 Codex，
    // 也不把任务塞进台账里别的 active 绑定。
    (error) => error.code === 'bad_request'
      && /尚未绑定 AionUi 会话/u.test(error.message)
      && /不会改派给其他绑定/u.test(error.message),
  );
  assert.equal(manager.store.all().length, 0);
});
