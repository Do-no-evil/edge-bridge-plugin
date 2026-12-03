import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

const DEFAULT_BASE_URL = "http://127.0.0.1:25808";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 120_000;
// AionCore v0.2.2 source-confirmed refresh-cookie constant.
export const REFRESH_COOKIE_NAME = "aionui-refresh";
export const DEFAULT_SESSION_FILE = path.join(
  homedir(), ".config", "chatgpt-aion-bridge", "aionui-session.json",
);

export class AionUiAuthError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "AionUiAuthError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

function makeBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("baseUrl must be a valid loopback HTTP URL");
  }

  const hostname = url.hostname.toLowerCase();
  const isIpv4Loopback = /^127(?:\.\d{1,3}){3}$/.test(hostname)
    && hostname.split(".").slice(1).every((part) => Number(part) <= 255);
  const isIpv6Loopback = hostname === "[::1]" || hostname === "::1";
  if (url.protocol !== "http:"
    || !(hostname === "localhost" || isIpv4Loopback || isIpv6Loopback)
    || url.username
    || url.password
    || (url.pathname !== "/" && url.pathname !== "")
    || url.search
    || url.hash) {
    throw new TypeError("baseUrl must use HTTP on a loopback host without credentials or a path");
  }
  return url.origin;
}

function validateTimeout(timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`);
  }
  return timeoutMs;
}

function requireToken(value, name) {
  if (typeof value !== "string" || value.length === 0 || /[\r\n\u0000]/.test(value)) {
    throw new AionUiAuthError("INVALID_RESPONSE", `AionUi returned an invalid ${name}`);
  }
  return value;
}

function getCookieHeaders(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === "function") {
    try {
      const values = headers.getSetCookie();
      if (Array.isArray(values) && values.length > 0) return values;
    } catch {
      // Fall back to the combined header when the runtime exposes a broken shim.
    }
  }

  let combined;
  try {
    combined = headers.get?.("set-cookie");
  } catch {
    combined = undefined;
  }
  if (typeof combined !== "string" || combined.length === 0) return [];
  // A comma starts a new cookie only when followed by a cookie-name=value pair;
  // this leaves the comma inside an Expires attribute intact.
  return combined.split(/,(?=\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+=)/);
}

function parseRefreshCookie(headers) {
  const prefix = `${REFRESH_COOKIE_NAME}=`;
  for (const raw of getCookieHeaders(headers)) {
    if (typeof raw !== "string") continue;
    const firstPart = raw.trim().split(";", 1)[0];
    const equals = firstPart.indexOf("=");
    if (equals < 0 || firstPart.slice(0, equals).trim() + "=" !== prefix) continue;
    const value = firstPart.slice(equals + 1).trim();
    if (value.length > 0) return value;
  }
  throw new AionUiAuthError(
    "MISSING_REFRESH_COOKIE",
    `AionUi login response did not include the ${REFRESH_COOKIE_NAME} cookie`,
  );
}

function statusOf(response) {
  return Number.isInteger(response?.status) ? response.status : 0;
}

function assertNoRedirect(response, requestUrl) {
  const status = statusOf(response);
  if (response?.type === "opaqueredirect" || (status >= 300 && status < 400)) {
    throw new AionUiAuthError("REDIRECT_BLOCKED", "AionUi redirects are blocked", status || undefined);
  }
  if (response?.url) {
    try {
      const finalUrl = new URL(response.url);
      const expectedUrl = new URL(requestUrl);
      if (finalUrl.origin !== expectedUrl.origin
        || finalUrl.pathname !== expectedUrl.pathname
        || finalUrl.search !== expectedUrl.search
        || finalUrl.hash !== expectedUrl.hash) {
        throw new AionUiAuthError("REDIRECT_BLOCKED", "AionUi redirects are blocked");
      }
    } catch (error) {
      if (error instanceof AionUiAuthError) throw error;
      throw new AionUiAuthError("REDIRECT_BLOCKED", "AionUi redirects are blocked");
    }
  }
}

function parseSession(session) {
  if (!session || typeof session !== "object" || Array.isArray(session)) {
    throw new AionUiAuthError("INVALID_SESSION", "Saved AionUi session is invalid");
  }
  return {
    accessToken: requireToken(session.accessToken, "access token"),
    refreshToken: requireToken(session.refreshToken, "refresh token"),
  };
}

/**
 * Create an owner-only JSON session store. The file is written by atomic rename;
 * callers may pass a temporary filePath for tests.
 */
export function createSessionStore({ filePath = DEFAULT_SESSION_FILE } = {}) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new TypeError("filePath must be a non-empty string");
  }
  const targetPath = path.resolve(filePath);
  const directory = path.dirname(targetPath);

  return Object.freeze({
    filePath: targetPath,
    async load() {
      let dirInfo;
      try {
        dirInfo = await lstat(directory);
      } catch (error) {
        if (error?.code === "ENOENT") return null;
        throw new AionUiAuthError("SESSION_READ_FAILED", "Could not read saved AionUi session");
      }
      if (!dirInfo.isDirectory() || (dirInfo.mode & 0o077) !== 0) {
        throw new AionUiAuthError("UNSAFE_SESSION_PERMISSIONS", "AionUi session directory must be private");
      }

      let fileInfo;
      try {
        fileInfo = await lstat(targetPath);
      } catch (error) {
        if (error?.code === "ENOENT") return null;
        throw new AionUiAuthError("SESSION_READ_FAILED", "Could not read saved AionUi session");
      }
      if (!fileInfo.isFile() || (fileInfo.mode & 0o077) !== 0) {
        throw new AionUiAuthError("UNSAFE_SESSION_PERMISSIONS", "AionUi session file must be private");
      }

      try {
        const raw = await readFile(targetPath, "utf8");
        return parseSession(JSON.parse(raw));
      } catch (error) {
        if (error instanceof AionUiAuthError) throw error;
        throw new AionUiAuthError("SESSION_READ_FAILED", "Could not read saved AionUi session");
      }
    },

    async save(session) {
      const safeSession = parseSession(session);
      let tempPath;
      let handle;
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await chmod(directory, 0o700);
        tempPath = path.join(directory, `.${path.basename(targetPath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
        handle = await open(tempPath, "wx", 0o600);
        await handle.writeFile(`${JSON.stringify(safeSession)}\n`, "utf8");
        await handle.sync();
        await handle.chmod(0o600);
        await handle.close();
        handle = undefined;
        await rename(tempPath, targetPath);
        tempPath = undefined;
      } catch {
        throw new AionUiAuthError("SESSION_WRITE_FAILED", "Could not securely save AionUi session");
      } finally {
        if (handle) await handle.close().catch(() => {});
        if (tempPath) await unlink(tempPath).catch(() => {});
      }
    },

    async clear() {
      try {
        await unlink(targetPath);
      } catch (error) {
        if (error?.code !== "ENOENT") {
          throw new AionUiAuthError("SESSION_DELETE_FAILED", "Could not delete saved AionUi session");
        }
      }
    },
  });
}

