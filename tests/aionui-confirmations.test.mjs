import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  confirmConversationRequest,
  listPendingConfirmations,
  normalizeConfirmation,
  resolveGrantValues,
  safeActionText,
} from '../src/aionui-confirmations.mjs';
import { approvalEventIdFor } from '../src/approval-feishu-card.mjs';

const CID = 'ff1b64aa';
const CSRF = 'b'.repeat(64);

function storeOf(cookies = [
  { name: 'aionui-webhost-session', value: 'web' },
  { name: 'aionui-session', value: 'sess' },
]) {
  return { load: async () => ({ version: 1, cookies }) };
}

function jsonResponse(status, body, setCookies = []) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { getSetCookie: () => setCookies },
    async json() { return body; },
  };
}

function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const parsed = new URL(url);
    calls.push({ path: parsed.pathname, method: init.method || 'GET', headers: init.headers || {}, body: init.body });
    const key = `${init.method || 'GET'} ${parsed.pathname}`;
    const handler = routes[key];
    if (!handler) throw new Error(`unexpected ${key}`);
    return handler(parsed, init);
  };
  impl.calls = calls;
  return impl;
}

const CSRF_ROUTE = ['GET /api/conversations', () => jsonResponse(200, {}, [`aionui-csrf-token=${CSRF}; Path=/`])];

test('a pending confirmation is reduced to what a card may show', () => {
  const normalized = normalizeConfirmation({
    call_id: 'call_abc',
    msg_id: 'msg_abc',
    data: {
      title: 'Run lark-cli docs +create',
      reason: 'private reason',
      scope: 'private scope',
      risk: 'high-risk-write',
      options: [{ value: 'proceed_once' }, { value: 'proceed_always_tool' }, { value: 'cancel' }],
      tool_call: { tool_call_id: 'call_abc', raw_input: { command: 'SECRET BODY' } },
    },
  });
  assert.equal(normalized.call_id, 'call_abc');
  assert.equal(normalized.msg_id, 'msg_abc');
  assert.equal(normalized.title, 'Run lark-cli docs +create');
  assert.deepEqual(normalized.options, ['proceed_once', 'proceed_always_tool', 'cancel']);
  // 卡片是外发内容：reason/scope/raw_input 一律不出去。
  const rendered = JSON.stringify(normalized);
  assert.doesNotMatch(rendered, /private reason|private scope|SECRET BODY/u);
});

test('responses with no usable call_id are dropped rather than half-rendered', () => {
  assert.equal(normalizeConfirmation({ data: { title: 'x' } }), null);
  assert.equal(normalizeConfirmation({ call_id: '../../etc/passwd', data: { title: 'x' } }), null);
  assert.equal(normalizeConfirmation(null), null);
});

test('grant values are chosen only from the options the agent actually offered', () => {
  assert.deepEqual(
    resolveGrantValues(['proceed_once', 'proceed_always_tool', 'cancel']),
    { approve_once: 'proceed_once', approve_always: 'proceed_always_tool', deny: 'cancel' },
  );
  // 只给了「同意一次」：绝不把「总是允许」凑一个值出来。
  assert.deepEqual(
    resolveGrantValues(['proceed_once', 'cancel']),
    { approve_once: 'proceed_once', approve_always: null, deny: 'cancel' },
  );
  // 认不出的字样一律不映射。`reject` 不在此列：它是 AionUi 实际下发的值。
  assert.deepEqual(
    resolveGrantValues(['accept', 'dismiss']),
    { approve_once: null, approve_always: null, deny: null },
  );
  // AionUi ACP 实际下发的选项值（2026-11-26 只读核对）。单次允许是 `allow`，
  // 拒绝是 `reject`；漏掉它们会让卡片按钮成为死按钮。
  assert.deepEqual(
    resolveGrantValues(['allow', 'allow_always', 'reject']),
    { approve_once: 'allow', approve_always: 'allow_always', deny: 'reject' },
  );
});

test('listPendingConfirmations reads the real endpoint and reports unpaired state', async () => {
  const fetchImpl = fakeFetch({
    [`GET /api/conversations/${CID}/confirmations`]: () => jsonResponse(200, { success: true, data: [{
      call_id: 'call_1', msg_id: 'msg_1', data: { title: 'Edit file', options: [{ value: 'proceed_once' }] },
    }] }),
  });
  const result = await listPendingConfirmations({ store: storeOf(), conversationId: CID, fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].call_id, 'call_1');

  assert.deepEqual(
    await listPendingConfirmations({ store: storeOf([]), conversationId: CID, fetchImpl }),
    { ok: false, reason: 'not_paired' },
  );
  assert.deepEqual(
    await listPendingConfirmations({ store: storeOf(), conversationId: '../x', fetchImpl }),
    { ok: false, reason: 'invalid_conversation_id' },
  );
});

