import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ExtensionController } from '../extensions/chatgpt-aion-return/background/controller.js';
import { UI_MESSAGE } from '../extensions/chatgpt-aion-return/shared/protocol.js';
import { createBrowserReturnServer } from '../src/browser-return.mjs';

/**
 * 扩展后台的 L2 测试：真 Bridge broker + 假 Chrome。
 *
 * 不用假 HTTP 服务：绑定、事件、回执的判定全在 Bridge 里，靠打桩复述一遍只
 * 能证明桩和实现一致。这里起真的 broker，扩展发真的 HTTP 请求，只把浏览器
 * API 换成内存实现。
 */

const EXTENSION_ID = 'a'.repeat(32);
const ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const CHAT_A = 'chatgpt_conversation_A1234567';
const CHAT_B = 'chatgpt_conversation_B1234567';
const CONV_A = 'aionui_conv_A1234';
const CONV_B = 'aionui_conv_B1234';
const PROJECT_ID = 'project_01a1ce7a-1076-73e2-b546-603f89eff13e';
const TASK_A = 'task_A123456789';

class FakeTaskManager extends EventEmitter {
  constructor(tasks = []) {
    super();
    const map = new Map(tasks.map((task) => [task.id, task]));
    this.store = {
      get: (id) => map.get(id) || null,
      all: () => [...map.values()],
      tasks: map,
      bindExplicitProjectSession: () => ({ ok: true, created: true }),
    };
  }

  put(task, emit = true) {
    this.store.tasks.set(task.id, task);
    if (emit) this.emit('task', { task_id: task.id, status: task.status });
  }
}

function nativeTask({ id = TASK_A, projectKey, conversationId, status = 'running' } = {}) {
  return {
    id,
    backend: 'aionui',
    project_key: projectKey,
    conversation_id: conversationId,
    accepted_native_conversation_id: conversationId,
    accepted_native_turn_id: `turn_${id}`,
    accepted_native_msg_id: `msg_${id}`,
    status,
    aionui_user_action_required: false,
    aionui_status: {
      state: 'running', turn_id: `turn_${id}`, msg_id: `msg_${id}`,
      turn_confirmed: false, assistant_status: null, awaiting_approval: false,
    },
  };
}

function complete(task) {
  task.status = 'completed';
  task.aionui_status = {
    ...task.aionui_status, state: 'idle', turn_confirmed: true,
    assistant_status: 'finish', awaiting_approval: false,
  };
  return task;
}

async function startBridge(t, { tasks = [], sidebar, now, multica = null, multicaTargetDefaults } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'extension-controller-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const cfg = {
    dataDir,
    allowedWorkspaceRoots: [fs.realpathSync(os.tmpdir())],
    // mika 绑定不带 workspace 时任务落到这里。测试里用一个真实存在的目录：
    // Bridge 的校验只看它是否在白名单内，不看它是不是「默认 workspace」。
    defaultWorkspace: fs.realpathSync(os.tmpdir()),
    ...(multicaTargetDefaults ? { multica: { targetDefaults: multicaTargetDefaults } } : {}),
  };
  const manager = new FakeTaskManager(tasks);
  if (multica) manager.multica = multica;
  const server = createBrowserReturnServer({
    cfg, manager, extensionOrigin: ORIGIN, port: 0,
    sidebarDirectory: sidebar || unavailableSidebar,
    identityDirectory: async () => ({ available: false, conversations: [] }),
    ...(now ? { now } : {}),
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
  return { cfg, manager, baseUrl: `http://127.0.0.1:${server.server.address().port}`, broker: server.broker };
}

const unavailableSidebar = async () => ({ available: false, projects: [], conversations: [], teams: [], reason: 'not_paired' });

function sidebarWith(conversations, { projects } = {}) {
  const workdir = fs.realpathSync(os.tmpdir());
  return async () => ({
    available: true,
    projects: projects || [{ project_id: PROJECT_ID, project_name: 'demo-research', workspace: workdir }],
    conversations: conversations.map((item) => ({
      project_id: PROJECT_ID, project_name: 'demo-research', workspace: workdir,
      assistant_name: null, modified_at: Date.now(), ...item,
    })),
    teams: [],
  });
}

function liveSidebar() {
  return sidebarWith([{ id: CONV_A, name: '可派发的会话', backend: 'claude' }]);
}

/**
 * 等到所有（含绑定/补丁内部触发的）后台轮询落定，再跑一轮并等它完成。
 *
 * `_bind`/`_patchBinding` 会 `void this.pollAll()`——那轮轮询与测试的时序是
 * 竞态的。直接 `await controller.pollAll()` 可能搭上这趟「早车」（它在事件
 * 创建前就已经查过台账，single-flight 下返回的是同一个 promise），事件就
 * 没人投了。这里先排干在跑的轮询，再显式跑一轮，时序才是确定的。
 */
async function settledPoll(controller) {
  for (let i = 0; i < 20 && controller.pollPromise; i += 1) {
    await controller.pollPromise.catch(() => {});
  }
  await controller.pollAll();
  for (let i = 0; i < 20 && controller.pollPromise; i += 1) {
    await controller.pollPromise.catch(() => {});
  }
}

function createFakeChrome({ storage = {}, tabs = {} } = {}) {
  const store = { ...storage };
  const sent = [];
  const created = [];
  const updated = [];
  const badges = [];
  const chromeApi = {
    storage: {
      local: {
        async get(key) {
          if (key === null) return structuredClone(store);
          if (Array.isArray(key)) {
            return Object.fromEntries(key.filter((item) => item in store).map((item) => [item, structuredClone(store[item])]));
          }
          return { [key]: structuredClone(store[key]) };
        },
        async set(value) { Object.assign(store, structuredClone(value)); },
        async setAccessLevel() {},
      },
    },
    alarms: { async create() {}, onAlarm: { addListener() {} } },
    tabs: {
      async get(id) {
        const tab = (chromeApi._tabsOverride || tabs)[id];
        if (!tab) throw new Error('tab_not_found');
        return { id: tab.id, url: tab.url };
      },
      async query() { return Object.values(chromeApi._tabsOverride || tabs).map((tab) => ({ id: tab.id, url: tab.url })); },
      async sendMessage(id, message) {
        const tab = (chromeApi._tabsOverride || tabs)[id];
        if (!tab) throw new Error('no_tab');
        if (message?.type === 'BRIDGE_PING') return { ok: true };
        sent.push({ id, message });
        return typeof tab.respond === 'function' ? tab.respond(message) : undefined;
      },
      async create(options) { created.push(options); return { id: 99, ...options }; },
      async update(id, options) { updated.push({ id, options }); return { id }; },
    },
    scripting: { async executeScript() { return []; } },
    action: {
      async setBadgeText(details) { badges.push(typeof details?.text === 'string' ? details.text : null); },
    },
    runtime: { id: EXTENSION_ID, getURL: (name) => `chrome-extension://${EXTENSION_ID}/${name}` },
    _store: store,
    _tabsOverride: null,
    _sent: sent,
    _created: created,
    _updated: updated,
    _badges: badges,
  };
  return chromeApi;
}

async function pairedToken(bridge) {
  const { createBrowserReturnPairingCode } = await import('../src/browser-return.mjs');
  const { code } = createBrowserReturnPairingCode(bridge.cfg);
  const response = await fetch(`${bridge.baseUrl}/v1/pair`, {
    method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).device_token;
}

const TAB_A = { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` };
const TAB_B = { id: 8, url: `https://chatgpt.com/c/${CHAT_B}` };

test('state distinguishes a running Bridge from an unpaired extension', async (t) => {
  const bridge = await startBridge(t);
  const chrome = createFakeChrome();
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  const state = await controller.handleMessage({ type: UI_MESSAGE.STATE }, { tab: TAB_A });
  assert.equal(state.bridge, 'connected');
  assert.equal(state.paired, false);
  assert.equal(state.binding, null);
  assert.equal(state.conversationId, CHAT_A);
});

test('a token the Bridge no longer knows is dropped instead of being retried forever', async (t) => {
  const bridge = await startBridge(t);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: 'stale-token-value-that-is-long-enough' } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  const state = await controller.handleMessage({ type: UI_MESSAGE.STATE }, { tab: TAB_A });
  assert.equal(state.bridge, 'connected');
  assert.equal(state.paired, false);
  assert.equal(chrome._store.bridgeDeviceToken, null);
});

test('conversation listing is the AionUi sidebar and nothing else', async (t) => {
  const bridge = await startBridge(t, { sidebar: sidebarWith([
    { id: CONV_A, name: '会话 A', backend: 'claude' },
    { id: 'aionrs01', name: 'aionrs 会话', backend: 'aionrs' },
  ]) });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  const listing = await controller.handleMessage(
    { type: UI_MESSAGE.CONVERSATIONS }, { tab: TAB_A },
  );
  assert.equal(listing.available, true);
  assert.deepEqual(listing.conversations.map((item) => item.id).sort(), [CONV_A, 'aionrs01'].sort());
  const [conversation] = listing.conversations.filter((item) => item.id === CONV_A);
  assert.equal(conversation.name, '会话 A');
  assert.equal(conversation.agent, 'claude');
  assert.equal(conversation.projectName, 'demo-research');
  assert.equal(conversation.dispatchable, true);
  // 看得见但派不进去的会话照样列出，带原因，不静默消失。
  assert.equal(listing.conversations.find((item) => item.id === 'aionrs01').dispatchable, false);
  assert.equal(listing.conversations.find((item) => item.id === 'aionrs01').reason, 'agent_not_supported');
});

test('an unreadable sidebar reports the failure and never falls back to history', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task] });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  const listing = await controller.handleMessage({ type: UI_MESSAGE.CONVERSATIONS }, { tab: TAB_A });
  assert.equal(listing.available, false);
  assert.equal(listing.reason, 'not_paired');
  // 任务历史里有一条会话，但它不在界面里——绝不能出现在列表里。
  assert.deepEqual(listing.conversations, []);
});

