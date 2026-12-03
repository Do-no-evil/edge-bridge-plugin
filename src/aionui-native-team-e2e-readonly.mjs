/** Fixed-target GET-only observation adapter. No global fetch or pairing-store default. */
import {
  AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET as TARGET,
  normalizeAionUiNativeLeaderConversationPage,
  observeAionUiNativeTeamE2EActivity,
  safeAionUiNativeConversationFailureCode,
} from './aionui-native-team-e2e-observation.mjs';

const BASE_URL = 'http://127.0.0.1:25808';
const MAX_PAGES_PER_RESOURCE = 3;
const MAX_TOTAL_GETS = 6;
const ACTIVITY_LIMIT = 50;
const MESSAGE_LIMIT = 100;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

function isRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validActivityCursor(value) {
  return isRecord(value)
    && Object.keys(value).length === 2
    && Object.hasOwn(value, 'ts')
    && Object.hasOwn(value, 'id')
    && Number.isSafeInteger(value.ts)
    && value.ts > 0
    && typeof value.id === 'string'
    && ID_PATTERN.test(value.id);
}

function resultShape(state, status, reason) {
  const activityMatched = state.activityMatched === true ? true
    : state.activityComplete ? false : null;
  const replyCandidate = state.replyCandidate === true ? true
    : state.conversationComplete ? false : null;
  return {
    status,
    team_id: TARGET.team_id,
    conversation_id: TARGET.leader_conversation_id,
    message_id: TARGET.message_id,
    run_id: TARGET.run_id,
    original_message_matched: activityMatched,
    visible_exact_reply_candidate: replyCandidate,
    causal_association_sufficient: false,
    pagination_complete: state.activityComplete && state.conversationComplete,
    reason,
  };
}

function responseMatchesUrl(response, requestedUrl) {
  if (!response?.url) return true;
  try {
    const actual = new URL(response.url);
    return actual.origin === requestedUrl.origin
      && actual.pathname === requestedUrl.pathname
      && actual.search === requestedUrl.search;
  } catch {
    return false;
  }
}

async function readJson(url, { fetchImpl, pairedClient }) {
  const requestedUrl = new URL(url);
  if (requestedUrl.origin !== BASE_URL
    || requestedUrl.username || requestedUrl.password
    || ![
      `/api/teams/${TARGET.team_id}/activity`,
      `/api/conversations/${TARGET.leader_conversation_id}/messages`,
    ].includes(requestedUrl.pathname)) {
    return { error: 'FIXED_ROUTE_REJECTED' };
  }

  let response;
  try {
    const signal = AbortSignal.timeout(8_000);
    if (pairedClient !== undefined) {
      if (typeof pairedClient?.get !== 'function') return { error: 'READONLY_CLIENT_REQUIRED' };
      response = await pairedClient.get(requestedUrl, { method: 'GET', redirect: 'manual', signal });
    } else if (typeof fetchImpl === 'function') {
      response = await fetchImpl(requestedUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'manual',
        credentials: 'omit',
        signal,
      });
    } else {
      return { error: 'READONLY_CLIENT_REQUIRED' };
    }
  } catch {
    return { error: 'HTTP_FAILED' };
  }

  if (response?.redirected === true || !responseMatchesUrl(response, requestedUrl)) {
    return { error: 'HTTP_REDIRECT_REJECTED' };
  }
  if (response?.status >= 300 && response.status < 400) return { error: 'HTTP_REDIRECT_REJECTED' };
  if (response?.status !== 200 || typeof response?.json !== 'function') return { error: 'HTTP_REJECTED' };
  try {
    return { payload: await response.json() };
  } catch {
    return { error: 'RESPONSE_JSON_INVALID' };
  }
}

function activityUrl(cursor) {
  const url = new URL(`/api/teams/${TARGET.team_id}/activity`, BASE_URL);
  url.searchParams.set('kind', 'message');
  url.searchParams.set('limit', String(ACTIVITY_LIMIT));
  if (cursor !== null) {
    url.searchParams.set('cursor_ts', String(cursor.ts));
    url.searchParams.set('cursor_id', cursor.id);
  }
  return url;
}

function conversationUrl(boundary) {
  const url = new URL(`/api/conversations/${TARGET.leader_conversation_id}/messages`, BASE_URL);
  url.searchParams.set('limit', String(MESSAGE_LIMIT));
  if (boundary) url.searchParams.set(boundary.direction, boundary.cursor);
  return url;
}

/**
 * Read at most three pages each from the fixed Team activity and fixed Leader
 * conversation routes. Inject fetchImpl or a GET-only pairedClient; with
 * neither supplied this function makes no request.
 */
