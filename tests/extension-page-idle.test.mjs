import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { ExtensionController } from '../extensions/chatgpt-aion-return/background/controller.js';
import { DeliveryDiagnostics, DIAGNOSTICS_KEY } from '../extensions/chatgpt-aion-return/shared/diagnostics.js';
import { UI_MESSAGE } from '../extensions/chatgpt-aion-return/shared/protocol.js';
import { createBrowserReturnServer } from '../src/browser-return.mjs';

/**
 * 生成结束时唤醒投递 + 诊断中间态折叠。
 *
 * 现场（2026-11-26 诊断 11:16–11:43）：`dd64ea` 成为队首到发出用掉 120.7 秒，
 * 13 次 `policy_decided/deferred/chatgpt_still_streaming`，全部在等一个每分钟
 * 才复查一次的状态。同一窗口 407 条诊断里 302 条是重复的中间态，
 * `reply_observed/streaming` 一个任务写了 25 遍。
 *
 * 这两处改动都不动投递判定：唤醒之后仍走 `delivery.run()`，页面重新回答
 * 「现在能不能发」；折叠只动诊断文本，不动台账。
 */

const EXTENSION_ID = 'a'.repeat(32);
const CHAT_A = 'chatgpt_conversation_A1234567';
const CHAT_B = 'chatgpt_conversation_B1234567';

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

  /** 和真实 task manager 一样：放入任务并广播，Bridge 才会登记回传事件。 */
  put(task) {
    this.store.tasks.set(task.id, task);
    this.emit('task', { task_id: task.id, status: task.status });
  }
}

function createFakeChrome({ storage = {} } = {}) {
  const store = { ...storage };
  return {
    storage: {
      local: {
        async get(key) {
          if (key === null) return structuredClone(store);
          if (Array.isArray(key)) {
            return Object.fromEntries(key.filter((k) => k in store).map((k) => [k, structuredClone(store[k])]));
          }
          return { [key]: structuredClone(store[key]) };
        },
        async set(value) { Object.assign(store, structuredClone(value)); },
        async setAccessLevel() {},
      },
    },
    alarms: { async create() {}, onAlarm: { addListener() {} } },
    tabs: { async get() { throw new Error('tab_not_found'); }, async query() { return []; }, async sendMessage() {} },
    scripting: { async executeScript() { return []; } },
    runtime: { id: EXTENSION_ID, getURL: (n) => `chrome-extension://${EXTENSION_ID}/${n}` },
    _store: store,
  };
}

