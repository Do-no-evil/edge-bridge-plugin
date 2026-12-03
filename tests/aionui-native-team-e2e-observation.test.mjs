import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET as target,
  normalizeAionUiNativeLeaderConversationPage,
  observeAionUiNativeTeamE2EActivity,
  observeAionUiNativeTeamE2EReply,
  safeAionUiNativeConversationFailureCode,
} from '../src/aionui-native-team-e2e-observation.mjs';

function activityItem({ id = target.message_id, teamId = target.team_id, itemId = id } = {}) {
  return { kind: 'message', id: itemId, message: { id, team_id: teamId } };
}

function activityPage(items, { nextCursor = null, hasMore = false, omitNextCursor = false } = {}) {
  return {
    success: true,
    data: { items, ...(omitNextCursor ? {} : { next_cursor: nextCursor }), has_more: hasMore },
  };
}

const cursor = (ts, id) => ({ ts, id });

function wireMessage(overrides = {}) {
  return {
    id: 'wire_message_1',
    conversation_id: target.leader_conversation_id,
    msg_id: 'native_msg_1',
    type: 'text',
    content: { text: target.expected_reply },
    position: 'left',
    status: 'completed',
    hidden: false,
    created_at: Date.parse('2026-11-17T00:00:00.000Z'),
    backend_turn_id: 'backend_turn_1',
    ...overrides,
  };
}

function wirePage(items, overrides = {}) {
  return {
    success: true,
    data: {
      items,
      oldest_cursor: 'old_cursor',
      newest_cursor: 'new_cursor',
      has_more_before: false,
      has_more_after: false,
      ...overrides,
    },
  };
}

function observedActivity(items = [activityItem()]) {
  return observeAionUiNativeTeamE2EActivity({
    team_id: target.team_id,
    message_id: target.message_id,
    pages: [{ request_cursor: null, response: activityPage(items) }],
  });
}

function replyInput(messages, overrides = {}) {
  return {
    team_id: target.team_id,
    conversation_id: target.leader_conversation_id,
    message_id: target.message_id,
    run_id: target.run_id,
    activity_observation: observedActivity(),
    messages,
    messages_complete: true,
    ...overrides,
  };
}

function replyMessage({
  id = 'reply_1',
  conversationId = target.leader_conversation_id,
  role = 'assistant',
  content = target.expected_reply,
  correlation = {},
} = {}) {
  return {
    id,
    conversation_id: conversationId,
    role,
    content,
    ...correlation,
  };
}

test('activity finds the fixed message among unrelated messages and pages', () => {
  const result = observeAionUiNativeTeamE2EActivity({
    team_id: target.team_id,
    message_id: target.message_id,
    pages: [
      {
        request_cursor: null,
        response: activityPage([
          activityItem({ id: 'other_message' }),
          activityItem({ teamId: 'other_team' }),
          { kind: 'task', id: 'task_1', task: { arbitrary: true } },
        ], { nextCursor: cursor(123, 'message_1'), hasMore: true }),
      },
      {
        request_cursor: { ts: 123, id: 'message_1' },
        response: activityPage([activityItem()]),
      },
    ],
  });

  assert.deepEqual(result, {
    status: 'matched', matched: true, team_id: target.team_id, message_id: target.message_id,
  });
});

test('activity does not match a known ID reported under another Team', () => {
  const result = observedActivity([activityItem({ teamId: 'other_team' })]);
  assert.equal(result.status, 'not_found');
  assert.equal(result.matched, false);
  assert.equal(result.team_id, target.team_id);
});

test('activity with incomplete or broken pagination stays unknown', () => {
  const incomplete = observeAionUiNativeTeamE2EActivity({
    team_id: target.team_id,
    message_id: target.message_id,
    pages: [{ request_cursor: null, response: activityPage([], { nextCursor: cursor(123, 'message_1'), hasMore: true }) }],
  });
  const gap = observeAionUiNativeTeamE2EActivity({
    team_id: target.team_id,
    message_id: target.message_id,
    pages: [
      { request_cursor: null, response: activityPage([], { nextCursor: cursor(123, 'message_1'), hasMore: true }) },
      { request_cursor: { ts: 123, id: 'wrong_cursor' }, response: activityPage([]) },
    ],
  });

  assert.deepEqual([incomplete.status, incomplete.reason], ['unknown', 'pagination_incomplete']);
  assert.deepEqual([gap.status, gap.reason], ['unknown', 'pagination_cursor_gap']);
});

