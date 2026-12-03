/** Pure parsers for the fixed Team E2E observation. No I/O or credential imports. */

export const AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET = Object.freeze({
  team_id: '01a1df6d-9e88-7cd2-a439-7dadc13e17c9',
  leader_slot_id: '01a1df6d-9e89-7e83-b46a-50a42d185809',
  leader_conversation_id: 'a428e3c9',
  message_id: '01a1e737-f6d3-7ba3-ae62-855d066a9458',
  run_id: '01a1e737-f6d3-7ba3-ae62-853711d328ce',
  expected_reply: 'TEAM-BRIDGE-E2E-OK',
});

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const CORRELATION_FIELDS = ['team_run_id', 'run_id', 'causation_id'];

function isRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function validConversationItemId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 4096
    && value.trim().length > 0
    && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
}

function unknownConversationPage(reason) {
  return { status: 'unknown', conversation_id: AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET.leader_conversation_id, candidates: [], reason };
}

const CONVERSATION_SCHEMA_FAILURE_CODES = Object.freeze({
  scope_mismatch: 'CONVERSATION_SCOPE_MISMATCH',
  response_schema_invalid: 'CONVERSATION_RESPONSE_SCHEMA_INVALID',
  pagination_schema_invalid: 'CONVERSATION_PAGINATION_SCHEMA_INVALID',
  message_schema_invalid: 'CONVERSATION_MESSAGE_SCHEMA_INVALID',
  message_content_unrecognized: 'CONVERSATION_MESSAGE_CONTENT_UNRECOGNIZED',
});

/** Expose only fixed parser reason codes; never interpolate wire values. */
export function safeAionUiNativeConversationFailureCode(reason) {
  return typeof reason === 'string' && Object.hasOwn(CONVERSATION_SCHEMA_FAILURE_CODES, reason)
    ? CONVERSATION_SCHEMA_FAILURE_CODES[reason]
    : 'CONVERSATION_SCHEMA_INVALID';
}

function isJsonValue(value, seen = new Set(), depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (depth > 32 || typeof value !== 'object' || seen.has(value)) return false;
  if (!Array.isArray(value) && !isRecord(value)) return false;
  seen.add(value);
  const valid = Array.isArray(value)
    ? value.every((item) => isJsonValue(item, seen, depth + 1))
    : Object.values(value).every((item) => isJsonValue(item, seen, depth + 1));
  seen.delete(value);
  return valid;
}

function normalizeWireText(content) {
  if (typeof content === 'string') return content;
  if (isRecord(content) && Object.keys(content).length === 1
    && Object.hasOwn(content, 'text') && typeof content.text === 'string') return content.text;
  // Persisted conversation DTOs may decorate the canonical text with sender
  // metadata (sender_backend, sender_conversation_id, sender_name, and
  // teammate_message). Only the explicit content string is message text.
  if (isRecord(content) && Object.hasOwn(content, 'content')
    && typeof content.content === 'string') return content.content;
  return null;
}

/**
 * Normalize one v0.2.2 GET /api/conversations/{id}/messages response.
 * Only exact expected assistant text is returned; all other message bodies
 * are discarded. backend_turn_id remains a possible link, never a Team run ID.
 */