test('confirm posts CSRF, msg_id, value and always_allow exactly like the AionUi UI', async () => {
  const fetchImpl = fakeFetch({
    ...Object.fromEntries([CSRF_ROUTE]),
    [`POST /api/conversations/${CID}/confirmations/call_1/confirm`]: () => jsonResponse(200, { success: true }),
  });
  const result = await confirmConversationRequest({
    store: storeOf(), conversationId: CID, callId: 'call_1', msgId: 'msg_1',
    value: 'proceed_once', alwaysAllow: false, fetchImpl,
  });
  assert.equal(result.ok, true);
  const post = fetchImpl.calls.find((call) => call.method === 'POST');
  assert.equal(post.headers['x-csrf-token'], CSRF);
  assert.match(post.headers.cookie, new RegExp(`aionui-csrf-token=${CSRF}`, 'u'));
  assert.deepEqual(JSON.parse(post.body), { msg_id: 'msg_1', data: { value: 'proceed_once' }, always_allow: false });
});

test('msg_id is always sent, empty string included — omitting it is a 400', async () => {
  // 现场事故：飞书按钮点下去，AionUi 回 400 "Invalid JSON request body."。
  // 原因是拿不到 msg_id 时代码把整个键省掉了，而后端把 msg_id 当必填字段
  // （实测缺键 400、空串 200）。这条断言锁死「键必须在」。
  const fetchImpl = fakeFetch({
    ...Object.fromEntries([CSRF_ROUTE]),
    [`POST /api/conversations/${CID}/confirmations/call_1/confirm`]: () => jsonResponse(200, { success: true }),
  });
  const result = await confirmConversationRequest({
    store: storeOf(), conversationId: CID, callId: 'call_1', msgId: null,
    value: 'proceed_once', fetchImpl,
  });
  assert.equal(result.ok, true);
  const post = fetchImpl.calls.find((call) => call.method === 'POST');
  const body = JSON.parse(post.body);
  assert.equal('msg_id' in body, true, 'the key must exist even when we have no msg_id');
  assert.equal(body.msg_id, '');
  assert.deepEqual(body.data, { value: 'proceed_once' });
});

test('a missing CSRF token aborts before any approval is submitted', async () => {
  const fetchImpl = fakeFetch({
    'GET /api/conversations': () => jsonResponse(200, {}, []),
  });
  const result = await confirmConversationRequest({
    store: storeOf(), conversationId: CID, callId: 'call_1', value: 'proceed_once', fetchImpl,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'csrf_unavailable');
  assert.equal(fetchImpl.calls.some((call) => call.method === 'POST'), false);
});

test('a rejected approval is reported as rejected, never as applied', async () => {
  const fetchImpl = fakeFetch({
    ...Object.fromEntries([CSRF_ROUTE]),
    [`POST /api/conversations/${CID}/confirmations/call_1/confirm`]: () => jsonResponse(409, { error: 'gone' }),
  });
  const result = await confirmConversationRequest({
    store: storeOf(), conversationId: CID, callId: 'call_1', value: 'proceed_once', fetchImpl,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'confirm_rejected');
  assert.equal(result.http_status, 409);
});

test('invalid identifiers and values are refused without touching the network', async () => {
  const fetchImpl = fakeFetch({});
  for (const input of [
    { conversationId: '../etc', callId: 'call_1', value: 'proceed_once' },
    { conversationId: CID, callId: 'a/b', value: 'proceed_once' },
    { conversationId: CID, callId: 'call_1', value: '' },
    { conversationId: CID, callId: 'call_1', value: 'x'.repeat(65) },
  ]) {
    const result = await confirmConversationRequest({ store: storeOf(), fetchImpl, ...input });
    assert.equal(result.ok, false);
  }
  assert.equal(fetchImpl.calls.length, 0);
});

test('the card event id is derived from conversation + call id, and stable', () => {
  const id = approvalEventIdFor(CID, 'call_1');
  assert.match(id, /^approval_[a-f0-9]{24}$/u);
  assert.equal(id, approvalEventIdFor(CID, 'call_1'));
  assert.notEqual(id, approvalEventIdFor(CID, 'call_2'));
  assert.notEqual(id, approvalEventIdFor('other', 'call_1'));
});

test('action text is redacted before it can leave the machine', () => {
  assert.equal(safeActionText('token=abcdef1234567890 secret'), 'token=[redacted] secret');
  assert.equal(safeActionText('/Users/example/project/file.txt'), '~/project/file.txt');
  assert.equal(safeActionText('https://x.test/a?token=1'), 'https://x.test/a?[redacted]');
  assert.equal(safeActionText('   '), null);
  assert.equal(safeActionText('x'.repeat(300)).length, 240);
});
