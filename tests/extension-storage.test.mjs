import assert from 'node:assert/strict';
import test from 'node:test';
import { ExtensionStorage, STORAGE_KEYS } from '../extensions/chatgpt-aion-return/shared/storage.js';

/**
 * 本地存储的迁移与裁剪。
 *
 * 扩展升级不会清空 chrome.storage.local：上一版写进去的凭据、绑定缓存、投递
 * 台账都还在。新代码读到的必须是它能理解的形状，否则一条被用户暂停的绑定
 * 会因为 `status` 缺失被当成正常投递。
 */

function memoryChrome(initial = {}) {
  const store = structuredClone(initial);
  return {
    store,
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
        async setAccessLevel(options) { this.accessLevel = options; },
      },
    },
  };
}

test('a binding cached by the previous version keeps its pause state after the upgrade', async () => {
  const chrome = memoryChrome({
    [STORAGE_KEYS.bindings]: {
      chatgpt_conversation_A1234567: {
        chatgptConversationId: 'chatgpt_conversation_A1234567',
        aionuiConversationId: 'aionui_conv_A1234',
        projectKey: 'Alpha', paused: true, autoSubmit: true,
      },
      chatgpt_conversation_B1234567: {
        chatgptConversationId: 'chatgpt_conversation_B1234567',
        aionuiConversationId: 'aionui_conv_B1234',
        projectKey: 'Alpha', paused: false,
      },
    },
  });
  const storage = new ExtensionStorage(chrome);
  await storage.init();
  const state = await storage.read();
  assert.equal(state.bindings.chatgpt_conversation_A1234567.status, 'paused');
  assert.equal(state.bindings.chatgpt_conversation_B1234567.status, 'active');
  assert.equal(state.bindings.chatgpt_conversation_A1234567.autoSubmit, true, '其它字段原样保留');
  assert.equal(chrome.storage.local.accessLevel.accessLevel, 'TRUSTED_CONTEXTS',
    '内容脚本不该读得到设备 token');
});

test('migration is idempotent and leaves already-migrated records alone', async () => {
  const chrome = memoryChrome({
    [STORAGE_KEYS.bindings]: {
      a: { chatgptConversationId: 'a', status: 'active', paused: true },
    },
  });
  const storage = new ExtensionStorage(chrome);
  await storage.init();
  await storage.init();
  assert.deepEqual(chrome.store[STORAGE_KEYS.bindings].a, { chatgptConversationId: 'a', status: 'active', paused: true });
});

test('writing one binding never drops another conversation record', async () => {
  const chrome = memoryChrome({
    [STORAGE_KEYS.bindings]: {
      a: { chatgptConversationId: 'a', status: 'active' },
      b: { chatgptConversationId: 'b', status: 'active' },
    },
  });
  const storage = new ExtensionStorage(chrome);
  await storage.init();
  await storage.setBinding('a', null);
  const state = await storage.read();
  assert.equal(state.bindings.a, undefined);
  assert.deepEqual(state.bindings.b, { chatgptConversationId: 'b', status: 'active' });
});

test('concurrent journal writes never drop each other’s entry', async () => {
  // 实测到的现象：同一条事件的台账在 10 条与 9 条之间反复横跳——两处同时
  // 「读整表 → 改自己那条 → 写回整表」，后写的把先写那条整个抹掉，于是下一轮
  // 又当「没投递过」重走一遍。写入必须串行。
  const chrome = memoryChrome({ [STORAGE_KEYS.journal]: {} });
  // 真 storage.local 的读写之间有真实延迟；这里显式放大它，让并发交错一定发生。
  const rawGet = chrome.storage.local.get;
  const rawSet = chrome.storage.local.set;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 2));
  chrome.storage.local.get = async (key) => { await tick(); return rawGet(key); };
  chrome.storage.local.set = async (value) => { await tick(); return rawSet(value); };
  const storage = new ExtensionStorage(chrome, { now: () => Date.parse('2026-11-25T06:00:00Z') });
  await storage.init();

  const ids = Array.from({ length: 8 }, (_, index) => `br_evt_${String(index).padStart(32, '0')}`);
  await Promise.all(ids.map((id) => storage.setJournalEntry(id, {
    status: 'inflight',
    updatedAt: '2026-11-25T06:00:00.000Z',
  })));

  const journal = chrome.store[STORAGE_KEYS.journal];
  for (const id of ids) assert.ok(journal[id], `${id} 的台账被并发写入覆盖掉了`);
  assert.equal(Object.keys(journal).length, ids.length);
});

test('the journal keeps only recent entries and never grows without bound', async () => {
  const now = Date.parse('2026-11-24T00:00:00Z');
  const journal = {};
  for (let index = 0; index < 60; index += 1) {
    journal[`br_evt_${String(index).padStart(32, '0')}`] = {
      status: 'sent',
      updatedAt: new Date(now - index * 60_000).toISOString(),
    };
  }
  // 一条 30 天前的记录：过期就该被裁掉，不该跟着台账一直写。
  journal.br_evt_old = { status: 'sent', updatedAt: new Date(now - 30 * 86_400_000).toISOString() };
  const chrome = memoryChrome({ [STORAGE_KEYS.journal]: journal });
  const storage = new ExtensionStorage(chrome, { now: () => now });
  await storage.init();
  await storage.setJournalEntry('br_evt_new', { status: 'prepared', updatedAt: new Date(now).toISOString() });
  const stored = chrome.store[STORAGE_KEYS.journal];
  assert.equal(stored.br_evt_old, undefined);
  assert.ok(Object.keys(stored).length <= 2000);
  assert.equal(stored.br_evt_new.status, 'prepared');
});

test('an unknown or malformed store never crashes the controller', async () => {
  const chrome = memoryChrome({
    [STORAGE_KEYS.token]: 42,
    [STORAGE_KEYS.bindings]: ['not', 'an', 'object'],
    [STORAGE_KEYS.journal]: 'nope',
    [STORAGE_KEYS.killSwitch]: 'yes',
  });
  const storage = new ExtensionStorage(chrome);
  await storage.init();
  const state = await storage.read();
  assert.deepEqual(state, {
    token: null, bindings: {}, journal: {}, killSwitch: false, connectPending: null, prefs: {},
  });
});
