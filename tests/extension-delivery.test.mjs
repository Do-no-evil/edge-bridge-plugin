import assert from 'node:assert/strict';
import test from 'node:test';
import { DeliveryRunner } from '../extensions/chatgpt-aion-return/background/delivery.js';
import { TabChannel } from '../extensions/chatgpt-aion-return/background/tabs.js';
import { chatConversationId } from '../extensions/chatgpt-aion-return/shared/protocol.js';
import { renderReturnMessage } from '../extensions/chatgpt-aion-return/return-template.mjs';

/**
 * 投递状态机的 L1 测试。
 *
 * 这一层不连 Bridge，也不要有真 DOM：它回答的问题只有「页面对我说了这句话，
 * 我该把事件记成什么、下次还试不试」。端到端由 extension-controller 测试
 * 对着真 broker 覆盖，这里钉住的是那些很难在端到端里制造出来的分支：
 * service worker 被回收在中途、扩展刚更新页面没有内容脚本、事件属于别的项目。
 */

const CHAT = 'chatgpt_conversation_A1234567';
const PROJECT = 'project_alpha';
const TASK = 'task_A123456789';

function event(overrides = {}) {
  return {
    event_id: `br_evt_${'a'.repeat(32)}`,
    chatgpt_conversation_id: CHAT,
    project_key: PROJECT,
    task_id: TASK,
    message: renderReturnMessage(PROJECT, TASK, null, { goal: '验证', agent: 'claude', artifacts: [] }),
    auto_submit: false,
    status: 'queued',
    ...overrides,
  };
}

function binding(overrides = {}) {
  return {
    chatgptConversationId: CHAT, projectKey: PROJECT, aionuiConversationId: 'aionui_conv_A1234',
    agent: 'claude', status: 'active', autoSubmit: false, tabId: 7, ...overrides,
  };
}

function memoryStorage(initial = {}) {
  const store = structuredClone(initial);
  const journal = () => store.deliveryJournal || {};
  return {
    store,
    async read() {
      return {
        token: 'token', bindings: {}, killSwitch: false,
        connectPending: null, prefs: {}, ...structuredClone(store),
        journal: structuredClone(journal()),
      };
    },
    async setJournalEntry(id, entry) {
      store.deliveryJournal = { ...journal() };
      if (entry === null) delete store.deliveryJournal[id];
      else store.deliveryJournal[id] = entry;
    },
  };
}

function fakeClient({ events = [], onAck = null } = {}) {
  return {
    acks: [],
    requests: [],
    async request(path, options = {}) {
      this.requests.push({ path, options });
      if (path.startsWith('/v1/events?')) {
        // Bridge 现在会把 queued 和 prepared 两种交出来；prepared 只是说正文
        // 可能已经写进输入框。这里按 status 取第一条可投递的，和 Bridge 一致。
        return {
          event: events.find((item) => item.status === 'queued' || item.status === 'prepared') || null,
          events,
        };
      }
      if (path.endsWith('/ack')) {
        this.acks.push({ path, body: options.body });
        onAck?.(options.body);
        return { ok: true };
      }
      throw new Error(`unexpected_request:${path}`);
    },
  };
}

function fakeTabs({ ready, delivery, observe, submitDraft, listener = true, contentScript = true } = {}) {
  return {
    delivered: [],
    submitted: [],
    async resolve(chatId, b) { return b?.tabId ? { id: b.tabId, url: `https://chatgpt.com/c/${chatId}` } : null; },
    async ensureContentScript() { return { ok: contentScript, reason: contentScript ? null : 'reinject_failed' }; },
    async hasListener() { return listener; },
    async message(tabId, payload) {
      if (payload.type === 'BRIDGE_READY') return typeof ready === 'function' ? ready() : ready;
      if (payload.type === 'BRIDGE_DELIVERY') {
        this.delivered.push(payload);
        return typeof delivery === 'function' ? delivery(payload) : delivery;
      }
      if (payload.type === 'BRIDGE_SUBMIT_DRAFT') {
        this.submitted.push(payload);
        return typeof submitDraft === 'function' ? submitDraft(payload) : submitDraft;
      }
      if (payload.type === 'BRIDGE_OBSERVE') return typeof observe === 'function' ? observe(payload) : observe;
      return undefined;
    },
  };
}

const READY_OK = { available: true, streaming: false, draftPresent: false };
const FILLED = { status: 'filled', baseline: { userCount: 0, assistantIds: [], at: 1 } };

