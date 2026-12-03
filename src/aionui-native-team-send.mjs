/**
 * Disabled adapter for the installed AionUi Team User REST route.
 * The server-side write contract is unverified. The writer exits before
 * touching paired-session storage or making a request; read-only preflight is
 * implemented independently below. Keep this gate code-only, never caller
 * supplied, and never retry a POST whose outcome is uncertain.
 */
import { lstat, mkdir, open, rename } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';
import {
  AIONUI_NATIVE_TEAM_E2E_APPROVAL_TARGET,
  validateAionUiNativeTeamE2EApproval,
} from './aionui-native-team-e2e-approval.mjs';

const BASE_URL = 'http://127.0.0.1:25808';
const TARGET_TEAM_ID = '01a1df6d-9e88-7cd2-a439-7dadc13e17c9';
const TARGET_TEAM_NAME = 'Bridge-E2E-Test';
const TARGET_LEADER_SLOT_ID = '01a1df6d-9e89-7e83-b46a-50a42d185809';
const SERVER_WRITE_CONTRACT_VERIFIED = false;
const SERVER_WRITE_CONTRACT_COMMIT = '503a87199eb978790ca77675b39c84b241535bf3';
const SESSION_COOKIE_NAMES = ['aionui-webhost-session', 'aionui-session'];
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/u;
const CSRF_VALUE = /^[a-f0-9]{64}$/iu;
const MAX_ID_LENGTH = 128;
const MAX_CONTENT_LENGTH = 200000;
const TEAM_PATH = `/api/teams/${TARGET_TEAM_ID}`;
const MESSAGE_PATH = `${TEAM_PATH}/messages`;
const ENQUEUE_STATUSES = new Set(['accepted', 'queued', 'blocked_runtime_starting']);
const RUN_STATUSES = new Set([
  'accepted', 'queued', 'starting', 'running', 'blocked_runtime_starting',
  'completed', 'succeeded', 'failed', 'cancelled', 'canceled', 'stopped',
  'interrupted', 'needs_input', 'waiting_for_input', 'awaiting_approval',
]);
const MAX_REPLAY_GUARD_ENTRIES = 4096;
const DEFAULT_E2E_ATTEMPT_DIRECTORY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '../.bridge/team-e2e-once',
);
const usedE2EApprovalTokens = new Set();
const oneTimeE2ECapabilities = new WeakSet();
// Store only digests. Keeping this process-local avoids persisting message text
// or keys; capacity exhaustion fails closed rather than evicting protections.
const attemptedContentDigests = new Set();
const attemptedIdempotencyDigests = new Map();
const acknowledgedMessageIds = new Set();

function fail(code, httpStatus) {
  return { ok: false, status: 'blocked', code, ...(Number.isInteger(httpStatus) ? { http_status: httpStatus } : {}) };
}

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH
    && /^[A-Za-z0-9_-]+$/u.test(value);
}

function pathMatches(cookiePath, requestPath) {
  if (cookiePath === requestPath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}

function allowedUrl(value) {
  const url = value instanceof URL ? value : new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port !== '25808'
    || url.username || url.password || url.origin !== BASE_URL) {
    throw new Error('LOCAL_ORIGIN_REJECTED');
  }
  return url;
}

async function privateStoreReady(store) {
  if (typeof store?.filePath !== 'string' || !store.filePath) return false;
  try {
    const [directoryInfo, fileInfo] = await Promise.all([
      lstat(path.dirname(store.filePath)),
      lstat(store.filePath),
    ]);
    return directoryInfo.isDirectory() && (directoryInfo.mode & 0o7777) === 0o700
      && fileInfo.isFile() && (fileInfo.mode & 0o7777) === 0o600;
  } catch {
    return false;
  }
}

function sessionCookies(session, requestPath) {
  if (session?.version !== 1 || !Array.isArray(session.cookies)) return null;
  const selected = new Map();
  for (const cookie of session.cookies) {
    if (!SESSION_COOKIE_NAMES.includes(cookie?.name) || typeof cookie.value !== 'string'
      || !COOKIE_VALUE.test(cookie.value) || typeof cookie.path !== 'string'
      || !cookie.path.startsWith('/') || /[\u0000-\u001f\u007f;,]/u.test(cookie.path)
      || cookie.secure !== false || (cookie.expiresAt !== null && !Number.isFinite(cookie.expiresAt))
      || (cookie.expiresAt !== null && cookie.expiresAt <= Date.now())
      || !pathMatches(cookie.path, requestPath)) continue;
    if (selected.has(cookie.name)) return null;
    selected.set(cookie.name, cookie.value);
  }
  if (SESSION_COOKIE_NAMES.some((name) => !selected.has(name))) return null;
  return SESSION_COOKIE_NAMES.map((name) => `${name}=${selected.get(name)}`).join('; ');
}