test('activity rejects malformed cursor, missing continuation cursor, and nonterminal cursor as incomplete', () => {
  const missingContinuation = observeAionUiNativeTeamE2EActivity({
    team_id: target.team_id,
    message_id: target.message_id,
    pages: [{
      request_cursor: null,
      response: { success: true, data: { items: [], has_more: true } },
    }],
  });
  const malformedCursor = observeAionUiNativeTeamE2EActivity({
    team_id: target.team_id,
    message_id: target.message_id,
    pages: [{
      request_cursor: null,
      response: activityPage([], { nextCursor: { ts: Number.MAX_SAFE_INTEGER + 1, id: 'message_1' }, hasMore: true }),
    }],
  });
  const cursorOnTerminalPage = observeAionUiNativeTeamE2EActivity({
    team_id: target.team_id,
    message_id: target.message_id,
    pages: [{
      request_cursor: null,
      response: activityPage([], { nextCursor: cursor(123, 'message_1'), hasMore: false }),
    }],
  });
  const terminalWithoutCursor = observeAionUiNativeTeamE2EActivity({
    team_id: target.team_id,
    message_id: target.message_id,
    pages: [{ request_cursor: null, response: activityPage([], { omitNextCursor: true }) }],
  });

  assert.deepEqual([missingContinuation.status, missingContinuation.reason], ['unknown', 'activity_schema_invalid']);
  assert.deepEqual([malformedCursor.status, malformedCursor.reason], ['unknown', 'activity_schema_invalid']);
  assert.deepEqual([cursorOnTerminalPage.status, cursorOnTerminalPage.reason], ['unknown', 'pagination_incomplete']);
  assert.deepEqual(terminalWithoutCursor, {
    status: 'not_found', matched: false, team_id: target.team_id, message_id: target.message_id,
  });
});

test('activity rejects unknown item kinds and mismatched outer/inner message IDs', () => {
  const unknownKind = observedActivity([{ kind: 'unexpected' }]);
  const idMismatch = observedActivity([activityItem({ id: target.message_id, itemId: 'different_message' })]);

  assert.deepEqual([unknownKind.status, unknownKind.reason], ['unknown', 'activity_schema_invalid']);
  assert.deepEqual([idMismatch.status, idMismatch.reason], ['unknown', 'activity_schema_invalid']);
});

test('activity rejects wrong scope and malformed response schema', () => {
  const wrongScope = observeAionUiNativeTeamE2EActivity({
    team_id: 'other_team', message_id: target.message_id, pages: [],
  });
  const malformed = observeAionUiNativeTeamE2EActivity({
    team_id: target.team_id,
    message_id: target.message_id,
    pages: [{ request_cursor: null, response: { success: true, data: { items: 'forged' } } }],
  });

  assert.deepEqual([wrongScope.status, wrongScope.reason], ['unknown', 'scope_mismatch']);
  assert.deepEqual([malformed.status, malformed.reason], ['unknown', 'activity_schema_invalid']);
});

test('same exact reply without current-run correlation is uncorrelated, not confirmed', () => {
  const result = observeAionUiNativeTeamE2EReply(replyInput([
    replyMessage({ correlation: { run_id: 'older_run' } }),
  ]));

  assert.equal(result.status, 'uncorrelated_match');
  assert.equal(result.matched, false);
  assert.equal(result.reason, 'RUN_CORRELATION_UNAVAILABLE');
  assert.equal(JSON.stringify(result).includes(target.expected_reply), false);
});

test('wrong conversation and non-assistant exact text are not a reply match', () => {
  const result = observeAionUiNativeTeamE2EReply(replyInput([
    replyMessage({ conversationId: 'other_conversation', correlation: { run_id: target.run_id } }),
    replyMessage({ id: 'user_copy', role: 'user', correlation: { run_id: target.run_id } }),
  ]));

  assert.equal(result.status, 'not_found');
  assert.equal(result.matched, false);
  assert.equal(result.reason, 'exact_assistant_reply_not_found');
});

