/**
 * User-approved, one-shot native AionRS session operations for the pinned
 * built-in Aion CLI agent. No model or assistant can be selected by callers.
 */
import { createHash } from 'node:crypto';
import { lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';

const BASE_URL = 'http://127.0.0.1:25808';
const AGENT_ID = '632f31d2';
const ASSISTANT_ID = 'bare:632f31d2';
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = path.join(PROJECT_ROOT, 'workspaces', 'demo-research');
const SESSION_COOKIE_NAMES = ['aionui-webhost-session', 'aionui-session'];
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/u;
const CSRF_VALUE = /^[a-f0-9]{64}$/iu;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,256}$/u;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_CONTENT_LENGTH = 200000;
const MAX_REPLAY_GUARD_ENTRIES = 4096;
const CREATE_PATH = '/api/conversations';
const AUTH_PATH = '/auth/status';

// Store only action digests, never prompts, cookies, or session identifiers.
const createAttempts = new Set();
const sendAttempts = new Set();

function fail(code, extra = {}) {
  return { ok: false, status: 'blocked', code, ...extra };
}

function pathMatches(cookiePath, requestPath) {
  if (cookiePath === requestPath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}

function validId(value) {
  return typeof value === 'string' && SAFE_ID.test(value);
}

function validConversationId(value) {
  return typeof value === 'string' && CONVERSATION_ID.test(value);
}

function allowedUrl(value) {
  const url = value instanceof URL ? value : new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port !== '25808'
    || url.username || url.password || url.origin !== BASE_URL) {
    throw new Error('LOCAL_ORIGIN_REJECTED');
  }
  return url;
}

async function isPrivateStoreReady(store) {
  if (typeof store?.filePath !== 'string' || !store.filePath) return false;
  try {
    const [directoryInfo, fileInfo] = await Promise.all([
      lstat(path.dirname(store.filePath)), lstat(store.filePath),
    ]);
    return directoryInfo.isDirectory() && (directoryInfo.mode & 0o7777) === 0o700
      && fileInfo.isFile() && (fileInfo.mode & 0o7777) === 0o600;
  } catch {
    return false;
  }
}