function getSetCookieLines(response) {
  if (typeof response?.headers?.getSetCookie === 'function') {
    const lines = response.headers.getSetCookie();
    return Array.isArray(lines) ? lines : [];
  }
  const combined = response?.headers?.get?.('set-cookie');
  if (typeof combined !== 'string' || !combined) return [];
  return combined.split(/,(?=\s*[^;,=\s]+=[^;,]*)/u);
}

function csrfFromResponse(response) {
  const matches = [];
  for (const line of getSetCookieLines(response)) {
    if (typeof line !== 'string') continue;
    const [pair = '', ...attributes] = line.split(';');
    const separator = pair.indexOf('=');
    if (separator < 0 || pair.slice(0, separator).trim() !== 'aionui-csrf-token') continue;
    const value = pair.slice(separator + 1).trim();
    let cookiePath = null;
    let httpOnly = false;
    let secure = false;
    let invalidExpiry = false;
    let expiresAt = null;
    let maxAge = null;
    for (const raw of attributes) {
      const attribute = raw.trim();
      const equals = attribute.indexOf('=');
      const name = (equals < 0 ? attribute : attribute.slice(0, equals)).trim().toLowerCase();
      const attributeValue = equals < 0 ? '' : attribute.slice(equals + 1).trim();
      if (name === 'path') {
        if (cookiePath !== null) cookiePath = '';
        else cookiePath = attributeValue;
      } else if (name === 'httponly') httpOnly = true;
      else if (name === 'secure') secure = true;
      else if (name === 'expires') {
        const parsed = Date.parse(attributeValue);
        if (!Number.isFinite(parsed)) invalidExpiry = true;
        else expiresAt = parsed;
      } else if (name === 'max-age') {
        if (!/^-?\d+$/u.test(attributeValue)) invalidExpiry = true;
        else maxAge = Number(attributeValue);
      }
    }
    if (maxAge !== null) expiresAt = maxAge <= 0 ? 0 : Date.now() + maxAge * 1000;
    let decoded;
    try { decoded = decodeURIComponent(value); } catch { decoded = ''; }
    const valid = CSRF_VALUE.test(decoded) && typeof cookiePath === 'string'
      && cookiePath.startsWith('/') && pathMatches(cookiePath, MESSAGE_PATH)
      && !httpOnly && !secure && !invalidExpiry && (expiresAt === null || expiresAt > Date.now());
    matches.push(valid ? decoded : null);
  }
  if (matches.length === 0) return undefined;
  return matches.length === 1 ? matches[0] : null;
}

function addCsrfCookie(cookie, csrf) {
  return csrf ? `${cookie}; aionui-csrf-token=${encodeURIComponent(csrf)}` : cookie;
}