test('an explicit team_run_id alone cannot prove source-message or Leader-slot causality', () => {
  const result = observeAionUiNativeTeamE2EReply(replyInput([
    replyMessage({ id: 'causally_linked_reply', correlation: { team_run_id: target.run_id } }),
  ]));

  assert.equal(result.status, 'uncorrelated_match');
  assert.equal(result.matched, false);
  assert.equal(result.reason, 'RUN_CORRELATION_UNAVAILABLE');
  assert.equal(JSON.stringify(result).includes(target.expected_reply), false);
});

test('timestamp proximity cannot prove causality, and incomplete pagination remains unknown', () => {
  const message = replyMessage({
    id: 'time_linked_reply',
    correlation: { created_at: '2026-11-17T01:00:00.000Z' },
  });
  const confirmed = observeAionUiNativeTeamE2EReply(replyInput([message], {
    run_window: { start: '2026-11-17T00:59:00Z', end: '2026-11-17T01:01:00Z' },
  }));
  const partial = observeAionUiNativeTeamE2EReply(replyInput([
    replyMessage({ correlation: { run_id: target.run_id } }),
  ], { messages_complete: false }));

  assert.equal(confirmed.status, 'uncorrelated_match');
  assert.equal(confirmed.reason, 'RUN_CORRELATION_UNAVAILABLE');
  assert.deepEqual([partial.status, partial.reason], ['unknown', 'conversation_pagination_incomplete']);
});

test('invalid message schema and duplicate exact candidates stay unknown', () => {
  const malformed = observeAionUiNativeTeamE2EReply(replyInput([
    { id: 'bad', conversation_id: target.leader_conversation_id, role: 'assistant', content: target.expected_reply, run_id: {} },
  ]));
  const ambiguous = observeAionUiNativeTeamE2EReply(replyInput([
    replyMessage({ id: 'reply_1', correlation: { run_id: target.run_id } }),
    replyMessage({ id: 'reply_2', correlation: { run_id: target.run_id } }),
  ]));

  assert.deepEqual([malformed.status, malformed.reason], ['unknown', 'conversation_schema_invalid']);
  assert.deepEqual([ambiguous.status, ambiguous.reason], ['unknown', 'multiple_exact_reply_candidates']);
});

test('wire page exposes only exact visible Leader reply candidates and preserves pagination', () => {
  const raw = wirePage([
    wireMessage({ id: 'unrelated', content: { text: 'private unrelated text' } }),
    wireMessage({ id: 'hidden_reply', hidden: true }),
    wireMessage({ id: 'user_position', position: 'right' }),
    wireMessage({ id: 'expected_reply' }),
  ], { has_more_before: true });
  const result = normalizeAionUiNativeLeaderConversationPage(raw, target.leader_conversation_id);

  assert.deepEqual(result, {
    status: 'ok',
    conversation_id: target.leader_conversation_id,
    candidates: [{
      id: 'expected_reply',
      conversation_id: target.leader_conversation_id,
      role: 'assistant',
      content: target.expected_reply,
      created_at: '2026-11-17T00:00:00.000Z',
      possible_related_id: 'backend_turn_1',
    }],
    pagination: {
      oldest_cursor: 'old_cursor',
      newest_cursor: 'new_cursor',
      has_more_before: true,
      has_more_after: false,
    },
  });
  assert.equal(JSON.stringify(result).includes('private unrelated text'), false);
  assert.equal(Object.hasOwn(result.candidates[0], 'run_id'), false);
});

test('wire page accepts string content but never guesses other content shapes', () => {
  const noBackendTurn = wireMessage({ content: target.expected_reply });
  delete noBackendTurn.backend_turn_id;
  const stringContent = normalizeAionUiNativeLeaderConversationPage(
    wirePage([noBackendTurn]),
    target.leader_conversation_id,
  );
  const unknownObject = normalizeAionUiNativeLeaderConversationPage(
    wirePage([wireMessage({ content: { text: target.expected_reply, markdown: true } })]),
    target.leader_conversation_id,
  );
  const scalar = normalizeAionUiNativeLeaderConversationPage(
    wirePage([wireMessage({ content: ['TEAM-BRIDGE-E2E-OK'] })]),
    target.leader_conversation_id,
  );

  assert.equal(stringContent.status, 'ok');
  assert.equal(stringContent.candidates.length, 1);
  assert.equal(stringContent.candidates[0].possible_related_id, null);
  assert.deepEqual([unknownObject.status, unknownObject.reason, unknownObject.candidates.length], [
    'unknown', 'message_content_unrecognized', 0,
  ]);
  assert.deepEqual([scalar.status, scalar.reason], ['unknown', 'message_content_unrecognized']);
});