test('binding sends only the two identifiers; Bridge derives project and agent', async (t) => {
  const bridge = await startBridge(t, { sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  const result = await controller.handleMessage(
    { type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A },
  );
  assert.equal(result.ok, true);
  assert.equal(result.confirmed, true);
  assert.equal(result.binding.aionuiConversationId, CONV_A);
  assert.equal(result.binding.agent, 'claude');
  assert.equal(result.binding.projectName, 'demo-research');
  assert.equal(result.binding.status, 'active');
  assert.equal(result.binding.autoSubmit, true, '新绑定默认自动发送');
  const stored = bridge.broker.state.bindings[CHAT_A];
  assert.equal(stored.aionui_conversation_id, CONV_A);
  assert.equal(stored.project_key, 'demo-research');
  // 本地缓存只是镜像，权威那份在 Bridge 上。
  assert.equal(chrome._store.bindings[CHAT_A].aionuiConversationId, CONV_A);
});

test('binding a conversation that is not in the sidebar is refused, not guessed', async (t) => {
  const bridge = await startBridge(t, { sidebar: sidebarWith([{ id: CONV_A, name: '会话 A', backend: 'claude' }]) });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await assert.rejects(
    controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: 'deadbeef' }, { tab: TAB_A }),
    /aionui_conversation_not_found/u,
  );
  assert.equal(bridge.broker.state.bindings[CHAT_A], undefined);
});

test('unbinding clears both sides, stays gone across presence, and is idempotent', async (t) => {
  const bridge = await startBridge(t, { sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  assert.ok(bridge.broker.state.bindings[CHAT_A]);

  const removed = await controller.handleMessage({ type: UI_MESSAGE.UNBIND }, { tab: TAB_A });
  assert.equal(removed.ok, true);
  assert.equal(removed.confirmed, true);
  assert.equal(chrome._store.bindings[CHAT_A], undefined);
  assert.equal(bridge.broker.state.bindings[CHAT_A].status, 'removed');

  // 心跳之后也不能复活。
  await controller.handleMessage({ type: UI_MESSAGE.PRESENCE, visible: true }, { tab: TAB_A });
  assert.equal(chrome._store.bindings[CHAT_A], undefined);

  // 再解一次：Bridge 已没有活着的绑定，仍然算成功。
  const again = await controller.handleMessage({ type: UI_MESSAGE.UNBIND }, { tab: TAB_A });
  assert.equal(again.ok, true);
});

test('patching the binding writes through to Bridge and mirrors back', async (t) => {
  const bridge = await startBridge(t, { sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });

  const paused = await controller.handleMessage(
    { type: UI_MESSAGE.PATCH_BINDING, patch: { status: 'paused', autoSubmit: true } }, { tab: TAB_A },
  );
  assert.equal(paused.binding.status, 'paused');
  assert.equal(paused.binding.autoSubmit, true);
  assert.equal(bridge.broker.state.bindings[CHAT_A].status, 'paused');
  assert.equal(bridge.broker.state.bindings[CHAT_A].auto_submit, true);

  await assert.rejects(
    controller.handleMessage({ type: UI_MESSAGE.PATCH_BINDING, patch: { status: 'removed' } }, { tab: TAB_A }),
    /invalid_status/u,
  );
});

test('polling is single-flight so overlapping ticks cannot deliver one event twice', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task], sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const responses = [];
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => {
      if (message.type === 'BRIDGE_READY') return { available: true, streaming: false, draftPresent: false };
      if (message.type === 'BRIDGE_DELIVERY') {
        responses.push(message);
        return { status: 'filled', baseline: { userCount: 0, assistantIds: [], at: Date.now() } };
      }
      return undefined;
    } } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  // 这条用例考的是「同一轮只投一次」，不是自动发送；显式关掉自动发送，让页面
  // 只填草稿，事件的终态才能稳定停在 prepared。
  await controller.handleMessage({ type: UI_MESSAGE.PATCH_BINDING, patch: { autoSubmit: false } }, { tab: TAB_A });
  bridge.manager.put(complete(task));

  await settledPoll(controller);
  assert.equal(responses.length, 1, '同一条事件只填一次');

  const events = bridge.broker.state.events;
  const event = Object.values(events)[0];
  assert.equal(event.status, 'prepared', '自动发送关闭时只记录已填入');
  assert.equal(chrome._store.deliveryJournal[event.event_id].status, 'prepared');
});