function safeStatus(response) {
  const status = response?.status;
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

async function request(fetchImpl, pathname, { method = 'GET', cookie, csrf, body, isPost = false } = {}) {
  let url;
  try { url = allowedUrl(new URL(pathname, BASE_URL)); } catch { throw new Error('LOCAL_ORIGIN_REJECTED'); }
  const headers = { accept: 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (csrf) {
    headers['x-csrf-token'] = csrf;
    headers.Cookie = headers.Cookie ? `${headers.Cookie}; aionui-csrf-token=${encodeURIComponent(csrf)}`
      : `aionui-csrf-token=${encodeURIComponent(csrf)}`;
  }
  if (body !== undefined) headers['content-type'] = 'application/json';
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'manual',
      credentials: 'omit',
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    if (isPost) return { outcomeUnknown: true };
    throw new Error('HTTP_UNAVAILABLE');
  }
  const status = safeStatus(response);
  if (status === null) return isPost ? { outcomeUnknown: true } : { status: null };
  if (isPost && status >= 300 && status < 400) return { outcomeUnknown: true, status };
  if (status >= 300 && status < 400) throw Object.assign(new Error('REDIRECT_REJECTED'), { status });
  return { response, status };
}

function httpError(status) {
  if (status === 401) return fail('AUTH_REQUIRED', status);
  if (status === 403) return fail('PERMISSION_DENIED', status);
  if (status === 404) return fail('ENDPOINT_OR_TEAM_NOT_FOUND', status);
  return fail('HTTP_REJECTED', status);
}

function teamData(response) {
  return response?.success === true && Array.isArray(response.data) ? response.data : null;
}

function hasUniqueLeader(detail) {
  const members = Array.isArray(detail?.assistants) ? detail.assistants
    : Array.isArray(detail?.agents) ? detail.agents : [];
  const leaders = members.filter((member) => member && typeof member === 'object'
    && (member.role === 'lead' || member.role === 'leader'));
  if (leaders.length !== 1) return false;
  const slotId = leaders[0].slot_id ?? leaders[0].slotId;
  const conversationId = leaders[0].conversation_id ?? leaders[0].conversationId;
  return slotId === TARGET_LEADER_SLOT_ID && validId(conversationId)
    && members.filter((member) => (member?.slot_id ?? member?.slotId) === slotId).length === 1
    && members.filter((member) => (member?.conversation_id ?? member?.conversationId) === conversationId).length === 1;
}

function digest(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function reserveAttempt(content, idempotencyKey) {
  const contentDigest = digest(`${TARGET_TEAM_ID}\0${content}`);
  const keyDigest = typeof idempotencyKey === 'string' ? digest(idempotencyKey) : null;
  if (attemptedContentDigests.has(contentDigest)
    || (keyDigest !== null && attemptedIdempotencyDigests.has(keyDigest))) {
    return 'DUPLICATE_MESSAGE_BLOCKED';
  }
  if (attemptedContentDigests.size >= MAX_REPLAY_GUARD_ENTRIES) return 'REPLAY_GUARD_CAPACITY';
  attemptedContentDigests.add(contentDigest);
  if (keyDigest !== null) attemptedIdempotencyDigests.set(keyDigest, contentDigest);
  return null;
}

function validAck(payload) {
  const data = payload?.data;
  const run = data?.run;
  if (payload?.success !== true || !ENQUEUE_STATUSES.has(data?.enqueue_status)
    || !validId(data?.message_id) || acknowledgedMessageIds.has(data.message_id)
    || !run || typeof run !== 'object' || run.team_id !== TARGET_TEAM_ID
    || !validId(run.team_run_id) || run.target_slot_id !== TARGET_LEADER_SLOT_ID
    || run.target_role !== 'lead' || !RUN_STATUSES.has(run.status)) return null;
  return {
    enqueue_status: data.enqueue_status,
    message_id: data.message_id,
    team_run_id: run.team_run_id,
  };
}

/**
 * Internal-only, single-attempt Team message adapter. It returns no message,
 * cookie, CSRF, Team detail, or raw server response fields.
 */
export async function sendAionUiNativeTeamMessage(input = {}, options = {}) {
  // Do not inspect inputs, instantiate/read the paired-session store, or touch
  // the network until the server-side write contract has been verified.
  if (!SERVER_WRITE_CONTRACT_VERIFIED) return fail('SERVER_WRITE_CONTRACT_UNVERIFIED');

  return sendAionUiNativeTeamMessageCore(input, options);
}

async function sendAionUiNativeTeamMessageCore(input, options = {}, capability = null) {
  // The only exception to the global false gate is an unforgeable in-memory
  // capability minted inside the fixed, claimed, readiness-checked E2E lane.
  const approvedE2E = capability !== null && oneTimeE2ECapabilities.delete(capability);
  if (!SERVER_WRITE_CONTRACT_VERIFIED && !approvedE2E) return fail('SERVER_WRITE_CONTRACT_UNVERIFIED');
  if (approvedE2E && (input?.team_id !== TARGET_TEAM_ID
    || input?.leader_slot_id !== TARGET_LEADER_SLOT_ID
    || input?.content !== AIONUI_NATIVE_TEAM_E2E_APPROVAL_TARGET.content)) {
    return fail('APPROVED_E2E_TARGET_REQUIRED');
  }
  const {
    fetchImpl = globalThis.fetch,
    store,
    storeFactory = createPairedSessionStore,
  } = options ?? {};
  if (input.approval_confirmed !== true) return fail('APPROVAL_REQUIRED');
  if (input.team_id !== TARGET_TEAM_ID) return fail('APPROVED_TEST_TEAM_REQUIRED');
  if (typeof input.content !== 'string' || input.content.trim().length === 0
    || input.content.length > MAX_CONTENT_LENGTH || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(input.content)) {
    return fail('EXPLICIT_CONTENT_REQUIRED');
  }
  // The ordinary writer still requires explicit UI confirmation. The private
  // E2E lane relies on send_message's server-side ensure_session_inner behavior.
  if (!approvedE2E && input.team_ui_session_confirmed !== true) return fail('TEAM_UI_SESSION_CONFIRMATION_REQUIRED');
  if (input.idempotency_key !== undefined && (typeof input.idempotency_key !== 'string'
    || !/^[A-Za-z0-9._:-]{1,128}$/u.test(input.idempotency_key))) return fail('INVALID_IDEMPOTENCY_KEY');
  if (!approvedE2E && SERVER_WRITE_CONTRACT_COMMIT !== '503a87199eb978790ca77675b39c84b241535bf3') {
    return fail('SERVER_WRITE_CONTRACT_UNVERIFIED');
  }
  if (typeof fetchImpl !== 'function') return fail('HTTP_UNAVAILABLE');
  const sessionStore = store ?? storeFactory();
  if (!await privateStoreReady(sessionStore)) return fail('PAIRED_SESSION_UNAVAILABLE');

  let session;
  try { session = await sessionStore.load(); } catch { return fail('PAIRED_SESSION_UNAVAILABLE'); }
  const authCookie = sessionCookies(session, '/auth/status');
  const teamsCookie = sessionCookies(session, '/api/teams');
  const detailCookie = sessionCookies(session, TEAM_PATH);
  const messageCookie = sessionCookies(session, MESSAGE_PATH);
  if (!authCookie || !teamsCookie || !detailCookie || !messageCookie) return fail('PAIRED_SESSION_UNAVAILABLE');

  let auth;
  try { auth = await request(fetchImpl, '/auth/status', { cookie: authCookie }); }
  catch (error) {
    return error?.message === 'REDIRECT_REJECTED' ? fail('REDIRECT_REJECTED', error.status) : fail('HTTP_UNAVAILABLE');
  }
  if (auth.status !== 200) return httpError(auth.status);
  let identity;
  try { identity = await auth.response.json(); } catch { return fail('UNSUPPORTED_AUTH_RESPONSE'); }
  const userId = identity?.user?.id;
  if (!validId(userId)) return fail('AUTHENTICATED_IDENTITY_UNAVAILABLE');
  let csrf = csrfFromResponse(auth.response);
  if (csrf === null) return fail('CSRF_UNAVAILABLE');

  let teamsResult;
  let teamsResponse;
  try {
    const teams = await request(fetchImpl, `/api/teams?user_id=${encodeURIComponent(userId)}`, {
      cookie: addCsrfCookie(teamsCookie, csrf),
    });
    if (teams.status !== 200) return httpError(teams.status);
    teamsResponse = teams.response;
    teamsResult = teamData(await teamsResponse.json());
  } catch (error) {
    return error?.message === 'REDIRECT_REJECTED' ? fail('REDIRECT_REJECTED', error.status)
      : fail(error?.message === 'LOCAL_ORIGIN_REJECTED' ? 'LOCAL_ORIGIN_REJECTED' : 'UNSUPPORTED_TEAM_LIST');
  }
  const teamsCsrf = csrfFromResponse(teamsResponse);
  if (teamsCsrf === null) return fail('CSRF_UNAVAILABLE');
  if (teamsCsrf !== undefined) csrf = teamsCsrf;
  if (!teamsResult) return fail('UNSUPPORTED_TEAM_LIST');
  const namedTargets = teamsResult.filter((team) => team?.name === TARGET_TEAM_NAME);
  if (namedTargets.length !== 1) return fail(namedTargets.length > 1 ? 'TARGET_NAME_AMBIGUOUS' : 'TARGET_TEAM_NOT_FOUND');
  if (namedTargets[0]?.id !== TARGET_TEAM_ID) return fail('TARGET_TEAM_ID_MISMATCH');

  let detail;
  let detailResponse;
  try {
    const result = await request(fetchImpl, TEAM_PATH, { cookie: addCsrfCookie(detailCookie, csrf) });
    if (result.status !== 200) return httpError(result.status);
    detailResponse = result.response;
    const payload = await detailResponse.json();
    detail = payload?.success === true ? payload.data : null;
  } catch (error) {
    return error?.message === 'REDIRECT_REJECTED' ? fail('REDIRECT_REJECTED', error.status)
      : fail(error?.message === 'LOCAL_ORIGIN_REJECTED' ? 'LOCAL_ORIGIN_REJECTED' : 'UNSUPPORTED_TEAM_DETAIL');
  }
  const detailCsrf = csrfFromResponse(detailResponse);
  if (detailCsrf === null) return fail('CSRF_UNAVAILABLE');
  if (detailCsrf !== undefined) csrf = detailCsrf;
  if (!csrf) return fail('CSRF_UNAVAILABLE');
  if (!detail || detail.id !== TARGET_TEAM_ID || detail.name !== TARGET_TEAM_NAME) return fail('TARGET_TEAM_ID_MISMATCH');
  if (!hasUniqueLeader(detail)) return fail('LEADER_BINDING_UNVERIFIED');

  const replayBlock = reserveAttempt(input.content, input.idempotency_key);
  if (replayBlock) return fail(replayBlock);

  if (typeof options?.onPostAttempt === 'function') await options.onPostAttempt();
  const post = await request(fetchImpl, MESSAGE_PATH, {
    method: 'POST', cookie: messageCookie, csrf, isPost: true,
    body: { content: input.content, files: [] },
  });
  if (post.outcomeUnknown) return { ok: false, status: 'outcome_unknown', code: 'POST_OUTCOME_UNKNOWN', ...(post.status ? { http_status: post.status } : {}) };
  if (post.status < 200 || post.status >= 300) return httpError(post.status);
  let payload;
  try { payload = await post.response.json(); } catch {
    return { ok: false, status: 'outcome_unconfirmed', code: 'ACK_SCHEMA_UNCONFIRMED', http_status: post.status };
  }
  const ack = validAck(payload);
  if (!ack) return { ok: false, status: 'outcome_unconfirmed', code: 'ACK_SCHEMA_UNCONFIRMED', http_status: post.status };
  acknowledgedMessageIds.add(ack.message_id);
  return { ok: true, ...ack };
}

/**
 * Read-only HTTP prerequisite check for the one fixed E2E Team. A successful
 * result proves authenticated GET and CSRF prerequisites only; it says
 * nothing about Team runtime readiness or whether a user approved a message.
 */
export async function preflightAionUiNativeTeamSender(input = {}, {
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => key !== 'team_id')
    || input.team_id !== TARGET_TEAM_ID) return fail('APPROVED_TEST_TEAM_REQUIRED');
  if (typeof fetchImpl !== 'function') return fail('HTTP_UNAVAILABLE');
  if (!await privateStoreReady(store)) return fail('PAIRED_SESSION_UNAVAILABLE');

  let session;
  try { session = await store.load(); } catch { return fail('PAIRED_SESSION_UNAVAILABLE'); }
  const authCookie = sessionCookies(session, '/auth/status');
  const teamsCookie = sessionCookies(session, '/api/teams');
  const detailCookie = sessionCookies(session, TEAM_PATH);
  const messageCookie = sessionCookies(session, MESSAGE_PATH);
  if (!authCookie || !teamsCookie || !detailCookie || !messageCookie) {
    return fail('PAIRED_SESSION_UNAVAILABLE');
  }

  const responseMatchesRequest = (response, pathname) => {
    if (!response?.url) return true;
    try {
      const actual = new URL(response.url);
      const expected = new URL(pathname, BASE_URL);
      return actual.origin === expected.origin && actual.pathname === expected.pathname
        && actual.search === expected.search;
    } catch {
      return false;
    }
  };
  let csrf;
  const readCsrf = (response) => {
    const value = csrfFromResponse(response);
    return value === null ? null : value;
  };

  let auth;
  try { auth = await request(fetchImpl, '/auth/status', { cookie: authCookie }); }
  catch (error) {
    return error?.message === 'REDIRECT_REJECTED' ? fail('REDIRECT_REJECTED', error.status)
      : fail(error?.message === 'LOCAL_ORIGIN_REJECTED' ? 'LOCAL_ORIGIN_REJECTED' : 'HTTP_UNAVAILABLE');
  }
  if (auth.status !== 200) return httpError(auth.status);
  if (!responseMatchesRequest(auth.response, '/auth/status')) return fail('REDIRECT_REJECTED', auth.status);
  let identity;
  try { identity = await auth.response.json(); } catch { return fail('UNSUPPORTED_AUTH_RESPONSE', auth.status); }
  const userId = identity?.user?.id;
  if (!validId(userId)) return fail('AUTHENTICATED_IDENTITY_UNAVAILABLE', auth.status);
  csrf = readCsrf(auth.response);
  if (csrf === null) return fail('CSRF_UNAVAILABLE', auth.status);

  const teamsPath = `/api/teams?user_id=${encodeURIComponent(userId)}`;
  let teamsResponse;
  let teams;
  try {
    const result = await request(fetchImpl, teamsPath, {
      cookie: addCsrfCookie(teamsCookie, csrf),
    });
    if (result.status !== 200) return httpError(result.status);
    teamsResponse = result.response;
    if (!responseMatchesRequest(teamsResponse, teamsPath)) return fail('REDIRECT_REJECTED', result.status);
    teams = teamData(await teamsResponse.json());
  } catch (error) {
    return error?.message === 'REDIRECT_REJECTED' ? fail('REDIRECT_REJECTED', error.status)
      : fail(error?.message === 'LOCAL_ORIGIN_REJECTED' ? 'LOCAL_ORIGIN_REJECTED' : 'UNSUPPORTED_TEAM_LIST');
  }
  const teamsCsrf = readCsrf(teamsResponse);
  if (teamsCsrf === null) return fail('CSRF_UNAVAILABLE', 200);
  if (teamsCsrf !== undefined) csrf = teamsCsrf;
  if (!teams) return fail('UNSUPPORTED_TEAM_LIST', 200);
  const namedTargets = teams.filter((team) => team?.name === TARGET_TEAM_NAME);
  const idTargets = teams.filter((team) => team?.id === TARGET_TEAM_ID);
  if (namedTargets.length !== 1 || idTargets.length !== 1) {
    return fail(namedTargets.length > 1 || idTargets.length > 1
      ? 'TARGET_NAME_AMBIGUOUS' : 'TARGET_TEAM_NOT_FOUND', 200);
  }
  if (namedTargets[0]?.id !== TARGET_TEAM_ID || idTargets[0]?.name !== TARGET_TEAM_NAME) {
    return fail('TARGET_TEAM_ID_MISMATCH', 200);
  }

  let detail;
  let detailResponse;
  try {
    const result = await request(fetchImpl, TEAM_PATH, {
      cookie: addCsrfCookie(detailCookie, csrf),
    });
    if (result.status !== 200) return httpError(result.status);
    detailResponse = result.response;
    if (!responseMatchesRequest(detailResponse, TEAM_PATH)) return fail('REDIRECT_REJECTED', result.status);
    const payload = await detailResponse.json();
    detail = payload?.success === true ? payload.data : null;
  } catch (error) {
    return error?.message === 'REDIRECT_REJECTED' ? fail('REDIRECT_REJECTED', error.status)
      : fail(error?.message === 'LOCAL_ORIGIN_REJECTED' ? 'LOCAL_ORIGIN_REJECTED' : 'UNSUPPORTED_TEAM_DETAIL');
  }
  const detailCsrf = readCsrf(detailResponse);
  if (detailCsrf === null) return fail('CSRF_UNAVAILABLE', 200);
  if (detailCsrf !== undefined) csrf = detailCsrf;
  if (!csrf) return fail('CSRF_UNAVAILABLE', 200);
  if (!detail || detail.id !== TARGET_TEAM_ID || detail.name !== TARGET_TEAM_NAME) {
    return fail('TARGET_TEAM_ID_MISMATCH', 200);
  }
  if (!hasUniqueLeader(detail)) return fail('LEADER_BINDING_UNVERIFIED', 200);

  return {
    ok: true,
    status: 'read_ready',
    team_id: TARGET_TEAM_ID,
    team_verified: true,
    leader_verified: true,
    csrf_available: true,
    bridge_http_prerequisites_verified: true,
    team_runtime_ready: 'not_observed',
    request_sent: false,
  };
}

export const AIONUI_NATIVE_TEAM_SEND_TARGET = Object.freeze({
  team_id: TARGET_TEAM_ID,
  team_name: TARGET_TEAM_NAME,
  leader_slot_id: TARGET_LEADER_SLOT_ID,
  public_mcp_tool: true,
  enabled_by_default: false,
  contract_verified: false,
});

const E2E_INPUT_FIELDS = new Set([
  'team_id', 'leader_slot_id', 'content', 'exact_message_approved',
  'model_costs_approved', 'one_post_only_approved', 'approval_token',
]);
const E2E_ATTEMPT_ID = 'Bridge-E2E-Test:single-attempt-v1';

function e2eResult(code, extra = {}) {
  return { ok: false, status: 'blocked', code, request_sent: false, writer_enabled: false, ...extra };
}

function safeE2EErrorCode(code, fallback = 'READINESS_FAILED') {
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? code : fallback;
}

async function ensurePrivateAttemptDirectory(directory) {
  let parentInfo;
  try { parentInfo = await lstat(path.dirname(directory)); } catch { return false; }
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) return false;
  try { await mkdir(directory, { mode: 0o700 }); } catch (error) {
    if (error?.code !== 'EEXIST') return false;
  }
  try {
    const info = await lstat(directory);
    return info.isDirectory() && !info.isSymbolicLink() && (info.mode & 0o7777) === 0o700;
  } catch {
    return false;
  }
}