async function startBridge(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastpath-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const cfg = { dataDir, allowedWorkspaceRoots: [fs.realpathSync(os.tmpdir())] };
  const manager = new FakeTaskManager();
  const server = createBrowserReturnServer({
    cfg, manager, extensionOrigin: `chrome-extension://${EXTENSION_ID}`, port: 0,
    sidebarDirectory: async () => ({ available: false, projects: [], conversations: [] }),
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
  return { cfg, baseUrl: `http://127.0.0.1:${server.server.address().port}`, broker: server.broker };
}

async function pairedToken(bridge) {
  const { createBrowserReturnPairingCode } = await import('../src/browser-return.mjs');
  const { code } = createBrowserReturnPairingCode(bridge.cfg);
  const response = await fetch(`${bridge.baseUrl}/v1/pair`, {
    method: 'POST', headers: { origin: `chrome-extension://${EXTENSION_ID}`, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).device_token;
}

/** 只装一个已绑定的对话，投递用不着：本组测试只看「唤不唤醒」。 */
async function controllerWithBinding(t, { chatId = CHAT_A, status = 'active' } = {}) {
  const bridge = await startBridge(t);
  const token = await pairedToken(bridge);
  let clock = 1_000_000;
  const chrome = createFakeChrome({
    storage: {
      bridgeDeviceToken: token,
      bindings: {
        [chatId]: {
          chatgptConversationId: chatId,
          projectKey: 'project_alpha',
          status,
          tabId: 7,
          autoSubmit: true,
        },
      },
    },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl, now: () => clock });
  // 不真去投递：本组只验证「唤醒时机与合并」。记录调用次数。
  const polls = [];
  controller.pollAll = () => { polls.push(clock); return Promise.resolve(); };
  controller.initialized = true;
  return { controller, chrome, polls, advance: (ms) => { clock += ms; }, bridge };
}

test('F1 生成结束会立刻唤醒投递，不必等下一个闹钟周期', async (t) => {
  const { controller, polls } = await controllerWithBinding(t);
  const result = await controller.handleMessage(
    { type: UI_MESSAGE.PAGE_IDLE, conversationId: CHAT_A }, { tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } },
  );
  assert.equal(result.ok, true);
  assert.equal(result.woke, true);
  assert.equal(polls.length, 1, '立刻跑一轮');
});

test('F2 同一对话 1.5 秒内的重复上报合并成一次唤醒', async (t) => {
  const { controller, polls, advance } = await controllerWithBinding(t);
  const send = () => controller.handleMessage(
    { type: UI_MESSAGE.PAGE_IDLE, conversationId: CHAT_A }, { tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } },
  );
  await send();
  advance(400);
  const merged = await send();
  assert.equal(merged.merged, true);
  assert.equal(polls.length, 1, '400ms 内不重复唤醒');
});

test('F3 另一条对话的生成结束不会被这条的合并规则吞掉', async (t) => {
  const { controller, polls, chrome } = await controllerWithBinding(t);
  // 第二条绑定
  const bindings = structuredClone(chrome._store.bindings);
  bindings[CHAT_B] = { chatgptConversationId: CHAT_B, projectKey: 'project_alpha', status: 'active', tabId: 8, autoSubmit: true };
  chrome._store.bindings = bindings;

  await controller.handleMessage({ type: UI_MESSAGE.PAGE_IDLE, conversationId: CHAT_A }, { tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } });
  const second = await controller.handleMessage(
    { type: UI_MESSAGE.PAGE_IDLE, conversationId: CHAT_B }, { tab: { id: 8, url: `https://chatgpt.com/c/${CHAT_B}` } },
  );
  // 每条对话各自记合并窗口；不过已经有 pollPromise 在跑时合并。
  // 本组里 pollAll 被替换成同步 resolve，promise 已清空，所以 B 也会唤醒。
  assert.equal(second.woke, true, 'B 的唤醒不被 A 的窗口挡住');
  assert.equal(polls.length, 2);
});

test('F4 页面抖动连打时退避，不把轮询打成高频', async (t) => {
  const { controller, polls, advance } = await controllerWithBinding(t);
  const send = () => controller.handleMessage(
    { type: UI_MESSAGE.PAGE_IDLE, conversationId: CHAT_A }, { tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } },
  );
  // 连续 8 次「间隔刚过合并窗口」的上报：前 4 次唤醒，之后退避到 10 秒。
  for (let i = 0; i < 8; i += 1) {
    await send();
    advance(1_600);
  }
  assert.ok(polls.length <= 5, `8 次抖动只唤醒 ${polls.length} 次，应被退避压住`);
});

test('F5 暂停的绑定不上报也不唤醒', async (t) => {
  const { controller, polls } = await controllerWithBinding(t, { status: 'paused' });
  const result = await controller.handleMessage(
    { type: UI_MESSAGE.PAGE_IDLE, conversationId: CHAT_A }, { tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } },
  );
  assert.equal(result.skipped, true);
  assert.equal(polls.length, 0);
});

test('F6 没有绑定的对话不唤醒', async (t) => {
  const { controller, polls } = await controllerWithBinding(t, { chatId: CHAT_B });
  const result = await controller.handleMessage(
    { type: UI_MESSAGE.PAGE_IDLE, conversationId: CHAT_A }, { tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } },
  );
  assert.equal(result.skipped, true);
  assert.equal(polls.length, 0);
});

test('F7 消息里的对话 ID 与标签页不符时拒绝', async (t) => {
  const { controller, polls } = await controllerWithBinding(t, { chatId: CHAT_B });
  const result = await controller.handleMessage(
    { type: UI_MESSAGE.PAGE_IDLE, conversationId: CHAT_B }, { tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, 'page_idle_tab_mismatch');
  assert.equal(polls.length, 0);
});

test('F8 已经有一轮在跑时不并发第二轮，但信号不会丢', async (t) => {
  const { controller, polls } = await controllerWithBinding(t);
  controller.pollPromise = Promise.resolve();
  const result = await controller.handleMessage(
    { type: UI_MESSAGE.PAGE_IDLE, conversationId: CHAT_A }, { tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } },
  );
  assert.equal(result.deferred, true);
  assert.equal(polls.length, 0, 'single-flight 已经在跑，不叠加第二轮');
  assert.equal(controller.pendingIdle.has(CHAT_A), true, '信号记下来，等这一轮落地后补一轮');
});