test('with auto-send enabled the page is told to submit and the result is recorded as sent', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task], sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const deliveries = [];
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => {
      if (message.type === 'BRIDGE_READY') return { available: true, streaming: false, draftPresent: false };
      if (message.type === 'BRIDGE_DELIVERY') {
        deliveries.push(message);
        return {
          status: 'submitted',
          baseline: { userCount: 1, assistantIds: ['m-old-1234'], at: Date.now() },
        };
      }
      return undefined;
    } } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  await controller.handleMessage({ type: UI_MESSAGE.PATCH_BINDING, patch: { autoSubmit: true } }, { tab: TAB_A });
  bridge.manager.put(complete(task));

  await settledPoll(controller);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].autoSubmit, true);
  const event = Object.values(bridge.broker.state.events)[0];
  assert.equal(event.status, 'sent');
  const journal = chrome._store.deliveryJournal[event.event_id];
  assert.equal(journal.status, 'sent');
  assert.equal(journal.pendingReply.baseline.userCount, 1);
});

test('a page that is still streaming keeps the event queued instead of marking it uncertain', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task], sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => (message.type === 'BRIDGE_READY'
      ? { available: true, streaming: true, draftPresent: false } : undefined) } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  bridge.manager.put(complete(task));
  await settledPoll(controller);
  const event = Object.values(bridge.broker.state.events)[0];
  assert.equal(event.status, 'queued');
  assert.equal(chrome._store.deliveryJournal, undefined, '没投递就不该有台账');
});

test('a user draft is left untouched and the event stays queued', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task], sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => (message.type === 'BRIDGE_READY'
      ? { available: true, streaming: false, draftPresent: true, draftIsOurs: false } : undefined) } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  await settledPoll(controller);
  bridge.manager.put(complete(task));
  await settledPoll(controller);
  assert.equal(Object.values(bridge.broker.state.events)[0].status, 'queued');
  assert.equal(chrome._sent.filter((item) => item.message.type === 'BRIDGE_DELIVERY').length, 0,
    '用户的草稿上下文里一条消息都不该发过去');
});

test('an unknown send result is reported as uncertain and never retried automatically', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task], sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  let deliveries = 0;
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => {
      if (message.type === 'BRIDGE_READY') return { available: true, streaming: false, draftPresent: false };
      if (message.type === 'BRIDGE_DELIVERY') {
        deliveries += 1;
        return { status: 'unknown', reason: 'send_result_unknown' };
      }
      return undefined;
    } } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  await controller.handleMessage({ type: UI_MESSAGE.PATCH_BINDING, patch: { autoSubmit: true } }, { tab: TAB_A });
  bridge.manager.put(complete(task));
  await settledPoll(controller);
  assert.equal(Object.values(bridge.broker.state.events)[0].status, 'uncertain');
  await settledPoll(controller);
  await settledPoll(controller);
  assert.equal(deliveries, 1, '结果不明之后不再自动重发');
});

test('tab that is gone leaves the event queued instead of pretending it was delivered', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task], sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  chrome.tabs.query = async () => [];
  bridge.manager.put(complete(task));
  await settledPoll(controller);
  assert.equal(Object.values(bridge.broker.state.events)[0].status, 'queued');
});

test('reply observation records page facts only after our message really appears', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task], sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  let observed = 0;
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => {
      if (message.type === 'BRIDGE_READY') return { available: true, streaming: false, draftPresent: false };
      if (message.type === 'BRIDGE_DELIVERY') {
        return { status: 'submitted', baseline: { userCount: 1, assistantIds: ['m-old-1234'], at: Date.now() } };
      }
      if (message.type === 'BRIDGE_OBSERVE') {
        observed += 1;
        return {
          available: true, user_seen: true, reply_seen: true, reply_complete: true,
          reply_message_id: 'm-new-5678', reply_text: '已完成', reply_code_blocks: [],
        };
      }
      return undefined;
    } } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  await controller.handleMessage({ type: UI_MESSAGE.PATCH_BINDING, patch: { autoSubmit: true } }, { tab: TAB_A });
  bridge.manager.put(complete(task));
  await settledPoll(controller);
  const event = Object.values(bridge.broker.state.events)[0];
  assert.equal(observed, 0, '刚填完还没观察');

  await settledPoll(controller);
  assert.equal(observed, 1);
  assert.equal(event.reply_observation.user_seen, true);
  assert.equal(event.reply_observation.reply_complete, true);
  assert.equal(event.status, 'sent');

  // 已经完成观察的不再重复问页面。
  await settledPoll(controller);
  assert.equal(observed, 1);
});

test('kill switch stops polling and can be lifted from the settings page', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task], sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => {
      if (message.type === 'BRIDGE_READY') return { available: true, streaming: false, draftPresent: false };
      if (message.type === 'BRIDGE_DELIVERY') {
        return { status: 'filled', baseline: { userCount: 0, assistantIds: [], at: Date.now() } };
      }
      return undefined;
    } } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  // 这条用例考的是「暂停开关能真的挡住投递」，所以显式关掉自动发送：否则放开
  // 之后事件会走到 sent，而不是停在 prepared。
  await controller.handleMessage({ type: UI_MESSAGE.PATCH_BINDING, patch: { autoSubmit: false } }, { tab: TAB_A });
  await controller.handleMessage({ type: UI_MESSAGE.KILL_SWITCH, enabled: true }, { tab: TAB_A });
  bridge.manager.put(complete(task));
  await settledPoll(controller);
  assert.equal(chrome._store.killSwitch, true);
  assert.equal(Object.values(bridge.broker.state.events)[0].status, 'queued');

  await controller.handleMessage({ type: UI_MESSAGE.KILL_SWITCH, enabled: false }, { tab: TAB_A });
  await settledPoll(controller);
  assert.equal(Object.values(bridge.broker.state.events)[0].status, 'prepared');
});

test('overview lists every binding with the authority values from Bridge', async (t) => {
  const bridge = await startBridge(t, { sidebar: sidebarWith([
    { id: CONV_A, name: '会话 A', backend: 'claude' },
    { id: 'conv_b_1234', name: '会话 B', backend: 'codex' },
  ]) });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  await controller.handleMessage(
    { type: UI_MESSAGE.BIND, aionuiConversationId: 'conv_b_1234' },
    { tab: { id: 8, url: `https://chatgpt.com/c/${CHAT_B}` } },
  );
  await controller.handleMessage(
    { type: UI_MESSAGE.PATCH_BINDING, patch: { autoSubmit: true, permissionPreset: 'read' } },
    { tab: TAB_A },
  );
  const overview = await controller.handleMessage({ type: UI_MESSAGE.OVERVIEW }, {});
  assert.equal(overview.bridge, 'connected');
  assert.equal(overview.paired, true);
  assert.equal(overview.bindings.length, 2);
  const a = overview.bindings.find((item) => item.chatgptConversationId === CHAT_A);
  assert.equal(a.autoSubmit, true);
  assert.equal(a.permissionPreset, 'read');
  assert.equal(a.agent, 'claude');
  assert.equal(overview.bindings.find((item) => item.chatgptConversationId === CHAT_B).agent, 'codex');
});

