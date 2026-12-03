#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const BASE_URL = "http://127.0.0.1:25808";
const ALLOWED_COOKIES = new Set([
  "aionui-csrf-token",
  "aionui-webhost-session",
  "aionui-session",
]);
const SESSION_COOKIES = ["aionui-webhost-session", "aionui-session"];
const TEAM_E2E_READONLY = Object.freeze({
  teamId: "01a1df6d-9e88-7cd2-a439-7dadc13e17c9",
  conversationId: "a428e3c9",
  activityPath: "/api/teams/01a1df6d-9e88-7cd2-a439-7dadc13e17c9/activity",
  conversationPath: "/api/conversations/a428e3c9/messages",
});
const DEFAULT_FILE = path.join(
  homedir(), ".config", "chatgpt-aion-bridge", "aionui-paired-session.json",
);

export class PairError extends Error {
  constructor(code, message, status = undefined) {
    super(message);
    this.name = "PairError";
    this.code = code;
    if (Number.isInteger(status)) this.status = status;
  }
}

function fail(code, message, status = undefined) {
  throw new PairError(code, message, status);
}

function defaultCookiePath(requestPath) {
  if (!requestPath.startsWith("/") || requestPath === "/") return "/";
  const lastSlash = requestPath.lastIndexOf("/");
  return lastSlash <= 0 ? "/" : requestPath.slice(0, lastSlash);
}

function parseSetCookie(line, requestUrl) {
  const parts = line.split(";");
  const firstEquals = parts[0].indexOf("=");
  if (firstEquals <= 0) return null;
  const name = parts[0].slice(0, firstEquals).trim();
  const value = parts[0].slice(firstEquals + 1).trim();
  if (!ALLOWED_COOKIES.has(name) || /[\u0000-\u001f\u007f;]/u.test(value)) return null;

  let cookiePath = defaultCookiePath(requestUrl.pathname);
  let domain = "";
  let secure = false;
  let httpOnly = false;
  let expiresAt = null;
  let maxAge = null;
  for (const rawAttribute of parts.slice(1)) {
    const attribute = rawAttribute.trim();
    const equals = attribute.indexOf("=");
    const key = (equals < 0 ? attribute : attribute.slice(0, equals)).trim().toLowerCase();
    const attributeValue = equals < 0 ? "" : attribute.slice(equals + 1).trim();
    if (key === "path" && attributeValue.startsWith("/")) cookiePath = attributeValue;
    else if (key === "domain") domain = attributeValue.replace(/^\./u, "").toLowerCase();
    else if (key === "secure") secure = true;
    else if (key === "httponly") httpOnly = true;
    else if (key === "expires") {
      const parsed = Date.parse(attributeValue);
      if (Number.isFinite(parsed)) expiresAt = parsed;
    } else if (key === "max-age" && /^-?\d+$/u.test(attributeValue)) {
      maxAge = Number(attributeValue);
    }
  }

  if (domain && domain !== requestUrl.hostname.toLowerCase()) return null;
  if (maxAge !== null) expiresAt = maxAge <= 0 ? 0 : Date.now() + maxAge * 1000;
  return { name, value, path: cookiePath, secure, httpOnly, expiresAt };
}

function getSetCookieLines(response) {
  if (typeof response.headers?.getSetCookie === "function") {
    return response.headers.getSetCookie();
  }
  const combined = response.headers?.get?.("set-cookie");
  if (!combined) return [];
  // Expires attributes contain commas; split only at a following cookie pair.
  return combined.split(/,(?=\s*[^;,=\s]+=[^;,]*)/u);
}

function updateJar(jar, response, requestUrl) {
  for (const line of getSetCookieLines(response)) {
    if (typeof line !== "string") continue;
    const cookie = parseSetCookie(line, requestUrl);
    if (!cookie) continue;
    const sameKey = (item) => item.name === cookie.name && item.path === cookie.path;
    const index = jar.findIndex(sameKey);
    if (cookie.expiresAt === 0) {
      if (index >= 0) jar.splice(index, 1);
    } else if (index >= 0) {
      jar[index] = cookie;
    } else {
      jar.push(cookie);
    }
  }
}