function runner({ events, storage = memoryStorage(), tabs, client, now = () => 1_000_000, canDeliver } = {}) {
  return new DeliveryRunner({
    client: client || fakeClient({ events }),
    storage,
    tabs,
    now,
    ...(canDeliver ? { canDeliver } : {}),
  });
}

test('a draft already in the composer is submitted without being written a second time', async () => {
  // 上一轮写入正文后停在 prepared（自动发送当时是关的）。这一轮打开了自动
  // 发送：正文已经在输入框里，只该补「点发送」这一步。重写一遍会在用户正看着
  // 的输入框里掀一次内容，还可能把他补的字覆盖掉。
  const pending = event({ auto_submit: true });
  const storage = memoryStorage({
    deliveryJournal: { [pending.event_id]: { status: 'prepared', updatedAt: new Date(1_000_000).toISOString() } },
  });
  const tabs = fakeTabs({
    ready: { available: true, streaming: false, draftPresent: true, draftIsOurs: true, draftMatchesEvent: true },
    submitDraft: { status: 'submitted', baseline: { userCount: 1, assistantIds: [], at: 2 } },
  });
  const client = fakeClient({ events: [pending] });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding({ autoSubmit: true }));
  assert.equal(result.outcome, 'sent');
  assert.equal(tabs.delivered.length, 0, '不许重新写一遍正文');
  assert.equal(tabs.submitted.length, 1);
  assert.deepEqual(client.acks.map((ack) => ack.body.status), ['uncertain', 'sent']);
});

test('a prepared draft that is already in the page is acknowledged as sent when a human sent it', async () => {
  const pending = event();
  const baseline = { userCount: 1, assistantIds: ['m-old-1234'], at: 1 };
  const storage = memoryStorage({
    deliveryJournal: {
      [pending.event_id]: { status: 'prepared', pendingReply: { baseline, sentText: pending.message, startedAt: 1 }, updatedAt: new Date(1_000_000).toISOString() },
    },
  });
  const tabs = fakeTabs({
    ready: { available: true, streaming: false, draftPresent: true, draftIsOurs: true, draftMatchesEvent: true },
    observe: { available: true, user_seen: true, reply_seen: false, reply_complete: false },
  });
  const client = fakeClient({ events: [pending] });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding());
  assert.equal(result.outcome, 'sent', '用户手工发送过就是送达，不能永远停在 prepared');
  assert.equal(storage.store.deliveryJournal[pending.event_id].status, 'sent');
  assert.equal(client.acks.at(-1).body.status, 'sent');
});

test('a prepared draft nobody sent leaves the event resumable instead of acknowledging it again', async () => {
  const pending = event();
  const baseline = { userCount: 0, assistantIds: [], at: 1 };
  const storage = memoryStorage({
    deliveryJournal: {
      [pending.event_id]: { status: 'prepared', pendingReply: { baseline, sentText: pending.message, startedAt: 1 }, updatedAt: new Date(1_000_000).toISOString() },
    },
  });
  const tabs = fakeTabs({
    ready: { available: true, streaming: false, draftPresent: true, draftIsOurs: true, draftMatchesEvent: true },
    observe: { available: true, user_seen: false },
  });
  const client = fakeClient({ events: [pending] });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding());
  assert.equal(result.outcome, 'already_prepared');
  assert.equal(client.acks.length, 0, '没有新事实就不要重复回执');
  assert.equal(storage.store.deliveryJournal[pending.event_id].status, 'prepared', '还停在同一处，可被下一轮接着处理');
});

test('a prepared event whose draft disappeared is delivered fresh', async () => {
  const pending = event({ auto_submit: true });
  const storage = memoryStorage({
    deliveryJournal: { [pending.event_id]: { status: 'prepared', updatedAt: new Date(1_000_000).toISOString() } },
  });
  const tabs = fakeTabs({
    ready: { available: true, streaming: false, draftPresent: false },
    delivery: { status: 'filled', baseline: { userCount: 0, assistantIds: [], at: 2 } },
  });
  const client = fakeClient({ events: [pending] });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding({ autoSubmit: true }));
  assert.equal(result.outcome, 'prepared', '草稿不在了就重新写一份');
  assert.equal(tabs.delivered.length, 1);
  assert.equal(tabs.submitted.length, 0);
});