async function claimE2EAttempt(directory, approvalToken) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)
    || !await ensurePrivateAttemptDirectory(directory)) return { ok: false, code: 'ATTEMPT_STORE_UNAVAILABLE' };
  const claimPath = path.join(directory, 'attempt.lock');
  let handle;
  try {
    handle = await open(claimPath, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify({
      version: 1,
      attempt_id: E2E_ATTEMPT_ID,
      status: 'claimed_before_network',
      claimed_at: new Date().toISOString(),
      team_id: TARGET_TEAM_ID,
      approval_token_sha256: digest(approvalToken),
    })}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    return { ok: true };
  } catch (error) {
    try { await handle?.close(); } catch { /* close best effort */ }
    return { ok: false, code: error?.code === 'EEXIST' ? 'E2E_ATTEMPT_ALREADY_CLAIMED' : 'ATTEMPT_STORE_UNAVAILABLE' };
  }
}

async function recordE2EAttemptStatus(directory, status, requestSent) {
  const temporary = path.join(directory, `result-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  const finalPath = path.join(directory, 'attempt-result.json');
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify({
      version: 1,
      attempt_id: E2E_ATTEMPT_ID,
      status,
      request_sent: requestSent,
      updated_at: new Date().toISOString(),
    })}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    await rename(temporary, finalPath);
  } catch {
    try { await handle?.close(); } catch { /* close best effort */ }
  }
}

function fullyReadReady(result) {
  return result?.ok === true && result.status === 'read_ready'
    && result.team_id === TARGET_TEAM_ID && result.team_verified === true
    && result.leader_verified === true && result.csrf_available === true
    && result.bridge_http_prerequisites_verified === true
    && result.team_runtime_ready === 'not_observed' && result.request_sent === false;
}

function normalizeE2ESendResult(result, postStarted) {
  if (result?.ok === true && ENQUEUE_STATUSES.has(result.enqueue_status)
    && validId(result.message_id) && validId(result.team_run_id)) {
    return {
      ok: true,
      status: 'accepted',
      enqueue_status: result.enqueue_status,
      message_id: result.message_id,
      team_run_id: result.team_run_id,
      request_sent: true,
      done: false,
      completion_observed: false,
      auto_retry: false,
    };
  }
  if (result?.status === 'outcome_unknown' || result?.status === 'outcome_unconfirmed') {
    return {
      ok: false,
      status: 'outcome_unknown',
      code: safeE2EErrorCode(result.code, 'POST_OUTCOME_UNKNOWN'),
      request_sent: postStarted,
      done: false,
      auto_retry: false,
    };
  }
  return {
    ok: false,
    status: 'blocked',
    code: safeE2EErrorCode(result?.code, 'SEND_BLOCKED'),
    request_sent: postStarted,
    done: false,
    auto_retry: false,
  };
}

/**
 * One non-MCP execution lane for the exact approved connectivity probe. The
 * ordinary writer remains disabled; this path mints an in-memory capability
 * only after strict approval, durable one-shot claim, and read-only readiness.
 */
export async function runAionUiNativeTeamE2EOnce(input = {}, options = {}) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !E2E_INPUT_FIELDS.has(key))
      || !options || typeof options !== 'object' || Array.isArray(options)) {
      return e2eResult('INVALID_APPROVAL_INPUT');
    }

    const usedTokens = options.usedApprovalTokens ?? usedE2EApprovalTokens;
    const approval = validateAionUiNativeTeamE2EApproval({
      team_id: input.team_id,
      leader_slot_id: input.leader_slot_id,
      content: input.content,
      exact_message_approved: input.exact_message_approved,
      model_costs_approved: input.model_costs_approved,
      one_post_only_approved: input.one_post_only_approved,
      approval_token: input.approval_token,
    }, { usedApprovalTokens: usedTokens });
    if (approval.ok !== true) return e2eResult(safeE2EErrorCode(approval.code, 'APPROVAL_REJECTED'));
    const mode = options.mode ?? 'dry-run';
    if (mode === 'dry-run') {
      return {
        ok: true,
        status: 'dry_run_validated',
        team_id: TARGET_TEAM_ID,
        leader_slot_id: TARGET_LEADER_SLOT_ID,
        approval_validated: true,
        request_sent: false,
        writer_enabled: false,
      };
    }
    if (mode !== 'execute') return e2eResult('INVALID_EXECUTION_MODE');

    const stateDirectory = options.stateDirectory ?? DEFAULT_E2E_ATTEMPT_DIRECTORY;
    const claim = await claimE2EAttempt(stateDirectory, input.approval_token);
    if (!claim.ok) return e2eResult(claim.code);
    if (usedTokens instanceof Set) usedTokens.add(input.approval_token);

    let postStarted = false;
    const persist = (status) => recordE2EAttemptStatus(stateDirectory, status, postStarted);
    await persist('readiness_check_started');

    let sessionStore;
    try { sessionStore = options.store ?? (options.storeFactory ?? createPairedSessionStore)(); }
    catch { await persist('blocked_store_unavailable'); return e2eResult('PAIRED_SESSION_UNAVAILABLE'); }
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;

    const readinessRunner = options.preflightImpl ?? preflightAionUiNativeTeamSender;
    const readiness = await readinessRunner({ team_id: TARGET_TEAM_ID }, { fetchImpl, store: sessionStore });
    if (!fullyReadReady(readiness)) {
      const code = readiness?.team_runtime_ready !== undefined
        && readiness.team_runtime_ready !== 'not_observed'
        ? 'RUNTIME_STATE_MISMATCH'
        : safeE2EErrorCode(readiness?.code, 'READINESS_FAILED');
      await persist(`blocked_${code.toLowerCase()}`);
      return e2eResult(code);
    }

    let sendResult;
    try {
      const exactSendInput = {
        team_id: TARGET_TEAM_ID,
        leader_slot_id: TARGET_LEADER_SLOT_ID,
        content: AIONUI_NATIVE_TEAM_E2E_APPROVAL_TARGET.content,
        approval_confirmed: true,
        idempotency_key: `team-e2e:${digest(input.approval_token)}`,
      };
      if (typeof options.sendImpl === 'function') {
        postStarted = true;
        await persist('post_started');
        sendResult = await options.sendImpl(exactSendInput, { fetchImpl, store: sessionStore });
      } else {
        const capability = Object.freeze(Object.create(null));
        oneTimeE2ECapabilities.add(capability);
        sendResult = await sendAionUiNativeTeamMessageCore(exactSendInput, {
        fetchImpl,
        store: sessionStore,
        onPostAttempt: async () => {
          postStarted = true;
          await persist('post_started');
        },
        }, capability);
      }
    } catch {
      sendResult = { ok: false, status: postStarted ? 'outcome_unknown' : 'blocked', code: postStarted ? 'POST_OUTCOME_UNKNOWN' : 'SEND_FAILED' };
    }
    const normalized = normalizeE2ESendResult(sendResult, postStarted);
    await persist(normalized.status);
    return normalized;
  } catch {
    return e2eResult('E2E_EXECUTION_FAILED');
  }
}
