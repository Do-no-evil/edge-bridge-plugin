import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';

const BASE_URL = 'http://127.0.0.1:25808';
const CONVERSATION_ID = 'be95ef2f';
const TARGET_MSG_ID = '329b6758';
const TARGET_TURN_ID = 'turn_e3cd2128';
const AGENT_ID = '632f31d2';
const ASSISTANT_ID = 'bare:632f31d2';
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = path.join(PROJECT_ROOT, 'workspaces', 'demo-research');
const SESSION_COOKIE_NAMES = ['aionui-webhost-session', 'aionui-session'];
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/u;
const USER_ID = /^[A-Za-z0-9._:-]{1,256}$/u;
const SAFE_IDENTIFIER = /^[A-Za-z0-9_./:-]{1,128}$/u;
const SECRET_VALUE = /(?:\bBearer\s+\S+|(?:api[_-]?key|token|password|secret)\s*[:=]\s*\S+|\bsk-[A-Za-z0-9_-]{12,}|aionui-[A-Za-z0-9-]*(?:session|csrf)[=:]\S+)/iu;
const CONVERSATION_STATUSES = new Set(['pending', 'running', 'finished']);
const RUNTIME_STATES = new Set([
  'idle', 'starting', 'running', 'queued', 'completed', 'failed', 'error',
  'waiting_confirmation', 'paused', 'stopping', 'cancelled',
]);
const TASK_STATUSES = new Set(['pending', 'running', 'finished']);
const MESSAGE_TYPES = new Set([
  'text', 'tips', 'tool_call', 'tool_group', 'agent_status', 'permission',
  'acp_tool_call', 'plan', 'thinking', 'error',
]);
const MESSAGE_STATUSES = new Set(['finish', 'pending', 'error', 'work']);
const POSITIONS = new Set(['right', 'left', 'center', 'pop']);

class DiagnosticError extends Error {
  constructor(code, status = null) {
    super(code);
    this.code = code;
    this.status = Number.isInteger(status) ? status : null;
  }
}

function failure(code, status = null) {
  return {
    ok: false,
    conversation_id: CONVERSATION_ID,
    assistant_binding_verified: false,
    diagnostic_status: 'unavailable',
    error_code: code,
    response_status: Number.isInteger(status) ? status : null,
  };
}

function pathMatches(cookiePath, requestPath) {
  if (cookiePath === requestPath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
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

function cookieHeader(session, requestPaths) {
  if (session?.version !== 1 || !Array.isArray(session.cookies)) return null;
  const selected = new Map();
  for (const cookie of session.cookies) {
    if (!SESSION_COOKIE_NAMES.includes(cookie?.name)
      || typeof cookie.value !== 'string' || !COOKIE_VALUE.test(cookie.value)
      || typeof cookie.path !== 'string' || !cookie.path.startsWith('/')
      || /[\u0000-\u001f\u007f;,]/u.test(cookie.path)
      || cookie.secure !== false
      || (cookie.expiresAt !== null && !Number.isFinite(cookie.expiresAt))
      || (cookie.expiresAt !== null && cookie.expiresAt <= Date.now())
      || !requestPaths.every((requestPath) => pathMatches(cookie.path, requestPath))) continue;
    if (selected.has(cookie.name)) return null;
    selected.set(cookie.name, cookie.value);
  }
  if (SESSION_COOKIE_NAMES.some((name) => !selected.has(name))) return null;
  return SESSION_COOKIE_NAMES.map((name) => `${name}=${selected.get(name)}`).join('; ');
}

function allowedUrl(pathname) {
  const url = new URL(pathname, BASE_URL);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port !== '25808'
    || url.username || url.password || url.origin !== BASE_URL) {
    throw new DiagnosticError('LOCAL_ORIGIN_REJECTED');
  }
  return url;
}

async function get(fetchImpl, pathname, cookie) {
  const url = allowedUrl(pathname);
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json', Cookie: cookie },
      redirect: 'manual',
      credentials: 'omit',
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    throw new DiagnosticError('HTTP_UNAVAILABLE');
  }
  const status = response?.status;
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw new DiagnosticError('HTTP_UNAVAILABLE');
  }
  if (status >= 300 && status < 400) throw new DiagnosticError('REDIRECT_REJECTED', status);
  if (response.url) {
    try {
      const actual = new URL(response.url);
      if (actual.origin !== url.origin || actual.pathname !== url.pathname || actual.search !== url.search) {
        throw new DiagnosticError('REDIRECT_REJECTED', status);
      }
    } catch (error) {
      if (error instanceof DiagnosticError) throw error;
      throw new DiagnosticError('REDIRECT_REJECTED', status);
    }
  }
  return { response, status };
}