test('diagnostics never expose the device token', async (t) => {
  const bridge = await startBridge(t);
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  const diagnostics = await controller.handleMessage({ type: UI_MESSAGE.DIAGNOSTICS }, {});
  assert.equal(diagnostics.bridge, 'ok');
  assert.equal(diagnostics.paired, true);
  assert.equal(JSON.stringify(diagnostics).includes(token), false);
});

test('a webpage cannot drive the background: only known message types are accepted', async (t) => {
  const bridge = await startBridge(t);
  const chrome = createFakeChrome();
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await assert.rejects(
    controller.handleMessage({ type: 'GET_STATE' }, { tab: TAB_A }),
    /unknown_message/u,
  );
});

test('connect stores a verifier locally and completes only after the local approval', async (t) => {
  const bridge = await startBridge(t);
  const chrome = createFakeChrome({ tabs: { 7: TAB_A } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });

  const started = await controller.handleMessage({ type: UI_MESSAGE.CONNECT }, { tab: TAB_A });
  assert.equal(started.pending, true);
  assert.equal(chrome._created.length, 1);
  const approvalUrl = chrome._created[0].url;
  assert.match(approvalUrl, /^http:\/\/127\.0\.0\.1:\d+\/authorize#/u);
  const requestId = approvalUrl.split('#')[1];

  // 没有本机确认页的批准，扩展拿不到 token。
  await assert.rejects(
    controller.handleMessage({ type: UI_MESSAGE.CONNECT_COMPLETE, requestId }, {}),
    /authorization_rejected/u,
  );
  assert.equal(chrome._store.bridgeDeviceToken, undefined);

  const challenge = await fetch(`${bridge.baseUrl}/authorize/challenge`, {
    method: 'POST',
    headers: { origin: bridge.baseUrl, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify({ request_id: requestId }),
  }).then((response) => response.json());
  const approved = await fetch(`${bridge.baseUrl}/authorize/approve`, {
    method: 'POST',
    headers: { origin: bridge.baseUrl, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify({ request_id: requestId, csrf_token: challenge.csrf_token }),
  });
  assert.equal(approved.status, 200);

  const completed = await controller.handleMessage({ type: UI_MESSAGE.CONNECT_COMPLETE, requestId }, {});
  assert.equal(completed.paired, true);
  assert.equal(typeof chrome._store.bridgeDeviceToken, 'string');
  assert.ok(chrome._store.bridgeDeviceToken.length >= 32);
  // 授权成功后把用户送回原来那条对话。
  assert.deepEqual(chrome._updated, [{ id: 7, options: { active: true } }]);
});

test('a connect callback with an expired or unknown request id is refused', async (t) => {
  const bridge = await startBridge(t);
  const chrome = createFakeChrome();
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await assert.rejects(
    controller.handleMessage({ type: UI_MESSAGE.CONNECT_COMPLETE, requestId: crypto.randomBytes(24).toString('base64url') }, {}),
    /authorization_request_not_found/u,
  );
});

test('a POST that times out after Bridge already bound is confirmed by reading back, not reported as failure', async (t) => {
  // 真实发生过：Codex 的 full 档要等下一轮，落权限状态的耗时超过扩展 10 秒
  // 超时，Bridge 上绑定已经生效，扩展却报 bridge_request_timeout，用户又点
  // 一次。超时只是「不知道结果」，必须回读权威状态再决定成败。
  const bridge = await startBridge(t, { sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const { BridgeError } = await import('../extensions/chatgpt-aion-return/shared/bridge-client.js');
  const realFetch = globalThis.fetch;
  const fetchImpl = async (url, options) => {
    const response = await realFetch(url, options);
    if (String(url).endsWith('/v1/bindings') && options?.method === 'POST') {
      await response.arrayBuffer();
      throw new BridgeError('bridge_request_timeout', { timeout: true, stage: '/v1/bindings' });
    }
    return response;
  };
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl, fetchImpl });
  const result = await controller.handleMessage(
    { type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A },
  );
  assert.equal(result.ok, true);
  assert.equal(result.confirmed, true, '回读确认之后才算成功');
  assert.equal(result.binding.aionuiConversationId, CONV_A);
  assert.equal(bridge.broker.state.bindings[CHAT_A].aionui_conversation_id, CONV_A);
  assert.equal(chrome._store.bindings[CHAT_A].aionuiConversationId, CONV_A);
});

test('a POST that times out with nothing bound still reports the timeout', async (t) => {
  // 回读不到绑定：这次请求确实没生效，如实报失败，不能凭空宣告成功。
  const bridge = await startBridge(t, { sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const { BridgeError } = await import('../extensions/chatgpt-aion-return/shared/bridge-client.js');
  const fetchImpl = async (url, options) => {
    if (String(url).endsWith('/v1/bindings') && options?.method === 'POST') {
      throw new BridgeError('bridge_request_timeout', { timeout: true, stage: '/v1/bindings' });
    }
    return globalThis.fetch(url, options);
  };
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl, fetchImpl });
  await assert.rejects(
    controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A }),
    (error) => error?.code === 'bridge_request_timeout',
  );
  assert.equal(chrome._store.bindings?.[CHAT_A], undefined);
});

// 现场四条真实会话里，只有第一条属于侧边栏里有名字的项目分组；另外两条分别
// 落在普通聊天分组和 AionUi 的临时目录里。列表必须照实给出每一条的状态与
// 原因，扩展只负责原样转发——尤其不能因为「没有项目分组」就判成不可绑。
test('the extension forwards each conversation verdict and its workspace unchanged', async (t) => {
  const workdir = fs.realpathSync(os.tmpdir());
  const bridge = await startBridge(t, {
    sidebar: sidebarWith([
      { id: CONV_A, name: '有项目的会话', backend: 'claude' },
      { id: 'convtemp01', name: '临时目录会话', backend: 'claude', project_id: 'project_temp_0001', project_name: null, workspace: '/Users/example/Documents/HAW' },
      { id: 'convrs01', name: '助手会话', backend: 'aionrs' },
    ]),
  });
  bridge.cfg.allowedWorkspaceRoots = [workdir];
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  const listing = await controller.handleMessage({ type: UI_MESSAGE.CONVERSATIONS }, { tab: TAB_A });

  const byId = new Map(listing.conversations.map((item) => [item.id, item]));
  assert.equal(byId.get(CONV_A).dispatchable, true);
  assert.equal(byId.get(CONV_A).reason, null);

  const temp = byId.get('convtemp01');
  assert.equal(temp.dispatchable, false);
  assert.equal(temp.reason, 'workspace_not_allowed');
  assert.equal(temp.workspace, '/Users/example/Documents/HAW', '要授权的目录必须原样传到弹窗');
  assert.equal(temp.projectName, null, '没有项目分组时不编造项目名');

  const aionrs = byId.get('convrs01');
  assert.equal(aionrs.dispatchable, false);
  assert.equal(aionrs.reason, 'agent_not_supported');
  assert.equal(aionrs.agent, null, '不认识的 Agent 不冒充 Claude 或 Codex');
});

// ---- 用户输入上报 -----------------------------------------------------------

test('the content script user-turn report reaches the Bridge as a one-shot window', async (t) => {
  const bridge = await startBridge(t, { sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });

  const reported = await controller.handleMessage({
    type: UI_MESSAGE.USER_TURN,
    conversationId: CHAT_A,
    messageId: 'msg-user-0001abcd',
    reason: 'user_message_added',
  }, { tab: TAB_A });
  assert.equal(reported.ok, true);
  assert.equal(reported.bound, true);
  const entry = bridge.broker.state.user_turns[CHAT_A];
  assert.equal(entry.message_id, 'msg-user-0001abcd');
  assert.equal(entry.reason, 'user_message_added');
  // 只是记账，不改绑定。
  assert.equal(bridge.broker.state.bindings[CHAT_A].status, 'active');
});

test('a user-turn report from a different tab than the message claims is refused', async (t) => {
  const bridge = await startBridge(t);
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });

  const wrong = await controller.handleMessage({
    type: UI_MESSAGE.USER_TURN, conversationId: CHAT_B,
  }, { tab: TAB_A });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.error, 'user_turn_tab_mismatch');
  assert.deepEqual(bridge.broker.state.user_turns, {});
});

