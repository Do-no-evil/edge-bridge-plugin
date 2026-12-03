/** Fixed-scope GET-only reader. No default client, credentials, or I/O on import. */
import {
  AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET as TARGET,
  normalizeAionUiNativeLeaderConversationPage,
  safeAionUiNativeConversationFailureCode,
} from './aionui-native-team-e2e-observation.mjs';

const BASE = 'http://127.0.0.1:25808';
const ACTIVITY_PATH = `/api/teams/${TARGET.team_id}/activity`;
const CONVERSATION_PATH = `/api/conversations/${TARGET.leader_conversation_id}/messages`;
const PAGE_LIMIT = 3;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const CAUSAL_FIELDS_REQUIRED = Object.freeze([
  'team_id', 'run_id', 'source_message_id', 'status',
  'reply.message_id', 'reply.team_id', 'reply.conversation_id',
  'reply.slot_id', 'reply.slot_role', 'reply.message_role',
]);

function isRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function result(status, reason = null, evidence = {}) {
  const causalStatus = evidence.causal_evidence_status
    || (status === 'matched_exact_reply' ? 'verified'
      : reason === 'RUN_CORRELATION_UNAVAILABLE' ? 'blocked_native_dto_missing_fields' : 'not_established');
  return {
    status,
    exact_reply_observed: status === 'matched_exact_reply' ? true
      : status === 'not_observed' ? false : null,
    original_message_observed: evidence.original_message_observed ?? null,
    visible_exact_reply_candidate: evidence.visible_exact_reply_candidate ?? null,
    pagination_complete: evidence.pagination_complete === true,
    causal_association_sufficient: status === 'matched_exact_reply',
    causal_evidence_status: causalStatus,
    causal_fields_required: CAUSAL_FIELDS_REQUIRED,
    causal_source_endpoint: `/api/teams/${TARGET.team_id}/runs/${TARGET.run_id}`,
    reply_message_id: evidence.reply_message_id ?? null,
    team_id: TARGET.team_id,
    leader_slot_id: TARGET.leader_slot_id,
    conversation_id: TARGET.leader_conversation_id,
    source_message_id: TARGET.message_id,
    message_id: TARGET.message_id,
    run_id: TARGET.run_id,
    ...(reason ? { reason } : {}),
  };
}

function urlFor(path, query = {}) {
  const url = new URL(path, BASE);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  return url;
}

function matchesRequestedUrl(response, requested) {
  if (!response?.url) return true;
  try {
    const actual = new URL(response.url);
    return actual.origin === requested.origin
      && actual.pathname === requested.pathname
      && actual.search === requested.search;
  } catch {
    return false;
  }
}

async function readJson(pairedClient, url) {
  if (typeof pairedClient?.get !== 'function') return { error: 'GET_CLIENT_REQUIRED' };
  let response;
  try {
    response = await pairedClient.get(url, {
      method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(8_000),
    });
  } catch {
    return { error: 'READ_FAILED' };
  }
  if (response?.redirected === true || !matchesRequestedUrl(response, url)
    || response?.status >= 300 && response.status < 400) return { error: 'REDIRECT_REJECTED' };
  if (response?.status !== 200 || typeof response?.json !== 'function') return { error: 'HTTP_REJECTED' };
  try {
    return { payload: await response.json() };
  } catch {
    return { error: 'RESPONSE_INVALID' };
  }
}

function parseActivityPayload(payload) {
  if (!isRecord(payload) || payload.success !== true || !isRecord(payload.data)) return null;
  const { items, has_more: hasMore } = payload.data;
  if (!Array.isArray(items) || typeof hasMore !== 'boolean') return null;
  const hasCursor = Object.hasOwn(payload.data, 'next_cursor');
  let cursor = null;
  if (hasMore) {
    const value = payload.data.next_cursor;
    if (!hasCursor || !isRecord(value) || Object.keys(value).length !== 2
      || !Number.isSafeInteger(value.ts) || value.ts <= 0 || !validId(value.id)) return null;
    cursor = { ts: value.ts, id: value.id };
  } else if (hasCursor && payload.data.next_cursor !== null) {
    // A nonterminal cursor with has_more=false does not prove a complete feed.
    return null;
  }

  const safeItems = [];
  for (const item of items) {
    if (!isRecord(item) || typeof item.kind !== 'string') return null;
    if (item.kind === 'task') {
      if (item.id === TARGET.message_id) return null;
      safeItems.push({ kind: 'task', id: validId(item.id) ? item.id : 'ignored_task' });
      continue;
    }
    if (item.kind !== 'message') return null;
    if (!validId(item.id) || !isRecord(item.message)
      || !validId(item.message.id) || item.message.id !== item.id
      || !validId(item.message.team_id)) return null;
    safeItems.push({
      kind: 'message', id: item.id,
      message: { id: item.message.id, team_id: item.message.team_id },
    });
  }
  return { items: safeItems, hasMore, cursor };
}

function boundaryKey(boundary) {
  return boundary === null ? 'initial' : `${boundary.direction}:${boundary.cursor}`;
}

/**
 * Read only the fixed Team Activity and Leader conversation endpoints through
 * an injected authenticated GET facade. v0.2.2 conversation DTO exposes
 * backend_turn_id, not a verified Team run ID; it is never promoted to one.
 */