test('F10 A 已被扫过、B 卡住时 A 结束：这一轮落地后补一轮，且只复查 A', async (t) => {
  // 这一组要真的走 pollAll/_pollOnce，所以不用 controllerWithBinding（它会替换
  // pollAll）。只把 _pollOnce 换成一个可控的替身，记录每轮收到了哪些对话。
  const bridge = await startBridge(t);
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: {
      bridgeDeviceToken: token,
      bindings: {
        [CHAT_A]: { chatgptConversationId: CHAT_A, projectKey: 'project_alpha', status: 'active', tabId: 7, autoSubmit: true },
        [CHAT_B]: { chatgptConversationId: CHAT_B, projectKey: 'project_alpha', status: 'active', tabId: 8, autoSubmit: true },
      },
    },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl, now: () => 1_000_000 });
  controller.initialized = true;

  const passes = [];
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  // 第 1 轮：A 被扫过（当时还在生成，投不出去），随后卡在 B 上。
  // 第 2 轮：补轮询，应当只包含 A。
  controller._pollOnce = async (only) => {
    passes.push(only ? [...only] : null);
    if (passes.length === 1) await gate;
  };

  const round = controller.pollAll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(passes.length, 1, '第一轮正在跑');

  // A 此刻结束生成：不能并发第二轮，信号必须留在账上。
  const idleA = await controller.handleMessage(
    { type: UI_MESSAGE.PAGE_IDLE, conversationId: CHAT_A }, { tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } },
  );
  assert.equal(idleA.deferred, true);
  assert.equal(passes.length, 1, '没有并发重投');

  release();
  await round;
  await controller.pollPromise;
  assert.equal(passes.length, 2, '落地后补了恰好一轮');
  assert.deepEqual(passes[1], [CHAT_A], '只复查报过结束的那条，不去再碰 B');
  assert.equal(controller.pendingIdle.size, 0, '信号已消费');
  assert.equal(controller.idleChain, 0, '没有残留的补轮询链');
});

test('F11 补轮询有上限：连补两轮后回落到原有闹钟', async (t) => {
  const bridge = await startBridge(t);
  const token = await pairedToken(bridge);
  const chrome = createFakeChrome({
    storage: {
      bridgeDeviceToken: token,
      bindings: {
        [CHAT_A]: { chatgptConversationId: CHAT_A, projectKey: 'project_alpha', status: 'active', tabId: 7, autoSubmit: true },
      },
    },
  });
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl, now: () => 1_000_000 });
  controller.initialized = true;
  const passes = [];
  // 每一轮都在跑的时候又收到一次 A 的结束信号，模拟持续抖动。
  controller._pollOnce = async (only) => {
    passes.push(only ? [...only] : null);
    await new Promise((resolve) => setImmediate(resolve));
    if (passes.length < 5) controller.pendingIdle.add(CHAT_A);
  };
  await controller.pollAll();
  // 再等补轮询链自己跑完。
  for (let i = 0; i < 10 && controller.pollPromise; i += 1) await controller.pollPromise;
  assert.ok(passes.length <= 3, `最多首轮 + ${2} 轮补查，实际 ${passes.length}`);
});

test('F12 没有真实对话标签页时不唤醒', async (t) => {
  const { controller, polls } = await controllerWithBinding(t);
  // 没有标签页时 handleMessage 会退回消息自报的 chatId；这条消息不接受
  // 那条退路——它唯一的用途是触发投递，来源不可信就不该触发。
  const result = await controller.handleMessage(
    { type: UI_MESSAGE.PAGE_IDLE, conversationId: CHAT_A, chatId: CHAT_A }, {},
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, 'page_idle_no_tab');
  assert.equal(polls.length, 0);
});

test('F9 killSwitch 按下后生成结束不唤醒', async (t) => {
  const { controller, polls } = await controllerWithBinding(t);
  await controller.setKillSwitch(true);
  const result = await controller.handleMessage(
    { type: UI_MESSAGE.PAGE_IDLE, conversationId: CHAT_A }, { tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } },
  );
  assert.equal(result.skipped, true);
  assert.equal(polls.length, 0);
});

// ---- 诊断折叠 --------------------------------------------------------------

function memoryChrome() {
  const store = {};
  return {
    store,
    storage: {
      local: {
        async get(key) { return { [key]: structuredClone(store[key]) }; },
        async set(value) { Object.assign(store, structuredClone(value)); },
      },
    },
  };
}

