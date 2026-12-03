import test from 'node:test';
import assert from 'node:assert/strict';
import { AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET as target } from '../src/aionui-native-team-e2e-observation.mjs';
import { readAionUiNativeTeamE2EResult } from '../src/aionui-native-team-e2e-result-read.mjs';
import { callTool, MCP_TOOLS } from '../src/mcp.mjs';
import { AIONUI_NATIVE_TEAM_SEND_TARGET } from '../src/aionui-native-team-send.mjs';

function activityItem({ teamId = target.team_id, id = target.message_id } = {}) {
  return { kind: 'message', id, message: { id, team_id: teamId, content: 'must not escape adapter' } };
}

function activityPayload(items = [activityItem()], { hasMore = false, nextCursor } = {}) {
  return {
    success: true,
    data: { items, has_more: hasMore, ...(nextCursor === undefined ? {} : { next_cursor: nextCursor }) },
  };
}

function conversationMessage({
  content = target.expected_reply,
  backendTurnId = null,
  teammateMessage = false,
} = {}) {
  return {
    id: 'synthetic_reply_id',
    conversation_id: target.leader_conversation_id,
    msg_id: null,
    type: 'text',
    content: {
      content,
      sender_backend: 'native',
      sender_conversation_id: teammateMessage ? 'teammate_conversation' : target.leader_conversation_id,
      sender_name: teammateMessage ? 'Teammate' : 'Leader',
      teammate_message: teammateMessage,
    },
    position: 'left',
    status: null,
    hidden: false,
    created_at: 1_800_000_000_000,
    backend_turn_id: backendTurnId,
  };
}

function conversationPayload(items = [], { before = null, after = null, moreBefore = false, moreAfter = false } = {}) {
  return {
    success: true,
    data: {
      items, oldest_cursor: before, newest_cursor: after,
      has_more_before: moreBefore, has_more_after: moreAfter,
    },
  };
}

function fakeClient(payloads, calls = []) {
  let index = 0;
  return {
    async get(url, options) {
      const parsed = new URL(url);
      calls.push({ url: parsed, options });
      const entry = payloads[index++];
      if (entry instanceof Error) throw entry;
      if (!entry) throw new Error('unexpected extra GET');
      return {
        status: 200,
        url: parsed.href,
        redirected: false,
        async json() { return entry; },
      };
    },
    async post() { throw new Error('POST must never be called'); },
  };
}

function assertOnlyFixedGets(calls) {
  assert.ok(calls.length <= 6);
  for (const { url, options } of calls) {
    assert.equal(url.origin, 'http://127.0.0.1:25808');
    assert.ok([
      `/api/teams/${target.team_id}/activity`,
      `/api/conversations/${target.leader_conversation_id}/messages`,
    ].includes(url.pathname));
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
  }
}

test('exact visible reply is detected but stays insufficient without verified run correlation', async () => {
  const calls = [];
  const result = await readAionUiNativeTeamE2EResult({
    pairedClient: fakeClient([
      activityPayload(),
      conversationPayload([conversationMessage({ backendTurnId: target.run_id })]),
    ], calls),
  });
  assert.equal(result.status, 'insufficient_evidence');
  assert.equal(result.reason, 'RUN_CORRELATION_UNAVAILABLE');
  assert.equal(result.exact_reply_observed, null);
  assert.equal(result.original_message_observed, true);
  assert.equal(result.visible_exact_reply_candidate, true);
  assert.equal(result.pagination_complete, true);
  assert.equal(result.causal_association_sufficient, false);
  assert.equal(result.causal_evidence_status, 'blocked_native_dto_missing_fields');
  assert.equal(result.source_message_id, target.message_id);
  assert.equal(result.reply_message_id, 'synthetic_reply_id');
  assert.equal(result.causal_source_endpoint, `/api/teams/${target.team_id}/runs/${target.run_id}`);
  assert.ok(result.causal_fields_required.includes('source_message_id'));
  assert.ok(result.causal_fields_required.includes('reply.message_id'));
  assert.equal(JSON.stringify(result).includes(target.expected_reply), false);
  assertOnlyFixedGets(calls);
});

