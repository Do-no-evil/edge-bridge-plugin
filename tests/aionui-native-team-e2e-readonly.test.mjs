import test from 'node:test';
import assert from 'node:assert/strict';
import { readAionUiNativeTeamE2EObservation } from '../src/aionui-native-team-e2e-readonly.mjs';
import { AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET as target } from '../src/aionui-native-team-e2e-observation.mjs';

const baseUrl = 'http://127.0.0.1:25808';

function activityItem(id, teamId = target.team_id) {
  return { kind: 'message', id, message: { id, team_id: teamId } };
}

function activityPayload(items = [], { nextCursor = null, hasMore = false, omitNextCursor = false } = {}) {
  return {
    success: true,
    data: { items, ...(omitNextCursor ? {} : { next_cursor: nextCursor }), has_more: hasMore },
  };
}

function wireMessage(overrides = {}) {
  return {
    id: 'reply_message_1',
    conversation_id: target.leader_conversation_id,
    msg_id: 'native_msg_1',
    type: 'text',
    content: { text: target.expected_reply },
    position: 'left',
    status: 'completed',
    hidden: false,
    created_at: Date.parse('2026-11-17T00:00:00.000Z'),
    ...overrides,
  };
}

function conversationPayload(items = [], {
  oldestCursor = null,
  newestCursor = null,
  hasMoreBefore = false,
  hasMoreAfter = false,
} = {}) {
  return {
    success: true,
    data: {
      items,
      oldest_cursor: oldestCursor,
      newest_cursor: newestCursor,
      has_more_before: hasMoreBefore,
      has_more_after: hasMoreAfter,
    },
  };
}

function fakeFetch(payloads, calls = []) {
  let index = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const entry = payloads[index++];
    if (entry instanceof Error) throw entry;
    if (!entry) throw new Error('unexpected extra GET');
    return {
      status: entry.status ?? 200,
      url: new URL(url).toString(),
      redirected: false,
      async json() { return entry.payload; },
    };
  };
  return fetchImpl;
}

function assertFixedGetCalls(calls) {
  assert.ok(calls.length <= 6);
  for (const { url, init } of calls) {
    assert.equal(url.origin, baseUrl);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    assert.equal(Object.hasOwn(init, 'body'), false);
    assert.equal(Object.hasOwn(init.headers, 'Cookie'), false);
    assert.equal(Object.hasOwn(init.headers, 'x-csrf-token'), false);
    assert.ok([
      `/api/teams/${target.team_id}/activity`,
      `/api/conversations/${target.leader_conversation_id}/messages`,
    ].includes(url.pathname));
  }
}

test('without an explicitly injected GET client, the adapter makes no request', async () => {
  const result = await readAionUiNativeTeamE2EObservation();
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'READONLY_CLIENT_REQUIRED');
  assert.equal(result.pagination_complete, false);
});

test('fixed exact reply candidate uses two fixed GETs and does not infer causality from backend_turn_id', async () => {
  const calls = [];
  const fetchImpl = fakeFetch([
    { payload: activityPayload([activityItem(target.message_id)]) },
    { payload: conversationPayload([wireMessage({
      backend_turn_id: target.run_id,
      content: {
        content: target.expected_reply,
        sender_backend: 'native',
        sender_conversation_id: target.leader_conversation_id,
        sender_name: 'Leader',
        teammate_message: false,
      },
    })]) },
  ], calls);
  const result = await readAionUiNativeTeamE2EObservation({ fetchImpl });

  assert.equal(result.status, 'observed');
  assert.equal(result.team_id, target.team_id);
  assert.equal(result.conversation_id, target.leader_conversation_id);
  assert.equal(result.message_id, target.message_id);
  assert.equal(result.run_id, target.run_id);
  assert.equal(result.original_message_matched, true);
  assert.equal(result.visible_exact_reply_candidate, true);
  assert.equal(result.causal_association_sufficient, false);
  assert.equal(result.pagination_complete, true);
  assert.equal(result.reason, 'REPLY_CANDIDATE_UNCORRELATED');
  assert.equal(calls.length, 2);
  assertFixedGetCalls(calls);
});

test('follows only server cursors within page limits and marks complete only after terminal pages', async () => {
  const calls = [];
  const cursor = { ts: 123, id: 'activity_cursor_1' };
  const fetchImpl = fakeFetch([
    { payload: activityPayload([], { nextCursor: cursor, hasMore: true }) },
    { payload: activityPayload([activityItem(target.message_id)]) },
    { payload: conversationPayload([], { oldestCursor: 'before_1', hasMoreBefore: true }) },
    { payload: conversationPayload([wireMessage()], { oldestCursor: 'before_2', hasMoreBefore: false }) },
  ], calls);
  const result = await readAionUiNativeTeamE2EObservation({ fetchImpl });

  assert.equal(result.status, 'observed');
  assert.equal(result.original_message_matched, true);
  assert.equal(result.visible_exact_reply_candidate, true);
  assert.equal(result.pagination_complete, true);
  assert.equal(calls.length, 4);
  assert.equal(calls[1].url.searchParams.get('kind'), 'message');
  assert.equal(calls[1].url.searchParams.get('limit'), '50');
  assert.equal(calls[1].url.searchParams.get('cursor_ts'), String(cursor.ts));
  assert.equal(calls[1].url.searchParams.get('cursor_id'), cursor.id);
  assert.equal(calls[1].url.searchParams.has('cursor'), false);
  assert.equal(calls[3].url.searchParams.get('limit'), '100');
  assert.equal(calls[3].url.searchParams.get('before'), 'before_1');
  assertFixedGetCalls(calls);
});