export class AionUiLocalAuth {
  #baseUrl;
  #fetch;
  #timeoutMs;
  #accessToken;
  #refreshToken;
  #refreshInFlight;

  constructor({
    baseUrl = DEFAULT_BASE_URL,
    fetch: fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    session,
  } = {}) {
    this.#baseUrl = makeBaseUrl(baseUrl);
    if (typeof fetchImpl !== "function") throw new TypeError("fetch must be provided as a function");
    this.#fetch = fetchImpl;
    this.#timeoutMs = validateTimeout(timeoutMs);
    if (session !== undefined) {
      const safeSession = parseSession(session);
      this.#accessToken = safeSession.accessToken;
      this.#refreshToken = safeSession.refreshToken;
    }
    this.#refreshInFlight = null;
  }

  static async fromStore({ store = createSessionStore(), ...options } = {}) {
    const session = await store.load();
    if (!session) throw new AionUiAuthError("NO_SESSION", "No saved AionUi session; run login first");
    return new AionUiLocalAuth({ ...options, session });
  }

  async login(username, password) {
    if (typeof username !== "string" || username.length === 0
      || typeof password !== "string" || password.length === 0) {
      throw new TypeError("username and password must be non-empty strings");
    }

    const { response, body } = await this.#requestJson("/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    if (statusOf(response) === 401 || body?.success === false) {
      throw new AionUiAuthError("INVALID_CREDENTIALS", "AionUi login was rejected", statusOf(response) || undefined);
    }
    if (statusOf(response) < 200 || statusOf(response) >= 300) {
      throw new AionUiAuthError("HTTP_ERROR", `AionUi login failed with HTTP ${statusOf(response)}`, statusOf(response));
    }
    if (body?.success !== true) {
      throw new AionUiAuthError("INVALID_RESPONSE", "AionUi returned an invalid login response", statusOf(response));
    }