test('a prepared event whose composer holds another event’s draft is delivered instead of waiting forever', async () => {
  // 实测到的卡死路径：输入框里留着一份**另一条任务**的回传草稿（上一轮没发出去）。
  // 只按「是不是回传模板」判断，这条事件就被判成「草稿已经在了」，每一轮都回
  // already_prepared，既不发出去也不再写正文——事件永远停在 prepared 并占住队首。
  const pending = event({ auto_submit: true });
  const storage = memoryStorage({
    deliveryJournal: { [pending.event_id]: { status: 'prepared', updatedAt: new Date(1_000_000).toISOString() } },
  });
  const tabs = fakeTabs({
    // 形状是回传模板，但不是这一条。
    ready: { available: true, streaming: false, draftPresent: true, draftIsOurs: true, draftMatchesEvent: false },
    delivery: { status: 'submitted', baseline: { userCount: 1, assistantIds: [], at: 2 } },
  });
  const client = fakeClient({ events: [pending] });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding({ autoSubmit: true }));
  assert.equal(result.outcome, 'sent');
  assert.equal(tabs.delivered.length, 1, '必须按全新投递写这一条的正文');
  assert.equal(tabs.submitted.length, 0, '不许把别人的草稿提交出去');
  // 页面据此先撤掉自己那份旧草稿再写新的：正文里的 task 号必须换成这一条。
  assert.ok(tabs.delivered[0].event.message.includes(TASK));
  assert.equal(storage.store.deliveryJournal[pending.event_id].status, 'sent');
});

test('auto-send off with another event’s draft in the composer replaces it instead of claiming prepared', async () => {
  // 同一个卡点在「只填入、不发送」下也要走通：草稿是别人的，就等于没有这一条的
  // 草稿，必须把它换成本条正文，而不是一直回 already_prepared。
  const pending = event();
  const storage = memoryStorage({
    deliveryJournal: { [pending.event_id]: { status: 'prepared', updatedAt: new Date(1_000_000).toISOString() } },
  });
  const tabs = fakeTabs({
    ready: { available: true, streaming: false, draftPresent: true, draftIsOurs: true, draftMatchesEvent: false },
    delivery: { status: 'filled', baseline: { userCount: 0, assistantIds: [], at: 2 } },
  });
  const client = fakeClient({ events: [pending] });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding());
  assert.equal(result.outcome, 'prepared');
  assert.equal(tabs.delivered.length, 1);
  assert.equal(storage.store.deliveryJournal[pending.event_id].status, 'prepared');
});

test('an interrupted send is reported as uncertain and never silently retried', async () => {
  // service worker 在「已声明开始发送」之后被回收：台账停在 inflight。
  const pending = event();
  const storage = memoryStorage({
    deliveryJournal: { [pending.event_id]: { status: 'inflight', updatedAt: new Date(1_000_000).toISOString() } },
  });
  const tabs = fakeTabs({ ready: READY_OK, delivery: FILLED });
  const client = fakeClient({ events: [pending] });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding());
  assert.equal(result.outcome, 'uncertain_from_inflight');
  assert.equal(tabs.delivered.length, 0);
  assert.equal(storage.store.deliveryJournal[pending.event_id].status, 'uncertain');
  assert.deepEqual(client.acks[0].body, { status: 'uncertain', reason: 'previous_delivery_result_unknown' });
});

test('an interrupted send whose message is already on the page is confirmed instead of doubted', async () => {
  // 同一次 SW 回收，但页面其实已经把这条回传渲染出来了：先核对页面，能证明
  // 送达就补记 sent，不留一条要人手清的结果不明。
  const pending = event();
  const baseline = { userCount: 1, assistantIds: ['m-old-1234'], at: 1 };
  const storage = memoryStorage({
    deliveryJournal: {
      [pending.event_id]: {
        status: 'inflight',
        pendingReply: { baseline, sentText: pending.message, startedAt: 1 },
        updatedAt: new Date(1_000_000).toISOString(),
      },
    },
  });
  const tabs = fakeTabs({
    ready: READY_OK,
    observe: { available: true, user_seen: true, reply_seen: false, reply_complete: false },
  });
  const client = fakeClient({ events: [pending] });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding());
  assert.equal(result.outcome, 'sent');
  assert.equal(tabs.delivered.length, 0, '页面里已经有这条消息，不再发第二条');
  assert.equal(client.acks.at(-1).body.status, 'sent');
});