test('an exact teammate message in the Leader conversation is not attributed to the Leader', async () => {
  const calls = [];
  const result = await readAionUiNativeTeamE2EResult({
    pairedClient: fakeClient([
      activityPayload(),
      conversationPayload([conversationMessage({ teammateMessage: true })]),
    ], calls),
  });
  assert.equal(result.status, 'not_observed');
  assert.equal(result.original_message_observed, true);
  assert.equal(result.visible_exact_reply_candidate, false);
  assert.equal(result.causal_association_sufficient, false);
  assertOnlyFixedGets(calls);
});

test('fixed-scope MCP result tool is GET-only, paginates, and keeps writer disabled', async () => {
  assert.ok(MCP_TOOLS.some((tool) => tool.name === 'aionui_native_team_e2e_result_read'));
  assert.equal(AIONUI_NATIVE_TEAM_SEND_TARGET.contract_verified, false);
  const calls = [];
  const payload = await callTool('aionui_native_team_e2e_result_read', {}, {
    manager: {}, cfg: {},
    aionuiNativeTeamE2EResultApi: {
      pairedClient: fakeClient([
        activityPayload(),
        conversationPayload([conversationMessage({ backendTurnId: target.run_id })]),
      ], calls),
    },
  });
  assert.equal(payload.structuredContent.status, 'insufficient_evidence');
  assert.equal(payload.structuredContent.original_message_observed, true);
  assert.equal(payload.structuredContent.visible_exact_reply_candidate, true);
  assert.equal(payload.structuredContent.exact_reply_observed, null);
  assert.equal(payload.structuredContent.causal_association_sufficient, false);
  assert.equal(payload.structuredContent.causal_evidence_status, 'blocked_native_dto_missing_fields');
  assert.equal(payload.structuredContent.reply_message_id, 'synthetic_reply_id');
  assert.equal(JSON.stringify(payload.structuredContent).includes(target.expected_reply), false);
  assertOnlyFixedGets(calls);
});

test('candidate and pagination do not clear the missing authoritative run-to-reply DTO status', async () => {
  const calls = [];
  const result = await readAionUiNativeTeamE2EResult({
    pairedClient: fakeClient([
      activityPayload(),
      conversationPayload([conversationMessage({ backendTurnId: null })]),
    ], calls),
  });
  assert.equal(result.visible_exact_reply_candidate, true);
  assert.equal(result.pagination_complete, true);
  assert.equal(result.causal_evidence_status, 'blocked_native_dto_missing_fields');
  assert.equal(result.causal_association_sufficient, false);
  assertOnlyFixedGets(calls);
  assert.ok(calls.every(({ url }) => !url.pathname.includes('/runs/')));
});

test('complete reads with the sent Activity item and no exact reply return not_observed', async () => {
  const calls = [];
  const privateText = 'unrelated synthetic conversation text';
  const result = await readAionUiNativeTeamE2EResult({
    pairedClient: fakeClient([
      activityPayload(),
      conversationPayload([conversationMessage({ content: privateText })]),
    ], calls),
  });
  assert.equal(result.status, 'not_observed');
  assert.equal(result.exact_reply_observed, false);
  assert.equal(JSON.stringify(result).includes(privateText), false);
  assertOnlyFixedGets(calls);
});

test('Activity pagination must finish before absence can be reported', async () => {
  const calls = [];
  const result = await readAionUiNativeTeamE2EResult({
    pairedClient: fakeClient([
      activityPayload([], { hasMore: true, nextCursor: { ts: 1800000000000, id: 'activity_cursor_1' } }),
      activityPayload(),
      conversationPayload([]),
    ], calls),
  });
  assert.equal(result.status, 'not_observed');
  assert.equal(result.original_message_observed, true);
  assert.equal(result.pagination_complete, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url.searchParams.get('cursor_id'), 'activity_cursor_1');
  assertOnlyFixedGets(calls);
});

test('Activity pagination page cap fails closed and never reads the conversation', async () => {
  const calls = [];
  const page = (id, ts) => activityPayload([], { hasMore: true, nextCursor: { ts, id } });
  const result = await readAionUiNativeTeamE2EResult({
    pairedClient: fakeClient([
      page('activity_cursor_1', 1800000000000),
      page('activity_cursor_2', 1800000000001),
      page('activity_cursor_3', 1800000000002),
    ], calls),
  });
  assert.equal(result.status, 'insufficient_evidence');
  assert.equal(result.reason, 'ACTIVITY_PAGE_LIMIT');
  assert.equal(result.pagination_complete, false);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(({ url }) => url.pathname === `/api/teams/${target.team_id}/activity`));
  assertOnlyFixedGets(calls);
});