function pairedCookieHeader(session, requestPath) {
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

function splitCombinedSetCookie(value) {
  const cookies = [];
  let start = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quoted && escaped) escaped = false;
    else if (quoted && character === '\\') escaped = true;
    else if (character === '"') quoted = !quoted;
    else if (character === ',' && !quoted
      && /^\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+=/.test(value.slice(index + 1))) {
      cookies.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  cookies.push(value.slice(start).trim());
  return cookies.filter(Boolean);
}

function setCookieLines(response) {
  if (typeof response?.headers?.getSetCookie === 'function') {
    const lines = response.headers.getSetCookie();
    return Array.isArray(lines) ? lines : [];
  }
  const combined = response?.headers?.get?.('set-cookie');
  return typeof combined === 'string' && combined ? splitCombinedSetCookie(combined) : [];
}

function csrfFromResponse(response, requestPaths) {
  const lines = setCookieLines(response);
  const matches = [];
  for (const line of lines) {
    if (typeof line !== 'string') continue;
    const [pair = '', ...attributes] = line.split(';');
    const separator = pair.indexOf('=');
    if (separator < 0 || pair.slice(0, separator).trim() !== 'aionui-csrf-token') continue;
    const value = pair.slice(separator + 1).trim();
    let cookiePath = null;
    let httpOnly = false;
    let secure = false;
    let expiresAt = null;
    let maxAge = null;
    let invalidExpiry = false;
    for (const rawAttribute of attributes) {
      const attribute = rawAttribute.trim();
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
    let decoded = '';
    try { decoded = decodeURIComponent(value); } catch { /* invalid encoding fails closed */ }
    matches.push(CSRF_VALUE.test(decoded) && typeof cookiePath === 'string'
      && cookiePath.startsWith('/') && requestPaths.every((item) => pathMatches(cookiePath, item))
      && !httpOnly && !secure && !invalidExpiry && (expiresAt === null || expiresAt > Date.now())
      ? decoded : null);
  }
  if (matches.length === 0) return undefined;
  return matches.length === 1 ? matches[0] : null;
}

function safeStatus(response) {
  const status = response?.status;
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function responseRedirected(response, expectedUrl, status) {
  if (response?.type === 'opaqueredirect' || (status >= 300 && status < 400)) return true;
  if (!response?.url) return false;
  try {
    const actual = new URL(response.url);
    return actual.origin !== expectedUrl.origin || actual.pathname !== expectedUrl.pathname
      || actual.search !== expectedUrl.search || actual.hash !== expectedUrl.hash;
  } catch {
    return true;
  }
}

async function request(fetchImpl, pathname, {
  method = 'GET', cookie, csrf, body, post = false,
} = {}) {
  let url;
  try { url = allowedUrl(new URL(pathname, BASE_URL)); } catch {
    return { failure: fail('LOCAL_ORIGIN_REJECTED') };
  }
  const headers = { accept: 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (csrf) {
    headers['x-csrf-token'] = csrf;
    headers.Cookie = `${headers.Cookie ? `${headers.Cookie}; ` : ''}aionui-csrf-token=${encodeURIComponent(csrf)}`;
  }
  if (body !== undefined) headers['content-type'] = 'application/json';
  let response;
  try {
    response = await fetchImpl(url, {
      method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(8_000),
    });
  } catch {
    return post ? { outcomeUnknown: true } : { failure: fail('HTTP_UNAVAILABLE') };
  }
  const status = safeStatus(response);
  if (status === null) return post ? { outcomeUnknown: true } : { failure: fail('HTTP_UNAVAILABLE') };
  if (responseRedirected(response, url, status)) {
    return post ? { outcomeUnknown: true, http_status: status }
      : { failure: fail('REDIRECT_REJECTED', { http_status: status }) };
  }
  return { response, status };
}

async function readJson(response) {
  try { return await response.json(); } catch { return null; }
}

function statusFailure(status) {
  if (status === 401) return fail('AUTH_REQUIRED', { http_status: status });
  if (status === 403) return fail('PERMISSION_DENIED', { http_status: status });
  if (status === 404) return fail('NOT_FOUND_OR_NOT_AUTHORIZED', { http_status: status });
  return fail('HTTP_REJECTED', { http_status: status });
}

async function bootstrapUserSession(fetchImpl, store, requestPaths) {
  if (!await isPrivateStoreReady(store)) return { failure: fail('PAIRED_SESSION_UNAVAILABLE') };
  let paired;
  try { paired = await store.load(); } catch { return { failure: fail('PAIRED_SESSION_UNAVAILABLE') }; }
  const cookie = pairedCookieHeader(paired, AUTH_PATH);
  const createCookie = pairedCookieHeader(paired, CREATE_PATH);
  if (!cookie || !createCookie) {
    return { failure: fail('PAIRED_SESSION_UNAVAILABLE') };
  }
  const auth = await request(fetchImpl, AUTH_PATH, { cookie });
  if (auth.failure) return { failure: auth.failure };
  if (auth.status !== 200) return { failure: statusFailure(auth.status) };
  const identity = await readJson(auth.response);
  if (!validId(identity?.user?.id)) return { failure: fail('AUTHENTICATED_IDENTITY_UNAVAILABLE') };
  let csrf = csrfFromResponse(auth.response, requestPaths);
  if (csrf === null) return { failure: fail('CSRF_UNAVAILABLE') };
  if (!csrf) {
    const list = await request(fetchImpl, CREATE_PATH, { cookie: createCookie });
    if (list.failure) return { failure: list.failure };
    if (list.status !== 200) return { failure: statusFailure(list.status) };
    const listPayload = await readJson(list.response);
    if (listPayload?.success !== true || !Array.isArray(listPayload?.data?.items)) {
      return { failure: fail('CONVERSATION_LIST_RESPONSE_INVALID') };
    }
    csrf = csrfFromResponse(list.response, requestPaths);
    if (!csrf) return { failure: fail('CSRF_UNAVAILABLE') };
  }
  return { cookie: createCookie, csrf, userId: identity.user.id };
}

async function currentAionrsBinding(getCatalog) {
  if (typeof getCatalog !== 'function') return { failure: fail('AGENT_CATALOG_UNAVAILABLE') };
  let catalog;
  try { catalog = await getCatalog(); } catch { return { failure: fail('AGENT_CATALOG_UNAVAILABLE') }; }
  if (catalog?.ok !== true || catalog.registry_complete !== true
    || catalog.scope !== 'authenticated_current_user'
    || !Array.isArray(catalog.agents) || !Array.isArray(catalog.assistants)) {
    return { failure: fail('AUTHENTICATED_CATALOG_SCOPE_UNVERIFIED') };
  }
  const agents = catalog.agents.filter((item) => item?.id === AGENT_ID);
  const assistants = catalog.assistants.filter((item) => item?.id === ASSISTANT_ID);
  if (agents.length !== 1 || assistants.length !== 1) {
    return { failure: fail('AIONRS_BINDING_NOT_UNIQUE') };
  }
  const [agent] = agents;
  const [assistant] = assistants;
  if (agent.agent_type !== 'aionrs' || agent.backend !== null
    || agent.enabled !== true || agent.installed !== true
    || agent.status !== 'online' || agent.actual_availability !== true
    || assistant.agent_id !== AGENT_ID || assistant.enabled !== true || assistant.unmatched === true) {
    return { failure: fail('AIONRS_AGENT_NOT_AVAILABLE') };
  }
  return { agent, assistant };
}

async function canonicalWorkspace(workspace, cfg) {
  if (workspace !== WORKSPACE) return null;
  const roots = Array.isArray(cfg?.allowedWorkspaceRoots) ? cfg.allowedWorkspaceRoots : [];
  if (roots.length === 0) return null;
  async function containsSymlink(value) {
    const parsed = path.parse(value);
    let current = parsed.root;
    for (const part of value.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      try { if ((await lstat(current)).isSymbolicLink()) return true; } catch { return true; }
    }
    return false;
  }
  try {
    if (await containsSymlink(WORKSPACE)) return null;
    const [workspaceReal, workspaceStat] = await Promise.all([realpath(WORKSPACE), stat(WORKSPACE)]);
    if (!workspaceStat.isDirectory() || workspaceReal !== WORKSPACE) return null;
    for (const root of roots) {
      if (typeof root !== 'string' || !path.isAbsolute(root) || await containsSymlink(root)) continue;
      let rootReal;
      try { rootReal = await realpath(root); } catch { continue; }
      const relative = path.relative(rootReal, workspaceReal);
      if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..'
        && !path.isAbsolute(relative))) return workspaceReal;
    }
  } catch { return null; }
  return null;
}

function reserveDigest(set, value) {
  const digest = createHash('sha256').update(value, 'utf8').digest('hex');
  if (set.has(digest)) return 'DUPLICATE_ACTION_BLOCKED';
  if (set.size >= MAX_REPLAY_GUARD_ENTRIES) return 'REPLAY_GUARD_CAPACITY';
  set.add(digest);
  return null;
}

function safeConversation(detail, conversationId, workspace, userId = null) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail) || detail.id !== conversationId) {
    return 'CONVERSATION_RESPONSE_INVALID';
  }
  for (const key of ['user_id', 'userId', 'owner_id', 'ownerId', 'created_by', 'createdBy']) {
    if (!Object.hasOwn(detail, key)) continue;
    const value = typeof detail[key] === 'string' ? detail[key] : detail[key]?.id;
    if (!validId(value) || (userId && value !== userId)) return 'CONVERSATION_NOT_OWNED_BY_CURRENT_USER';
  }
  if (detail.type === 'team' || detail.team_id !== undefined || detail.extra?.team_id !== undefined) {
    return 'TEAM_CONVERSATION_FORBIDDEN';
  }
  if (detail.type !== 'aionrs' || detail.assistant?.id !== ASSISTANT_ID
    || detail.extra?.agent_id !== AGENT_ID) return 'AIONRS_CONVERSATION_REQUIRED';
  if (detail.extra?.backend !== undefined && detail.extra.backend !== null
    && detail.extra.backend !== 'aionrs') return 'AIONRS_CONVERSATION_REQUIRED';
  if (detail.extra?.workspace !== workspace) return 'WORKSPACE_MISMATCH';
  return null;
}