function pathMatches(cookiePath, requestPath) {
  if (cookiePath === requestPath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}

function eligibleCookies(jar, requestPath, { includeCsrf = false } = {}) {
  const now = Date.now();
  return jar.filter((cookie) => ALLOWED_COOKIES.has(cookie.name)
    && (includeCsrf || cookie.name !== "aionui-csrf-token")
    && pathMatches(cookie.path, requestPath)
    && !(cookie.secure)
    && (cookie.expiresAt === null || cookie.expiresAt > now));
}

function cookieHeader(jar, requestPath, options) {
  return eligibleCookies(jar, requestPath, options)
    .sort((a, b) => b.path.length - a.path.length)
    .map(({ name, value }) => `${name}=${value}`)
    .join("; ");
}

function getCsrfHeaderValue(jar) {
  const cookie = eligibleCookies(jar, "/auth/pair", { includeCsrf: true })
    .filter((item) => item.name === "aionui-csrf-token" && !item.httpOnly)
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (!cookie) return undefined;
  try {
    return decodeURIComponent(cookie.value);
  } catch {
    fail("CSRF_REQUIRED", "CSRF_REQUIRED: aionui-csrf-token cookie is not valid URL encoding");
  }
}

function assertLocalUrl(url) {
  if (url.protocol !== "http:"
    || url.hostname !== "127.0.0.1"
    || url.port !== "25808"
    || url.username !== ""
    || url.password !== "") {
    fail("LOCAL_HOST_ONLY", "Request blocked: only http://127.0.0.1:25808 is allowed");
  }
}

async function request(fetchImpl, pathname, { method = "GET", jar = [], headers = {}, body, signal } = {}) {
  const url = new URL(pathname, BASE_URL);
  assertLocalUrl(url);
  const requestHeaders = { accept: "application/json", ...headers };
  const cookies = cookieHeader(jar, url.pathname, { includeCsrf: method === "POST" });
  if (cookies) requestHeaders.Cookie = cookies;
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: requestHeaders,
      body,
      redirect: "manual",
      credentials: "omit",
      signal: signal ?? AbortSignal.timeout(10_000),
    });
  } catch {
    fail("HTTP_UNAVAILABLE", "AionUi local endpoint is unavailable");
  }
  if (response.status >= 300 && response.status < 400) {
    fail("REDIRECT_REJECTED", `HTTP ${response.status} redirect rejected`);
  }
  updateJar(jar, response, url);
  return response;
}

function sessionCookieSet(jar) {
  const usable = eligibleCookies(jar, "/api/conversations");
  return SESSION_COOKIES.map((name) => usable.find((cookie) => cookie.name === name));
}

async function privateSessionReady(store) {
  if (typeof store?.filePath !== "string" || !store.filePath) return false;
  let directoryInfo;
  let fileInfo;
  try {
    directoryInfo = await lstat(path.dirname(store.filePath));
    fileInfo = await lstat(store.filePath);
  } catch {
    return false;
  }
  return directoryInfo.isDirectory()
    && (directoryInfo.mode & 0o7777) === 0o700
    && fileInfo.isFile()
    && (fileInfo.mode & 0o7777) === 0o600;
}

function validTeamId(teamId) {
  return typeof teamId === "string"
    && teamId.length > 0
    && teamId.length <= 128
    && /^[A-Za-z0-9_-]+$/u.test(teamId);
}

