import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';

const BASE_URL = 'http://127.0.0.1:25808';
const CONVERSATION_ID = '304a6a5a';
const ASSISTANT_ID = 'bare:2d23ff1c';
const AGENT_ID = '2d23ff1c';
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = path.join(PROJECT_ROOT, 'workspaces', 'demo-research');
const EXPECTED_REPLY = 'CLAUDE-BRIDGE-OK';
const SESSION_COOKIE_NAMES = ['aionui-webhost-session', 'aionui-session'];
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/u;
const USER_ID = /^[A-Za-z0-9._:-]{1,256}$/u;
const RUNTIME_STATES = new Set([
  'starting', 'running', 'idle', 'queued', 'completed', 'failed', 'error',
  'waiting_confirmation', 'paused', 'stopping', 'cancelled',
]);
const SECRET_TEXT = /(?:\bBearer\s+\S+|(?:api[_-]?key|token|password|secret)\s*[:=]\s*\S+|\bsk-[A-Za-z0-9_-]{12,}|aionui-[A-Za-z0-9-]*(?:session|csrf)[=:]\S+)/iu;
const EXPECTED_USER_MSG_ID = '06e5ba80';
const EXPECTED_USER_TEXT = 'Reply with exactly CLAUDE-BRIDGE-OK.';

class ProgressError extends Error {
  constructor(code, status = null) {
    super(code);
    this.code = code;
    this.status = Number.isInteger(status) ? status : null;
  }
}

function result({
  ok = false,
  runtimeState = null,
  userMessagePresent = false,
  assistantReplyPresent = false,
  replyText = null,
  errorCode = null,
  responseStatus = null,
} = {}) {
  const safeText = typeof replyText === 'string' && replyText.length < 180 && !SECRET_TEXT.test(replyText)
    ? replyText
    : null;
  return {
    ok,
    conversation_id: CONVERSATION_ID,
    conversation_runtime_state: RUNTIME_STATES.has(runtimeState) ? runtimeState : null,
    user_message_present: userMessagePresent,
    assistant_reply_present: assistantReplyPresent,
    // Retained for callers that used the original field name.
    latest_assistant_message_present: assistantReplyPresent,
    reply_exact_match: assistantReplyPresent && replyText === EXPECTED_REPLY,
    reply_text_if_short: safeText,
    error_code: errorCode,
    response_status: Number.isInteger(responseStatus) ? responseStatus : null,
  };
}

function fail(code, status = null) {
  return result({ errorCode: code, responseStatus: status });
}

function validUserId(value) {
  return typeof value === 'string' && USER_ID.test(value);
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
    throw new ProgressError('LOCAL_ORIGIN_REJECTED');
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
    throw new ProgressError('HTTP_UNAVAILABLE');
  }
  const status = response?.status;
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw new ProgressError('HTTP_UNAVAILABLE');
  }
  if (status >= 300 && status < 400) throw new ProgressError('REDIRECT_REJECTED', status);
  if (response.url) {
    try {
      const actual = new URL(response.url);
      if (actual.origin !== url.origin || actual.pathname !== url.pathname || actual.search !== url.search) {
        throw new ProgressError('REDIRECT_REJECTED', status);
      }
    } catch (error) {
      if (error instanceof ProgressError) throw error;
      throw new ProgressError('REDIRECT_REJECTED', status);
    }
  }
  return { response, status };
}

async function json(response) {
  try {
    return await response.json();
  } catch {
    throw new ProgressError('UNSUPPORTED_RESPONSE');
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
    if (!validUserId(value) || value !== userId) return false;
  }
  return true;
}

function verifyConversation(detail, userId, status) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail) || detail.id !== CONVERSATION_ID) {
    throw new ProgressError('CONVERSATION_RESPONSE_INVALID', status);
  }
  if (!ownerMatches(detail, userId)) throw new ProgressError('CONVERSATION_NOT_OWNED_BY_CURRENT_USER', status);
  if (detail.type === 'team' || detail.team_id !== undefined || detail.extra?.team_id !== undefined) {
    throw new ProgressError('TEAM_CONVERSATION_FORBIDDEN', status);
  }
  if (detail.type !== 'acp' || detail.assistant?.id !== ASSISTANT_ID
    || detail.extra?.backend !== 'claude' || detail.extra?.agent_id !== AGENT_ID
    || detail.extra?.workspace !== WORKSPACE) {
    throw new ProgressError('CLAUDE_CONVERSATION_MISMATCH', status);
  }
}

function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  if (message?.content && typeof message.content === 'object' && !Array.isArray(message.content)
    && typeof message.content.content === 'string') return message.content.content;
  return null;
}