test('wire page recognizes the persisted content object and never echoes other message text', () => {
  const privateText = 'unrelated persisted assistant content';
  const result = normalizeAionUiNativeLeaderConversationPage(wirePage([
    wireMessage({ id: 'unrelated_text', content: { content: privateText } }),
    wireMessage({ id: 'tool_payload', type: 'tool_call', content: { content: 'private tool payload' } }),
    wireMessage({ id: 'tips_payload', type: 'tips', content: { arbitrary: ['private tip payload'] } }),
    wireMessage({ id: 'teammate_exact', content: {
      content: target.expected_reply,
      sender_backend: 'native',
      sender_conversation_id: 'teammate_conversation',
      sender_name: 'Teammate',
      teammate_message: true,
    } }),
    wireMessage({ id: 'canonical_expected', content: {
      content: target.expected_reply,
      sender_backend: 'native',
      sender_conversation_id: target.leader_conversation_id,
      sender_name: 'Leader',
      teammate_message: false,
    } }),
  ]), target.leader_conversation_id);

  assert.equal(result.status, 'ok');
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].id, 'canonical_expected');
  assert.equal(result.candidates[0].content, target.expected_reply);
  assert.equal(JSON.stringify(result).includes(privateText), false);
  assert.equal(JSON.stringify(result).includes('private tool payload'), false);
  assert.equal(JSON.stringify(result).includes('private tip payload'), false);
});

test('conversation parser failures map to fixed safe reason codes', () => {
  assert.deepEqual([
    safeAionUiNativeConversationFailureCode('scope_mismatch'),
    safeAionUiNativeConversationFailureCode('response_schema_invalid'),
    safeAionUiNativeConversationFailureCode('pagination_schema_invalid'),
    safeAionUiNativeConversationFailureCode('message_schema_invalid'),
    safeAionUiNativeConversationFailureCode('message_content_unrecognized'),
    safeAionUiNativeConversationFailureCode('private wire value'),
    safeAionUiNativeConversationFailureCode('toString'),
    safeAionUiNativeConversationFailureCode('__proto__'),
  ], [
    'CONVERSATION_SCOPE_MISMATCH',
    'CONVERSATION_RESPONSE_SCHEMA_INVALID',
    'CONVERSATION_PAGINATION_SCHEMA_INVALID',
    'CONVERSATION_MESSAGE_SCHEMA_INVALID',
    'CONVERSATION_MESSAGE_CONTENT_UNRECOGNIZED',
    'CONVERSATION_SCHEMA_INVALID',
    'CONVERSATION_SCHEMA_INVALID',
    'CONVERSATION_SCHEMA_INVALID',
  ]);
});

test('wire page accepts nullable optional DTO fields and rejects numeric substitutes', () => {
  const nullable = normalizeAionUiNativeLeaderConversationPage(wirePage([
    wireMessage({
      id: 'nullable_dto_reply',
      msg_id: null,
      status: null,
      backend_turn_id: null,
      content: { content: target.expected_reply },
    }),
  ]), target.leader_conversation_id);
  assert.equal(nullable.status, 'ok');
  assert.equal(nullable.candidates.length, 1);
  assert.equal(nullable.candidates[0].possible_related_id, null);

  for (const malformed of [
    wireMessage({ msg_id: 123 }),
    wireMessage({ status: 123 }),
    wireMessage({ backend_turn_id: 123 }),
  ]) {
    const result = normalizeAionUiNativeLeaderConversationPage(
      wirePage([malformed]),
      target.leader_conversation_id,
    );
    assert.deepEqual([result.status, result.reason, result.candidates.length], [
      'unknown', 'message_schema_invalid', 0,
    ]);
  }
});