test('a user-turn report is dropped when the extension is paused or unpaired', async (t) => {
  const bridge = await startBridge(t);
  const chrome = createFakeChrome({ storage: { killSwitch: true, bridgeDeviceToken: 'x'.repeat(43) } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  const paused = await controller.handleMessage({
    type: UI_MESSAGE.USER_TURN, conversationId: CHAT_A,
  }, { tab: TAB_A });
  assert.equal(paused.ok, true);
  assert.equal(paused.skipped, true);
  assert.deepEqual(bridge.broker.state.user_turns, {});

  const unpaired = new ExtensionController(createFakeChrome(), { bridgeUrl: bridge.baseUrl });
  const dropped = await unpaired.handleMessage({
    type: UI_MESSAGE.USER_TURN, conversationId: CHAT_A,
  }, { tab: TAB_A });
  assert.equal(dropped.skipped, true);
});

test('a failing user-turn report never throws into the content script', async (t) => {
  // 上报失败只影响这一轮的首派身份推断，不能把页面那侧的消息通道打断。
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: 'y'.repeat(43) } });
  const controller = new ExtensionController(chrome, { bridgeUrl: 'http://127.0.0.1:1', timeoutMs: 500 });
  const result = await controller.handleMessage({
    type: UI_MESSAGE.USER_TURN, conversationId: CHAT_A,
  }, { tab: TAB_A });
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, 'string');
});

// ---- 全局绑定管理 ----
//
// 弹窗在任何页面上打开都要能管理绑定：读列表、开对话、解除别人的绑定。全部
// 事实来自 Bridge，本地缓存只在对齐时被删，不被拿来拼列表。

test('the binding list comes from Bridge and reconciles stale local cache entries', async (t) => {
  const bridge = await startBridge(t, { sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: {
      bridgeDeviceToken: token,
      // 一条 Bridge 上已经不存在的残留缓存。列表不能显示它，读到权威列表时删掉。
      bindings: {
        [CHAT_B]: { chatgptConversationId: CHAT_B, aionuiConversationId: 'ghost_conv', status: 'active' },
      },
    },
    tabs: { 7: { ...TAB_A, title: '研究进度' } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });

  const listing = await controller.handleMessage({ type: UI_MESSAGE.BINDINGS }, {});
  assert.equal(listing.available, true);
  assert.deepEqual(listing.bindings.map((item) => item.chatgptConversationId), [CHAT_A]);
  assert.equal(listing.bindings[0].conversationName, '可派发的会话');
  assert.equal(listing.bindings[0].agent, 'claude');
  assert.equal(chrome._store.bindings[CHAT_B], undefined, 'Bridge 上没有的缓存必须删掉');

  // 打开标签页的标题由后台直接报给 Bridge，不经过任何模型。
  await controller.handleMessage({ type: UI_MESSAGE.PAGE_TITLE, title: '研究进度' }, { tab: TAB_A });
  const described = await bridge.broker._bindingManagement();
  assert.equal(described.bindings[0].chatgpt_conversation_title, '研究进度');
});

test('a binding can be removed from the popup without visiting that conversation', async (t) => {
  const bridge = await startBridge(t, { sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  // 当前标签停在另一条对话上，要解的是 CHAT_B 那条。
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await bridge.broker._serializeBindingMutation(async () => {
    bridge.broker.state.bindings[CHAT_B] = {
      chatgpt_conversation_id: CHAT_B,
      binding_id: `binding_${CHAT_B}_${CONV_A}`,
      binding_revision: 1,
      project_key: 'demo-research',
      aionui_conversation_id: CONV_A,
      status: 'active',
      auto_submit: true,
      permission_preset: 'read',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    bridge.broker._persist();
  });

  const removed = await controller.handleMessage({ type: UI_MESSAGE.UNBIND_ANY, chatId: CHAT_B }, { tab: TAB_A });
  assert.equal(removed.ok, true);
  assert.equal(removed.confirmed, true);
  assert.equal(bridge.broker.state.bindings[CHAT_B].status, 'removed');

  // 当前对话没有绑定，这条操作不会凭空造一个出来。
  const state = await controller.handleMessage({ type: UI_MESSAGE.STATE }, { tab: TAB_A });
  assert.equal(state.binding, null);

  // 再解一次仍算成功；不存在的绑定不报错。
  const again = await controller.handleMessage({ type: UI_MESSAGE.UNBIND_ANY, chatId: CHAT_B }, { tab: TAB_A });
  assert.equal(again.ok, true);
});

test('opening a bound conversation reuses its tab instead of creating a second one', async (t) => {
  const bridge = await startBridge(t, { sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: TAB_A, 8: { id: 8, url: `https://chatgpt.com/c/${CHAT_B}` } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });

  const existing = await controller.handleMessage({ type: UI_MESSAGE.OPEN_CONVERSATION, chatId: CHAT_B }, {});
  assert.equal(existing.opened, false);
  assert.equal(existing.tabId, 8);
  assert.deepEqual(chrome._updated.at(-1), { id: 8, options: { active: true } });
  assert.equal(chrome._created.length, 0, '已经开着的对话不再开第二份');

  const missing = await controller.handleMessage({ type: UI_MESSAGE.OPEN_CONVERSATION, chatId: CHAT_A }, {});
  // TAB_A 也在 tabs 里；这里验证「没开」的分支用另一个 ID 更直接。
  assert.equal(missing.tabId, 7);
  assert.equal(chrome._created.length, 0);

  const created = await controller.handleMessage(
    { type: UI_MESSAGE.OPEN_CONVERSATION, chatId: 'chatgpt_conversation_C9999999' }, {},
  );
  assert.equal(created.opened, true);
  assert.equal(chrome._created.at(-1).url, 'https://chatgpt.com/c/chatgpt_conversation_C9999999');
});

// ---- Mika 目标（mika-targets-r1）----
//
// 扩展不直连 Multica：候选列表和新建 issue 都经 Bridge 转发。这组用例钉住
// 「弹窗能不能分清两种目标」以及「新建时到底把哪些参数交给了 CLI」。

const ISSUE_MIKA = '01a231a9-5c2c-7483-839f-3bb6018a24a0';
const MIKA_WORKSPACE = 'bfeb8276-4200-4429-92fa-358ddb83b2ea';

/** 假的 Multica 客户端：记录调用，返回固定摘要。 */
function fakeMulticaClient({ configured = true, issues = null, createIssue = null } = {}) {
  const calls = [];
  return {
    calls,
    configured,
    workspaceId: MIKA_WORKSPACE,
    listIssues: async (opts = {}) => {
      calls.push(['listIssues', opts]);
      return issues || {
        issues: [
          {
            id: ISSUE_MIKA,
            identifier: 'CWH-12',
            title: '写一份竞品分析',
            status: 'backlog',
            status_category: 'backlog',
            project_id: PROJECT_ID,
            updated_at: new Date().toISOString(),
          },
        ],
        has_more: false,
        total: 1,
        limit: opts.limit,
        offset: opts.offset,
      };
    },
    listProjects: async () => [{ id: PROJECT_ID, title: 'ChatGPT Bridge' }],
    getProject: async (id) => ({ id }),
    getIssue: async (id) => ({
      id,
      identifier: 'CWH-12',
      workspace_id: MIKA_WORKSPACE,
      project_id: PROJECT_ID,
      title: '写一份竞品分析',
    }),
    createIssue: async (args) => {
      calls.push(['createIssue', args]);
      if (createIssue) return createIssue(args);
      return { id: ISSUE_MIKA, identifier: 'CWH-12', title: args.title, status: args.status };
    },
  };
}

const MIKA_DEFAULTS = {
  assigneeId: '64684ed7-426b-475b-9593-f7b7a2fcced0',
  projectId: null,
  status: 'backlog',
  priority: null,
  describe: '由 ChatGPT 对话经本机 Bridge 绑定为 Mika 执行目标。',
};

test('the Mika target list comes from Bridge with paging and the real landing directory', async (t) => {
  const multica = fakeMulticaClient();
  const bridge = await startBridge(t, { multica });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });

  const listing = await controller.handleMessage({ type: UI_MESSAGE.MIKA_TARGETS }, { tab: TAB_A });
  assert.equal(listing.available, true);
  assert.deepEqual(listing.targets.map((item) => item.identifier), ['CWH-12']);
  assert.equal(listing.targets[0].projectName, 'ChatGPT Bridge');
  assert.equal(listing.targets[0].boundElsewhere, false);
  // 弹窗必须能显示「任务会落在哪」——mika 目标没有 AionUi 会话可参照。
  assert.ok(listing.defaultWorkspace, '必须带回任务实际落地的目录');
  // 分页参数必须真的传下去，不能顺手把整个工作区拉一遍。
  assert.deepEqual(multica.calls[0][1], { limit: 20, offset: 0 });
});

test('the controller passes the chosen workspace through and returns the workspace list', async (t) => {
  const multica = fakeMulticaClient();
  const bridge = await startBridge(t, { multica });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });

  const listing = await controller.handleMessage(
    { type: UI_MESSAGE.MIKA_TARGETS, workspaceId: MIKA_WORKSPACE }, { tab: TAB_A },
  );
  // 下拉框要靠这两个字段渲染：选项来自 workspaces，当前选中来自 workspaceId。
  // 桩客户端没有 listWorkspaces，Bridge 走「单工作区」兼容路径：照旧列出配置的
  // 那一个，不声称里面一定有 Mika（没有实查就不该断言有）。
  assert.equal(listing.workspaceId, MIKA_WORKSPACE);
  assert.deepEqual(listing.workspaces, [
    { id: MIKA_WORKSPACE, name: null, slug: null, hasMika: false },
  ]);
});