test('D1 同一事件连续重复的中间态折叠成首末与次数', async () => {
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  for (let i = 0; i < 25; i += 1) {
    await diag.record({ stage: 'reply_observed', eventId: 'br_evt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', taskId: 'task_A', outcome: 'streaming' });
    clock += 20_000;
  }
  const list = chrome.store[DIAGNOSTICS_KEY];
  assert.equal(list.length, 1, '25 次重复只留一条');
  assert.equal(list[0].count, 25);
  assert.ok(list[0].last_at, '末次时刻保留');
  assert.notEqual(list[0].at, list[0].last_at, '首末不同');
});

test('D2 中间夹了别的记录就不折叠——重试与转换的顺序完整保留', async () => {
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  const id = 'br_evt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  await diag.record({ stage: 'reply_observed', eventId: id, taskId: 'task_A', outcome: 'streaming' });
  clock += 1_000;
  await diag.record({ stage: 'failure', eventId: id, taskId: 'task_A', outcome: 'uncertain', reason: 'no_page_response' });
  clock += 1_000;
  await diag.record({ stage: 'reply_observed', eventId: id, taskId: 'task_A', outcome: 'streaming' });
  assert.equal(chrome.store[DIAGNOSTICS_KEY].length, 3, '中间那次失败必须留下');
});

test('D3 真正的状态转换不折叠', async () => {
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  const id = 'br_evt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  for (const outcome of ['complete', 'complete']) {
    await diag.record({ stage: 'reply_observed', eventId: id, taskId: 'task_A', outcome });
    clock += 1_000;
  }
  assert.equal(chrome.store[DIAGNOSTICS_KEY].length, 2, 'complete 一次就是一次');
});

test('D4 实际发送尝试不折叠', async () => {
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  const id = 'br_evt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  for (const outcome of ['filled', 'clicked_composer_cleared', 'seen']) {
    await diag.record({ stage: 'send_action', eventId: id, taskId: 'task_A', outcome });
    clock += 1_000;
  }
  assert.equal(chrome.store[DIAGNOSTICS_KEY].length, 3, '发送链每一步都留');
});