test('incomplete pagination stops at the page cap and never reports absence', async () => {
  const calls = [];
  const pages = [activityPayload()];
  pages.push(conversationPayload([], { before: 'c1', moreBefore: true }));
  pages.push(conversationPayload([], { before: 'c2', moreBefore: true }));
  pages.push(conversationPayload([], { before: 'c3', moreBefore: true }));
  const result = await readAionUiNativeTeamE2EResult({ pairedClient: fakeClient(pages, calls) });
  assert.equal(result.status, 'insufficient_evidence');
  assert.equal(result.reason, 'CONVERSATION_PAGE_LIMIT');
  assert.equal(calls.length, 4);
  assertOnlyFixedGets(calls);
});

test('a target message reported under another Team is rejected before reading conversation', async () => {
  const calls = [];
  const result = await readAionUiNativeTeamE2EResult({
    pairedClient: fakeClient([activityPayload([activityItem({ teamId: 'other_team' })])], calls),
  });
  assert.equal(result.status, 'insufficient_evidence');
  assert.equal(result.reason, 'SENT_MESSAGE_NOT_VERIFIED');
  assert.equal(calls.length, 1);
  assertOnlyFixedGets(calls);
});

test('missing explicit run correlation stays insufficient even when backend_turn_id resembles the run', async () => {
  const calls = [];
  const result = await readAionUiNativeTeamE2EResult({
    pairedClient: fakeClient([
      activityPayload(),
      conversationPayload([conversationMessage({ backendTurnId: target.run_id })]),
    ], calls),
  });
  assert.equal(result.status, 'insufficient_evidence');
  assert.equal(result.reason, 'RUN_CORRELATION_UNAVAILABLE');
  assertOnlyFixedGets(calls);
});

test('a failed GET is not retried and no client means zero requests', async () => {
  const noClient = await readAionUiNativeTeamE2EResult();
  assert.equal(noClient.status, 'insufficient_evidence');
  assert.equal(noClient.reason, 'GET_CLIENT_REQUIRED');

  const calls = [];
  const result = await readAionUiNativeTeamE2EResult({
    pairedClient: fakeClient([new Error('offline')], calls),
  });
  assert.equal(result.status, 'insufficient_evidence');
  assert.equal(result.reason, 'READ_FAILED');
  assert.equal(calls.length, 1);
  assertOnlyFixedGets(calls);
});

test('unexpected client response exceptions fail closed without exposing payloads or continuing reads', async () => {
  const calls = [];
  const result = await readAionUiNativeTeamE2EResult({
    pairedClient: {
      async get(url) {
        calls.push(new URL(url));
        return {
          status: 200,
          get url() { throw new Error('private unrelated payload'); },
        };
      },
    },
  });
  assert.equal(result.status, 'insufficient_evidence');
  assert.equal(result.reason, 'READ_FAILED');
  assert.equal(JSON.stringify(result).includes('private unrelated payload'), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, `/api/teams/${target.team_id}/activity`);
});

test('malformed Activity pages never lead to Leader conversation reads', async () => {
  const calls = [];
  const result = await readAionUiNativeTeamE2EResult({
    pairedClient: fakeClient([{ success: true, data: { items: [activityItem()], has_more: true } }], calls),
  });
  assert.equal(result.status, 'insufficient_evidence');
  assert.equal(result.reason, 'ACTIVITY_SCHEMA_INVALID');
  assert.equal(calls.length, 1);
  assertOnlyFixedGets(calls);
});

test('conversation schema errors preserve a safe structural reason without exposing content', async () => {
  const calls = [];
  const privateText = 'private Leader message body';
  const malformedMessage = {
    ...conversationMessage({ content: privateText }),
    msg_id: { private: 'wire value' },
  };
  const result = await readAionUiNativeTeamE2EResult({
    pairedClient: fakeClient([
      activityPayload(),
      conversationPayload([malformedMessage]),
    ], calls),
  });
  assert.equal(result.status, 'insufficient_evidence');
  assert.equal(result.reason, 'CONVERSATION_MESSAGE_SCHEMA_INVALID');
  assert.equal(JSON.stringify(result).includes(privateText), false);
  assert.equal(calls.length, 2);
  assertOnlyFixedGets(calls);
});