test('an unconfigured Multica makes the Mika list unavailable instead of empty', async (t) => {
  const bridge = await startBridge(t, { multica: fakeMulticaClient({ configured: false }) });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  const listing = await controller.handleMessage({ type: UI_MESSAGE.MIKA_TARGETS }, { tab: TAB_A });
  assert.equal(listing.available, false);
  assert.equal(listing.reason, 'multica_not_configured');
  assert.deepEqual(listing.targets, []);
});

test('creating a Mika target sends explicit defaults, then binds with target_type mika', async (t) => {
  const multica = fakeMulticaClient();
  const bridge = await startBridge(t, { multica, multicaTargetDefaults: MIKA_DEFAULTS });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });

  const result = await controller.handleMessage({
    type: UI_MESSAGE.CREATE_MIKA_TARGET,
    title: '写一份竞品分析',
    idempotencyKey: 'mika_probe_0001',
  }, { tab: TAB_A });

  assert.equal(result.ok, true);
  assert.equal(result.bound, true);
  assert.equal(result.binding.targetType, 'mika');
  assert.equal(result.binding.agent, 'mika');
  assert.equal(result.binding.issueIdentifier, 'CWH-12');

  const [, args] = multica.calls.find(([name]) => name === 'createIssue');
  // 每一项都是显式值：assignee 与 status 不许留给 CLI 默认。
  assert.equal(args.assigneeId, '64684ed7-426b-475b-9593-f7b7a2fcced0');
  assert.equal(args.status, 'backlog');
  assert.equal(args.title, '写一份竞品分析');
  assert.equal(args.description, MIKA_DEFAULTS.describe);

  // 绑定走的是既有接口，issue ID 放在 aionui_conversation_id 这一格。
  const stored = bridge.broker.state.bindings[CHAT_A];
  assert.equal(stored.identity.target_type, 'mika');
  assert.equal(stored.aionui_conversation_id, ISSUE_MIKA);
});

test('a refused binding after creation says so and keeps the new issue identifiable', async (t) => {
  const multica = fakeMulticaClient();
  const bridge = await startBridge(t, { multica, multicaTargetDefaults: MIKA_DEFAULTS });
  const token = await pairedToken(bridge);
  // 先把这条对话绑到别处，制造 binding_conflict_unbind_first。
  await bridge.broker._serializeBindingMutation(async () => {
    bridge.broker.state.bindings[CHAT_A] = {
      chatgpt_conversation_id: CHAT_A,
      binding_id: `binding_${CHAT_A}_${CONV_A}`,
      binding_revision: 2,
      identity: { backend_type: 'claude', target_type: 'claude' },
      project_key: 'demo-research',
      aionui_conversation_id: CONV_A,
      anchor_task_id: null,
      status: 'active',
      auto_submit: true,
    };
    bridge.broker._persist();
  });
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });

  const result = await controller.handleMessage({
    type: UI_MESSAGE.CREATE_MIKA_TARGET,
    title: '写一份竞品分析',
    idempotencyKey: 'mika_probe_0002',
  }, { tab: TAB_A });

  // 建单成功了。结果必须带着它的标识，绑定失败单独表达。
  assert.equal(result.ok, true, '建单发生过，就不能整条报成失败');
  assert.equal(result.bound, false);
  assert.equal(result.error, 'binding_conflict_unbind_first');
  assert.equal(result.target.identifier, 'CWH-12');
  // 原来的绑定没有被偷偷换掉。
  assert.equal(bridge.broker.state.bindings[CHAT_A].identity.target_type, 'claude');
});