async function readAionUiNativeTeamE2EResultInternal({ pairedClient } = {}) {
  if (typeof pairedClient?.get !== 'function') return result('insufficient_evidence', 'GET_CLIENT_REQUIRED');

  const activityItems = [];
  let activityCursor = null;
  let activityComplete = false;
  const activityCursorSeen = new Set();
  for (let page = 0; page < PAGE_LIMIT; page += 1) {
    const query = { kind: 'message', limit: 50 };
    if (activityCursor) {
      query.cursor_ts = activityCursor.ts;
      query.cursor_id = activityCursor.id;
    }
    const fetched = await readJson(pairedClient, urlFor(ACTIVITY_PATH, query));
    if (fetched.error) return result('insufficient_evidence', fetched.error);
    const parsed = parseActivityPayload(fetched.payload);
    if (!parsed) return result('insufficient_evidence', 'ACTIVITY_SCHEMA_INVALID');
    activityItems.push(...parsed.items);
    if (!parsed.hasMore) {
      activityComplete = true;
      break;
    }
    const cursorKey = `${parsed.cursor.ts}:${parsed.cursor.id}`;
    if (activityCursorSeen.has(cursorKey)) return result('insufficient_evidence', 'ACTIVITY_CURSOR_REPEATED');
    activityCursorSeen.add(cursorKey);
    if (page === PAGE_LIMIT - 1) return result('insufficient_evidence', 'ACTIVITY_PAGE_LIMIT');
    activityCursor = parsed.cursor;
  }
  if (!activityComplete) return result('insufficient_evidence', 'ACTIVITY_INCOMPLETE');
  const verifiedSentItems = activityItems.filter((item) => item.kind === 'message'
    && item.id === TARGET.message_id
    && item.message?.id === TARGET.message_id
    && item.message?.team_id === TARGET.team_id);
  if (verifiedSentItems.length !== 1) return result('insufficient_evidence', 'SENT_MESSAGE_NOT_VERIFIED');
  const sentMessageObserved = true;

  const conversationQueue = [null];
  const queued = new Set(['initial']);
  const visited = new Set();
  const candidateIds = new Set();
  let conversationComplete = false;
  for (let page = 0; page < PAGE_LIMIT && conversationQueue.length > 0; page += 1) {
    const boundary = conversationQueue.shift();
    const key = boundaryKey(boundary);
    if (visited.has(key)) return result('insufficient_evidence', 'CONVERSATION_CURSOR_REPEATED');
    visited.add(key);
    const query = { limit: 100 };
    if (boundary) query[boundary.direction] = boundary.cursor;
    const fetched = await readJson(pairedClient, urlFor(CONVERSATION_PATH, query));
    if (fetched.error) return result('insufficient_evidence', fetched.error);
    const normalized = normalizeAionUiNativeLeaderConversationPage(
      fetched.payload, TARGET.leader_conversation_id,
    );
    if (normalized.status !== 'ok') {
      return result('insufficient_evidence', safeAionUiNativeConversationFailureCode(normalized.reason));
    }
    for (const candidate of normalized.candidates) candidateIds.add(candidate.id);

    for (const direction of ['before', 'after']) {
      const hasMore = direction === 'before'
        ? normalized.pagination.has_more_before : normalized.pagination.has_more_after;
      if (!hasMore) continue;
      const cursor = direction === 'before'
        ? normalized.pagination.oldest_cursor : normalized.pagination.newest_cursor;
      if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 4096
        || /[\u0000-\u001f\u007f]/u.test(cursor)) {
        return result('insufficient_evidence', 'CONVERSATION_CURSOR_INVALID');
      }
      const next = { direction, cursor };
      const nextKey = boundaryKey(next);
      if (visited.has(nextKey) || queued.has(nextKey)) {
        return result('insufficient_evidence', 'CONVERSATION_CURSOR_REPEATED');
      }
      queued.add(nextKey);
      conversationQueue.push(next);
    }
  }
  conversationComplete = conversationQueue.length === 0;
  if (!conversationComplete) return result('insufficient_evidence', 'CONVERSATION_PAGE_LIMIT', {
    original_message_observed: sentMessageObserved,
  });

  // The complete Activity walk above has verified one exact fixed Team/source
  // message. This is presence evidence only; it does not link the source to a run.

  if (candidateIds.size > 1) return result('ambiguous', 'MULTIPLE_EXACT_REPLY_CANDIDATES', {
    original_message_observed: true,
    visible_exact_reply_candidate: true,
    pagination_complete: true,
  });
  if (candidateIds.size === 1) {
    // v0.2.2 Activity/conversation DTOs do not provide an authoritative run
    // record linking this source ID to this exact reply ID and Leader identity.
    return result('insufficient_evidence', 'RUN_CORRELATION_UNAVAILABLE', {
      original_message_observed: true,
      visible_exact_reply_candidate: true,
      pagination_complete: true,
      reply_message_id: [...candidateIds][0],
    });
  }
  return result('not_observed', null, {
    original_message_observed: true,
    visible_exact_reply_candidate: false,
    pagination_complete: true,
  });
}

/** Unexpected parser/client exceptions fail closed and never include remote content. */
export async function readAionUiNativeTeamE2EResult(input = {}) {
  try {
    return await readAionUiNativeTeamE2EResultInternal(input);
  } catch {
    return result('insufficient_evidence', 'READ_FAILED');
  }
}