async function getConversation(fetchImpl, cookie, csrf, conversationId) {
  const route = `${CREATE_PATH}/${encodeURIComponent(conversationId)}`;
  const result = await request(fetchImpl, route, { cookie, csrf });
  if (result.failure) return { failure: result.failure };
  if (result.status !== 200) return { failure: statusFailure(result.status) };
  const payload = await readJson(result.response);
  if (payload?.success !== true) return { failure: fail('CONVERSATION_RESPONSE_INVALID') };
  return { detail: payload.data };
}

async function requireCurrentUserConversation(fetchImpl, cookie, csrf, userId, conversationId) {
  const route = `${CREATE_PATH}?user_id=${encodeURIComponent(userId)}`;
  const result = await request(fetchImpl, route, { cookie, csrf });
  if (result.failure) return { failure: result.failure };
  if (result.status !== 200) return { failure: statusFailure(result.status) };
  const payload = await readJson(result.response);
  if (payload?.success !== true || !Array.isArray(payload?.data?.items)) {
    return { failure: fail('CONVERSATION_LIST_RESPONSE_INVALID') };
  }
  const matches = payload.data.items.filter((item) => item?.id === conversationId);
  if (matches.length !== 1) return { failure: fail('CONVERSATION_NOT_OWNED_BY_CURRENT_USER') };
  return {};
}