test('an event for another project is flagged instead of being typed into this conversation', async () => {
  // 正文本身是合法回传，只是它属于另一个项目：这正是「这条对话现在绑的是
  // 另一个 AionUi 会话」时会发生的事。
  const foreign = event({
    project_key: 'other_project',
    message: renderReturnMessage('other_project', TASK, null, { goal: '验证', agent: 'claude', artifacts: [] }),
  });
  const storage = memoryStorage();
  const tabs = fakeTabs({ ready: READY_OK, delivery: FILLED });
  const client = fakeClient({ events: [foreign] });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding());
  assert.equal(result.outcome, 'needs_attention');
  assert.equal(result.reason, 'event_identity_mismatch');
  assert.equal(tabs.delivered.length, 0);
  assert.deepEqual(client.acks[0].body, { status: 'needs_attention', reason: 'event_identity_mismatch' });
});

test('a message that fails the shared template is not delivered', async () => {
  const tampered = event({ message: '【Bridge 自动回传】项目：project_alpha，任务：task_A123456789。改过的正文' });
  const storage = memoryStorage();
  const tabs = fakeTabs({ ready: READY_OK, delivery: FILLED });
  const client = fakeClient({ events: [tampered] });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding());
  assert.equal(result.outcome, 'no_event', '校验失败的事件等同于没有事件');
  assert.equal(tabs.delivered.length, 0);
});

test('a missing content script leaves the event queued; nothing is acked', async () => {
  const pending = event();
  const storage = memoryStorage();
  const tabs = fakeTabs({ ready: READY_OK, delivery: FILLED, contentScript: false });
  const client = fakeClient({ events: [pending] });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding());
  assert.equal(result.outcome, 'no_receiver');
  assert.equal(client.acks.length, 0);
  assert.equal(storage.store.deliveryJournal, undefined);
});

test('a transient composer problem keeps retrying; a permanent one asks for attention', async () => {
  const pending = event();
  const transient = await runner({
    storage: memoryStorage(), client: fakeClient({ events: [pending] }),
    tabs: fakeTabs({ ready: { available: false, transient: true }, delivery: FILLED }),
  }).run(CHAT, binding());
  assert.equal(transient.outcome, 'not_ready');

  const client = fakeClient({ events: [pending] });
  const permanent = await runner({
    storage: memoryStorage(), client,
    tabs: fakeTabs({ ready: { available: false, transient: false, reason: 'composer_unavailable' }, delivery: FILLED }),
  }).run(CHAT, binding());
  assert.equal(permanent.outcome, 'needs_attention');
  assert.equal(permanent.reason, 'composer_unavailable');
  assert.equal(client.acks[0].body.status, 'needs_attention');
});

test('streaming or a user draft defers without writing anything to the page', async () => {
  const pending = event();
  const streaming = fakeTabs({ ready: { available: true, streaming: true, draftPresent: false }, delivery: FILLED });
  const a = await runner({ storage: memoryStorage(), client: fakeClient({ events: [pending] }), tabs: streaming })
    .run(CHAT, binding());
  assert.deepEqual(a, { outcome: 'deferred', reason: 'chatgpt_still_streaming' });
  assert.equal(streaming.delivered.length, 0);

  const drafted = fakeTabs({ ready: { available: true, streaming: false, draftPresent: true, draftIsOurs: false }, delivery: FILLED });
  const b = await runner({ storage: memoryStorage(), client: fakeClient({ events: [pending] }), tabs: drafted })
    .run(CHAT, binding());
  assert.deepEqual(b, { outcome: 'deferred', reason: 'composer_has_user_draft' });
  assert.equal(drafted.delivered.length, 0);

  // 输入框里是我们自己上一轮留下的模板：可以覆盖，不算用户草稿。
  const ours = fakeTabs({ ready: { available: true, streaming: false, draftPresent: true, draftIsOurs: true }, delivery: FILLED });
  const c = await runner({ storage: memoryStorage(), client: fakeClient({ events: [pending] }), tabs: ours })
    .run(CHAT, binding());
  assert.equal(c.outcome, 'prepared');
});

test('the kill switch is re-read right before writing into the composer', async () => {
  const pending = event();
  let allowed = true;
  const tabs = fakeTabs({ ready: READY_OK, delivery: FILLED });
  const result = await runner({
    storage: memoryStorage(), client: fakeClient({ events: [pending] }), tabs,
    canDeliver: async () => allowed,
  }).run(CHAT, binding());
  assert.equal(result.outcome, 'prepared');

  allowed = false;
  const second = fakeTabs({ ready: READY_OK, delivery: FILLED });
  const blocked = await runner({
    storage: memoryStorage(), client: fakeClient({ events: [pending] }), tabs: second,
    canDeliver: async () => allowed,
  }).run(CHAT, binding());
  assert.deepEqual(blocked, { outcome: 'deferred', reason: 'delivery_paused' });
  assert.equal(second.delivered.length, 0);
});