test('the same idempotency key never creates a second issue', async (t) => {
  const multica = fakeMulticaClient();
  const bridge = await startBridge(t, { multica, multicaTargetDefaults: MIKA_DEFAULTS });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });

  await controller.handleMessage({
    type: UI_MESSAGE.CREATE_MIKA_TARGET, title: 'A', idempotencyKey: 'mika_same_key_1',
  }, { tab: TAB_B });
  await controller.handleMessage({
    type: UI_MESSAGE.CREATE_MIKA_TARGET, title: 'B', idempotencyKey: 'mika_same_key_1',
  }, { tab: TAB_B });

  const creates = multica.calls.filter(([name]) => name === 'createIssue');
  assert.equal(creates.length, 1, '同一个幂等键只建一次 issue');
});

test('missing creation defaults fail loudly instead of creating an issue nobody runs', async (t) => {
  const multica = fakeMulticaClient();
  const bridge = await startBridge(t, { multica }); // 没有 targetDefaults
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });

  await assert.rejects(
    () => controller.handleMessage({ type: UI_MESSAGE.CREATE_MIKA_TARGET, title: 'X' }, { tab: TAB_A }),
    (error) => error?.code === 'multica_target_defaults_incomplete',
  );
  assert.equal(multica.calls.some(([name]) => name === 'createIssue'), false);
});

test('a mika binding is listed as Mika with its issue identifier, never "Agent 未确认"', async (t) => {
  const bridge = await startBridge(t);
  const token = await pairedToken(bridge);
  await bridge.broker._serializeBindingMutation(async () => {
    bridge.broker.state.bindings[CHAT_A] = {
      chatgpt_conversation_id: CHAT_A,
      binding_id: `binding_${CHAT_A}_${ISSUE_MIKA}`,
      binding_revision: 1,
      identity: {
        backend_type: 'mika',
        target_type: 'mika',
        native_conversation_id: ISSUE_MIKA,
        workspace: fs.realpathSync(os.tmpdir()),
        multica: { issue_id: ISSUE_MIKA, workspace_id: MIKA_WORKSPACE, issue_identifier: 'CWH-12' },
      },
      project_key: 'mika-issue-cwh12',
      aionui_conversation_id: ISSUE_MIKA,
      anchor_task_id: null,
      status: 'active',
      auto_submit: true,
      permission_preset: 'read',
      permission_status: { status: 'not_applicable' },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    bridge.broker._persist();
  });
  const chrome = createFakeChrome({ storage: { bridgeDeviceToken: token } });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });

  const listing = await controller.handleMessage({ type: UI_MESSAGE.BINDINGS }, {});
  const item = listing.bindings.find((entry) => entry.chatgptConversationId === CHAT_A);
  assert.equal(item.targetType, 'mika');
  assert.equal(item.agent, 'mika');
  assert.equal(item.issueIdentifier, 'CWH-12');
  assert.equal(item.conversationName, 'CWH-12');
  assert.notEqual(item.agent, null);

  // 侧边栏整个读不到时，mika 绑定仍然是完整的——它本来就不依赖侧边栏。
  assert.equal(listing.available, true, 'mika 绑定不能因为 AionUi 读不到就被判成不可用');
});

test('an unpaired extension says the binding list is unavailable instead of showing cache', async (t) => {
  const bridge = await startBridge(t);
  const chrome = createFakeChrome({
    storage: {
      bindings: {
        [CHAT_A]: { chatgptConversationId: CHAT_A, aionuiConversationId: CONV_A, status: 'active' },
      },
    },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  const listing = await controller.handleMessage({ type: UI_MESSAGE.BINDINGS }, {});
  assert.equal(listing.available, false);
  assert.equal(listing.reason, 'unpaired');
  assert.deepEqual(listing.bindings, []);
});

// ---- 角标（未读气泡）----
//
// 角标只数「必须人来处理」的回传：Bridge 停在 needs_attention 的事件（任务
// needs_input / 失败 / 重试到上限等）。任务正常完成的回传会自动写进对话页，
// 不冒数字。Bridge 读不到时保留旧数字——数字消失会被读成「没事了」。

test('a task that ends needing input raises the badge; normal completion does not', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task], sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => (message.type === 'BRIDGE_READY'
      ? { available: true, streaming: false, draftPresent: false } : undefined) } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });

  // 任务停在 needs_input：Bridge 记一条 needs_attention 事件，角标升到 1。
  task.status = 'needs_input';
  task.aionui_status = { ...task.aionui_status, state: 'idle', turn_confirmed: true };
  bridge.manager.put(task);
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '1', `needs_input 应让角标显示 1，实际 ${JSON.stringify(chrome._badges)}`);

  // 任务正常完成的回传会自动投递，不该冒数字。
  const task2 = nativeTask({ id: 'task_B123456789', projectKey: 'demo-research', conversationId: CONV_A });
  bridge.manager.put(task2);
  bridge.manager.put(complete(task2));
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '1', '正常完成的回传不改变角标');
});

test('badge clears when the attention event is resolved and counts multiple conversations', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task], sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => (message.type === 'BRIDGE_READY'
      ? { available: true, streaming: false, draftPresent: false } : undefined) } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  task.status = 'needs_input';
  task.aionui_status = { ...task.aionui_status, state: 'idle', turn_confirmed: true };
  bridge.manager.put(task);
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '1');

  // 用户补充信息后任务重跑并完成：原来的 needs_attention 事件被
  // superseded_by_confirmed_completion 收掉，角标清零。
  bridge.manager.put(complete(task));
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '', `解决后角标应清空，实际 ${JSON.stringify(chrome._badges)}`);
});

test('an unreachable Bridge keeps the last badge instead of faking all-clear', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task], sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => (message.type === 'BRIDGE_READY'
      ? { available: true, streaming: false, draftPresent: false } : undefined) } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  task.status = 'needs_input';
  task.aionui_status = { ...task.aionui_status, state: 'idle', turn_confirmed: true };
  bridge.manager.put(task);
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '1');

  // Bridge 掉线（服务关掉）：下一轮读不到台账，角标必须保持 1。
  await new Promise((resolve) => {
    bridge.broker.close();
    if (bridge.broker.server?.listening) bridge.broker.server.close(resolve);
    else resolve();
  });
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '1', '读不到台账时不能把角标清成「没事了」');
});

test('the kill switch clears the badge: nothing is being delivered while it is on', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task], sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => (message.type === 'BRIDGE_READY'
      ? { available: true, streaming: false, draftPresent: false } : undefined) } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  task.status = 'needs_input';
  task.aionui_status = { ...task.aionui_status, state: 'idle', turn_confirmed: true };
  bridge.manager.put(task);
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '1');

  await controller.handleMessage({ type: UI_MESSAGE.KILL_SWITCH, enabled: true }, { tab: TAB_A });
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '', '总开关开着时轮询不跑，角标如实清空');
});