async function json(response) {
  try {
    return await response.json();
  } catch {
    throw new DiagnosticError('UNSUPPORTED_RESPONSE');
  }
}

function httpFailure(status) {
  if (status === 401) return 'AUTH_REQUIRED';
  if (status === 403) return 'PERMISSION_DENIED';
  if (status === 404) return 'NOT_FOUND_OR_NOT_AUTHORIZED';
  return 'HTTP_REJECTED';
}

function ownerValue(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.id === 'string') {
    return value.id;
  }
  return null;
}

function ownerMatches(detail, userId) {
  for (const key of ['user_id', 'userId', 'owner_id', 'ownerId', 'created_by', 'createdBy']) {
    if (!Object.hasOwn(detail, key)) continue;
    const value = ownerValue(detail[key]);
    if (!USER_ID.test(value ?? '') || value !== userId) return false;
  }
  return true;
}

function verifyOwnedConversationList(payload, userId, status) {
  if (payload?.success !== true || !payload?.data || typeof payload.data !== 'object'
    || Array.isArray(payload.data) || !Array.isArray(payload.data.items)) {
    throw new DiagnosticError('CONVERSATION_LIST_RESPONSE_INVALID', status);
  }
  const matches = payload.data.items.filter((item) => item && typeof item === 'object'
    && !Array.isArray(item) && item.id === CONVERSATION_ID);
  if (matches.length !== 1 || !ownerMatches(matches[0], userId)) {
    throw new DiagnosticError('CONVERSATION_NOT_OWNED_BY_CURRENT_USER', status);
  }
}

function verifyConversation(detail, userId, status) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail) || detail.id !== CONVERSATION_ID) {
    throw new DiagnosticError('CONVERSATION_RESPONSE_INVALID', status);
  }
  if (!ownerMatches(detail, userId)) {
    throw new DiagnosticError('CONVERSATION_NOT_OWNED_BY_CURRENT_USER', status);
  }
  if (detail.type === 'team' || detail.team_id !== undefined || detail.extra?.team_id !== undefined) {
    throw new DiagnosticError('TEAM_CONVERSATION_FORBIDDEN', status);
  }
  if (detail.type !== 'aionrs' || detail.assistant?.id !== ASSISTANT_ID
    || detail.extra?.agent_id !== AGENT_ID || detail.extra?.workspace !== WORKSPACE
    || (detail.extra?.backend !== undefined && detail.extra.backend !== null && detail.extra.backend !== 'aionrs')) {
    throw new DiagnosticError('AIONRS_CONVERSATION_MISMATCH', status);
  }
  return detail;
}

function parseMessages(payload, status) {
  const data = payload?.data;
  if (payload?.success !== true || !data || typeof data !== 'object' || Array.isArray(data)
    || !Array.isArray(data.items)) {
    throw new DiagnosticError('UNSUPPORTED_MESSAGES_RESPONSE', status);
  }
  if (data.items.some((item) => !item || typeof item !== 'object' || Array.isArray(item)
    || item.conversation_id !== CONVERSATION_ID)) {
    throw new DiagnosticError('CROSS_CONVERSATION_MESSAGE', status);
  }
  return data.items;
}

function enumValue(value, allowed) {
  return typeof value === 'string' && allowed.has(value) ? value : 'other';
}

function targetIndex(items) {
  const indexes = [];
  for (let index = 0; index < items.length; index += 1) {
    if (items[index].msg_id === TARGET_MSG_ID) indexes.push(index);
  }
  if (indexes.length !== 1) return null;
  const item = items[indexes[0]];
  return item.type === 'text' && item.position === 'right' && item.hidden !== true ? indexes[0] : null;
}

function safeIdentifier(value) {
  if (typeof value !== 'string' || !SAFE_IDENTIFIER.test(value) || SECRET_VALUE.test(value)) return null;
  return value;
}