test('auto-send is declared to Bridge before the click, so a crash cannot look like success', async () => {
  const pending = event({ auto_submit: true });
  const storage = memoryStorage();
  const order = [];
  const client = fakeClient({
    events: [pending],
    onAck: (body) => order.push(body.status),
  });
  const tabs = fakeTabs({ ready: READY_OK, delivery: () => {
    order.push('page');
    return { status: 'submitted', baseline: { userCount: 1, assistantIds: [], at: 2 } };
  } });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding({ autoSubmit: true }));
  assert.equal(result.outcome, 'sent');
  assert.deepEqual(order, ['uncertain', 'page', 'sent'], '先声明自动发送开始，再动作，最后报真实结果');
  assert.deepEqual(client.acks[0].body, { status: 'uncertain', reason: 'auto_send_started' });
});

test('auto-send needs both the event and the binding to allow it', async () => {
  const pending = event({ auto_submit: true });
  const tabs = fakeTabs({ ready: READY_OK, delivery: FILLED });
  await runner({ storage: memoryStorage(), client: fakeClient({ events: [pending] }), tabs })
    .run(CHAT, binding({ autoSubmit: false }));
  assert.equal(tabs.delivered[0].autoSubmit, false, '用户关掉的自动发送不能被事件自己打开');
});

test('a page that defers after the readiness check leaves no journal trace', async () => {
  const pending = event({ auto_submit: true });
  const storage = memoryStorage();
  const client = fakeClient({ events: [pending] });
  const tabs = fakeTabs({ ready: READY_OK, delivery: { status: 'deferred', reason: 'chatgpt_still_streaming' } });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding({ autoSubmit: true }));
  assert.equal(result.outcome, 'deferred');
  assert.equal(storage.store.deliveryJournal[pending.event_id], undefined, '事件回到队列，台账不留半条记录');
  // 已经声明过「开始自动发送」，页面却明确说没动手：事件必须回到队列，不能
  // 留下一条要人手清的结果不明。
  assert.deepEqual(client.acks.map((ack) => ack.body.status), ['uncertain', 'queued']);
});

test('a page that confirms nothing was sent rolls the event back to the queue', async () => {
  const pending = event({ auto_submit: true });
  const storage = memoryStorage();
  const client = fakeClient({ events: [pending] });
  const tabs = fakeTabs({
    ready: READY_OK,
    delivery: { status: 'not_sent', reason: 'send_control_unavailable' },
  });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding({ autoSubmit: true }));
  assert.deepEqual(result, { outcome: 'not_sent', reason: 'send_control_unavailable' });
  assert.deepEqual(client.acks.map((ack) => ack.body.status), ['uncertain', 'queued']);
  assert.equal(storage.store.deliveryJournal[pending.event_id].status, 'queued');
  assert.equal(storage.store.deliveryJournal[pending.event_id].sendFailures, 1);
});

test('repeated page-confirmed failures stop at the attempt cap instead of looping forever', async () => {
  const pending = event({ auto_submit: true });
  const storage = memoryStorage({
    deliveryJournal: {
      [pending.event_id]: { status: 'queued', sendFailures: 7, updatedAt: new Date(1_000_000).toISOString() },
    },
  });
  const client = fakeClient({ events: [pending] });
  const tabs = fakeTabs({ ready: READY_OK, delivery: { status: 'not_sent', reason: 'send_control_unavailable' } });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding({ autoSubmit: true }));
  assert.equal(result.outcome, 'needs_attention');
  assert.equal(result.reason, 'retry_limit_reached');
  assert.equal(storage.store.deliveryJournal[pending.event_id].status, 'needs_attention');
  assert.equal(client.acks.at(-1).body.status, 'needs_attention');
});

test('an uncertain event the user requeued by hand is delivered again', async () => {
  // 用户在弹窗里核对过页面，点了重排：Bridge 把它交回队列。扩展自己的不确定
  // 台账不能把人的决定顶回去。
  const pending = event();
  const storage = memoryStorage({
    deliveryJournal: { [pending.event_id]: { status: 'uncertain', updatedAt: new Date(1_000_000).toISOString() } },
  });
  const tabs = fakeTabs({ ready: READY_OK, delivery: FILLED });
  const client = fakeClient({ events: [pending] });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding());
  assert.equal(result.outcome, 'prepared');
  assert.equal(tabs.delivered.length, 1);
  assert.equal(storage.store.deliveryJournal[pending.event_id].status, 'prepared');
});