export async function readAionUiNativeTeamE2EObservation({ fetchImpl, pairedClient } = {}) {
  const state = {
    activityMatched: false,
    replyCandidate: false,
    activityComplete: false,
    conversationComplete: false,
  };
  let getCount = 0;
  const get = (url) => {
    if (getCount >= MAX_TOTAL_GETS) return Promise.resolve({ error: 'GET_LIMIT_REACHED' });
    getCount += 1;
    return readJson(url, { fetchImpl, pairedClient });
  };

  let cursor = null;
  const activityPages = [];
  for (let pageIndex = 0; pageIndex < MAX_PAGES_PER_RESOURCE; pageIndex += 1) {
    const fetched = await get(activityUrl(cursor));
    if (fetched.error) return resultShape(state, 'unknown', fetched.error);
    const payload = fetched.payload;
    if (!isRecord(payload) || !isRecord(payload.data)) return resultShape(state, 'unknown', 'ACTIVITY_SCHEMA_INVALID');
    const data = payload.data;
    const requestCursor = cursor;
    activityPages.push({ request_cursor: requestCursor, response: payload });
    const observation = observeAionUiNativeTeamE2EActivity({
      team_id: TARGET.team_id,
      message_id: TARGET.message_id,
      pages: activityPages,
    });
    if (observation.matched === true) state.activityMatched = true;
    if (observation.status === 'unknown'
      && !['pagination_incomplete'].includes(observation.reason)) {
      return resultShape(state, 'unknown', 'ACTIVITY_SCHEMA_INVALID');
    }
    if (typeof data.has_more !== 'boolean') {
      return resultShape(state, 'unknown', 'ACTIVITY_SCHEMA_INVALID');
    }
    if (data.has_more === false) {
      if (Object.hasOwn(data, 'next_cursor') && data.next_cursor !== null) break;
      state.activityComplete = true;
      break;
    }
    if (!Object.hasOwn(data, 'next_cursor') || !validActivityCursor(data.next_cursor)) {
      return resultShape(state, 'unknown', 'ACTIVITY_SCHEMA_INVALID');
    }
    cursor = { ts: data.next_cursor.ts, id: data.next_cursor.id };
  }

  const queue = [null];
  const queued = new Set(['initial']);
  const visited = new Set();
  for (let pageIndex = 0; pageIndex < MAX_PAGES_PER_RESOURCE && queue.length > 0; pageIndex += 1) {
    const boundary = queue.shift();
    const boundaryKey = boundary === null ? 'initial'
      : `${boundary.direction}:${boundary.cursor}`;
    if (visited.has(boundaryKey)) return resultShape(state, 'incomplete', 'PAGINATION_CURSOR_REPEATED');
    visited.add(boundaryKey);

    const fetched = await get(conversationUrl(boundary));
    if (fetched.error) return resultShape(state, 'unknown', fetched.error);
    const normalized = normalizeAionUiNativeLeaderConversationPage(
      fetched.payload,
      TARGET.leader_conversation_id,
    );
    if (normalized.status !== 'ok') {
      return resultShape(state, 'unknown', safeAionUiNativeConversationFailureCode(normalized.reason));
    }
    if (normalized.candidates.length > 0) state.replyCandidate = true;

    const { pagination } = normalized;
    for (const next of [
      pagination.has_more_before ? { direction: 'before', cursor: pagination.oldest_cursor } : null,
      pagination.has_more_after ? { direction: 'after', cursor: pagination.newest_cursor } : null,
    ]) {
      if (next === null) continue;
      if (typeof next.cursor !== 'string' || next.cursor.length === 0 || next.cursor.length > 4096) {
        return resultShape(state, 'incomplete', 'PAGINATION_CURSOR_UNAVAILABLE');
      }
      const key = `${next.direction}:${next.cursor}`;
      if (queued.has(key) || visited.has(key)) return resultShape(state, 'incomplete', 'PAGINATION_CURSOR_REPEATED');
      queued.add(key);
      queue.push(next);
    }
  }
  state.conversationComplete = queue.length === 0;

  if (!state.activityComplete || !state.conversationComplete) {
    return resultShape(state, 'incomplete', 'PAGINATION_LIMIT_REACHED');
  }
  if (state.replyCandidate) return resultShape(state, 'observed', 'REPLY_CANDIDATE_UNCORRELATED');
  if (state.activityMatched) return resultShape(state, 'observed', 'FIXED_MESSAGE_FOUND_NO_REPLY_CANDIDATE');
  return resultShape(state, 'observed', 'FIXED_MESSAGE_NOT_FOUND');
}