function postFailure(result, operation) {
  if (result.outcomeUnknown) {
    return { ok: false, status: 'outcome_unknown', code: `${operation}_POST_OUTCOME_UNKNOWN`,
      ...(Number.isInteger(result.http_status) ? { http_status: result.http_status } : {}) };
  }
  if (result.failure) return result.failure;
  if (result.status >= 500 || (result.status >= 200 && result.status < 300)) {
    return { ok: false, status: 'outcome_unknown', code: `${operation}_POST_OUTCOME_UNKNOWN`, http_status: result.status };
  }
  return statusFailure(result.status);
}

function validInputKeys(input, allowed) {
  return Object.keys(input).every((key) => allowed.includes(key));
}

/** Create one verified, empty AionRS conversation. Never sends a message. */
export async function createAionUiNativeAionrsTestSession(input = {}, {
  cfg, getCatalog, fetchImpl = globalThis.fetch, store = createPairedSessionStore(),
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || !validInputKeys(input, ['workspace', 'approval_confirmed'])) return fail('INVALID_INPUT');
  if (input.approval_confirmed !== true) return fail('APPROVAL_REQUIRED');
  if (typeof fetchImpl !== 'function') return fail('HTTP_UNAVAILABLE');
  const workspace = await canonicalWorkspace(input.workspace, cfg);
  if (!workspace) return fail('WORKSPACE_NOT_ALLOWED');
  const detailRoute = `${CREATE_PATH}/aionrs-verification-placeholder`;
  const messagesRoute = `${detailRoute}/messages`;
  const session = await bootstrapUserSession(fetchImpl, store, [CREATE_PATH, detailRoute, messagesRoute]);
  if (session.failure) return session.failure;
  const binding = await currentAionrsBinding(getCatalog);
  if (binding.failure) return binding.failure;
  if (await canonicalWorkspace(workspace, cfg) !== workspace) return fail('WORKSPACE_CHANGED');
  const replay = reserveDigest(createAttempts, `create\0${ASSISTANT_ID}\0${workspace}`);
  if (replay) return fail(replay);
  const post = await request(fetchImpl, CREATE_PATH, {
    method: 'POST', cookie: session.cookie, csrf: session.csrf, post: true,
    body: {
      name: 'ChatGPT Bridge Aion CLI direct test',
      assistant: { id: binding.assistant.id },
      extra: { workspace },
    },
  });
  if (post.outcomeUnknown || post.failure || post.status !== 201) {
    if (post.failure && !post.outcomeUnknown) return post.failure;
    return postFailure(post, 'CREATE');
  }
  const payload = await readJson(post.response);
  const conversationId = payload?.success === true && validConversationId(payload?.data?.id)
    ? payload.data.id : null;
  if (!conversationId) return { ok: false, status: 'outcome_unconfirmed', code: 'CREATE_ACK_UNCONFIRMED', http_status: post.status };
  const verified = await getConversation(fetchImpl, session.cookie, session.csrf, conversationId);
  if (verified.failure || safeConversation(verified.detail, conversationId, workspace, session.userId)) {
    return { ok: false, status: 'outcome_unconfirmed', code: 'CREATED_BUT_UNVERIFIED', conversation_id: conversationId };
  }
  return {
    ok: true, status: 'created', created: true, sent: false, conversation_id: conversationId,
    agent_id: AGENT_ID, assistant_id: ASSISTANT_ID, backend: verified.detail.extra?.backend ?? null,
    workspace, verified: true, request_sent: true,
  };
}

