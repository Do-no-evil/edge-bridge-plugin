#!/usr/bin/env node
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createPairedSessionStore } from "./aionui-pair.mjs";
import { DEMO_WORKSPACE } from "../src/paths.mjs";

const BASE_URL = "http://127.0.0.1:25808";
const CONVERSATIONS_PATH = "/api/conversations";
const SESSION_COOKIE_NAMES = ["aionui-webhost-session", "aionui-session"];
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/u;
const CSRF_TOKEN = /^[a-f0-9]{64}$/u;
const CONVERSATION_NAME = "ChatGPT Bridge 原生会话连通性测试";
const MAX_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 100;
const ALLOWED_WORKSPACE_ROOT = DEMO_WORKSPACE;

async function validateWorkspace(workspace) {
  if (workspace === undefined) return { status: "ok" };
  if (typeof workspace !== "string" || !path.isAbsolute(workspace)) {
    return { status: "workspace_rejected" };
  }

  const normalizedWorkspace = path.resolve(workspace);
  if (normalizedWorkspace !== workspace) return { status: "workspace_rejected" };
  const relativeWorkspace = path.relative(ALLOWED_WORKSPACE_ROOT, normalizedWorkspace);
  if (relativeWorkspace === ".."
    || relativeWorkspace.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativeWorkspace)) {
    return { status: "workspace_rejected" };
  }

  try {
    const info = await stat(workspace);
    if (!info.isDirectory()) return { status: "workspace_rejected" };

    // Resolve both paths so a symlink inside the allowlisted tree cannot escape it.
    const [allowedRoot, resolvedWorkspace] = await Promise.all([
      realpath(ALLOWED_WORKSPACE_ROOT),
      realpath(workspace),
    ]);
    const resolvedRelative = path.relative(allowedRoot, resolvedWorkspace);
    if (resolvedRelative === ".."
      || resolvedRelative.startsWith(`..${path.sep}`)
      || path.isAbsolute(resolvedRelative)) {
      return { status: "workspace_rejected" };
    }
  } catch {
    return { status: "workspace_rejected" };
  }
  return { status: "ok" };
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

function pathMatches(cookiePath, requestPath) {
  if (cookiePath === requestPath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}

function makeCookieHeader(session) {
  if (session?.version !== 1 || !Array.isArray(session.cookies)) return null;

  const now = Date.now();
  const candidates = session.cookies.filter((cookie) => (
    SESSION_COOKIE_NAMES.includes(cookie?.name)
    && typeof cookie.value === "string"
    && COOKIE_VALUE.test(cookie.value)
    && typeof cookie.path === "string"
    && cookie.path.startsWith("/")
    && cookie.secure === false
    && (cookie.expiresAt === null || Number.isFinite(cookie.expiresAt))
    && (cookie.expiresAt === null || cookie.expiresAt > now)
    && pathMatches(cookie.path, CONVERSATIONS_PATH)
  ));

  candidates.sort((a, b) => b.path.length - a.path.length);
  const selected = new Map();
  for (const cookie of candidates) {
    if (!selected.has(cookie.name)) selected.set(cookie.name, cookie);
  }
  if (SESSION_COOKIE_NAMES.some((name) => !selected.has(name))) return null;

  // Construct a fresh header from exactly the two expected session cookies.
  return SESSION_COOKIE_NAMES
    .map((name) => {
      const cookie = selected.get(name);
      return `${name}=${cookie.value}`;
    })
    .join("; ");
}

function safeStatus(response) {
  const status = response?.status;
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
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
      const nextCookie = /^\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+=/.test(rest);
      if (nextCookie) {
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

function csrfTokenFromResponse(response) {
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
      }
    }
    matches.push({
      value,
      valid: CSRF_TOKEN.test(value)
        && typeof cookiePath === "string"
        && pathMatches(cookiePath, CONVERSATIONS_PATH)
        && !hasHttpOnly
        && !hasSecure,
    });
  }

  if (matches.length === 0) return { status: "missing" };
  if (matches.length !== 1 || !matches[0].valid) return { status: "invalid" };
  return { status: "ok", token: matches[0].value };
}

function validConversationId(id) {
  return typeof id === "string"
    && id.length > 0
    && id.length <= MAX_ID_LENGTH
    && /^[A-Za-z0-9_-]+$/u.test(id);
}