test('terminal activity permits an omitted cursor while a continuing page requires one', async () => {
  const terminalCalls = [];
  const terminal = await readAionUiNativeTeamE2EObservation({
    fetchImpl: fakeFetch([
      { payload: activityPayload([activityItem(target.message_id)], { omitNextCursor: true }) },
      { payload: conversationPayload([]) },
    ], terminalCalls),
  });
  assert.equal(terminal.status, 'observed');
  assert.equal(terminal.original_message_matched, true);
  assert.equal(terminal.pagination_complete, true);
  assert.equal(terminalCalls.length, 2);

  const continuingCalls = [];
  const continuing = await readAionUiNativeTeamE2EObservation({
    fetchImpl: fakeFetch([
      { payload: activityPayload([], { hasMore: true, omitNextCursor: true }) },
    ], continuingCalls),
  });
  assert.deepEqual([continuing.status, continuing.reason], ['unknown', 'ACTIVITY_SCHEMA_INVALID']);
  assert.equal(continuingCalls.length, 1);
});

test('caps each route at three pages and never treats an incomplete feed as complete', async () => {
  const calls = [];
  const payloads = [];
  for (let index = 1; index <= 3; index += 1) {
    payloads.push({ payload: activityPayload([], {
      nextCursor: { ts: index, id: `activity_${index}` }, hasMore: true,
    }) });
  }
  for (let index = 1; index <= 3; index += 1) {
    payloads.push({ payload: conversationPayload([], {
      oldestCursor: `before_${index}`, hasMoreBefore: true,
    }) });
  }
  const result = await readAionUiNativeTeamE2EObservation({ fetchImpl: fakeFetch(payloads, calls) });

  assert.equal(result.status, 'incomplete');
  assert.equal(result.pagination_complete, false);
  assert.equal(result.original_message_matched, null);
  assert.equal(result.visible_exact_reply_candidate, null);
  assert.equal(result.reason, 'PAGINATION_LIMIT_REACHED');
  assert.equal(calls.length, 6);
  assertFixedGetCalls(calls);
});

test('a failed GET stops immediately without retry', async () => {
  const calls = [];
  const result = await readAionUiNativeTeamE2EObservation({
    fetchImpl: fakeFetch([new Error('offline')], calls),
  });

  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'HTTP_FAILED');
  assert.equal(calls.length, 1);
});

test('unrelated messages are never returned or echoed', async () => {
  const privateText = 'unrelated private conversation body';
  const calls = [];
  const result = await readAionUiNativeTeamE2EObservation({
    fetchImpl: fakeFetch([
      { payload: activityPayload([activityItem('different_message')]) },
      { payload: conversationPayload([
        wireMessage({ id: 'unrelated_text', content: { text: privateText } }),
        wireMessage({ id: 'hidden_reply', hidden: true }),
      ]) },
    ], calls),
  });

  assert.equal(result.status, 'observed');
  assert.equal(result.original_message_matched, false);
  assert.equal(result.visible_exact_reply_candidate, false);
  assert.equal(result.pagination_complete, true);
  assert.equal(JSON.stringify(result).includes(privateText), false);
  assertFixedGetCalls(calls);
});

test('HTTP status and malformed conversation schema return unknown without extra reads', async () => {
  const rejectedCalls = [];
  const rejected = await readAionUiNativeTeamE2EObservation({
    fetchImpl: fakeFetch([{ status: 503, payload: {} }], rejectedCalls),
  });
  const malformedCalls = [];
  const malformed = await readAionUiNativeTeamE2EObservation({
    fetchImpl: fakeFetch([
      { payload: activityPayload([activityItem(target.message_id)]) },
      { payload: { success: true, data: { items: [] } } },
    ], malformedCalls),
  });

  assert.deepEqual([rejected.status, rejected.reason], ['unknown', 'HTTP_REJECTED']);
  assert.equal(rejectedCalls.length, 1);
  assert.deepEqual([malformed.status, malformed.reason], ['unknown', 'CONVERSATION_PAGINATION_SCHEMA_INVALID']);
  assert.equal(malformedCalls.length, 2);
});

test('pairedClient surface is GET-only and redirect responses are rejected', async () => {
  const calls = [];
  const backingFetch = fakeFetch([
    { payload: activityPayload([activityItem(target.message_id)]) },
    { payload: conversationPayload([wireMessage()]) },
  ]);
  const pairedClient = {
    async get(url, options) {
      calls.push({ url: new URL(url), options });
      return backingFetch(url, {
        method: options.method,
        redirect: options.redirect,
        credentials: 'omit',
        headers: { accept: 'application/json' },
      });
    },
    async post() { throw new Error('POST must never be called'); },
    async request() { throw new Error('generic request must never be called'); },
  };
  const result = await readAionUiNativeTeamE2EObservation({ pairedClient });

  assert.equal(result.visible_exact_reply_candidate, true);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.options.method, 'GET');
    assert.equal(call.options.redirect, 'manual');
    assert.ok([
      `/api/teams/${target.team_id}/activity`,
      `/api/conversations/${target.leader_conversation_id}/messages`,
    ].includes(call.url.pathname));
  }

  let redirectCalls = 0;
  const redirected = await readAionUiNativeTeamE2EObservation({
    fetchImpl: async () => {
      redirectCalls += 1;
      return { status: 302, redirected: true, url: 'http://127.0.0.1:25808/elsewhere', async json() { return {}; } };
    },
  });
  assert.deepEqual([redirected.status, redirected.reason], ['unknown', 'HTTP_REDIRECT_REJECTED']);
  assert.equal(redirectCalls, 1);
});