function fixedTeamE2EReadUrl(value) {
  let url;
  try {
    url = value instanceof URL ? new URL(value.href) : new URL(value);
  } catch {
    fail("TEAM_E2E_READ_ROUTE_REJECTED", "Fixed Team E2E read route was rejected");
  }
  assertLocalUrl(url);
  if (url.hash) fail("TEAM_E2E_READ_ROUTE_REJECTED", "Fixed Team E2E read route was rejected");

  const keys = [...url.searchParams.keys()];
  if (new Set(keys).size !== keys.length) {
    fail("TEAM_E2E_READ_QUERY_REJECTED", "Fixed Team E2E read query was rejected");
  }
  const positiveLimit = (value, maximum) => /^\d+$/u.test(value)
    && Number.isSafeInteger(Number(value)) && Number(value) >= 1 && Number(value) <= maximum;

  if (url.pathname === TEAM_E2E_READONLY.activityPath) {
    if (keys.some((key) => !["kind", "limit", "cursor_ts", "cursor_id"].includes(key))
      || url.searchParams.get("kind") !== "message"
      || !positiveLimit(url.searchParams.get("limit") ?? "", 50)) {
      fail("TEAM_E2E_READ_QUERY_REJECTED", "Fixed Team E2E read query was rejected");
    }
    const cursorTs = url.searchParams.get("cursor_ts");
    const cursorId = url.searchParams.get("cursor_id");
    if ((cursorTs === null) !== (cursorId === null)
      || (cursorTs !== null && (!/^[1-9]\d*$/u.test(cursorTs)
        || !Number.isSafeInteger(Number(cursorTs)) || !validTeamId(cursorId)))) {
      fail("TEAM_E2E_READ_QUERY_REJECTED", "Fixed Team E2E read query was rejected");
    }
    return url;
  }

  if (url.pathname === TEAM_E2E_READONLY.conversationPath) {
    if (keys.some((key) => !["limit", "before", "after"].includes(key))
      || !positiveLimit(url.searchParams.get("limit") ?? "", 100)
      || (url.searchParams.has("before") && url.searchParams.has("after"))) {
      fail("TEAM_E2E_READ_QUERY_REJECTED", "Fixed Team E2E read query was rejected");
    }
    for (const key of ["before", "after"]) {
      const cursor = url.searchParams.get(key);
      if (cursor !== null && (cursor.length === 0 || cursor.length > 4096
        || /[\u0000-\u001f\u007f]/u.test(cursor))) {
        fail("TEAM_E2E_READ_QUERY_REJECTED", "Fixed Team E2E read query was rejected");
      }
    }
    return url;
  }
  fail("TEAM_E2E_READ_ROUTE_REJECTED", "Fixed Team E2E read route was rejected");
}

/**
 * Create the only desktopPairing-backed client allowed for the fixed Team E2E
 * observation routes. Live local access is opt-in and remains lazy until get().
 */
export function createPairedAionUiTeamE2EGetClient({
  allowLive = false,
  fetchImpl,
  store,
} = {}) {
  if (allowLive !== true) {
    return { ok: false, status: "unavailable", code: "PAIRED_GET_UNAVAILABLE" };
  }
  const selectedFetch = fetchImpl ?? globalThis.fetch;
  const selectedStore = store ?? createPairedSessionStore();
  if (typeof selectedFetch !== "function") {
    return { ok: false, status: "unavailable", code: "PAIRED_GET_UNAVAILABLE" };
  }

  let directoryPromise;
  const getDirectory = () => {
    if (!directoryPromise) {
      directoryPromise = getAuthenticatedTeamDirectory({
        fetchImpl: selectedFetch,
        store: selectedStore,
        resourcePaths: [TEAM_E2E_READONLY.activityPath, TEAM_E2E_READONLY.conversationPath],
      }).then((directory) => {
        const matches = directory.teams.filter((team) => team?.id === TEAM_E2E_READONLY.teamId);
        if (matches.length !== 1) {
          fail("TEAM_E2E_READ_AUTH_SCOPE_REJECTED", "Fixed Team E2E read scope was rejected");
        }
        return directory;
      });
    }
    return directoryPromise;
  };

  const client = Object.freeze({
    async get(value, options = {}) {
      const url = fixedTeamE2EReadUrl(value);
      if (!options || typeof options !== "object" || Array.isArray(options)
        || Object.keys(options).some((key) => !["method", "redirect", "signal"].includes(key))
        || (options.method !== undefined && options.method !== "GET")
        || (options.redirect !== undefined && options.redirect !== "manual")) {
        fail("TEAM_E2E_READ_GET_ONLY", "Fixed Team E2E read requires GET");
      }
      try {
        const directory = await getDirectory();
        return await request(selectedFetch, `${url.pathname}${url.search}`, {
          jar: directory.cookies,
          signal: options.signal,
        });
      } catch {
        fail("TEAM_E2E_READ_UNAVAILABLE", "Fixed Team E2E paired read is unavailable");
      }
    },
  });
  return { ok: true, status: "configured", client };
}