    const accessToken = requireToken(body.token, "access token");
    const refreshToken = parseRefreshCookie(response.headers);
    this.#accessToken = accessToken;
    this.#refreshToken = refreshToken;
    return this.getAccessToken();
  }

  async qrLogin(qrToken) {
    if (typeof qrToken !== "string" || qrToken.length === 0
      || /[\r\n\u0000]/u.test(qrToken)) {
      throw new AionUiAuthError("INVALID_QR_TOKEN", "Invalid QR login token");
    }

    const { response, body } = await this.#requestJson("/api/auth/qr-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ qr_token: qrToken }),
    });
    const status = statusOf(response);
    if (status === 401) {
      throw new AionUiAuthError("QR_LOGIN_EXPIRED", "QR link expired or already used", status);
    }
    if (status !== 200) {
      throw new AionUiAuthError("QR_LOGIN_FAILED", "AionUi QR login failed", status || undefined);
    }
    if (body?.success !== true) {
      throw new AionUiAuthError("INVALID_RESPONSE", "AionUi returned an invalid QR login response", status);
    }

    const accessToken = requireToken(body.token, "access token");
    const refreshToken = parseRefreshCookie(response.headers);
    this.#accessToken = accessToken;
    this.#refreshToken = refreshToken;
    return accessToken;
  }

  getAccessToken() {
    if (!this.#accessToken) throw new AionUiAuthError("NO_SESSION", "No AionUi access token is loaded");
    return this.#accessToken;
  }

  async save(store = createSessionStore()) {
    await store.save(this.#sessionSnapshot());
  }

  async refresh() {
    if (!this.#refreshToken) throw new AionUiAuthError("NO_SESSION", "No AionUi refresh token is loaded");
    if (this.#refreshInFlight) return this.#refreshInFlight;

    this.#refreshInFlight = this.#performRefresh();
    try {
      return await this.#refreshInFlight;
    } finally {
      this.#refreshInFlight = null;
    }
  }

  async fetchAuthenticated(pathOrUrl, init = {}, { retry401 = true, onRefresh } = {}) {
    const requestUrl = this.#sameOriginUrl(pathOrUrl);
    const first = await this.#sendAuthenticated(requestUrl, init);
    if (statusOf(first) !== 401 || !retry401) return first;

    await this.refresh();
    if (onRefresh !== undefined) {
      if (typeof onRefresh !== "function") throw new TypeError("onRefresh must be a function");
      await onRefresh();
    }
    return this.#sendAuthenticated(requestUrl, init);
  }

  #sameOriginUrl(pathOrUrl) {
    let url;
    try {
      url = new URL(pathOrUrl, this.#baseUrl);
    } catch {
      throw new TypeError("AionUi request URL must be a loopback path");
    }
    if (url.origin !== this.#baseUrl || !url.pathname.startsWith("/")) {
      throw new TypeError("AionUi request URL must stay on the configured loopback origin");
    }
    return url;
  }

  async #sendAuthenticated(url, init) {
    const headers = new Headers(init.headers ?? {});
    headers.set("authorization", `Bearer ${this.getAccessToken()}`);
    return this.#request(url.href, { ...init, headers, redirect: "manual" });
  }

  async #performRefresh() {
    const { response, body } = await this.#requestJson("/api/auth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: this.#refreshToken }),
    });
    const status = statusOf(response);
    if (status === 401 || body?.success === false) {
      throw new AionUiAuthError("REFRESH_REJECTED", "AionUi session refresh was rejected", status || undefined);
    }
    if (status < 200 || status >= 300) {
      throw new AionUiAuthError("HTTP_ERROR", `AionUi refresh failed with HTTP ${status}`, status);
    }
    if (body?.success !== true) {
      throw new AionUiAuthError("INVALID_RESPONSE", "AionUi returned an invalid refresh response", status);
    }
    const accessToken = requireToken(body.token, "access token");
    const refreshToken = requireToken(body.refresh_token, "refresh token");
    this.#accessToken = accessToken;
    this.#refreshToken = refreshToken;
    return accessToken;
  }

  #sessionSnapshot() {
    return parseSession({ accessToken: this.#accessToken, refreshToken: this.#refreshToken });
  }

  async #requestJson(pathname, init) {
    const requestUrl = new URL(pathname, this.#baseUrl);
    const response = await this.#request(requestUrl.href, init);
    const status = statusOf(response);
    if (status === 401) {
      return { response, body: null };
    }
    if (status < 200 || status >= 300) {
      return { response, body: null };
    }
    let body;
    try {
      body = await response.json();
    } catch {
      throw new AionUiAuthError("INVALID_RESPONSE", "AionUi returned invalid JSON", status);
    }
    return { response, body };
  }

  async #request(url, init) {
    const controller = new AbortController();
    const requestInit = { ...init, redirect: "manual", signal: controller.signal };
    let timer;
    let timedOut = false;
    const operation = (async () => {
      let response;
      try {
        response = await this.#fetch(url, requestInit);
      } catch {
        throw new AionUiAuthError("NETWORK_ERROR", "AionUi request failed");
      }
      assertNoRedirect(response, url);
      return response;
    })();
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new AionUiAuthError("TIMEOUT", "AionUi request timed out"));
      }, this.#timeoutMs);
    });

    try {
      const response = await Promise.race([operation, timeout]);
      return response;
    } catch (error) {
      if (timedOut) throw new AionUiAuthError("TIMEOUT", "AionUi request timed out");
      if (error instanceof AionUiAuthError) throw error;
      throw new AionUiAuthError("NETWORK_ERROR", "AionUi request failed");
    } finally {
      clearTimeout(timer);
    }
  }
}

export default AionUiLocalAuth;
