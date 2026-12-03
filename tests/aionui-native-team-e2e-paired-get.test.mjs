import test from 'node:test';
import assert from 'node:assert/strict';
import { createAionUiNativeTeamE2EPairedGetClient } from '../src/aionui-native-team-e2e-paired-get.mjs';
import { readAionUiNativeTeamE2EObservation } from '../src/aionui-native-team-e2e-readonly.mjs';
import { AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET as target } from '../src/aionui-native-team-e2e-observation.mjs';

const baseUrl = 'http://127.0.0.1:25808';

function activityPayload(items = [], { nextCursor = null, hasMore = false } = {}) {
  return { success: true, data: { items, next_cursor: nextCursor, has_more: hasMore } };
}

function conversationPayload(items = [], { oldest = null, newest = null, before = false, after = false } = {}) {
  return {
    success: true,
    data: { items, oldest_cursor: oldest, newest_cursor: newest, has_more_before: before, has_more_after: after },
  };
}

function item(id, teamId = target.team_id) {
  return { kind: 'message', id, message: { id, team_id: teamId } };
}

function wireMessage(overrides = {}) {
  return {
    id: 'reply_1', conversation_id: target.leader_conversation_id, msg_id: 'native_msg_1',
    type: 'text', content: { text: target.expected_reply }, position: 'left', status: 'completed',
    hidden: false, created_at: Date.parse('2026-11-17T00:00:00Z'), ...overrides,
  };
}

function fakePairedClient(payloads, calls = [], { redirectAt = -1 } = {}) {
  let index = 0;
  return {
    async get(url, options) {
      const parsed = new URL(url);
      calls.push({ url: parsed, options });
      const responseIndex = index++;
      const value = payloads[responseIndex];
      if (responseIndex === redirectAt) {
        return { status: 302, url: 'http://127.0.0.1:25808/redirected', redirected: true, async json() { return {}; } };
      }
      if (!value) throw new Error('unexpected GET');
      return {
        status: 200,
        url: parsed.href,
        headers: { get: () => 'secret-cookie=never-return-this' },
        async json() { return value; },
      };
    },
    async post() { throw new Error('POST forbidden'); },
    async request() { throw new Error('generic request forbidden'); },
  };
}

test('without a verified paired GET client, factory fails closed and reads no store', () => {
  let storeReads = 0;
  const result = createAionUiNativeTeamE2EPairedGetClient({
    store: { async load() { storeReads += 1; throw new Error('must not read credentials'); } },
  });
  const noClient = createAionUiNativeTeamE2EPairedGetClient({ pairedClient: {} });

  assert.deepEqual(result, { ok: false, status: 'unavailable', code: 'PAIRED_GET_UNAVAILABLE' });
  assert.deepEqual(noClient, { ok: false, status: 'unavailable', code: 'PAIRED_GET_UNAVAILABLE' });
  assert.equal(storeReads, 0);
});

test('factory exposes only fixed authenticated GET routes with bounded query parameters', async () => {
  const calls = [];
  const paired = createAionUiNativeTeamE2EPairedGetClient({
    pairedClient: fakePairedClient([
      activityPayload([item(target.message_id)]),
      conversationPayload([wireMessage({ backend_turn_id: target.run_id })]),
    ], calls),
  });
  assert.equal(paired.ok, true);

  const result = await readAionUiNativeTeamE2EObservation({ pairedClient: paired.client });
  assert.equal(result.original_message_matched, true);
  assert.equal(result.visible_exact_reply_candidate, true);
  assert.equal(result.causal_association_sufficient, false);
  assert.equal(result.pagination_complete, true);
  assert.equal(calls.length, 2);
  for (const { url, options } of calls) {
    assert.equal(url.origin, baseUrl);
    assert.ok([
      `/api/teams/${target.team_id}/activity`,
      `/api/conversations/${target.leader_conversation_id}/messages`,
    ].includes(url.pathname));
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    assert.equal(Object.hasOwn(options, 'body'), false);
  }
});

test('activity cursor uses fixed cursor_ts/cursor_id fields and conversation pagination uses before', async () => {
  const calls = [];
  const paired = createAionUiNativeTeamE2EPairedGetClient({
    pairedClient: fakePairedClient([
      activityPayload([], { nextCursor: { ts: 555, id: 'activity_1' }, hasMore: true }),
      activityPayload([item(target.message_id)]),
      conversationPayload([], { oldest: 'before_1', before: true }),
      conversationPayload([wireMessage()], { oldest: 'before_2' }),
    ], calls),
  });
  const result = await readAionUiNativeTeamE2EObservation({ pairedClient: paired.client });

  assert.equal(result.status, 'observed');
  assert.equal(result.pagination_complete, true);
  assert.equal(calls[1].url.searchParams.get('cursor_ts'), '555');
  assert.equal(calls[1].url.searchParams.get('cursor_id'), 'activity_1');
  assert.equal(calls[1].url.searchParams.has('cursor'), false);
  assert.equal(calls[3].url.searchParams.get('before'), 'before_1');
});

test('cross-Team routes, arbitrary queries, POST-shaped options, and redirects are rejected before reuse', async () => {
  const calls = [];
  const paired = createAionUiNativeTeamE2EPairedGetClient({
    pairedClient: fakePairedClient([], calls),
  });
  const invalidRequests = [
    ['http://127.0.0.1:25808/api/teams/other_team/activity?kind=message&limit=50', {}, 'FIXED_ROUTE_REJECTED'],
    [`${baseUrl}/api/teams/${target.team_id}/activity?kind=all&limit=50`, {}, 'FIXED_QUERY_REJECTED'],
    [`${baseUrl}/api/conversations/other_conversation/messages?limit=100`, {}, 'FIXED_ROUTE_REJECTED'],
    [`${baseUrl}/api/conversations/${target.leader_conversation_id}/messages?limit=100&team_id=other`, {}, 'FIXED_QUERY_REJECTED'],
    [`${baseUrl}/api/teams/${target.team_id}/activity?kind=message&limit=50`, { method: 'POST' }, 'GET_ONLY_REQUIRED'],
    [`${baseUrl}/api/teams/${target.team_id}/activity?kind=message&limit=50`, { body: '{}' }, 'GET_ONLY_REQUIRED'],
  ];

  for (const [url, options, code] of invalidRequests) {
    await assert.rejects(paired.client.get(url, options), (error) => error.code === code);
  }
  assert.equal(calls.length, 0);

  const redirectClient = createAionUiNativeTeamE2EPairedGetClient({
    pairedClient: fakePairedClient([], [], { redirectAt: 0 }),
  });
  await assert.rejects(
    redirectClient.client.get(`${baseUrl}/api/teams/${target.team_id}/activity?kind=message&limit=50`),
    (error) => error.code === 'REDIRECT_REJECTED',
  );
});

test('safe response facade excludes headers, cookie values, and non-fixed message bodies', async () => {
  const paired = createAionUiNativeTeamE2EPairedGetClient({
    pairedClient: fakePairedClient([activityPayload([item('other_message')]), conversationPayload([
      wireMessage({ id: 'other_reply', content: { text: 'private unrelated content' } }),
    ])]),
  });
  const result = await readAionUiNativeTeamE2EObservation({ pairedClient: paired.client });
  const serialized = JSON.stringify(result);

  assert.equal(result.original_message_matched, false);
  assert.equal(result.visible_exact_reply_candidate, false);
  assert.equal(serialized.includes('private unrelated content'), false);
  assert.equal(serialized.includes('secret-cookie'), false);
});