function parseMessages(payload, status) {
  const data = payload?.data;
  if (payload?.success !== true || !data || typeof data !== 'object' || Array.isArray(data)
    || !Array.isArray(data.items)) {
    throw new ProgressError('UNSUPPORTED_MESSAGES_RESPONSE', status);
  }
  for (const item of data.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ProgressError('UNSUPPORTED_MESSAGES_RESPONSE', status);
    }
    if (item.conversation_id !== CONVERSATION_ID) {
      throw new ProgressError('CROSS_CONVERSATION_MESSAGE', status);
    }
  }
  return data.items;
}

function isTargetUserMessage(item) {
  if (item.type !== 'text' || item.position !== 'right' || messageText(item) !== EXPECTED_USER_TEXT) return false;
  return item.msg_id === EXPECTED_USER_MSG_ID || item.msg_id === undefined || item.msg_id === null;
}

function isFinishedAssistantMessage(item) {
  return item.type === 'text' && item.position === 'left' && item.status === 'finish'
    && item.hidden !== true && messageText(item) !== null;
}

function safeRuntimeState(runtime) {
  return runtime && typeof runtime.state === 'string' && RUNTIME_STATES.has(runtime.state)
    ? runtime.state
    : null;
}

/** Reads only the pinned Claude conversation through the paired AionUi user session. */
export async function readAionUiNativeClaudeProgress(input = {}, {
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).length !== 1 || input.conversation_id !== CONVERSATION_ID) {
    return fail('FIXED_CONVERSATION_REQUIRED');
  }
  if (typeof fetchImpl !== 'function') return fail('HTTP_UNAVAILABLE');
  if (!await privateStoreReady(store)) return fail('PAIRED_SESSION_UNAVAILABLE');

  let session;
  try {
    session = await store.load();
  } catch {
    return fail('PAIRED_SESSION_UNAVAILABLE');
  }
  const detailPath = `/api/conversations/${CONVERSATION_ID}`;
  const listPath = `${detailPath}/messages?limit=20`;
  const cookie = cookieHeader(session, ['/auth/status', detailPath, listPath]);
  if (!cookie) return fail('PAIRED_SESSION_UNAVAILABLE');

  let auth;
  try {
    auth = await get(fetchImpl, '/auth/status', cookie);
    if (auth.status !== 200) return fail(httpFailure(auth.status), auth.status);
    const identity = await json(auth.response);
    if (!validUserId(identity?.user?.id)) return fail('AUTHENTICATED_IDENTITY_UNAVAILABLE', auth.status);

    const detailResult = await get(fetchImpl, detailPath, cookie);
    if (detailResult.status !== 200) return fail(httpFailure(detailResult.status), detailResult.status);
    const detailPayload = await json(detailResult.response);
    if (detailPayload?.success !== true) throw new ProgressError('CONVERSATION_RESPONSE_INVALID', detailResult.status);
    verifyConversation(detailPayload.data, identity.user.id, detailResult.status);
    const runtimeState = safeRuntimeState(detailPayload.data.runtime);

    const messagesResult = await get(fetchImpl, listPath, cookie);
    if (messagesResult.status !== 200) return fail(httpFailure(messagesResult.status), messagesResult.status);
    const messagesPayload = await json(messagesResult.response);
    const items = parseMessages(messagesPayload, messagesResult.status);
    const userIndex = items.findIndex(isTargetUserMessage);
    if (userIndex < 0) {
      return result({
        runtimeState,
        errorCode: 'USER_MESSAGE_NOT_FOUND',
        responseStatus: messagesResult.status,
      });
    }
    const assistant = items.slice(userIndex + 1).filter(isFinishedAssistantMessage).at(-1) || null;
    if (!assistant) {
      return result({
        runtimeState,
        userMessagePresent: true,
        errorCode: 'ASSISTANT_REPLY_PENDING',
        responseStatus: messagesResult.status,
      });
    }
    const content = messageText(assistant);
    return result({
      ok: true,
      runtimeState,
      userMessagePresent: true,
      assistantReplyPresent: true,
      replyText: content,
      responseStatus: messagesResult.status,
    });
  } catch (error) {
    const safeCode = error instanceof ProgressError ? error.code : 'HTTP_UNAVAILABLE';
    const status = error instanceof ProgressError ? error.status : null;
    return fail(safeCode, status);
  }
}

export const AIONUI_NATIVE_CLAUDE_PROGRESS_TARGET = Object.freeze({
  conversation_id: CONVERSATION_ID,
  assistant_id: ASSISTANT_ID,
  agent_id: AGENT_ID,
  backend: 'claude',
  workspace: WORKSPACE,
  expected_reply: EXPECTED_REPLY,
});