/** Send one exactly approved message to a verified current-user AionRS session. */
export async function sendAionUiNativeAionrsTestMessage(input = {}, {
  cfg, getCatalog, fetchImpl = globalThis.fetch, store = createPairedSessionStore(),
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || !validInputKeys(input, ['conversation_id', 'workspace', 'content', 'approved_content', 'approval_confirmed', 'model_cost_acknowledged'])) {
    return fail('INVALID_INPUT', { sent: false });
  }
  if (input.approval_confirmed !== true) return fail('APPROVAL_REQUIRED', { sent: false });
  if (typeof input.content !== 'string' || input.content.trim().length === 0
    || input.content.length > MAX_CONTENT_LENGTH
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(input.content)
    || input.approved_content !== input.content) {
    return fail('EXACT_APPROVED_CONTENT_REQUIRED', { sent: false });
  }
  if (input.model_cost_acknowledged !== true) return fail('MODEL_COST_ACKNOWLEDGEMENT_REQUIRED', { sent: false });
  if (!validConversationId(input.conversation_id)) return fail('INVALID_CONVERSATION_ID', { sent: false });
  if (typeof fetchImpl !== 'function') return fail('HTTP_UNAVAILABLE', { sent: false });
  const workspace = await canonicalWorkspace(input.workspace, cfg);
  if (!workspace) return fail('WORKSPACE_NOT_ALLOWED', { sent: false });
  const conversationId = input.conversation_id;
  const detailRoute = `${CREATE_PATH}/${encodeURIComponent(conversationId)}`;
  const messagesRoute = `${detailRoute}/messages`;
  const session = await bootstrapUserSession(fetchImpl, store, [CREATE_PATH, detailRoute, messagesRoute]);
  if (session.failure) return { ...session.failure, sent: false };
  const ownership = await requireCurrentUserConversation(fetchImpl, session.cookie, session.csrf,
    session.userId, conversationId);
  if (ownership.failure) return { ...ownership.failure, sent: false };
  const current = await getConversation(fetchImpl, session.cookie, session.csrf, conversationId);
  if (current.failure) return { ...current.failure, sent: false };
  const conversationError = safeConversation(current.detail, conversationId, workspace, session.userId);
  if (conversationError) return fail(conversationError, { sent: false });
  const binding = await currentAionrsBinding(getCatalog);
  if (binding.failure) return { ...binding.failure, sent: false };
  if (await canonicalWorkspace(workspace, cfg) !== workspace
    || current.detail.extra.workspace !== workspace) return fail('WORKSPACE_CHANGED', { sent: false });
  const replay = reserveDigest(sendAttempts, `send\0${conversationId}\0${workspace}\0${input.content}`);
  if (replay) return fail(replay, { sent: false });
  const post = await request(fetchImpl, messagesRoute, {
    method: 'POST', cookie: session.cookie, csrf: session.csrf, post: true,
    body: { content: input.content, files: [], sessions: [], inject_skills: [], hidden: false },
  });
  if (post.outcomeUnknown || post.failure || (post.status !== 200 && post.status !== 202)) {
    if (post.failure && !post.outcomeUnknown) return { ...post.failure, sent: false };
    return { ...postFailure(post, 'SEND'), sent: false };
  }
  const payload = await readJson(post.response);
  const ack = payload?.success === true ? payload.data : null;
  if (!validId(ack?.msg_id) || !validId(ack?.turn_id)) {
    return { ok: false, status: 'outcome_unconfirmed', code: 'SEND_ACK_UNCONFIRMED', sent: false, http_status: post.status };
  }
  const states = new Set(['starting', 'running', 'idle', 'waiting_confirmation', 'completed', 'failed', 'cancelled']);
  const runtimeState = typeof ack.runtime?.state === 'string' && states.has(ack.runtime.state)
    ? ack.runtime.state : undefined;
  return {
    ok: true, status: 'accepted', sent: true, conversation_id: conversationId,
    msg_id: ack.msg_id, turn_id: ack.turn_id, accepted_http_status: post.status,
    ...(runtimeState ? { runtime_state: runtimeState } : {}), request_sent: true,
  };
}

export const AIONUI_NATIVE_AIONRS_SESSION_TARGET = Object.freeze({
  agent_id: AGENT_ID,
  assistant_id: ASSISTANT_ID,
  agent_type: 'aionrs',
  workspace: WORKSPACE,
});
