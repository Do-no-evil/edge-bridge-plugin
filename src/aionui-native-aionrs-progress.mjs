import { lstat } from 'node:fs/promises';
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
const USER_ID = /^[A-Za-z0-9._:-]{1,256}$/u;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const MSG_ID = /^[A-Za-z0-9._:-]{1,256}$/u;
const RUNTIME_STATES = new Set([
  'starting', 'running', 'idle', 'queued', 'completed', 'failed', 'error',
  'waiting_confirmation', 'paused', 'stopping', 'cancelled',
]);
const SECRET_TEXT = /(?:\bBearer\s+\S+|(?:api[_-]?key|token|password|secret)\s*[:=]\s*\S+|\bsk-[A-Za-z0-9_-]{12,}|aionui-[A-Za-z0-9-]*(?:session|csrf)[=:]\S+)/iu;

class ProgressError extends Error {
  constructor(code, status = null) {
    super(code);
    this.code = code;
    this.status = Number.isInteger(status) ? status : null;
  }
}

function result({
  ok = false,
  conversationId = null,
  runtimeState = null,
  userMessagePresent = false,
  assistantReplyPresent = false,
  assistantReplyComplete = false,
  replyText = null,
  expectedReply,
  errorCode = null,
  responseStatus = null,
} = {}) {
  const safeText = typeof replyText === 'string' && replyText.length < 180 && !SECRET_TEXT.test(replyText)
    ? replyText
    : null;
  return {
    ok,
    conversation_id: conversationId,
    conversation_runtime_state: RUNTIME_STATES.has(runtimeState) ? runtimeState : null,
    user_message_present: userMessagePresent,
    assistant_reply_present: assistantReplyPresent,
    assistant_reply_complete: assistantReplyComplete,
    ...(expectedReply !== undefined
      ? { expected_reply_match: assistantReplyComplete && replyText === expectedReply }
      : {}),
    reply_text_if_short: safeText,
    error_code: errorCode,
    response_status: Number.isInteger(responseStatus) ? responseStatus : null,
  };
}

function fail(code, status = null, conversationId = null) {
  return result({ errorCode: code, responseStatus: status, conversationId });
}

function validUserId(value) {
  return typeof value === 'string' && USER_ID.test(value);
}

function validConversationId(value) {
  return typeof value === 'string' && CONVERSATION_ID.test(value);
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

function verifyConversation(detail, userId, conversationId, status) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail) || detail.id !== conversationId) {
    throw new ProgressError('CONVERSATION_RESPONSE_INVALID', status);
  }
  if (!ownerMatches(detail, userId)) throw new ProgressError('CONVERSATION_NOT_OWNED_BY_CURRENT_USER', status);
  if (detail.type === 'team' || detail.team_id !== undefined || detail.extra?.team_id !== undefined) {
    throw new ProgressError('TEAM_CONVERSATION_FORBIDDEN', status);
  }
  if (detail.type !== 'aionrs' || detail.assistant?.id !== ASSISTANT_ID
    || detail.extra?.agent_id !== AGENT_ID || detail.extra?.workspace !== WORKSPACE) {
    throw new ProgressError('AIONRS_CONVERSATION_MISMATCH', status);
  }
  if (detail.extra?.backend !== undefined && detail.extra.backend !== null
    && detail.extra.backend !== 'aionrs') {
    throw new ProgressError('AIONRS_CONVERSATION_MISMATCH', status);
  }
}

function verifyOwnedConversationList(payload, conversationId, status) {
  if (payload?.success !== true || !payload?.data || typeof payload.data !== 'object'
    || Array.isArray(payload.data) || !Array.isArray(payload.data.items)) {
    throw new ProgressError('CONVERSATION_LIST_RESPONSE_INVALID', status);
  }
  const matches = payload.data.items.filter((item) => item && typeof item === 'object'
    && !Array.isArray(item) && item.id === conversationId);
  if (matches.length !== 1) throw new ProgressError('CONVERSATION_NOT_OWNED_BY_CURRENT_USER', status);
}