test('a send that the page cannot confirm is uncertain and is never re-sent automatically', async () => {
  const pending = event({ auto_submit: true });
  const storage = memoryStorage();
  const client = fakeClient({ events: [pending] });
  const tabs = fakeTabs({ ready: READY_OK, delivery: { status: 'unknown', reason: 'message_not_rendered' } });
  const first = await runner({ storage, tabs, client }).run(CHAT, binding({ autoSubmit: true }));
  assert.equal(first.outcome, 'uncertain');
  assert.deepEqual(client.acks.map((ack) => ack.body.status), ['uncertain', 'uncertain']);

  // 之后 Bridge 上这条事件是 uncertain，不会再交给扩展（只有 queued / prepared
  // 会被交出来）。不重发是 Bridge 与扩展两边共同保证的。
  const second = await runner({ storage, tabs, client: fakeClient({ events: [{ ...pending, status: 'uncertain' }] }) })
    .run(CHAT, binding({ autoSubmit: true }));
  assert.equal(second.outcome, 'no_event');
  assert.equal(tabs.delivered.length, 1, '结果不明的事件不会被自动重发');
});

test('an uncertain event is confirmed as sent once the page shows the message', async () => {
  const pending = event({ auto_submit: true });
  const baseline = { userCount: 1, assistantIds: ['m-old-1234'], at: 1 };
  const storage = memoryStorage({
    deliveryJournal: {
      [pending.event_id]: {
        status: 'uncertain',
        pendingReply: { baseline, sentText: pending.message, startedAt: 999_000 },
        updatedAt: new Date(999_000).toISOString(),
      },
    },
  });
  const tabs = fakeTabs({
    observe: { available: true, user_seen: true, reply_seen: false, reply_complete: false },
  });
  const client = fakeClient({ events: [{ ...pending, status: 'uncertain' }] });
  const result = await runner({ storage, tabs, client }).observeReplies(CHAT, binding());
  assert.equal(result.observed, 1);
  assert.equal(client.acks[0].body.status, 'sent');
  assert.equal(storage.store.deliveryJournal[pending.event_id].pendingReply.sentText, pending.message);
});

test('the baseline travels with the journal so a reply can be attributed later', async () => {
  const pending = event();
  const storage = memoryStorage();
  const tabs = fakeTabs({
    ready: READY_OK,
    delivery: { status: 'filled', baseline: { userCount: 2, assistantIds: ['m-old-1234'], at: 5 } },
  });
  await runner({ storage, tabs, client: fakeClient({ events: [pending] }) }).run(CHAT, binding());
  const entry = storage.store.deliveryJournal[pending.event_id];
  assert.equal(entry.status, 'prepared');
  assert.deepEqual(entry.pendingReply.baseline, { userCount: 2, assistantIds: ['m-old-1234'], at: 5 });
  assert.equal(entry.pendingReply.sentText, pending.message);
});

test('a page that answers neither way is uncertain, never sent', async () => {
  const pending = event({ auto_submit: true });
  const storage = memoryStorage();
  const client = fakeClient({ events: [pending] });
  const tabs = fakeTabs({ ready: READY_OK, delivery: undefined });
  const result = await runner({ storage, tabs, client }).run(CHAT, binding({ autoSubmit: true }));
  assert.equal(result.outcome, 'uncertain');
  assert.equal(storage.store.deliveryJournal[pending.event_id].status, 'uncertain');
});

test('a resolved tab that is no longer on the conversation stops before any request', async () => {
  const client = fakeClient({ events: [event()] });
  // 绑定里记的标签还开着、只是导航走了：等它自己回来，不需要人动手。
  const tabs = {
    async get(id) { return id === 7 ? { id: 7, url: 'https://chatgpt.com/' } : null; },
    async resolve() { return null; },
  };
  const result = await runner({ storage: memoryStorage(), tabs, client }).run(CHAT, binding());
  assert.equal(result.outcome, 'no_tab');
  assert.equal(result.reason, 'no_tab_detached', '标签还在，与「标签被关掉」分开记');
  assert.equal(client.requests.length, 0, '找不到标签页就不去打扰 Bridge');

  // 标签确实被关掉了：同一句 no_tab 里看不出区别，诊断能。
  const closed = await runner({
    storage: memoryStorage(), client,
    tabs: { async get() { return null; }, async resolve() { return null; } },
  }).run(CHAT, binding());
  assert.equal(closed.reason, 'no_tab');
});