export function normalizeAionUiNativeLeaderConversationPage(rawResponse, expectedConversationId) {
  const fixedConversationId = AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET.leader_conversation_id;
  if (expectedConversationId !== fixedConversationId) return unknownConversationPage('scope_mismatch');
  if (!isRecord(rawResponse) || rawResponse.success !== true || !isRecord(rawResponse.data)) {
    return unknownConversationPage('response_schema_invalid');
  }

  const data = rawResponse.data;
  const requiredFields = ['items', 'oldest_cursor', 'newest_cursor', 'has_more_before', 'has_more_after'];
  if (requiredFields.some((field) => !Object.hasOwn(data, field))
    || !Array.isArray(data.items)
    || !(data.oldest_cursor === null || (typeof data.oldest_cursor === 'string' && data.oldest_cursor.length > 0 && data.oldest_cursor.length <= 4096))
    || !(data.newest_cursor === null || (typeof data.newest_cursor === 'string' && data.newest_cursor.length > 0 && data.newest_cursor.length <= 4096))
    || typeof data.has_more_before !== 'boolean'
    || typeof data.has_more_after !== 'boolean') {
    return unknownConversationPage('pagination_schema_invalid');
  }

  const candidates = [];
  for (const item of data.items) {
    if (!isRecord(item)
      || !['id', 'conversation_id', 'msg_id', 'type', 'content', 'position', 'status', 'hidden', 'created_at'].every((field) => Object.hasOwn(item, field))
      || !validConversationItemId(item.id)
      || !validId(item.conversation_id)
      || item.conversation_id !== fixedConversationId
      || !(item.msg_id === null || validConversationItemId(item.msg_id))
      || typeof item.type !== 'string'
      || item.type.length === 0
      || item.type.length > 64
      || !(item.position === null || ['left', 'right', 'center', 'pop'].includes(item.position))
      || !(item.status === null || (typeof item.status === 'string' && item.status.length > 0 && item.status.length <= 64))
      || typeof item.hidden !== 'boolean'
      || !Number.isSafeInteger(item.created_at)
      || !Number.isFinite(new Date(item.created_at).getTime())
      || !isJsonValue(item.content)
      || (Object.hasOwn(item, 'backend_turn_id') && !(item.backend_turn_id === null || typeof item.backend_turn_id === 'string'))) {
      return unknownConversationPage('message_schema_invalid');
    }

    if (item.type !== 'text' || item.position !== 'left' || item.hidden !== false) continue;
    // A Leader conversation can surface teammate messages. Do not attribute
    // those to the Leader even when their text happens to match the sentinel.
    if (isRecord(item.content) && Object.hasOwn(item.content, 'teammate_message')
      && item.content.teammate_message !== false) continue;
    const text = normalizeWireText(item.content);
    if (text === null) return unknownConversationPage('message_content_unrecognized');
    if (text !== AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET.expected_reply) continue;

    let createdAt;
    try {
      createdAt = new Date(item.created_at).toISOString();
    } catch {
      return unknownConversationPage('message_schema_invalid');
    }
    candidates.push({
      id: item.id,
      conversation_id: fixedConversationId,
      role: 'assistant',
      content: AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET.expected_reply,
      created_at: createdAt,
      possible_related_id: item.backend_turn_id ?? null,
    });
  }

  return {
    status: 'ok',
    conversation_id: fixedConversationId,
    candidates,
    pagination: {
      oldest_cursor: data.oldest_cursor,
      newest_cursor: data.newest_cursor,
      has_more_before: data.has_more_before,
      has_more_after: data.has_more_after,
    },
  };
}

function unknownActivity(reason) {
  return { status: 'unknown', matched: null, reason };
}

function unknownReply(reason) {
  return { status: 'unknown', matched: null, reason };
}

function normalizeCursor(value) {
  if (value === null) return null;
  if (!isRecord(value)
    || Object.keys(value).length !== 2
    || !Object.hasOwn(value, 'ts')
    || !Object.hasOwn(value, 'id')
    || !Number.isSafeInteger(value.ts)
    || value.ts <= 0
    || !validId(value.id)) return undefined;
  return { ts: value.ts, id: value.id };
}

function cursorsEqual(left, right) {
  if (left === null || right === null) return left === right;
  return left.ts === right.ts && left.id === right.id;
}

function parseActivityPage(response) {
  if (!isRecord(response) || response.success !== true || !isRecord(response.data)) return null;
  const { items, has_more: hasMore } = response.data;
  const hasNextCursor = Object.hasOwn(response.data, 'next_cursor');
  if (!Array.isArray(items) || typeof hasMore !== 'boolean' || (!hasNextCursor && hasMore)) return null;
  const nextCursor = hasNextCursor ? normalizeCursor(response.data.next_cursor) : null;
  if (nextCursor === undefined) return null;

  const messages = [];
  for (const item of items) {
    if (!isRecord(item)) return null;
    if (item.kind === 'task') continue;
    if (item.kind !== 'message' || !isRecord(item.message)) return null;
    const message = item.message;
    if (!validId(item.id) || !validId(message.id) || item.id !== message.id || !validId(message.team_id)) return null;
    messages.push({ itemId: item.id, messageId: message.id, teamId: message.team_id });
  }
  if (hasMore && nextCursor === null) return null;
  return { messages, nextCursor, hasMore, terminalCursorPresent: !hasMore && nextCursor !== null };
}

/**
 * Parse one or more normalized GET /api/teams/{fixed-id}/activity pages.
 * Each entry must include the cursor used for that request. A positive match
 * is safe on a valid covered page; absence is only reported after pagination
 * is complete and cursor-contiguous.
 */