test('the badge mirrors the BridgeWatch verdict when it is published', async (t) => {
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const bridge = await startBridge(t, { tasks: [task], sidebar: liveSidebar() });
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => (message.type === 'BRIDGE_READY'
      ? { available: true, streaming: false, draftPresent: false } : undefined) } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });

  // BridgeWatch 发布了结论（比如 2 条要人看）：角标原样显示 2，
  // 不再用本地粗判定重算——程序坞和扩展必须是同一个数字。
  fs.writeFileSync(path.join(bridge.cfg.dataDir, 'browser-return', 'attention.json'), JSON.stringify({
    version: 1,
    generated_at: new Date().toISOString(),
    attention_count: 2,
    conversations: [],
  }));
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '2', `应镜像 BridgeWatch 的 2，实际 ${JSON.stringify(chrome._badges)}`);

  // 发布文件清掉（BridgeWatch 退出）：回退到本地粗判定，本例没有停滞 → 0。
  fs.rmSync(path.join(bridge.cfg.dataDir, 'browser-return', 'attention.json'));
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '', `回退后应按本地判定清零，实际 ${JSON.stringify(chrome._badges)}`);
});

// ---- 角标：协同停滞 -------------------------------------------------------
//
// 绑定还挂着，但 AionUi 没有在跑的任务、回传队列没有要处理的、页面不在生成，
// 两边互相等对方超过一分钟——用户该去催了，角标 +1。

/** 服务器与扩展共用一块假时钟：停滞判定比较的是两边的时间戳。 */
function stallBridge(t) {
  const clock = { value: Date.now() };
  return { clock, promise: startBridge(t, { sidebar: liveSidebar(), now: () => clock.value }) };
}

test('a bound pair with nothing running on either side raises the badge after a minute', async (t) => {
  const { clock, promise: bridgeP } = stallBridge(t);
  const bridge = await bridgeP;
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => (message.type === 'BRIDGE_READY'
      ? { available: true, streaming: false, draftPresent: false } : undefined) } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl, now: () => clock.value });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });

  // 绑定刚建立：还没满一分钟，不冒气泡。
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '', `刚绑定不该冒气泡，实际 ${JSON.stringify(chrome._badges)}`);

  // 过了一分钟：任务没有、回传没有、页面也没在生成——协同停滞，气泡 +1。
  clock.value += 61_000;
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '1', `双端停滞一分钟应冒气泡，实际 ${JSON.stringify(chrome._badges)}`);
});

test('a running task, a streaming page, or a pending queue each suppress the stall badge', async (t) => {
  const { clock, promise: bridgeP } = stallBridge(t);
  const bridge = await bridgeP;
  const task = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const { manager } = bridge;
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: (message) => (message.type === 'BRIDGE_READY'
      ? { available: true, streaming: false, draftPresent: false } : undefined) } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl, now: () => clock.value });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });

  // 有任务在跑：就算过了很久也不算停滞。
  bridge.manager.put(task);
  clock.value += 61_000;
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '', `任务在跑就不该冒气泡，实际 ${JSON.stringify(chrome._badges)}`);

  // 任务还在跑但页面在生成（ChatGPT 正在回答）：同样不算停滞。
  // 这里让页面报 streaming，任务保持在跑——两种「有事在做」都挡住气泡。
  chrome._tabsOverride = { 7: { ...TAB_A, respond: (message) => (message.type === 'BRIDGE_READY'
    ? { available: true, streaming: true, draftPresent: false } : undefined) } };
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '', '页面在生成就不该冒气泡');

  // 回传队列里还有 queued/prepared（自动流程没走完）：不算停滞，也不冒数字。
  chrome._tabsOverride = { 7: { ...TAB_A, respond: (message) => (message.type === 'BRIDGE_READY'
    ? { available: true, streaming: false, draftPresent: false } : undefined) } };
  bridge.manager.put(complete(task));
  await settledPoll(controller);
  // 完成回传投递成功后 sent，不冒数字；此刻活动时间刚刚刷新，也不算停滞。
  assert.equal(chrome._badges.at(-1), '', `刚完成回传不该冒气泡，实际 ${JSON.stringify(chrome._badges)}`);

  // 完成回传已送达、时间又过去一分钟：回到停滞判定，气泡出现。
  clock.value += 61_000;
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '1', `回传走完、一分钟后应冒气泡，实际 ${JSON.stringify(chrome._badges)}`);
});

test('a frozen page answers nothing: no stall badge instead of a false alarm', async (t) => {
  const { clock, promise: bridgeP } = stallBridge(t);
  const bridge = await bridgeP;
  const token = await pairedToken(bridge);
  // 标签存在但 sendMessage 抛错（没有监听/已冻结）：问不到页面状态。
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: { 7: { ...TAB_A, respond: () => { throw new Error('no receiver'); } } },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl, now: () => clock.value });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  clock.value += 61_000;
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '', `页面问不到时不该误报，实际 ${JSON.stringify(chrome._badges)}`);
});

test('an attention event and a stalled sibling both count: 1 + 1 = 2', async (t) => {
  const taskA = nativeTask({ projectKey: 'demo-research', conversationId: CONV_A });
  const taskB = nativeTask({ id: 'task_B123456789', projectKey: 'demo-research', conversationId: CONV_B });
  const { clock, promise: bridgeP } = stallBridge(t);
  const bridge = await bridgeP;
  // 这条测试需要两条可派发的会话：A（要人处理）与 B（要人去催）。
  bridge.broker.sidebarDirectory = sidebarWith([
    { id: CONV_A, name: '可派发的会话', backend: 'claude' },
    { id: CONV_B, name: '另一条会话', backend: 'claude' },
  ]);
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: { bridgeDeviceToken: token },
    tabs: {
      7: { ...TAB_A, respond: (message) => (message.type === 'BRIDGE_READY'
        ? { available: true, streaming: false, draftPresent: false } : undefined) },
      8: { ...TAB_B, respond: (message) => (message.type === 'BRIDGE_READY'
        ? { available: true, streaming: false, draftPresent: false } : undefined) },
    },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl, now: () => clock.value });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: TAB_A });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_B }, { tab: TAB_B });

  // A 停在 needs_input（要人处理），B 静静停滞（要人去催）：两个都数。
  bridge.manager.put(taskA);
  taskA.status = 'needs_input';
  taskA.aionui_status = { ...taskA.aionui_status, state: 'idle', turn_confirmed: true };
  bridge.manager.put(taskA);
  clock.value += 61_000;
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '2', `1 条待处理 + 1 条停滞应显示 2，实际 ${JSON.stringify(chrome._badges)}`);

  // B 也在 AionUi 里跑起任务：只剩 A 的 1 条待处理。
  bridge.manager.put(taskB);
  clock.value += 61_000;
  await settledPoll(controller);
  assert.equal(chrome._badges.at(-1), '1', `B 有任务在跑就只剩 A 的待处理，实际 ${JSON.stringify(chrome._badges)}`);
});