test('reply observation only reports what the page actually rendered', async () => {
  const sent = event();
  const storage = memoryStorage({
    deliveryJournal: {
      [sent.event_id]: {
        status: 'sent',
        pendingReply: { baseline: { userCount: 1, assistantIds: ['m-old-1234'], at: 1 }, sentText: sent.message, startedAt: 999_000 },
        updatedAt: new Date(999_000).toISOString(),
      },
    },
  });
  const facts = [
    { available: true, user_seen: false, reply_seen: false, reply_complete: false },
    {
      available: true, user_seen: true, reply_seen: true, reply_complete: false,
      reply_message_id: 'm-new-5678', reply_text: '还没写完', reply_code_blocks: [],
    },
    {
      available: true, user_seen: true, reply_seen: true, reply_complete: true,
      reply_message_id: 'm-new-5678', reply_text: '完成', reply_code_blocks: [{ language: 'text', text: '{}' }],
    },
  ];
  let index = 0;
  const tabs = fakeTabs({ observe: () => facts[Math.min(index, facts.length - 1)] });
  const client = fakeClient({ events: [{ ...sent, status: 'sent' }] });
  const delivery = runner({ storage, tabs, client, now: () => 1_000_000 });

  await delivery.observeReplies(CHAT, binding());
  assert.equal(client.acks.length, 0, '消息还没出现在页面上，什么都不记');
  assert.ok(storage.store.deliveryJournal[sent.event_id].pendingReply, '基线留着继续观察');

  index = 1;
  await delivery.observeReplies(CHAT, binding());
  assert.equal(client.acks[0].body.reply.reply_complete, false, '看到了，但没写完');
  assert.equal(storage.store.deliveryJournal[sent.event_id].pendingReply.sentText, sent.message);

  index = 2;
  await delivery.observeReplies(CHAT, binding());
  const ack = client.acks.at(-1).body;
  assert.deepEqual(ack.reply, {
    user_seen: true, reply_seen: true, reply_complete: true,
    reply_message_id: 'm-new-5678', reply_text: '完成',
    reply_code_blocks: [{ language: 'text', text: '{}' }],
  });
  assert.equal(storage.store.deliveryJournal[sent.event_id].pendingReply, undefined, '完整回复之后不再问页面');
});

test('the reply stage is only recorded once the page really shows a new reply', async () => {
  // 时间线里第 10 环节过去永远停在 `none`：提交那一刻 ChatGPT 还没开始回答，
  // 那时写下的必然是 none，而真正看到回复的观察循环一条也不记。三轮 ZIP 验收
  // 的诊断就这样停在 `none` 上，实际几十秒后回复就到了。
  const sent = event();
  const startedAt = 999_000;
  const storage = memoryStorage({
    deliveryJournal: {
      [sent.event_id]: {
        status: 'sent',
        pendingReply: { baseline: { userCount: 1, assistantIds: [], at: 1 }, sentText: sent.message, startedAt },
        updatedAt: new Date(startedAt).toISOString(),
      },
    },
  });
  const facts = [
    { available: true, user_seen: true, reply_seen: false, reply_complete: false },
    { available: true, user_seen: true, reply_seen: true, reply_complete: true, reply_message_id: 'm-new-5678', reply_text: '完成' },
  ];
  const recorded = [];
  const diagnostics = { record: (entry) => { recorded.push(entry); return Promise.resolve(); } };
  let index = 0;
  const tabs = fakeTabs({ observe: () => facts[index] });
  const client = fakeClient({ events: [{ ...sent, status: 'sent' }] });
  const delivery = runner({ storage, tabs, client, now: () => startedAt + 60_000 });
  delivery.diagnostics = diagnostics;

  await delivery.observeReplies(CHAT, binding());
  assert.equal(recorded.length, 0, '回复还没出现，不记第 10 环节');

  index = 1;
  await delivery.observeReplies(CHAT, binding());
  assert.deepEqual(
    recorded.map((entry) => [entry.stage, entry.outcome, entry.taskId]),
    [['reply_observed', 'complete', TASK]],
    '看到完整回复才记，并带上 task_id',
  );
});