function modelIdentifiers(model) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) {
    return { model_configured: false, provider_id: null, model_id: null };
  }
  const provider = model.provider_id ?? model.providerId ?? model.provider?.id ?? model.provider;
  const modelId = model.model_id ?? model.modelId ?? model.model?.id ?? model.id ?? model.model;
  return {
    model_configured: Object.keys(model).length > 0,
    provider_id: safeIdentifier(provider),
    model_id: safeIdentifier(modelId),
  };
}

function messageCounts(items, property, allowed) {
  const counts = {};
  for (const item of items) {
    const key = enumValue(item[property], allowed);
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function metadata(items) {
  return items.slice(-10).map((item) => ({
    type: enumValue(item.type, MESSAGE_TYPES),
    position: enumValue(item.position, POSITIONS),
    status: item.status === null || item.status === undefined ? null : enumValue(item.status, MESSAGE_STATUSES),
    hidden: item.hidden === true,
    belongs_to_target_turn: item.backend_turn_id === TARGET_TURN_ID,
  }));
}

function contentStrings(value, depth = 0) {
  if (depth > 2 || value === null || value === undefined) return [];
  if (typeof value === 'string') return [value.slice(0, 5000)];
  if (Array.isArray(value)) return value.slice(0, 20).flatMap((item) => contentStrings(item, depth + 1));
  if (typeof value !== 'object') return [];
  const strings = [];
  for (const key of ['content', 'message', 'error', 'detail', 'text']) {
    if (Object.hasOwn(value, key)) strings.push(...contentStrings(value[key], depth + 1));
  }
  return strings;
}

function errorCategory(text) {
  if (/\b(credential|authentication|unauthori[sz]ed|invalid (?:api )?key|invalid token|401)\b/iu.test(text)) {
    return 'credential_invalid';
  }
  if (/\b(no model|model (?:is )?not configured|model unavailable|model not found)\b/iu.test(text)) {
    return 'no_model';
  }
  if (/\b(quota|rate.?limit|too many requests|429|billing limit)\b/iu.test(text)) return 'quota_or_rate_limit';
  if (/\b(network|connection|timeout|timed out|dns|socket|fetch failed)\b/iu.test(text)) return 'network';
  return 'other';
}

function afterTargetDiagnostics(items, index) {
  let tipsPresent = false;
  let errorPresent = false;
  const errorTexts = [];
  let unfinishedAssistantTextCount = 0;
  const unfinishedStatuses = new Set();
  for (let cursor = index + 1; cursor < items.length; cursor += 1) {
    const item = items[cursor];
    if (item.type === 'text' && item.position === 'right') break;
    if (item.type === 'tips') tipsPresent = true;
    if (item.status === 'error' || item.type === 'error') {
      errorPresent = true;
      errorTexts.push(...contentStrings(item.content));
    }
    if (item.type === 'text' && item.position === 'left' && item.hidden !== true && item.status !== 'finish') {
      unfinishedAssistantTextCount += 1;
      unfinishedStatuses.add(item.status === null || item.status === undefined
        ? 'null' : enumValue(item.status, MESSAGE_STATUSES));
    }
  }
  const category = errorPresent
    ? errorCategory(errorTexts.join(' ').slice(0, 10000))
    : null;
  return {
    error_message_record_present: errorPresent,
    tips_present: tipsPresent,
    error_category: category,
    unfinished_assistant_text_count: unfinishedAssistantTextCount,
    unfinished_assistant_text_statuses: [...unfinishedStatuses].sort(),
  };
}

function diagnostic(detail, items, messagesStatus) {
  const runtime = detail.runtime && typeof detail.runtime === 'object' && !Array.isArray(detail.runtime)
    ? detail.runtime : {};
  const index = targetIndex(items);
  const model = modelIdentifiers(detail.model);
  const result = {
    ok: true,
    conversation_id: CONVERSATION_ID,
    diagnostic_status: index === null ? 'unknown' : 'diagnosed',
    response_status: messagesStatus,
    conversation_status: CONVERSATION_STATUSES.has(detail.status) ? detail.status : null,
    runtime_state: RUNTIME_STATES.has(runtime.state) ? runtime.state : null,
    runtime_task_status: TASK_STATUSES.has(runtime.task_status) ? runtime.task_status : null,
    runtime_has_task: typeof runtime.has_task === 'boolean' ? runtime.has_task : null,
    runtime_is_processing: typeof runtime.is_processing === 'boolean' ? runtime.is_processing : null,
    runtime_turn_matches_sent: typeof runtime.turn_id === 'string'
      ? runtime.turn_id === TARGET_TURN_ID : null,
    assistant_binding_verified: true,
    ...model,
    target_user_message_present: index === null ? null : true,
    target_user_message_status: index === null
      ? null : enumValue(items[index].status, MESSAGE_STATUSES),
    message_counts_by_type: messageCounts(items, 'type', MESSAGE_TYPES),
    message_counts_by_status: messageCounts(items, 'status', MESSAGE_STATUSES),
    recent_message_metadata: metadata(items),
    error_message_record_present: false,
    tips_present: false,
    error_category: null,
    unfinished_assistant_text_count: 0,
    unfinished_assistant_text_statuses: [],
    error_code: index === null ? 'TARGET_USER_MESSAGE_UNKNOWN' : null,
  };
  if (index !== null) Object.assign(result, afterTargetDiagnostics(items, index));
  return result;
}

/** Read safe status and metadata for the one fixed AionRS diagnostic conversation. */
export async function readAionUiNativeAionrsDiagnostics(input = {}, {
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => key !== 'conversation_id')
    || input.conversation_id !== CONVERSATION_ID) return failure('INVALID_INPUT');
  if (typeof fetchImpl !== 'function') return failure('HTTP_UNAVAILABLE');
  if (!await privateStoreReady(store)) return failure('PAIRED_SESSION_UNAVAILABLE');

  let session;
  try {
    session = await store.load();
  } catch {
    return failure('PAIRED_SESSION_UNAVAILABLE');
  }
  const conversationPath = `/api/conversations/${CONVERSATION_ID}`;
  const listPath = '/api/conversations?limit=100';
  const messagesPath = `${conversationPath}/messages?limit=20`;
  const cookie = cookieHeader(session, ['/auth/status', listPath, conversationPath, messagesPath]);
  if (!cookie) return failure('PAIRED_SESSION_UNAVAILABLE');

  try {
    const auth = await get(fetchImpl, '/auth/status', cookie);
    if (auth.status !== 200) return failure(httpFailure(auth.status), auth.status);
    const identity = await json(auth.response);
    if (typeof identity?.user?.id !== 'string' || !USER_ID.test(identity.user.id)) {
      return failure('AUTHENTICATED_IDENTITY_UNAVAILABLE', auth.status);
    }

    const listResult = await get(fetchImpl, listPath, cookie);
    if (listResult.status !== 200) return failure(httpFailure(listResult.status), listResult.status);
    verifyOwnedConversationList(await json(listResult.response), identity.user.id, listResult.status);

    const detailResult = await get(fetchImpl, conversationPath, cookie);
    if (detailResult.status !== 200) return failure(httpFailure(detailResult.status), detailResult.status);
    const detailPayload = await json(detailResult.response);
    if (detailPayload?.success !== true) throw new DiagnosticError('CONVERSATION_RESPONSE_INVALID', detailResult.status);
    const detail = verifyConversation(detailPayload.data, identity.user.id, detailResult.status);

    const messagesResult = await get(fetchImpl, messagesPath, cookie);
    if (messagesResult.status !== 200) return failure(httpFailure(messagesResult.status), messagesResult.status);
    const items = parseMessages(await json(messagesResult.response), messagesResult.status);
    return diagnostic(detail, items, messagesResult.status);
  } catch (error) {
    return failure(error instanceof DiagnosticError ? error.code : 'HTTP_UNAVAILABLE',
      error instanceof DiagnosticError ? error.status : null);
  }
}

export const AIONUI_NATIVE_AIONRS_DIAGNOSTICS_TARGET = Object.freeze({
  conversation_id: CONVERSATION_ID,
  msg_id: TARGET_MSG_ID,
  turn_id: TARGET_TURN_ID,
  assistant_id: ASSISTANT_ID,
  agent_id: AGENT_ID,
  agent_type: 'aionrs',
  workspace: WORKSPACE,
});