function messageContent(message) {
  return message?.content && typeof message.content === 'object' && !Array.isArray(message.content)
    && typeof message.content.content === 'string'
    ? message.content.content
    : null;
}

function parseMessages(payload, conversationId, status) {
  const data = payload?.data;
  if (payload?.success !== true || !data || typeof data !== 'object' || Array.isArray(data)
    || !Array.isArray(data.items)) {
    throw new ProgressError('UNSUPPORTED_MESSAGES_RESPONSE', status);
  }
  for (const item of data.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ProgressError('UNSUPPORTED_MESSAGES_RESPONSE', status);
    }
    if (item.conversation_id !== conversationId) {
      throw new ProgressError('CROSS_CONVERSATION_MESSAGE', status);
    }
  }
  return data.items;
}

function targetUserIndex(items, requestedMsgId, status) {
  if (requestedMsgId !== undefined) {
    const matchingIds = items.map((item, index) => item.msg_id === requestedMsgId ? index : -1)
      .filter((index) => index >= 0);
    if (matchingIds.length !== 1) {
      throw new ProgressError(matchingIds.length > 1 ? 'TARGET_USER_MESSAGE_AMBIGUOUS' : 'TARGET_USER_MESSAGE_NOT_FOUND', status);
    }
    const index = matchingIds[0];
    const item = items[index];
    if (item.type !== 'text' || item.position !== 'right' || item.hidden === true) {
      throw new ProgressError('TARGET_USER_MESSAGE_INVALID', status);
    }
    return index;
  }

  // Without an ACK ID, correlate only to the newest visible user text in this
  // conversation, and fail closed if the message itself has no usable ID.
  let index = -1;
  for (let cursor = items.length - 1; cursor >= 0; cursor -= 1) {
    if (items[cursor].type === 'text' && items[cursor].position === 'right') {
      index = cursor;
      break;
    }
  }
  if (index < 0) throw new ProgressError('USER_MESSAGE_NOT_FOUND', status);
  if (items[index].hidden === true || typeof items[index].msg_id !== 'string' || !MSG_ID.test(items[index].msg_id)) {
    throw new ProgressError('USER_MESSAGE_ID_UNCONFIRMED', status);
  }
  const matchingIds = items.map((item, itemIndex) => item.msg_id === items[index].msg_id ? itemIndex : -1)
    .filter((itemIndex) => itemIndex >= 0);
  if (matchingIds.length !== 1) throw new ProgressError('TARGET_USER_MESSAGE_AMBIGUOUS', status);
  const targetIndex = matchingIds[0];
  if (items[targetIndex].type !== 'text' || items[targetIndex].position !== 'right'
    || items[targetIndex].hidden === true) {
    throw new ProgressError('TARGET_USER_MESSAGE_INVALID', status);
  }
  return targetIndex;
}

function readReplyAfter(items, userIndex) {
  const following = [];
  for (let index = userIndex + 1; index < items.length; index += 1) {
    const item = items[index];
    if (item.type === 'text' && item.position === 'right') break;
    if (item.type !== 'text' || item.position !== 'left' || item.hidden === true) continue;
    const content = messageContent(item);
    if (content !== null) following.push({ complete: item.status === 'finish', content });
  }
  const complete = following.filter((item) => item.complete).at(-1) || null;
  return {
    present: following.length > 0,
    complete: complete !== null,
    content: complete?.content ?? null,
  };
}

function safeRuntimeState(runtime) {
  return runtime && typeof runtime.state === 'string' && RUNTIME_STATES.has(runtime.state)
    ? runtime.state
    : null;
}