/** Reauthenticate and get only the current desktopPairing user's Team directory. */
async function getAuthenticatedTeamDirectory({
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
  resourcePaths = [],
} = {}) {
  if (!await privateSessionReady(store)) {
    fail("TEAM_REST_SESSION_UNAVAILABLE", "Paired AionUi session is unavailable");
  }

  let session;
  try {
    session = await store.load();
  } catch {
    fail("TEAM_REST_SESSION_UNAVAILABLE", "Paired AionUi session is unavailable");
  }
  if (session?.version !== 1 || !Array.isArray(session.cookies)) {
    fail("TEAM_REST_SESSION_UNAVAILABLE", "Paired AionUi session is unavailable");
  }

  const cookieValueSafe = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/u;
  for (const requestPath of ["/auth/status", "/api/teams", ...resourcePaths]) {
    const eligible = eligibleCookies(session.cookies, requestPath);
    if (SESSION_COOKIES.some((name) => !eligible.some((cookie) => cookie.name === name && cookieValueSafe.test(cookie.value)))) {
      fail("TEAM_REST_SESSION_UNAVAILABLE", "Paired AionUi session is unavailable");
    }
  }

  let identityResponse;
  try {
    identityResponse = await request(fetchImpl, "/auth/status", { jar: session.cookies });
  } catch {
    fail("TEAM_REST_UNAVAILABLE", "AionUi Team REST is unavailable");
  }
  if (identityResponse.status !== 200) {
    fail(
      identityResponse.status === 401
        ? "TEAM_REST_AUTH_REQUIRED"
        : identityResponse.status === 403
          ? "TEAM_REST_PERMISSION_DENIED"
          : "TEAM_REST_HTTP_ERROR",
      "AionUi authentication status was rejected",
      identityResponse.status,
    );
  }

  let identity;
  try {
    identity = await identityResponse.json();
  } catch {
    fail("TEAM_REST_INVALID_RESPONSE", "AionUi returned an invalid identity response");
  }
  const userId = identity?.user?.id;
  if (typeof userId !== "string"
    || userId.trim().length === 0
    || userId.length > 256
    || /[\u0000-\u001f\u007f]/u.test(userId)) {
    fail("TEAM_REST_IDENTITY_UNAVAILABLE", "AionUi did not provide the authenticated user identity");
  }

  let teamsResponse;
  try {
    teamsResponse = await request(fetchImpl, `/api/teams?user_id=${encodeURIComponent(userId)}`, {
      jar: session.cookies,
    });
  } catch {
    fail("TEAM_REST_UNAVAILABLE", "AionUi Team REST is unavailable");
  }
  if (teamsResponse.status !== 200) {
    fail(
      teamsResponse.status === 401
        ? "TEAM_REST_AUTH_REQUIRED"
        : teamsResponse.status === 403
          ? "TEAM_REST_PERMISSION_DENIED"
          : "TEAM_REST_HTTP_ERROR",
      "AionUi Team list was rejected",
      teamsResponse.status,
    );
  }
  let payload;
  try {
    payload = await teamsResponse.json();
  } catch {
    fail("TEAM_REST_INVALID_RESPONSE", "AionUi returned an invalid Team list response");
  }
  if (payload?.success !== true || !Array.isArray(payload?.data)) {
    fail("TEAM_REST_INVALID_TEAM_LIST", "AionUi returned an invalid Team list response");
  }
  return { cookies: session.cookies, teams: payload.data };
}