test('D5 不同事件的相同中间态不被合并', async () => {
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  for (const id of ['br_evt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'br_evt_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb']) {
    await diag.record({ stage: 'reply_observed', eventId: id, taskId: 'task_A', outcome: 'streaming' });
    clock += 1_000;
  }
  assert.equal(chrome.store[DIAGNOSTICS_KEY].length, 2, '跨事件不合并');
});

test('D6 折叠后仍保留「等了多久」：首末时刻与次数可读', async () => {
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  const id = 'br_evt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  await diag.record({ stage: 'policy_decided', eventId: id, taskId: 'task_A', outcome: 'deferred', reason: 'chatgpt_still_streaming' });
  const startedAt = chrome.store[DIAGNOSTICS_KEY][0].at;
  clock += 120_000;
  await diag.record({ stage: 'policy_decided', eventId: id, taskId: 'task_A', outcome: 'deferred', reason: 'chatgpt_still_streaming' });
  const entry = chrome.store[DIAGNOSTICS_KEY][0];
  assert.equal(chrome.store[DIAGNOSTICS_KEY].length, 1);
  assert.equal(entry.count, 2);
  assert.equal(entry.at, startedAt);
  assert.equal(Date.parse(entry.last_at) - Date.parse(entry.at), 120_000, '等掉的那 120 秒读得出来');
});

test('D7 无事件的空转记录折叠规则不受影响', async () => {
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  for (let i = 0; i < 3; i += 1) {
    await diag.record({ stage: 'tab_verified', outcome: 'failed', reason: 'no_tab', chat: CHAT_A });
    clock += 20_000;
  }
  const list = chrome.store[DIAGNOSTICS_KEY];
  assert.equal(list.length, 1);
  assert.equal(list[0].count, 3);
});

// ---- 端到端：唤醒之后仍然只走同一条投递 --------------------------------

const ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const CONV_A = 'aionui_conv_A1234';
const PROJECT_ID = 'project_01a1ce7a-1076-73e2-b546-603f89eff13e';
const TASK_A = 'task_A123456789';

function nativeTask({ id = TASK_A } = {}) {
  return {
    id, backend: 'aionui', project_key: 'demo-research', conversation_id: CONV_A,
    accepted_native_conversation_id: CONV_A, accepted_native_turn_id: `turn_${id}`,
    accepted_native_msg_id: `msg_${id}`, status: 'running', aionui_user_action_required: false,
    aionui_status: { state: 'running', turn_id: `turn_${id}`, msg_id: `msg_${id}`, turn_confirmed: false, assistant_status: null, awaiting_approval: false },
  };
}

/**
 * BIND/PATCH_BINDING 会各触发一次 `void this.pollAll()`（fire-and-forget）。
 * 这些在途轮询可能此刻已经越过取数点，之后 `await controller.pollAll()` 会
 * 经 single-flight 直接搭上这条旧轮询返回——测试里新建的事件于是永远轮不到。
 * 产品侧没有丢信号（pendingIdle + _drainIdle 会补一轮），只是测试必须先排空
 * 在途轮询再发起自己的那一轮。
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

function finished(task) {
  task.status = 'completed';
  task.aionui_status = { ...task.aionui_status, state: 'idle', turn_confirmed: true, assistant_status: 'finish', awaiting_approval: false };
  return task;
}

/**
 * 真的 Bridge + 假 Chrome，页面状态由 `page` 对象实时回答：
 * BRIDGE_READY 会如实说「还在生成 / 输入框里有谁的草稿」。
 */
async function liveSetup(t, page = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastpath-e2e-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const cfg = { dataDir, allowedWorkspaceRoots: [fs.realpathSync(os.tmpdir())] };
  const manager = new FakeTaskManager();
  const server = createBrowserReturnServer({
    cfg, manager, extensionOrigin: ORIGIN, port: 0,
    sidebarDirectory: async () => ({
      available: true, teams: [],
      projects: [{ project_id: PROJECT_ID, project_name: 'demo-research', workspace: fs.realpathSync(os.tmpdir()) }],
      conversations: [{
        project_id: PROJECT_ID, project_name: 'demo-research', workspace: fs.realpathSync(os.tmpdir()),
        id: CONV_A, name: '可派发的会话', backend: 'claude', assistant_name: null, modified_at: Date.now(),
      }],
    }),
    identityDirectory: async () => ({ available: false, conversations: [] }),
  });
  await new Promise((resolve, reject) => {
    server.server.once('error', reject);
    server.server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.broker.close();
    if (server.server.listening) server.server.close(resolve); else resolve();
  }));
  const bridge = { cfg, manager, baseUrl: `http://127.0.0.1:${server.server.address().port}`, broker: server.broker };
  const token = await pairedToken(bridge);

  const state = { streaming: page.streaming === true, draft: page.draft || '', deliveries: [] };
  const store = { bridgeDeviceToken: token };
  const chrome = {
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
    tabs: {
      async get() { return { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` }; },
      async query() { return [{ id: 7, url: `https://chatgpt.com/c/${CHAT_A}` }]; },
      async sendMessage(_id, message) {
        if (message?.type === 'BRIDGE_PING') return { ok: true, url_chat_id: CHAT_A };
        if (message?.type === 'BRIDGE_READY') {
          return {
            available: true, streaming: state.streaming,
            draftPresent: Boolean(state.draft), draftIsOurs: false,
            draftMatchesEvent: false, editorScope: 'composer_in_form',
          };
        }
        if (message?.type === 'BRIDGE_DELIVERY') {
          state.deliveries.push(message);
          return { status: 'submitted', baseline: { userCount: 1, assistantIds: [], at: Date.now() } };
        }
        return undefined;
      },
    },
    scripting: { async executeScript() { return []; } },
    runtime: { id: EXTENSION_ID, getURL: (n) => `chrome-extension://${EXTENSION_ID}/${n}` },
    _store: store,
  };
  const controller = new ExtensionController(chrome, { bridgeUrl: bridge.baseUrl });
  await controller.handleMessage({ type: UI_MESSAGE.BIND, aionuiConversationId: CONV_A }, { tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } });
  await controller.handleMessage({ type: UI_MESSAGE.PATCH_BINDING, patch: { autoSubmit: true } }, { tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } });
  const idle = () => controller.handleMessage(
    { type: UI_MESSAGE.PAGE_IDLE, conversationId: CHAT_A },
    { tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } },
  );
  return { bridge, controller, chrome, state, idle, tab: { id: 7, url: `https://chatgpt.com/c/${CHAT_A}` } };
}