/** Read progress from one authenticated, non-Team AionRS conversation. */
export async function readAionUiNativeAionrsProgress(input = {}, {
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['conversation_id', 'msg_id', 'expected_reply'].includes(key))) {
    return fail('INVALID_INPUT');
  }
  if (!validConversationId(input.conversation_id)) return fail('INVALID_CONVERSATION_ID');
  if (input.msg_id !== undefined && (typeof input.msg_id !== 'string' || !MSG_ID.test(input.msg_id))) {
    return fail('INVALID_MSG_ID', null, input.conversation_id);
  }
  if (input.expected_reply !== undefined && (typeof input.expected_reply !== 'string'
    || input.expected_reply.length > 200000)) {
    return fail('INVALID_EXPECTED_REPLY', null, input.conversation_id);
  }
  if (typeof fetchImpl !== 'function') return fail('HTTP_UNAVAILABLE', null, input.conversation_id);
  if (!await privateStoreReady(store)) return fail('PAIRED_SESSION_UNAVAILABLE', null, input.conversation_id);

  let session;
  try {
    session = await store.load();
  } catch {
    return fail('PAIRED_SESSION_UNAVAILABLE', null, input.conversation_id);
  }
  const conversationPath = `/api/conversations/${encodeURIComponent(input.conversation_id)}`;
  const listPath = '/api/conversations?limit=100';
  const messagesPath = `${conversationPath}/messages?limit=20`;
  const cookie = cookieHeader(session, ['/auth/status', listPath, conversationPath, messagesPath]);
  if (!cookie) return fail('PAIRED_SESSION_UNAVAILABLE', null, input.conversation_id);

  try {
    const auth = await get(fetchImpl, '/auth/status', cookie);
    if (auth.status !== 200) return fail(httpFailure(auth.status), auth.status, input.conversation_id);
    const identity = await json(auth.response);
    if (!validUserId(identity?.user?.id)) {
      return fail('AUTHENTICATED_IDENTITY_UNAVAILABLE', auth.status, input.conversation_id);
    }

    const ownedList = await get(fetchImpl, listPath, cookie);
    if (ownedList.status !== 200) return fail(httpFailure(ownedList.status), ownedList.status, input.conversation_id);
    verifyOwnedConversationList(await json(ownedList.response), input.conversation_id, ownedList.status);

    const detailResult = await get(fetchImpl, conversationPath, cookie);
    if (detailResult.status !== 200) {
      return fail(httpFailure(detailResult.status), detailResult.status, input.conversation_id);
    }
    const detailPayload = await json(detailResult.response);
    if (detailPayload?.success !== true) {
      throw new ProgressError('CONVERSATION_RESPONSE_INVALID', detailResult.status);
    }
    verifyConversation(detailPayload.data, identity.user.id, input.conversation_id, detailResult.status);
    const runtimeState = safeRuntimeState(detailPayload.data.runtime);

    const messagesResult = await get(fetchImpl, messagesPath, cookie);
    if (messagesResult.status !== 200) {
      return fail(httpFailure(messagesResult.status), messagesResult.status, input.conversation_id);
    }
    const items = parseMessages(await json(messagesResult.response), input.conversation_id, messagesResult.status);
    let userIndex;
    try {
      userIndex = targetUserIndex(items, input.msg_id, messagesResult.status);
    } catch (error) {
      if (!(error instanceof ProgressError)) throw error;
      return result({
        conversationId: input.conversation_id,
        runtimeState,
        userMessagePresent: error.code === 'USER_MESSAGE_ID_UNCONFIRMED',
        expectedReply: input.expected_reply,
        errorCode: error.code,
        responseStatus: error.status,
      });
    }
    const reply = readReplyAfter(items, userIndex);
    return result({
      ok: reply.complete,
      conversationId: input.conversation_id,
      runtimeState,
      userMessagePresent: true,
      assistantReplyPresent: reply.present,
      assistantReplyComplete: reply.complete,
      replyText: reply.content,
      expectedReply: input.expected_reply,
      errorCode: reply.complete ? null : 'ASSISTANT_REPLY_PENDING',
      responseStatus: messagesResult.status,
    });
  } catch (error) {
    const safeCode = error instanceof ProgressError ? error.code : 'HTTP_UNAVAILABLE';
    const status = error instanceof ProgressError ? error.status : null;
    return fail(safeCode, status, input.conversation_id);
  }
}

export const AIONUI_NATIVE_AIONRS_PROGRESS_TARGET = Object.freeze({
  assistant_id: ASSISTANT_ID,
  agent_id: AGENT_ID,
  agent_type: 'aionrs',
  workspace: WORKSPACE,
});