/** Create one empty AionUi native conversation and verify that its record is readable. */
export async function createSmoke({
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
  workspace,
  name = CONVERSATION_NAME,
} = {}) {
  try {
    if (typeof name !== "string" || name.length > MAX_NAME_LENGTH) {
      return { status: "name_rejected" };
    }
    const workspaceValidation = await validateWorkspace(workspace);
    if (workspaceValidation.status !== "ok") return workspaceValidation;

    if (!await privateStoreReady(store)) return { status: "session_not_private" };

    const session = await store.load();
    const cookie = makeCookieHeader(session);
    if (!cookie) return { status: "auth_required" };

    let response;
    try {
      response = await fetchImpl(`${BASE_URL}${CONVERSATIONS_PATH}`, {
        method: "GET",
        headers: { Cookie: cookie },
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      return { status: "unavailable" };
    }

    const initialStatus = safeStatus(response);
    if (initialStatus === null) return { status: "unavailable" };
    if (initialStatus >= 300 && initialStatus < 400) {
      return { status: "redirect_rejected", httpStatus: initialStatus };
    }
    if (initialStatus !== 200) {
      return { status: "initial_get_rejected", httpStatus: initialStatus };
    }

    const csrf = csrfTokenFromResponse(response);
    if (csrf.status === "missing") return { status: "csrf_cookie_missing" };
    if (csrf.status !== "ok") return { status: "csrf_cookie_rejected" };

    const writeCookie = `${cookie}; aionui-csrf-token=${csrf.token}`;
    let createResponse;
    try {
      const extra = { backend: "codex" };
      if (workspace !== undefined) extra.workspace = workspace;
      createResponse = await fetchImpl(`${BASE_URL}${CONVERSATIONS_PATH}`, {
        method: "POST",
        headers: {
          Cookie: writeCookie,
          "x-csrf-token": csrf.token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          type: "acp",
          name,
          extra,
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      return { status: "unavailable" };
    }

    const createStatus = safeStatus(createResponse);
    if (createStatus === null) return { status: "unavailable" };
    if (createStatus >= 300 && createStatus < 400) {
      return { status: "redirect_rejected", httpStatus: createStatus };
    }
    if (createStatus !== 201) {
      return {
        status: createStatus === 401 || createStatus === 403 ? "auth_required" : "create_rejected",
        httpStatus: createStatus,
      };
    }

    let id;
    try {
      const payload = await createResponse.json();
      id = payload?.data?.id;
    } catch {
      return { status: "created_id_unavailable" };
    }
    if (!validConversationId(id)) return { status: "created_id_unavailable" };

    let visibleStatus = null;
    try {
      const visibleResponse = await fetchImpl(
        `${BASE_URL}${CONVERSATIONS_PATH}/${id}`,
        {
          method: "GET",
          headers: { Cookie: cookie },
          redirect: "manual",
          signal: AbortSignal.timeout(8_000),
        },
      );
      visibleStatus = safeStatus(visibleResponse);
    } catch {
      // The conversation was already created. Preserve its id and report only
      // that API visibility could not be confirmed.
    }
    return { status: "created", id, visibleStatus };
  } catch {
    // Keep filesystem, parser, fetch, and response errors out of terminal output.
    return { status: "unavailable" };
  }
}

function printResult(result) {
  switch (result.status) {
    case "created":
      console.log(`NATIVE_CREATED id=${result.id}`);
      if (result.visibleStatus === 200) {
        console.log("NATIVE_VISIBLE_API HTTP 200");
      } else if (result.visibleStatus !== null) {
        console.log(`NATIVE_VISIBLE_API UNCONFIRMED HTTP ${result.visibleStatus}`);
      } else {
        console.log("NATIVE_VISIBLE_API UNCONFIRMED");
      }
      return;
    case "auth_required":
      console.log(result.httpStatus
        ? `AUTH_REQUIRED/CSRF_REQUIRED HTTP ${result.httpStatus}`
        : "AUTH_REQUIRED/CSRF_REQUIRED");
      return;
    case "redirect_rejected":
      console.log(`REDIRECT_REJECTED HTTP ${result.httpStatus}`);
      return;
    case "create_rejected":
      console.log(`CREATE_REJECTED HTTP ${result.httpStatus}`);
      return;
    case "initial_get_rejected":
      console.log(`INITIAL_GET_REJECTED HTTP ${result.httpStatus}`);
      return;
    case "csrf_cookie_missing":
      console.log("CSRF_COOKIE_MISSING");
      return;
    case "csrf_cookie_rejected":
      console.log("CSRF_COOKIE_REJECTED");
      return;
    case "session_not_private":
      console.log("SESSION_NOT_PRIVATE");
      return;
    case "created_id_unavailable":
      console.log("NATIVE_CREATED_ID_UNAVAILABLE");
      return;
    default:
      console.log("AIONUI_UNAVAILABLE");
  }
}

if (process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  printResult(await createSmoke());
}
