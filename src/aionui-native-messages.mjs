import { lstat, realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { createPairedSessionStore } from "../scripts/aionui-pair.mjs";
import { REPO_ROOT } from "./paths.mjs";

const BASE_URL = "http://127.0.0.1:25808";
const CONVERSATIONS_PATH = "/api/conversations";
const PROJECT_ROOT = REPO_ROOT;
const SESSION_COOKIE_NAMES = ["aionui-webhost-session", "aionui-session"];
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/u;
const CSRF_TOKEN = /^[a-f0-9]{64}$/u;
const CONVERSATION_NAME = "ChatGPT Bridge 原生会话连通性测试";
const MAX_ID_LENGTH = 128;
const MAX_CONTENT_LENGTH = 200000;

class ServiceError extends Error {
  constructor(code, status = undefined) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function failure(code, status = undefined, details = undefined) {
  return {
    ok: false,
    code,
    ...(Number.isInteger(status) ? { http_status: status } : {}),
    ...(details ? details : {}),
  };
}

function validConversationId(id) {
  return typeof id === "string"
    && id.length > 0
    && id.length <= MAX_ID_LENGTH
    && /^[A-Za-z0-9_-]+$/u.test(id);
}

function pathMatches(cookiePath, requestPath) {
  if (cookiePath === requestPath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}

async function privateStoreReady(store) {
  if (typeof store?.filePath !== "string" || !store.filePath) return false;
  let directoryInfo;
  try {
    directoryInfo = await lstat(path.dirname(store.filePath));
  } catch {
    return false;
  }
  if (!directoryInfo.isDirectory() || (directoryInfo.mode & 0o7777) !== 0o700) return false;

  let fileInfo;
  try {
    fileInfo = await lstat(store.filePath);
  } catch {
    return false;
  }
  return fileInfo.isFile() && (fileInfo.mode & 0o7777) === 0o600;
}

function makeCookieHeader(session, requestPaths) {
  if (session?.version !== 1 || !Array.isArray(session.cookies)) return null;
  const now = Date.now();
  const candidates = session.cookies.filter((cookie) => (
    SESSION_COOKIE_NAMES.includes(cookie?.name)
    && typeof cookie.value === "string"
    && COOKIE_VALUE.test(cookie.value)
    && typeof cookie.path === "string"
    && cookie.path.startsWith("/")
    && !/[\u0000-\u001f\u007f;,]/u.test(cookie.path)
    && cookie.secure === false
    && (cookie.expiresAt === null || Number.isFinite(cookie.expiresAt))
    && (cookie.expiresAt === null || cookie.expiresAt > now)
    && requestPaths.every((requestPath) => pathMatches(cookie.path, requestPath))
  ));

  candidates.sort((a, b) => b.path.length - a.path.length);
  const selected = new Map();
  for (const cookie of candidates) {
    if (!selected.has(cookie.name)) selected.set(cookie.name, cookie);
  }
  if (SESSION_COOKIE_NAMES.some((name) => !selected.has(name))) return null;

  return SESSION_COOKIE_NAMES
    .map((name) => `${name}=${selected.get(name).value}`)
    .join("; ");
}

function splitCombinedSetCookie(value) {
  const cookies = [];
  let start = 0;
  let quoted = false;
  let escaped = false;

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quoted && escaped) {
      escaped = false;
    } else if (quoted && character === "\\") {
      escaped = true;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (character === "," && !quoted) {
      const rest = value.slice(index + 1);
      if (/^\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+=/.test(rest)) {
        cookies.push(value.slice(start, index).trim());
        start = index + 1;
      }
    }
  }
  cookies.push(value.slice(start).trim());
  return cookies.filter(Boolean);
}

function responseSetCookies(response) {
  const headers = response?.headers;
  if (typeof headers?.getSetCookie === "function") {
    const values = headers.getSetCookie();
    return Array.isArray(values) ? values : [];
  }
  const value = headers?.get?.("set-cookie");
  return typeof value === "string" ? splitCombinedSetCookie(value) : [];
}

function csrfTokenFromResponse(response, requestPath) {
  const matches = [];
  for (const setCookie of responseSetCookies(response)) {
    if (typeof setCookie !== "string") continue;
    const attributes = setCookie.split(";");
    const pair = attributes.shift()?.trim() ?? "";
    const separator = pair.indexOf("=");
    if (separator < 0 || pair.slice(0, separator).trim() !== "aionui-csrf-token") continue;

    const value = pair.slice(separator + 1).trim();
    let cookiePath = null;
    let hasHttpOnly = false;
    let hasSecure = false;
    let invalidExpiry = false;
    let expiresAt = null;
    let maxAge = null;
    for (const rawAttribute of attributes) {
      const attribute = rawAttribute.trim();
      const equals = attribute.indexOf("=");
      const name = (equals < 0 ? attribute : attribute.slice(0, equals)).trim().toLowerCase();
      const attributeValue = equals < 0 ? "" : attribute.slice(equals + 1).trim();
      if (name === "path") {
        if (cookiePath !== null) cookiePath = "";
        else cookiePath = attributeValue;
      } else if (name === "httponly") {
        hasHttpOnly = true;
      } else if (name === "secure") {
        hasSecure = true;
      } else if (name === "expires") {
        const parsed = Date.parse(attributeValue);
        if (!Number.isFinite(parsed)) invalidExpiry = true;
        else expiresAt = parsed;
      } else if (name === "max-age") {
        if (!/^-?\d+$/u.test(attributeValue)) invalidExpiry = true;
        else maxAge = Number(attributeValue);
      }
    }
    if (maxAge !== null) expiresAt = maxAge <= 0 ? 0 : Date.now() + maxAge * 1000;
    matches.push({
      value,
      valid: CSRF_TOKEN.test(value)
        && typeof cookiePath === "string"
        && cookiePath.startsWith("/")
        && pathMatches(cookiePath, requestPath)
        && !hasHttpOnly
        && !hasSecure
        && !invalidExpiry
        && (expiresAt === null || expiresAt > Date.now()),
    });
  }

  if (matches.length !== 1 || !matches[0].valid) return null;
  return matches[0].value;
}

function safeStatus(response) {
  const status = response?.status;
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

function assertNoRedirect(status) {
  if (status >= 300 && status < 400) throw new ServiceError("REDIRECT_REJECTED", status);
}

async function fetchLocal(fetchImpl, pathname, {
  method = "GET", cookie, csrf, body, uncertainOnFailure = false,
} = {}) {
  const headers = { accept: "application/json" };
  if (cookie) headers.Cookie = csrf ? `${cookie}; aionui-csrf-token=${csrf}` : cookie;
  if (csrf) headers["x-csrf-token"] = csrf;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  let response;
  try {
    response = await fetchImpl(`${BASE_URL}${pathname}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: "manual",
      credentials: "omit",
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    throw new ServiceError(uncertainOnFailure ? "CREATE_RESULT_UNCERTAIN" : "HTTP_UNAVAILABLE");
  }
  const status = safeStatus(response);
  if (status === null) {
    throw new ServiceError(uncertainOnFailure ? "CREATE_RESULT_UNCERTAIN" : "HTTP_UNAVAILABLE");
  }
  try {
    assertNoRedirect(status);
  } catch (error) {
    if (uncertainOnFailure) throw new ServiceError("CREATE_RESULT_UNCERTAIN", status);
    throw error;
  }
  return { response, status };
}

function requireHttp(status, expected) {
  if (status === expected) return;
  if (status === 401 || status === 403) throw new ServiceError("CSRF_REQUIRED", status);
  throw new ServiceError("HTTP_REJECTED", status);
}

async function parseJson(response) {
  try {
    return await response.json();
  } catch {
    throw new ServiceError("UNSUPPORTED_RESPONSE");
  }
}

function listItems(payload) {
  if (payload?.success !== true || !Array.isArray(payload?.data?.items)) {
    throw new ServiceError("UNSUPPORTED_RESPONSE");
  }
  return payload.data.items;
}

/**
 * 取「锚点消息之后」的那段消息。
 *
 * 只看最新一页是不够的：AionUi 的 `messages?limit=N` 返回的是**最新** N 条，一
 * 个长回合（实测第 3 轮产生 100+ 条 tool_call/thinking）会把这一轮的用户锚点挤
 * 出窗口。那时锚点找不到，`turn_confirmed` 永远是 false，任务卡在 running、永不
 * 回传——即使 agent 早已给出最终答复。这是实测到的卡死路径。
 *
 * 所以锚点不在当前页时，用页面自己给的 `oldest_cursor` 走 `before=` 往前翻，直
 * 到找到锚点或没有更早的消息。翻页只在「确实需要」时发生，找到就停。
 */
const MESSAGE_PAGE_LIMIT = 100;
const MESSAGE_PAGE_MAX = 20;

async function readMessageItems(fetchImpl, path, cookie) {
  const result = await fetchLocal(fetchImpl, path, { cookie });
  requireHttp(result.status, 200);
  const payload = await parseJson(result.response);
  return {
    items: listItems(payload),
    oldestCursor: typeof payload?.data?.oldest_cursor === "string" ? payload.data.oldest_cursor : null,
    hasMoreBefore: payload?.data?.has_more_before === true,
  };
}

/** 返回 `{ items, pageFound }`：items 已按时间正向拼接，pageFound 表示锚点页是否取到。 */
async function readMessageWindow(fetchImpl, messagesPath, cookie, { anchorId } = {}) {
  let page = await readMessageItems(fetchImpl, `${messagesPath}?limit=${MESSAGE_PAGE_LIMIT}`, cookie);
  let items = page.items;
  if (typeof anchorId !== "string" || !anchorId) return { items, pageFound: false };
  const seen = new Set();
  for (let depth = 0; depth < MESSAGE_PAGE_MAX; depth += 1) {
    if (items.some((item) => item?.id === anchorId || item?.msg_id === anchorId)) {
      return { items, pageFound: true };
    }
    if (!page.hasMoreBefore || !page.oldestCursor || seen.has(page.oldestCursor)) break;
    seen.add(page.oldestCursor);
    page = await readMessageItems(
      fetchImpl,
      `${messagesPath}?limit=${MESSAGE_PAGE_LIMIT}&before=${encodeURIComponent(page.oldestCursor)}`,
      cookie,
    );
    items = [...page.items, ...items];
  }
  return { items, pageFound: false };
}

function confirmationItems(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.data?.items)) return payload.data.items;
  if (Array.isArray(payload?.items)) return payload.items;
  return null;
}

function safeApprovalText(value, maxLength = 240) {
  if (typeof value !== "string") return null;
  let text = value.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim();
  if (!text) return null;
  text = text
    .replace(/\b(Bearer\s+)\S+/giu, "$1[redacted]")
    .replace(/((?:access[-_ ]?token|refresh[-_ ]?token|api[-_ ]?key|app[-_ ]?secret|password|credential|secret|token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, "$1[redacted]")
    .replace(/\b(?:sk|xox[baprs]|cli|lark)[_-][A-Za-z0-9_-]{12,}\b/gu, "[redacted]")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]+/giu, "$1?[redacted]")
    .replace(/\/Users\/[^/\s]+/gu, "~");
  return text.slice(0, maxLength);
}

function approvalEvent(item, conversationId) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const data = item.data && typeof item.data === "object" && !Array.isArray(item.data)
    ? item.data
    : item.content && typeof item.content === "object" && !Array.isArray(item.content)
      ? item.content : item;
  const toolCall = data.tool_call && typeof data.tool_call === "object" ? data.tool_call : null;
  const callId = [item.call_id, data.call_id, toolCall?.tool_call_id]
    .find((value) => typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH);
  if (!callId) return null;

  const rawInput = toolCall?.raw_input && typeof toolCall.raw_input === "object"
    ? toolCall.raw_input : null;
  const actionSummary = safeApprovalText(
    data.title || data.description || toolCall?.title || rawInput?.description
      || (typeof rawInput?.command === "string" ? "Shell command request (command details hidden)" : null)
      || data.action || data.command_type
  ) || "unavailable";
  const options = Array.isArray(data.options) ? data.options
    : Array.isArray(toolCall?.options) ? toolCall.options : [];
  const allowedGrantTypes = new Set([
    "proceed_once", "proceed_always", "proceed_always_server", "proceed_always_tool",
    "allow_once", "allow_always", "cancel", "deny", "reject_once", "reject_always",
    // AionUi 实际下发的 ACP 选项值是 `allow` / `allow_always` / `reject`
    // （2026-11-26 只读核对 GET /confirmations 的 label/value 对）。旧表只认
    // 带 `_once` 后缀的写法，于是实时审批只剩 `allow_always` 一项，看起来像
    // 「只提供了总是允许」。这里只是把观察到的值如实列出来，不放宽任何授权：
    // 是否真能点、用哪个值，仍由 resolveGrantValues 按当次选项决定。
    "allow", "reject",
  ]);
  const availableGrantTypes = [...new Set(options.flatMap((option) => {
    const value = option?.value ?? option?.option_id ?? option?.kind;
    return typeof value === "string" && allowedGrantTypes.has(value) ? [value] : [];
  }))];
  const digest = createHash("sha256").update(`${conversationId}\0${callId}`).digest("hex").slice(0, 24);
  const scope = safeApprovalText(data.scope || toolCall?.scope);
  const reason = safeApprovalText(data.reason || toolCall?.reason);
  const riskValue = data.risk ?? toolCall?.risk;
  const allowedRisks = new Set(["low", "medium", "high", "critical", "high-risk-write"]);
  return {
    approval_event_id: `approval_${digest}`,
    action_summary: actionSummary,
    reason: reason || "unavailable",
    scope: scope || "unavailable",
    risk: typeof riskValue === "string" && allowedRisks.has(riskValue) ? riskValue : "unavailable",
    approval_location: "AionUi conversation UI",
    available_grant_types: availableGrantTypes,
    grant_type: "unavailable",
    event_identity_status: "observed",
  };
}

async function readConfirmationRequests({ conversationId, pathName, cookie, fetchImpl }) {
  try {
    const { response, status } = await fetchLocal(fetchImpl, pathName, { cookie });
    requireHttp(status, 200);
    const payload = await parseJson(response);
    const items = confirmationItems(payload);
    if (!items) return { status: "unavailable", reason: "unsupported_response", events: [] };
    const events = [...new Map(items
      .map((item) => approvalEvent(item, conversationId))
      .filter(Boolean)
      .map((event) => [event.approval_event_id, event])).values()];
    return { status: "available", source: "aionui_ui_confirmation_list", events };
  } catch (error) {
    return {
      status: "unavailable",
      reason: error instanceof ServiceError ? error.code : "unavailable",
      events: [],
    };
  }
}

// 原生会话路径原先只认 codex。claude 走同一套 HTTP 契约（创建/发消息/读 turn
// 完全一致，已实测），因此按 backend 参数化，而不是复制一份 claude 专用实现。
// aionrs 的消息结构不同（type=aionrs、无 extra.backend），暂不纳入。
const NATIVE_BACKENDS = new Set(["codex", "claude"]);

function normalizeBackend(value) {
  return typeof value === "string" && NATIVE_BACKENDS.has(value) ? value : null;
}

function isNativeConversation(item, backend) {
  return item?.type === "acp" && item?.extra?.backend === backend
    && item?.team_id === undefined && item?.extra?.team_id === undefined;
}

function nativeWorkspace(item) {
  const workspace = item?.extra?.workspace ?? item?.workspace;
  return typeof workspace === "string" && workspace.trim() ? workspace : null;
}

function findMatch(items) {
  const matches = items.filter((item) => item?.name === CONVERSATION_NAME
    && isNativeConversation(item, "codex")
    && validConversationId(item?.id));
  if (matches.length === 0) return failure("NOT_FOUND");
  if (matches.length > 1) return failure("AMBIGUOUS", undefined, { count: matches.length });
  return { ok: true, conversation_id: matches[0].id };
}

async function loadCredentials(store, requestPaths) {
  if (!await privateStoreReady(store)) throw new ServiceError("SESSION_NOT_PRIVATE");
  const session = await store.load();
  const cookie = makeCookieHeader(session, requestPaths);
  if (!cookie) throw new ServiceError("AUTH_REQUIRED");
  return cookie;
}

async function initializeCsrf(fetchImpl, cookie) {
  const { response, status } = await fetchLocal(fetchImpl, CONVERSATIONS_PATH, { cookie });
  requireHttp(status, 200);
  const csrf = csrfTokenFromResponse(response, CONVERSATIONS_PATH);
  if (!csrf) throw new ServiceError("CSRF_REQUIRED");
  return { response, csrf };
}

function publicError(error) {
  if (error instanceof ServiceError) return failure(error.code, error.status);
  return failure("UNAVAILABLE");
}

function pathIsWithin(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

async function canonicalWorkspace(workspace) {
  if (typeof workspace !== "string"
    || !path.isAbsolute(workspace)
    || /\p{Cc}/u.test(workspace)) {
    throw new ServiceError("INVALID_WORKSPACE");
  }

  const resolved = path.resolve(workspace);
  const root = path.resolve(PROJECT_ROOT);
  if (resolved !== workspace || !pathIsWithin(root, resolved)) {
    throw new ServiceError("INVALID_WORKSPACE");
  }

  let linkInfo;
  let directoryInfo;
  let canonical;
  try {
    linkInfo = await lstat(workspace);
    directoryInfo = await stat(workspace);
    canonical = await realpath(workspace);
  } catch {
    throw new ServiceError("INVALID_WORKSPACE");
  }
  if (linkInfo.isSymbolicLink() || !directoryInfo.isDirectory()
    || !pathIsWithin(root, canonical)) {
    throw new ServiceError("INVALID_WORKSPACE");
  }
  return canonical;
}

function validConversationName(name) {
  return typeof name === "string"
    && Array.from(name).length >= 2
    && Array.from(name).length <= 100
    && !/\p{Cc}/u.test(name);
}

// AionUi 的项目 ID 形如 project_<uuid v7>。只接受这个形状，避免把任意字符串
// 当成项目写进会话，导致会话出现在意料之外的分组里。
function validProjectId(value) {
  return typeof value === "string" && /^project_[A-Za-z0-9-]{4,80}$/u.test(value);
}

// 会话模式取值来自两个后端协商出来的枚举；这里只做形状校验，具体值是否被
// 目标后端接受由 AionUi 决定（不认就 400，绝不猜一个）。
const MODE_VALUE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;

/** Create one native ACP conversation (codex/claude) in a validated workspace. */
export async function createNativeConversation({
  workspace,
  name = "ChatGPT Bridge 原生任务",
  backend = "codex",
  projectId,
  sessionMode = null,
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  const targetProject = projectId === undefined || projectId === null ? null : projectId;
  if (targetProject !== null && !validProjectId(targetProject)) return failure("INVALID_PROJECT_ID");
  if (!validConversationName(name)) return failure("INVALID_NAME");
  const targetBackend = normalizeBackend(backend);
  if (!targetBackend) return failure("INVALID_BACKEND");
  // 会话模式（claude 的 bypassPermissions/default、codex 的 full-access/…）。
  // 建会话时带上的好处是运行时第一次起来就按这个值跑，而不是等发消息之后
  // 再补一次写——但平台可能按自己的默认值覆盖请求，所以调用方不能只靠这
  // 一个字段，仍要在发消息前做一次幂等写入确认。
  const targetSessionMode = sessionMode === null || sessionMode === undefined
    ? null
    : String(sessionMode);
  if (targetSessionMode !== null && !MODE_VALUE_RE.test(targetSessionMode)) {
    return failure("INVALID_SESSION_MODE");
  }

  let canonicalPath;
  try {
    canonicalPath = await canonicalWorkspace(workspace);
  } catch (error) {
    return publicError(error);
  }

  let createdId;
  try {
    const cookie = await loadCredentials(store, [CONVERSATIONS_PATH]);
    const { csrf } = await initializeCsrf(fetchImpl, cookie);

    let createResult;
    try {
      createResult = await fetchLocal(fetchImpl, CONVERSATIONS_PATH, {
        method: "POST",
        cookie,
        csrf,
        uncertainOnFailure: true,
        body: {
          type: "acp",
          name,
          ...(targetProject ? { project_id: targetProject } : {}),
          extra: {
            backend: targetBackend,
            workspace: canonicalPath,
            ...(targetSessionMode ? { session_mode: targetSessionMode } : {}),
          },
        },
      });
    } catch (error) {
      throw error;
    }
    if (createResult.status !== 201) {
      if (createResult.status >= 500
        || (createResult.status >= 200 && createResult.status < 300)) {
        throw new ServiceError("CREATE_RESULT_UNCERTAIN", createResult.status);
      }
      if (createResult.status === 401 || createResult.status === 403) {
        throw new ServiceError("CSRF_REQUIRED", createResult.status);
      }
      throw new ServiceError("HTTP_REJECTED", createResult.status);
    }

    let payload;
    try {
      payload = await parseJson(createResult.response);
    } catch {
      throw new ServiceError("CREATE_RESULT_UNCERTAIN", createResult.status);
    }
    const id = payload?.success === true ? payload?.data?.id : null;
    if (!validConversationId(id)) {
      throw new ServiceError("CREATE_RESULT_UNCERTAIN", createResult.status);
    }
    createdId = id;

    const verifyPath = `${CONVERSATIONS_PATH}/${createdId}`;
    const { response, status } = await fetchLocal(fetchImpl, verifyPath, { cookie });
    requireHttp(status, 200);
    const verifyPayload = await parseJson(response);
    const detail = verifyPayload?.success === true ? verifyPayload.data : null;
    if (detail?.id !== createdId
      || detail?.type !== "acp"
      || detail?.extra?.backend !== targetBackend
      || detail?.extra?.workspace !== canonicalPath
      || (targetProject !== null && detail?.project_id !== targetProject)) {
      throw new ServiceError("VERIFICATION_FAILED");
    }

    return {
      ok: true,
      conversation_id: createdId,
      workspace: canonicalPath,
      agent: targetBackend,
      project_id: typeof detail?.project_id === "string" ? detail.project_id : null,
      // 建会话时请求的 session_mode 与实际回读到的值。平台可能用默认值覆盖
      // 请求，所以这里必须回读，不能因为请求里写了就声称生效。
      ...(targetSessionMode ? {
        session_mode: {
          requested: targetSessionMode,
          observed: typeof detail?.extra?.session_mode === "string"
            ? detail.extra.session_mode : null,
        },
      } : {}),
    };
  } catch (error) {
    if (createdId) {
      return failure(error instanceof ServiceError ? error.code : "UNAVAILABLE",
        error instanceof ServiceError ? error.status : undefined,
        { conversation_id: createdId });
    }
    return publicError(error);
  }
}

/** Find the uniquely named native ACP/Codex smoke conversation. */
export async function findNativeSmokeConversation({
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  try {
    const cookie = await loadCredentials(store, [CONVERSATIONS_PATH]);
    const { response, status } = await fetchLocal(fetchImpl, CONVERSATIONS_PATH, { cookie });
    requireHttp(status, 200);
    return findMatch(listItems(await parseJson(response)));
  } catch (error) {
    return publicError(error);
  }
}

/** Read only the explicitly identified native conversation's workspace and backend. */
export async function inspectNativeConversation({
  conversationId,
  backend,
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  if (!validConversationId(conversationId)) return failure("INVALID_CONVERSATION_ID");
  const expectedBackend = backend === undefined ? null : normalizeBackend(backend);
  if (backend !== undefined && !expectedBackend) return failure("INVALID_BACKEND");
  const detailPath = `${CONVERSATIONS_PATH}/${conversationId}`;

  try {
    const cookie = await loadCredentials(store, [CONVERSATIONS_PATH, detailPath]);
    const { response, status } = await fetchLocal(fetchImpl, detailPath, { cookie });
    requireHttp(status, 200);
    const payload = await parseJson(response);
    const detail = payload?.success === true ? payload.data : null;
    if (detail?.id !== conversationId) throw new ServiceError("UNSUPPORTED_RESPONSE");
    const actualBackend = normalizeBackend(detail?.extra?.backend);
    if (!actualBackend || !isNativeConversation(detail, actualBackend)) {
      throw new ServiceError("NOT_NATIVE_ACP");
    }
    if (expectedBackend && actualBackend !== expectedBackend) {
      throw new ServiceError("BACKEND_MISMATCH");
    }
    return {
      ok: true,
      conversation_id: conversationId,
      agent: actualBackend,
      type: "acp",
      workspace: nativeWorkspace(detail),
      // 会话详情里带的当前模式。这是 AionUi 自己的记录值，不是 Bridge 写进去的
      // 期望值；派发路径不靠它判断（那边走 runtime/ensure 现读），只用于诊断
      // 如实回答「这个会话现在是什么档位」。字段缺失就是 null，不猜。
      session_mode: typeof detail?.extra?.session_mode === "string" ? detail.extra.session_mode : null,
      team: false,
      test_conversation: detail.name === CONVERSATION_NAME,
    };
  } catch (error) {
    return publicError(error);
  }
}

/** Submit exactly one message to an explicitly identified native ACP/Codex conversation. */
export async function submitNativeMessage({
  conversationId,
  content,
  expectedWorkspace,
  backend,
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  if (typeof content !== "string" || content.trim().length === 0
    || content.length < 2 || content.length > MAX_CONTENT_LENGTH) {
    return failure("INVALID_CONTENT");
  }
  if (conversationId !== undefined && !validConversationId(conversationId)) {
    return failure("INVALID_CONVERSATION_ID");
  }
  const expectedBackend = backend === undefined ? null : normalizeBackend(backend);
  if (backend !== undefined && !expectedBackend) return failure("INVALID_BACKEND");

  let postAttempted = false;
  try {
    const targetPath = conversationId
      ? `${CONVERSATIONS_PATH}/${conversationId}`
      : CONVERSATIONS_PATH;
    const cookie = await loadCredentials(store, [
      CONVERSATIONS_PATH,
      targetPath,
      conversationId ? `${targetPath}/messages` : `${CONVERSATIONS_PATH}/smoke/messages`,
    ]);
    const { response: listResponse, csrf } = await initializeCsrf(fetchImpl, cookie);

    let resolvedId = conversationId;
    if (!resolvedId) {
      const resolved = findMatch(listItems(await parseJson(listResponse)));
      if (!resolved.ok) return resolved;
      resolvedId = resolved.conversation_id;
    } else {
      const detailPath = `${CONVERSATIONS_PATH}/${resolvedId}`;
      const { response, status } = await fetchLocal(fetchImpl, detailPath, { cookie });
      requireHttp(status, 200);
      const payload = await parseJson(response);
      if (payload?.success !== true || payload?.data?.id !== resolvedId) {
        throw new ServiceError("UNSUPPORTED_RESPONSE");
      }
      const actualBackend = normalizeBackend(payload.data?.extra?.backend);
      if (!actualBackend || !isNativeConversation(payload.data, actualBackend)) {
        throw new ServiceError("NOT_NATIVE_ACP");
      }
      if (expectedBackend && actualBackend !== expectedBackend) {
        throw new ServiceError("BACKEND_MISMATCH");
      }
      if (expectedWorkspace !== undefined) {
        const actualWorkspace = nativeWorkspace(payload.data);
        if (!actualWorkspace || path.resolve(actualWorkspace) !== path.resolve(expectedWorkspace)) {
          throw new ServiceError("WORKSPACE_MISMATCH");
        }
      }
    }

    const messagePath = `${CONVERSATIONS_PATH}/${resolvedId}/messages`;
    postAttempted = true;
    const { response, status } = await fetchLocal(fetchImpl, messagePath, {
      method: "POST",
      cookie,
      csrf,
      body: { content },
    });
    if (status === 403) throw new ServiceError("CSRF_REQUIRED", status);
    if (status !== 202 && status !== 200) {
      if (status === 401) throw new ServiceError("CSRF_REQUIRED", status);
      throw new ServiceError("HTTP_REJECTED", status);
    }
    const payload = await parseJson(response);
    const data = payload?.success === true ? payload?.data : null;
    if (typeof data?.msg_id !== "string" || !data.msg_id
      || typeof data?.turn_id !== "string" || !data.turn_id) {
      throw new ServiceError("UNSUPPORTED_RESPONSE");
    }
    const runtimeState = data?.runtime?.state;
    return {
      ok: true,
      conversation_id: resolvedId,
      msg_id: data.msg_id,
      turn_id: data.turn_id,
      accepted_http_status: status,
      request_sent: true,
      ...(typeof runtimeState === "string" ? { runtime_state: runtimeState.slice(0, 128) } : {}),
    };
  } catch (error) {
    return { ...publicError(error), ...(postAttempted ? { request_sent: true } : {}) };
  }
}

/** Read runtime and the last assistant message from one native ACP/Codex conversation. */
export async function readNativeProgress({
  conversationId,
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  if (!validConversationId(conversationId)) return failure("INVALID_CONVERSATION_ID");
  const detailPath = `${CONVERSATIONS_PATH}/${conversationId}`;
  const messagesPath = `${detailPath}/messages?limit=20`;

  try {
    const cookie = await loadCredentials(store, [CONVERSATIONS_PATH, detailPath, `${detailPath}/messages`]);
    const detailResult = await fetchLocal(fetchImpl, detailPath, { cookie });
    requireHttp(detailResult.status, 200);
    const detailPayload = await parseJson(detailResult.response);
    const detail = detailPayload?.success === true ? detailPayload.data : null;
    if (detail?.id !== conversationId) throw new ServiceError("UNSUPPORTED_RESPONSE");
    const observedBackend = normalizeBackend(detail?.extra?.backend);
    if (!observedBackend || !isNativeConversation(detail, observedBackend)) {
      throw new ServiceError("NOT_NATIVE_ACP");
    }

    const messagesResult = await fetchLocal(fetchImpl, messagesPath, { cookie });
    requireHttp(messagesResult.status, 200);
    const items = listItems(await parseJson(messagesResult.response));
    const lastAssistant = [...items].reverse().find((item) => item?.type === "text"
      && item?.position === "left"
      && !item?.hidden);
    let lastAssistantText = "";
    let assistantStatus = null;
    if (lastAssistant) {
      const content = lastAssistant.content?.content;
      if (typeof content === "string") lastAssistantText = content.slice(0, 3000);
      assistantStatus = typeof lastAssistant.status === "string"
        ? lastAssistant.status.slice(0, 128)
        : null;
    }
    const runtimeState = detail?.runtime?.state;
    return {
      ok: true,
      conversation_id: conversationId,
      runtime_state: typeof runtimeState === "string" ? runtimeState.slice(0, 128) : null,
      status: assistantStatus,
      last_assistant_text: lastAssistantText,
    };
  } catch (error) {
    return publicError(error);
  }
}

/**
 * 把一轮里 agent 的工具调用压成 `{name, status}` 列表。
 *
 * 只保留名字和状态：`args` 与 `output` 可能含工作区路径甚至用户内容，不往外传。
 */
function collectTurnToolCalls(items) {
  const calls = [];
  for (const item of items) {
    if (item?.type !== "tool_call") continue;
    const content = item.content && typeof item.content === "object" ? item.content : {};
    const name = typeof content.name === "string" ? content.name.slice(0, 120) : null;
    const status = typeof content.status === "string" ? content.status.slice(0, 32) : null;
    if (!name) continue;
    calls.push({ name, ...(status ? { status } : {}) });
    if (calls.length >= 200) break;
  }
  return calls;
}

function activityMarker(items) {
  const last = items.length ? items[items.length - 1] : null;
  const id = String(last?.id ?? last?.msg_id ?? '').slice(0, 128);
  const status = typeof last?.status === 'string' ? last.status.slice(0, 32)
    : typeof last?.content?.status === 'string' ? last.content.status.slice(0, 32) : '';
  const body = last?.content?.content ?? last?.content ?? '';
  const size = typeof body === 'string' ? body.length : JSON.stringify(body ?? '').length;
  return `${items.length}:${id}:${status}:${size}`;
}

/** Read progress after the accepted user message in one native ACP/Codex conversation. */
export async function readNativeTurnProgress({
  conversationId,
  turnId,
  msgId,
  backend,
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  if (!validConversationId(conversationId)) return failure("INVALID_CONVERSATION_ID");
  if (typeof turnId !== "string" || !turnId || turnId.length > MAX_ID_LENGTH
    || !/^[A-Za-z0-9_-]+$/u.test(turnId)) return failure("INVALID_TURN_ID");
  if (typeof msgId !== "string" || !msgId || msgId.length > MAX_ID_LENGTH
    || !/^[A-Za-z0-9_-]+$/u.test(msgId)) return failure("INVALID_MSG_ID");
  const expectedBackend = backend === undefined ? null : normalizeBackend(backend);
  if (backend !== undefined && !expectedBackend) return failure("INVALID_BACKEND");
  const detailPath = `${CONVERSATIONS_PATH}/${conversationId}`;
  const messagesPath = `${detailPath}/messages`;
  const confirmationsPath = `${detailPath}/confirmations`;

  try {
    const cookie = await loadCredentials(store, [
      CONVERSATIONS_PATH, detailPath, messagesPath, confirmationsPath,
    ]);
    const detailResult = await fetchLocal(fetchImpl, detailPath, { cookie });
    requireHttp(detailResult.status, 200);
    const detailPayload = await parseJson(detailResult.response);
    const detail = detailPayload?.success === true ? detailPayload.data : null;
    if (detail?.id !== conversationId) throw new ServiceError("UNSUPPORTED_RESPONSE");
    const observedBackend = normalizeBackend(detail?.extra?.backend);
    if (!observedBackend || !isNativeConversation(detail, observedBackend)) {
      throw new ServiceError("NOT_NATIVE_ACP");
    }
    if (expectedBackend && expectedBackend !== observedBackend) {
      throw new ServiceError("BACKEND_MISMATCH");
    }

    // 锚点可能已被长回合挤出最新一页，按需向更早翻页（见 readMessageWindow）。
    const window = await readMessageWindow(fetchImpl, messagesPath, cookie, { anchorId: msgId });
    const items = window.items;
    const runtime = detail.runtime && typeof detail.runtime === "object" ? detail.runtime : {};
    const observedPendingConfirmationCount = Number.isSafeInteger(runtime.pending_confirmations)
      && runtime.pending_confirmations >= 0
      ? runtime.pending_confirmations
      : null;
    const awaitingApproval = runtime.state === "waiting_confirmation"
      || (observedPendingConfirmationCount !== null && observedPendingConfirmationCount > 0);
    const approvalDetails = awaitingApproval
      ? await readConfirmationRequests({
        conversationId,
        pathName: confirmationsPath,
        cookie,
        fetchImpl,
      })
      : null;
    const userAnchorIndex = items.findIndex((item) => (item?.id === msgId || item?.msg_id === msgId)
      && item?.type === "text"
      && item?.position === "right");
    const runtimeState = detail?.runtime?.state;
    const resultBase = {
      ok: true,
      conversation_id: conversationId,
      // This remains the HTTP runtime turn ID, not Codex's internal backend turn ID.
      turn_id: turnId,
      runtime_state: typeof runtimeState === "string" ? runtimeState.slice(0, 128) : null,
      awaiting_approval: awaitingApproval,
      pending_confirmation_count: observedPendingConfirmationCount ?? 0,
      status: null,
      last_assistant_text: "",
      ...(awaitingApproval ? {
        pending_confirmation_count_status: observedPendingConfirmationCount === null ? "unavailable" : "observed",
        approval_details: {
          status: approvalDetails?.status || "unavailable",
          source: approvalDetails?.source || "unavailable",
          reason: approvalDetails?.reason || "unavailable",
          events: approvalDetails?.events || [],
          visible_pending_count: approvalDetails?.status === "available"
            ? approvalDetails.events.length : "unavailable",
          approval_location: "AionUi conversation UI",
          grant_type: "unavailable",
        },
      } : {}),
    };
    if (userAnchorIndex < 0) {
      return { ...resultBase, turn_confirmed: false, intervening_user_message: false };
    }

    const afterAnchor = items.slice(userAnchorIndex + 1);
    if (afterAnchor.some((item) => item?.type === "text" && item?.position === "right")) {
      return { ...resultBase, turn_confirmed: false, intervening_user_message: true };
    }

    // 只认真实契约里的消息状态（aionui-native-aionrs-diagnostics 的
    // MESSAGE_STATUSES：finish / pending / error / work）。回合正常结束是
    // finish；回合以错误终止时，最后一条左侧文本消息带 status: "error"。
    // 之前只找 finish：错误终止的回合永远 turn_confirmed=false、status=null，
    // 轮询侧没有可识别的终止信号，任务卡在 running、软超时一直 extended——
    // 实测 task_20261127031558_4f1c33（runtime idle + assistant status=error +
    // API Error 400，Bridge 侧约 80 分钟仍 running）就是这条路径。
    // 终态只能由「锚点之后最新的一条可见左侧文本消息」决定：它自己是
    // finish / error 才算终态。跳过最新的 work/pending 去找更旧的 error，
    // 会把仍在流式执行的回合误判成已终止——R2 收口改为先取最新一条，
    // 再看它的状态。
    const latestLeftText = [...afterAnchor].reverse().find((item) => item?.type === "text"
      && item?.position === "left"
      && !item?.hidden
      && typeof item?.content?.content === "string");
    const terminalMessage = latestLeftText
      && (latestLeftText?.status === "finish" || latestLeftText?.status === "error")
      ? latestLeftText : null;
    const turnMessage = terminalMessage?.status === "finish" ? terminalMessage : null;
    const errorMessage = terminalMessage?.status === "error" ? terminalMessage : null;
    return {
      ...resultBase,
      turn_confirmed: Boolean(turnMessage),
      intervening_user_message: false,
      ...(turnMessage
        ? {
          status: typeof turnMessage?.status === "string" ? turnMessage.status.slice(0, 128) : null,
          last_assistant_text: typeof turnMessage?.content?.content === "string"
            ? turnMessage.content.content.slice(0, 3000)
            : "",
        }
        : {
          status: errorMessage ? "error" : null,
          last_assistant_text: errorMessage && typeof errorMessage?.content?.content === "string"
            ? errorMessage.content.content.slice(0, 3000)
            : "",
        }),
      // 本轮 agent 真的调用过的工具名，用于核对执行痕迹——只取名字，不取
      // 参数与输出。
      turn_tool_calls: collectTurnToolCalls(afterAnchor),
      // 回合是否还在推进的指纹：锚点之后的条目数 + 最新一条的 id/状态/正文长度。
      // runtime_state 长时间停在 running 时，Bridge 靠它区分「长任务」和
      // 「原生侧已经不动了」（RUIJIE-170：一个回合 running 一个多小时毫无变化，
      // 占着会话锁让后面的任务全部排队）。只是指纹，不含任何正文。
      activity_marker: activityMarker(afterAnchor),
    };
  } catch (error) {
    return publicError(error);
  }
}