/** Read both user-scoped Agent and Assistant catalogs using the paired session. */
export async function getPairedAionUiAgentCatalog({
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  if (!await privateSessionReady(store)) {
    fail("AGENT_CATALOG_SESSION_UNAVAILABLE", "Paired AionUi session is unavailable");
  }

  let session;
  try {
    session = await store.load();
  } catch {
    fail("AGENT_CATALOG_SESSION_UNAVAILABLE", "Paired AionUi session is unavailable");
  }
  if (session?.version !== 1 || !Array.isArray(session.cookies)) {
    fail("AGENT_CATALOG_SESSION_UNAVAILABLE", "Paired AionUi session is unavailable");
  }

  const paths = ["/auth/status", "/api/agents/management", "/api/assistants"];
  const cookieValueSafe = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/u;
  for (const requestPath of paths) {
    const eligible = eligibleCookies(session.cookies, requestPath);
    if (SESSION_COOKIES.some((name) => !eligible.some((cookie) => cookie.name === name && cookieValueSafe.test(cookie.value)))) {
      fail("AGENT_CATALOG_SESSION_UNAVAILABLE", "Paired AionUi session is unavailable");
    }
  }

  let identityResponse;
  try {
    identityResponse = await request(fetchImpl, "/auth/status", { jar: session.cookies });
  } catch {
    fail("AGENT_CATALOG_UNAVAILABLE", "AionUi Agent catalog is unavailable");
  }
  if (identityResponse.status !== 200) {
    fail(
      identityResponse.status === 401 ? "AGENT_CATALOG_AUTH_REQUIRED"
        : identityResponse.status === 403 ? "AGENT_CATALOG_PERMISSION_DENIED"
          : "AGENT_CATALOG_HTTP_ERROR",
      "AionUi authentication status was rejected",
      identityResponse.status,
    );
  }

  let identity;
  try {
    identity = await identityResponse.json();
  } catch {
    fail("AGENT_CATALOG_INVALID_RESPONSE", "AionUi returned an invalid identity response");
  }
  const userId = identity?.user?.id;
  if (typeof userId !== "string"
    || userId.trim().length === 0
    || userId.length > 256
    || /[\u0000-\u001f\u007f]/u.test(userId)) {
    fail("AGENT_CATALOG_IDENTITY_UNAVAILABLE", "AionUi did not provide the authenticated user identity");
  }

  async function readCatalog(pathname, label) {
    let response;
    try {
      response = await request(fetchImpl, pathname, { jar: session.cookies });
    } catch {
      fail("AGENT_CATALOG_UNAVAILABLE", "AionUi Agent catalog is unavailable");
    }
    if (response.status !== 200) {
      fail(
        response.status === 401 ? "AGENT_CATALOG_AUTH_REQUIRED"
          : response.status === 403 ? "AGENT_CATALOG_PERMISSION_DENIED"
            : response.status === 404 ? "AGENT_CATALOG_ENDPOINT_UNAVAILABLE"
              : "AGENT_CATALOG_HTTP_ERROR",
        `AionUi ${label} catalog was rejected`,
        response.status,
      );
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      fail("AGENT_CATALOG_INVALID_RESPONSE", `AionUi returned an invalid ${label} catalog`);
    }
    if (payload?.success !== true || !Array.isArray(payload?.data)) {
      fail("AGENT_CATALOG_INVALID_RESPONSE", `AionUi returned an invalid ${label} catalog`);
    }
    return payload.data;
  }

  const agents = await readCatalog("/api/agents/management", "Agent management");
  const assistants = await readCatalog("/api/assistants", "Assistant");
  // The current user ID is deliberately used only to validate authentication and is never returned.
  return { agents, assistants };
}

/** Read the authenticated user's Team list through desktopPairing. */
export async function getPairedAionUiTeamList(options = {}) {
  const directory = await getAuthenticatedTeamDirectory(options);
  return { success: true, data: directory.teams };
}

async function getPairedTeamResource(teamId, suffix, {
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  if (!validTeamId(teamId)) {
    fail("TEAM_REST_INVALID_TEAM_ID", "AionUi Team ID is invalid");
  }
  const resourcePath = `/api/teams/${teamId}${suffix}`;
  const directory = await getAuthenticatedTeamDirectory({
    fetchImpl,
    store,
    resourcePaths: [resourcePath.split("?", 1)[0]],
  });
  if (!directory.teams.some((team) => team?.id === teamId)) {
    fail("TEAM_REST_NOT_FOUND", "AionUi Team was not found for the authenticated user", 404);
  }

  let response;
  try {
    response = await request(fetchImpl, resourcePath, { jar: directory.cookies });
  } catch {
    fail("TEAM_REST_UNAVAILABLE", "AionUi Team REST is unavailable");
  }
  if (response.status !== 200) {
    fail(
      response.status === 401
        ? "TEAM_REST_AUTH_REQUIRED"
        : response.status === 403
          ? "TEAM_REST_PERMISSION_DENIED"
          : response.status === 404
            ? "TEAM_REST_ENDPOINT_UNAVAILABLE"
            : "TEAM_REST_HTTP_ERROR",
      "AionUi Team resource was rejected",
      response.status,
    );
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    fail("TEAM_REST_INVALID_RESPONSE", "AionUi returned an invalid Team response");
  }
  if (payload?.success !== true || !Object.hasOwn(payload, "data")) {
    fail("TEAM_REST_INVALID_RESPONSE", "AionUi returned an invalid Team response");
  }
  return payload.data;
}

/** Read one Team detail after proving it is in the current user's own list. */
export async function getPairedAionUiTeamDetail(teamId, options = {}) {
  return getPairedTeamResource(teamId, "", options);
}

/** Read Team run-state metadata; this is GET and does not ensure/stop sessions. */
export async function getPairedAionUiTeamRunState(teamId, options = {}) {
  return getPairedTeamResource(teamId, "/run-state", options);
}

/** Read the Team task board through its user-scoped GET endpoint. */
export async function getPairedAionUiTeamTasks(teamId, { limit = 100, ...options } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    fail("TEAM_REST_INVALID_LIMIT", "AionUi Team task limit is invalid");
  }
  return getPairedTeamResource(teamId, `/tasks?limit=${limit}`, options);
}

function validateSession(session) {
  if (!session || session.version !== 1 || !Array.isArray(session.cookies)) {
    fail("SESSION_FILE_INVALID", "Paired session file is invalid");
  }
  const cookies = session.cookies.filter((cookie) => SESSION_COOKIES.includes(cookie?.name)
    && typeof cookie.value === "string"
    && typeof cookie.path === "string"
    && cookie.path.startsWith("/")
    && cookie.secure === false
    && (cookie.expiresAt === null || Number.isFinite(cookie.expiresAt)));
  for (const name of SESSION_COOKIES) {
    if (!cookies.some((cookie) => cookie.name === name)) {
      fail("SESSION_FILE_INVALID", "Paired session file is incomplete");
    }
  }
  return { version: 1, cookies };
}

export function createPairedSessionStore({ filePath = DEFAULT_FILE } = {}) {
  const directory = path.dirname(filePath);
  return {
    filePath,
    async load() {
      let info;
      try {
        info = await lstat(filePath);
      } catch (error) {
        if (error?.code === "ENOENT") return null;
        throw error;
      }
      if (!info.isFile()) fail("SESSION_FILE_INVALID", "Paired session file is not a regular file");
      let parsed;
      try {
        parsed = JSON.parse(await readFile(filePath, "utf8"));
      } catch {
        fail("SESSION_FILE_INVALID", "Paired session file is invalid");
      }
      return validateSession(parsed);
    },
    async save(session) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const directoryInfo = await lstat(directory);
      if (!directoryInfo.isDirectory()) fail("SESSION_DIR_INVALID", "Paired session directory is invalid");
      await chmod(directory, 0o700);

      const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
      let handle;
      try {
        handle = await open(tempPath, "wx", 0o600);
        await handle.writeFile(`${JSON.stringify(validateSession(session))}\n`, "utf8");
        await handle.sync();
        await handle.close();
        handle = null;
        await rename(tempPath, filePath);
        await chmod(filePath, 0o600);
      } catch (error) {
        await handle?.close().catch(() => {});
        await unlink(tempPath).catch(() => {});
        throw error;
      }
    },
    async clear() {
      try {
        await unlink(filePath);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    },
  };
}

export async function pairWithCode(inputCode, {
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  let code = typeof inputCode === "string" ? inputCode.trim().toUpperCase() : "";
  if (!code || code.length > 256 || /[\u0000-\u001f\u007f]/u.test(code)) {
    code = "";
    fail("PAIR_CODE_INVALID", "Pairing code is empty or invalid");
  }

  try {
    const jar = [];
    const initialized = await request(fetchImpl, "/auth/status", { jar });
    if (!initialized.ok) fail("INIT_FAILED", `HTTP ${initialized.status} while initializing pairing`);

    // The public 2.2.2 client sends x-csrf-token from window.__coreCsrfToken,
    // falling back to document.cookie's aionui-csrf-token. A terminal CLI has
    // no window object, so it uses only that browser-readable cookie.
    const csrfToken = getCsrfHeaderValue(jar);
    const pairHeaders = {
      "content-type": "application/json",
    };
    if (csrfToken !== undefined) pairHeaders["x-csrf-token"] = csrfToken;
    const paired = await request(fetchImpl, "/auth/pair", {
      method: "POST",
      jar,
      headers: pairHeaders,
      body: JSON.stringify({ code }),
    });
    if (!paired.ok) fail("PAIR_REJECTED", `PAIR_FAILED HTTP ${paired.status}`);

    let result;
    try {
      result = await paired.json();
    } catch {
      fail("PAIR_RESPONSE_INVALID", "Pairing response was invalid");
    }
    if (result?.status !== "approved") {
      fail("PAIR_NOT_APPROVED", "PAIR_FAILED: pairing was not approved");
    }

    const cookies = sessionCookieSet(jar);
    if (cookies.some((cookie) => !cookie)) {
      fail("SESSION_COOKIE_MISSING", "PAIR_FAILED: approved response did not provide both required session cookies");
    }

    const verified = await request(fetchImpl, "/api/conversations", { jar });
    if (verified.status === 401) {
      fail("SESSION_UNVERIFIED", "PAIR_FAILED: status approved but conversations HTTP 401; session not authenticated");
    }
    if (verified.status !== 200) {
      fail("SESSION_UNVERIFIED", `PAIR_FAILED: conversations HTTP ${verified.status}`);
    }

    await store.save({ version: 1, cookies });
    return { status: 200 };
  } finally {
    code = "";
  }
}

export async function status({ fetchImpl = globalThis.fetch, store = createPairedSessionStore(), output = process.stdout } = {}) {
  const session = await store.load();
  if (!session) {
    output.write("AUTH_REQUIRED no paired session\n");
    process.exitCode = 1;
    return;
  }
  let response;
  try {
    response = await request(fetchImpl, "/api/conversations", { jar: session.cookies });
  } catch (error) {
    if (error instanceof PairError && error.code === "REDIRECT_REJECTED") {
      output.write(`${error.message}\n`);
    } else {
      output.write("HTTP unavailable\n");
    }
    process.exitCode = 1;
    return;
  }
  output.write(`HTTP ${response.status}\n`);
  if (response.status !== 200) process.exitCode = 1;
}

async function readHiddenCode() {
  const input = process.stdin;
  const output = process.stdout;
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== "function") {
    fail("TTY_REQUIRED", "Run pairing from a local terminal to enter the code without echo");
  }

  const previousRawMode = input.isRaw === true;
  let value = "";
  let finished = false;
  output.write("Current AionUi pairing code (hidden): ");
  input.setRawMode(true);
  input.resume();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      if (finished) return;
      finished = true;
      input.off("data", onData);
      input.setRawMode(previousRawMode);
      if (!previousRawMode) input.pause();
      output.write("\n");
    };
    const onData = (chunk) => {
      for (const character of chunk.toString("utf8")) {
        if (character === "\u0003" || character === "\u0004") {
          value = "";
          cleanup();
          reject(new PairError("PAIR_CANCELLED", "Pairing cancelled"));
          return;
        }
        if (character === "\r" || character === "\n") {
          const result = value;
          value = "";
          cleanup();
          resolve(result);
          return;
        }
        if (character === "\u007f" || character === "\b") {
          value = [...value].slice(0, -1).join("");
        } else if (character >= " " && character !== "\u007f") {
          value += character;
        }
      }
    };
    input.on("data", onData);
  });
}

export async function main(args = process.argv.slice(2)) {
  const store = createPairedSessionStore();
  const command = args[0] ?? "pair";
  if (args.length > 1 || !["pair", "status", "logout"].includes(command)) {
    process.stderr.write("Usage: node scripts/aionui-pair.mjs [pair|status|logout]\n");
    process.exitCode = 2;
    return;
  }
  if (command === "status") return status({ store });
  if (command === "logout") {
    await store.clear();
    process.stdout.write("Paired session removed locally.\n");
    return;
  }

  let code = "";
  try {
    code = await readHiddenCode();
    await pairWithCode(code, { store });
    process.stdout.write("PAIR_OK HTTP 200\n");
  } finally {
    code = "";
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof PairError ? error.message : "AionUi pairing command failed"}\n`);
    process.exitCode = 1;
  });
}