test('wire page accepts printable legacy item IDs across a full 45-item page', () => {
  const items = Array.from({ length: 45 }, (_, index) => wireMessage({
    id: `history_${index}`,
    msg_id: `native_${index}`,
    content: { content: `unrelated ${index}` },
  }));
  items[7] = wireMessage({
    id: 'legacy.thread:segment/42',
    msg_id: 'native:message.42',
    content: { content: 'unrelated historical item' },
  });
  items[31] = wireMessage({
    id: 'legacy:history.record.2024',
    msg_id: 'native.message:older',
    content: { content: 'another unrelated historical item' },
  });
  items[44] = wireMessage({ id: 'target_reply', content: { content: target.expected_reply } });

  const result = normalizeAionUiNativeLeaderConversationPage(wirePage(items), target.leader_conversation_id);

  assert.equal(result.status, 'ok');
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].id, 'target_reply');
  assert.equal(JSON.stringify(result).includes('unrelated historical item'), false);
});

test('wire page fails closed on unsafe IDs and conflicting or incomplete target evidence', () => {
  for (const malformed of [
    wireMessage({ id: 'bad\nitem' }),
    wireMessage({ msg_id: 'bad\u007fmsg' }),
    wireMessage({ id: { value: 'not a string' } }),
    wireMessage({ msg_id: 'x'.repeat(4097) }),
  ]) {
    const result = normalizeAionUiNativeLeaderConversationPage(
      wirePage([malformed]),
      target.leader_conversation_id,
    );
    assert.deepEqual([result.status, result.reason, result.candidates.length], [
      'unknown', 'message_schema_invalid', 0,
    ]);
  }

  const conflicting = normalizeAionUiNativeLeaderConversationPage(wirePage([
    wireMessage({ id: 'duplicate_target', content: { content: target.expected_reply } }),
    wireMessage({ id: 'duplicate_target', content: { content: target.expected_reply } }),
  ]), target.leader_conversation_id);
  assert.equal(conflicting.status, 'ok');
  const conflictResult = observeAionUiNativeTeamE2EReply(replyInput(
    conflicting.candidates.map((candidate) => replyMessage({
      id: candidate.id,
      correlation: { run_id: target.run_id },
    })),
  ));
  assert.deepEqual([conflictResult.status, conflictResult.reason], [
    'unknown', 'multiple_exact_reply_candidates',
  ]);

  const incomplete = observeAionUiNativeTeamE2EReply(replyInput([
    replyMessage({ correlation: { run_id: target.run_id } }),
  ], { messages_complete: false }));
  assert.deepEqual([incomplete.status, incomplete.reason], [
    'unknown', 'conversation_pagination_incomplete',
  ]);
});

test('wire page rejects wrong conversation, malformed fields, and invalid pagination', () => {
  const wrongExpected = normalizeAionUiNativeLeaderConversationPage(
    wirePage([wireMessage()]),
    'other_conversation',
  );
  const wrongItemConversation = normalizeAionUiNativeLeaderConversationPage(
    wirePage([wireMessage({ conversation_id: 'other_conversation' })]),
    target.leader_conversation_id,
  );
  const badTimestamp = normalizeAionUiNativeLeaderConversationPage(
    wirePage([wireMessage({ created_at: '2026-11-17T00:00:00Z' })]),
    target.leader_conversation_id,
  );
  const badPagination = normalizeAionUiNativeLeaderConversationPage({
    success: true,
    data: { items: [], oldest_cursor: null, newest_cursor: 4, has_more_before: false, has_more_after: false },
  }, target.leader_conversation_id);

  assert.deepEqual([wrongExpected.status, wrongExpected.reason], ['unknown', 'scope_mismatch']);
  assert.deepEqual([wrongItemConversation.status, wrongItemConversation.reason], ['unknown', 'message_schema_invalid']);
  assert.deepEqual([badTimestamp.status, badTimestamp.reason], ['unknown', 'message_schema_invalid']);
  assert.deepEqual([badPagination.status, badPagination.reason], ['unknown', 'pagination_schema_invalid']);
  assert.equal(wrongItemConversation.candidates.length, 0);
});