test('observation stops asking after its window instead of polling a background tab forever', async () => {
  const sent = event();
  const startedAt = 1_000;
  const storage = memoryStorage({
    deliveryJournal: {
      [sent.event_id]: {
        status: 'sent',
        pendingReply: { baseline: { userCount: 0, assistantIds: [], at: 1 }, sentText: sent.message, startedAt },
        updatedAt: new Date(startedAt).toISOString(),
      },
    },
  });
  let asked = 0;
  const tabs = fakeTabs({ observe: () => { asked += 1; return { available: true, user_seen: true }; } });
  const client = fakeClient({ events: [{ ...sent, status: 'sent' }] });
  // 窗口是 30 分钟。
  await runner({ storage, tabs, client, now: () => startedAt + 31 * 60_000 }).observeReplies(CHAT, binding());
  assert.equal(asked, 0);
  assert.equal(storage.store.deliveryJournal[sent.event_id].pendingReply, undefined);
  assert.equal(client.acks.length, 0, '放弃观察不等于记一条假的回复');
});

test('tabs already on the conversation are reused; a stale tab id is replaced by discovery', async () => {
  const chrome = {
    tabs: {
      async get(id) {
        if (id === 3) return { id: 3, url: 'https://chatgpt.com/c/some_other_chat_id' };
        if (id === 7) return { id: 7, url: `https://chatgpt.com/c/${CHAT}` };
        throw new Error('no_tab');
      },
      async query() { return [{ id: 7, url: `https://chatgpt.com/c/${CHAT}` }, { id: 3, url: 'https://chatgpt.com/c/some_other_chat_id' }]; },
      async sendMessage() {},
    },
    scripting: { async executeScript() {} },
  };
  const channel = new TabChannel(chrome, { timeoutMs: 50 });
  assert.equal((await channel.resolve(CHAT, { tabId: 7 }))?.id, 7);
  // 存储里记的标签页已经导航到别的对话：必须重新找，不能把回传送过去。
  assert.equal((await channel.resolve(CHAT, { tabId: 3 }))?.id, 7);
  assert.equal(await channel.resolve('chatgpt_conversation_missing', { tabId: 3 }), null);
});

test('a tab with no answer and no frozen field is a probe timeout, not a freeze', async () => {
  const chrome = {
    tabs: { async get() { return { id: 7, url: `https://chatgpt.com/c/${CHAT}` }; }, async query() { return []; }, async sendMessage() {} },
    scripting: { async executeScript() {} },
  };
  const channel = new TabChannel(chrome, { timeoutMs: 20 });
  // 监听还在但永远不回：probe 返回 null，ensureContentScript 不再多等一次。
  chrome.tabs.sendMessage = () => new Promise(() => {});
  assert.equal(await channel.probe(7), null);
  // 没应答必须与「没挂监听」分开：前者等它自己醒来，后者才该补注入。
  // 但「等不到应答」不等于「被冻结」——标签页没报 frozen，就只能记超时。
  assert.deepEqual(await channel.ensureContentScript(7), { ok: false, reason: 'probe_timeout' });
});

test('a tab that lost its content script gets it injected exactly once', async () => {
  let injected = 0;
  let listening = false;
  const chrome = {
    tabs: {
      async get() { return { id: 7, url: `https://chatgpt.com/c/${CHAT}` }; },
      async query() { return []; },
      async sendMessage() {
        if (!listening) throw new Error('Receiving end does not exist.');
        return { ok: true };
      },
    },
    scripting: {
      async executeScript(options) {
        injected += 1;
        assert.deepEqual(options.files, ['content/chatgpt-adapter.js', 'content/generated-file-fetch.js', 'content/content-entry.js']);
        listening = true;
      },
    },
  };
  const channel = new TabChannel(chrome, { timeoutMs: 50 });
  assert.deepEqual(await channel.ensureContentScript(7), { ok: true, reason: null });
  assert.equal(injected, 1);
  // 已经通了就不再注入。
  assert.deepEqual(await channel.ensureContentScript(7), { ok: true, reason: null });
  assert.equal(injected, 1);
});

test('url parsing refuses lookalike hosts and paths', () => {
  assert.equal(chatConversationId(`https://chatgpt.com/c/${CHAT}`), CHAT);
  assert.equal(chatConversationId(`https://www.chatgpt.com/c/${CHAT}/`), CHAT);
  assert.equal(chatConversationId('https://chatgpt.com.evil.example/c/chatgpt_conversation_A1234567'), null);
  assert.equal(chatConversationId('https://chatgpt.com/c'), null);
  assert.equal(chatConversationId('not a url'), null);
});