test('E1 生成中不投递；页面报生成结束后立刻发出，且只发一次', async (t) => {
  const { bridge, controller, state, idle } = await liveSetup(t, { streaming: true });
  bridge.manager.put(finished(nativeTask()));

  // 仍在生成：一轮轮询下去事件必须留在队列里，什么都没写。
  await settledPoll(controller);
  const event = Object.values(bridge.broker.state.events)[0];
  assert.equal(event.status, 'queued', '生成中只能等');
  assert.equal(state.deliveries.length, 0);
  assert.equal(state.draft, '', '没生成完不该往输入框写任何东西');

  // 页面说生成结束了 → 唤醒。这一轮才真正投递。
  state.streaming = false;
  const wake = await idle();
  assert.equal(wake.woke, true);
  await controller.pollPromise;
  assert.equal(state.deliveries.length, 1, '恰好一条');
  assert.equal(Object.values(bridge.broker.state.events)[0].status, 'sent');

  // 同一次结束重复上报、以及下一次闹钟，都不该发出第二条。
  state.streaming = false;
  await idle();
  await settledPoll(controller);
  assert.equal(state.deliveries.length, 1, '同一事件不重复投递');
});

test('E2 输入框里是用户的草稿：唤醒不覆盖，事件留在队列', async (t) => {
  const { bridge, controller, state, idle } = await liveSetup(t, { draft: '我自己写了一半的话' });
  bridge.manager.put(finished(nativeTask()));

  const wake = await idle();
  await wake;
  await settledPoll(controller);
  assert.equal(state.deliveries.length, 0, '不碰用户草稿');
  assert.equal(state.draft, '我自己写了一半的话');
  assert.equal(Object.values(bridge.broker.state.events)[0].status, 'queued');
});

test('E3 同一条对话真正的新结果不会被合并窗口永久吞掉', async (t) => {
  const { bridge, controller, state, idle } = await liveSetup(t, {});
  bridge.manager.put(finished(nativeTask()));
  // 先让 A 这条被唤醒投递一次
  await idle();
  await settledPoll(controller);
  assert.equal(state.deliveries.length, 1);
  // 再补一条同一条对话的新结果（下一轮迭代）：唤醒应继续投递，
  // 而不是因为「刚合并过一次」就再也醒不来。
  const second = finished(nativeTask({ id: 'task_B123456789' }));
  bridge.manager.put(second);
  controller.idleWakes.clear();
  await idle();
  await controller.pollPromise;
  assert.equal(state.deliveries.length, 2, '新任务照样投递');
});

// ---- 内容脚本侧：只在「忙 → 空闲」那一刻上报 ----------------------------
//
// 真适配层 + 假 DOM。`isStreaming()` 读的是页面上是否有可见的停止按钮
// （`getClientRects().length > 0`），所以这里用一个能切换可见性的停止按钮
// 驱动真实的判定，而不是替换 isStreaming。

const CONTENT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../extensions/chatgpt-aion-return');
const ADAPTER_SRC = fs.readFileSync(path.join(CONTENT_ROOT, 'content/chatgpt-adapter.js'), 'utf8');
const ENTRY_SRC = fs.readFileSync(path.join(CONTENT_ROOT, 'content/content-entry.js'), 'utf8');

function bootContent({ visible = false, href = `https://chatgpt.com/c/${CHAT_A}` } = {}) {
  const state = { stopVisible: visible, href };
  const stopButton = {
    getClientRects: () => (state.stopVisible ? [{}] : []),
    getAttribute: (name) => (name === 'aria-label' ? '停止' : null),
    // 真适配层用 `matches('[data-testid="stop-button"], …')` 认这个按钮；
    // 假节点必须如实回答，否则「停止按钮在不在」永远读到 false。
    matches: (selector) => String(selector).includes('stop-button'),
    closest: () => null,
  };
  const document = {
    visibilityState: 'visible',
    title: 'ChatGPT',
    addEventListener() {},
    querySelectorAll(selector) {
      if (selector === '[data-user-message-bubble]') return [];
      if (selector === '[data-talvt-turn-state]') return [];
      // isStreaming 读的是 `${STOP_BUTTON}, button`
      if (String(selector).includes('stop-button') || String(selector) === 'button') return [stopButton];
      return [];
    },
    querySelector(selector) {
      if (selector.includes('stop-button') || selector.includes('stop')) return stopButton;
      return null;
    },
  };
  const sent = [];
  const intervals = [];
  const context = {
    Date, Set, String, Number, Boolean, Array, Math, Object, JSON, URL, RegExp, Error, Promise,
    setTimeout, clearTimeout,
    HTMLTextAreaElement: class HTMLTextAreaElement {},
    HTMLInputElement: class HTMLInputElement {},
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    document,
    innerHeight: 800,
    location: { get href() { return state.href; } },
    chrome: {
      runtime: {
        sendMessage(message, callback) {
          sent.push(structuredClone(message));
          if (typeof callback === 'function') queueMicrotask(() => callback());
        },
        onMessage: { addListener() {} },
        lastError: null,
      },
    },
  };
  context.globalThis = context;
  context.addEventListener = () => {};
  vm.createContext(context);
  vm.runInContext(ADAPTER_SRC, context);
  vm.runInContext(ENTRY_SRC, context);
  const tick = () => { for (const item of intervals.filter((i) => i.ms === 1_500)) item.fn(); };
  return { state, sent, tick, idles: () => sent.filter((m) => m.type === 'page-idle') };
}