export function observeAionUiNativeTeamE2EActivity(input = {}) {
  const target = AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET;
  if (!isRecord(input) || input.team_id !== target.team_id || input.message_id !== target.message_id) {
    return unknownActivity('scope_mismatch');
  }
  if (!Array.isArray(input.pages) || input.pages.length === 0) return unknownActivity('activity_pages_missing');

  let expectedCursor = null;
  let complete = false;
  let matched = false;
  const seenRequestCursors = new Set();
  for (const page of input.pages) {
    if (!isRecord(page) || complete || !Object.hasOwn(page, 'request_cursor')) return unknownActivity('pagination_cursor_gap');
    const requestCursor = normalizeCursor(page.request_cursor);
    if (requestCursor === undefined || !cursorsEqual(requestCursor, expectedCursor)) return unknownActivity('pagination_cursor_gap');
    const cursorKey = requestCursor === null ? 'initial' : `${requestCursor.ts}:${requestCursor.id}`;
    if (seenRequestCursors.has(cursorKey)) return unknownActivity('pagination_cursor_gap');
    seenRequestCursors.add(cursorKey);
    const parsed = parseActivityPage(page.response);
    if (!parsed) return unknownActivity('activity_schema_invalid');
    for (const message of parsed.messages) {
      // Team filtering is mandatory even when the message ID happens to match.
      if (message.teamId === target.team_id && message.messageId === target.message_id) matched = true;
    }
    if (parsed.hasMore) {
      if (cursorsEqual(requestCursor, parsed.nextCursor)) return unknownActivity('pagination_cursor_gap');
      expectedCursor = parsed.nextCursor;
      complete = false;
    } else {
      // A non-null cursor paired with has_more=false is contradictory. Do not
      // infer that the feed is complete from that response.
      if (parsed.terminalCursorPresent) return unknownActivity('pagination_incomplete');
      expectedCursor = null;
      complete = true;
    }
  }

  if (matched) {
    return { status: 'matched', matched: true, team_id: target.team_id, message_id: target.message_id };
  }
  if (!complete) return unknownActivity('pagination_incomplete');
  return { status: 'not_found', matched: false, team_id: target.team_id, message_id: target.message_id };
}

function parseTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value)) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function validMessage(message) {
  if (!isRecord(message) || !validId(message.id) || !validId(message.conversation_id)
    || typeof message.role !== 'string' || message.role.length > 32
    || typeof message.content !== 'string' || message.content.length > 200000) return false;
  if (message.created_at !== undefined && parseTimestamp(message.created_at) === null) return false;
  for (const field of CORRELATION_FIELDS) {
    if (message[field] !== undefined && !validId(message[field])) return false;
  }
  return true;
}

/**
 * Observe candidate replies only. This legacy page-level helper has no
 * authoritative run record or Leader-slot/source-message relation, so even
 * explicit turn IDs and timestamps cannot upgrade a candidate to confirmed.
 * Use verifyAionUiNativeTeamE2EResult with the full run DTO contract instead.
 */
export function observeAionUiNativeTeamE2EReply(input = {}) {
  const target = AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET;
  if (!isRecord(input) || input.team_id !== target.team_id
    || input.conversation_id !== target.leader_conversation_id
    || input.message_id !== target.message_id || input.run_id !== target.run_id) {
    return unknownReply('scope_mismatch');
  }
  const activity = input.activity_observation;
  if (!isRecord(activity) || activity.status !== 'matched' || activity.matched !== true
    || activity.team_id !== target.team_id || activity.message_id !== target.message_id) {
    return unknownReply('activity_message_unverified');
  }
  if (!Array.isArray(input.messages)) return unknownReply('conversation_schema_invalid');
  if (input.messages.some((message) => !validMessage(message))) return unknownReply('conversation_schema_invalid');
  // Until pagination is complete, there may be another matching reply or a
  // later page needed to establish that no reply exists. Do not claim a final
  // outcome from a partial conversation snapshot.
  if (input.messages_complete !== true) return unknownReply('conversation_pagination_incomplete');

  const exactAssistantReplies = input.messages.filter((message) =>
    message.conversation_id === target.leader_conversation_id
    && message.role === 'assistant'
    && message.content === target.expected_reply);
  if (exactAssistantReplies.length > 1) return unknownReply('multiple_exact_reply_candidates');
  if (exactAssistantReplies.length > 0) {
    return {
      status: 'uncorrelated_match',
      matched: false,
      team_id: target.team_id,
      conversation_id: target.leader_conversation_id,
      message_id: target.message_id,
      run_id: target.run_id,
      reason: 'RUN_CORRELATION_UNAVAILABLE',
    };
  }
  return {
    status: 'not_found',
    matched: false,
    team_id: target.team_id,
    conversation_id: target.leader_conversation_id,
    message_id: target.message_id,
    run_id: target.run_id,
    reason: 'exact_assistant_reply_not_found',
  };
}