test('C1 页面一直在生成时不报；结束后恰好报一次', async () => {
  const { state, tick, idles } = bootContent({ visible: true });
  // 首次读数就是「生成中」：这是基线，不是一次转换。
  tick();
  assert.equal(idles().length, 0);
  tick();
  tick();
  assert.equal(idles().length, 0, '生成中每 1.5 秒读一次，但一次都不上报告');

  state.stopVisible = false;
  tick();
  const [report] = idles();
  assert.ok(report, '真正的 true→false 必须上报');
  assert.equal(report.conversationId, CHAT_A);
  assert.equal(report.reason, 'streaming_ended');

  // 之后一直空闲：不再重复上报。
  tick();
  tick();
  assert.equal(idles().length, 1);
});

test('C2 页面加载时本来就不在生成：不该报一次「刚结束」', () => {
  const { tick, idles } = bootContent({ visible: false });
  tick();
  tick();
  assert.equal(idles().length, 0);
});

test('C3 又开了一轮生成再结束，才再报一次', () => {
  const { state, tick, idles } = bootContent({ visible: false });
  tick();
  state.stopVisible = true;
  tick();
  assert.equal(idles().length, 0, '开始生成不是「结束」');
  state.stopVisible = false;
  tick();
  assert.equal(idles().length, 1);
});

test('C4 不在对话页时一个字都不报', () => {
  const { state, tick, idles } = bootContent({ visible: true, href: 'https://chatgpt.com/' });
  tick();
  state.stopVisible = false;
  tick();
  assert.equal(idles().length, 0);
});

test('D8 同一事件换了 deferred 原因：不折叠，转换留在时间线上', async () => {
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  const id = 'br_evt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  // 先因为生成中被挡，生成结束后又因为页面上有用户草稿被挡；再回到生成中。
  // 只看 outcome 会把这三次折成一条 `deferred`，等于把两次原因转换抹掉。
  for (const reason of ['chatgpt_still_streaming', 'composer_has_user_draft', 'chatgpt_still_streaming']) {
    await diag.record({ stage: 'policy_decided', eventId: id, taskId: 'task_A', outcome: 'deferred', reason });
    clock += 1_000;
  }
  const list = chrome.store[DIAGNOSTICS_KEY];
  assert.equal(list.length, 3, '三个不同的等待理由就是三条事实');
  assert.deepEqual(list.map((entry) => entry.reason),
    ['chatgpt_still_streaming', 'composer_has_user_draft', 'chatgpt_still_streaming']);
});

test('D9 同原因连续重复仍然折叠，且不跨任务合并', async () => {
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  const id = 'br_evt_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  for (let i = 0; i < 5; i += 1) {
    await diag.record({ stage: 'policy_decided', eventId: id, taskId: 'task_A', outcome: 'deferred', reason: 'chatgpt_still_streaming' });
    clock += 60_000;
  }
  // 同一事件 ID、不同 task_id：将来某个调用点漏传或传错时不能折到一起。
  await diag.record({ stage: 'policy_decided', eventId: id, taskId: 'task_B', outcome: 'deferred', reason: 'chatgpt_still_streaming' });
  const list = chrome.store[DIAGNOSTICS_KEY];
  assert.equal(list.length, 2);
  assert.equal(list[0].count, 5);
  assert.equal(list[1].task_id, 'task_B');
  assert.equal(list[1].count, undefined, '不同任务单独一条');
});
