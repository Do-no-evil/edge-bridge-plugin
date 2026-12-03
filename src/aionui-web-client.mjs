const DEFAULT_BASE_URL = "http://127.0.0.1:25808";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 120_000;

const ROUTES = Object.freeze({
  health: Object.freeze({ method: "GET", path: () => "/api/auth/status" }),
  listConversations: Object.freeze({ method: "GET", path: () => "/api/conversations" }),
  getConversation: Object.freeze({
    method: "GET",
    path: (id) => `/api/conversations/${encodeURIComponent(id)}`,
  }),
  getMessages: Object.freeze({
    method: "GET",
    path: (id) => `/api/conversations/${encodeURIComponent(id)}/messages`,
  }),
  createConversation: Object.freeze({ method: "POST", path: () => "/api/conversations" }),
  sendMessage: Object.freeze({
    method: "POST",
    path: (id) => `/api/conversations/${encodeURIComponent(id)}/messages`,
  }),
  cancelConversation: Object.freeze({
    method: "POST",
    path: (id) => `/api/conversations/${encodeURIComponent(id)}/cancel`,
  }),
});

export class AionUiWebClientError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "AionUiWebClientError";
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

function validateHeaderValue(name, value) {
  if (typeof value !== "string" || value.length === 0 || /[\r\n]/.test(value)) {
    throw new TypeError(`${name} must be a non-empty string without line breaks`);
  }
  return value;
}

function validateConversationId(id) {
  if (typeof id !== "string" || id.length === 0 || id === "." || id === ".."
    || /[\\/\u0000-\u001f\u007f]/.test(id)) {
    throw new TypeError("conversationId must be a non-empty path segment");
  }
  return id;
}

function validatePayload(payload, name) {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypeError(`${name} must be an object`);
  }
  return payload;
}

function responseStatus(response) {
  return Number.isInteger(response?.status) ? response.status : 0;
}

export class AionUiWebClient {
  #baseUrl;
  #fetch;
  #headers;
  #timeoutMs;

  constructor({
    baseUrl = DEFAULT_BASE_URL,
    fetch: fetchImpl = globalThis.fetch,
    bearerToken,
    cookie,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}) {
    this.#baseUrl = makeBaseUrl(baseUrl);
    if (typeof fetchImpl !== "function") {
      throw new TypeError("fetch must be provided as a function");
    }
    if (bearerToken !== undefined && cookie !== undefined) {
      throw new TypeError("provide either bearerToken or cookie, not both");
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new TypeError(`timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`);
    }

    this.#fetch = fetchImpl;
    this.#timeoutMs = timeoutMs;
    this.#headers = { accept: "application/json" };
    if (bearerToken !== undefined) {
      this.#headers.authorization = `Bearer ${validateHeaderValue("bearerToken", bearerToken)}`;
    } else if (cookie !== undefined) {
      this.#headers.cookie = validateHeaderValue("cookie", cookie);
    }
  }

  health() {
    return this.#request("health");
  }

  listConversations() {
    return this.#request("listConversations");
  }

  getConversation(conversationId) {
    return this.#request("getConversation", { id: validateConversationId(conversationId) });
  }

  getMessages(conversationId) {
    return this.#request("getMessages", { id: validateConversationId(conversationId) });
  }

  createConversation(payload) {
    return this.#request("createConversation", { payload: validatePayload(payload, "conversation") });
  }

  sendMessage(conversationId, payload) {
    return this.#request("sendMessage", {
      id: validateConversationId(conversationId),
      payload: validatePayload(payload, "message"),
    });
  }

  cancelConversation(conversationId) {
    return this.#request("cancelConversation", { id: validateConversationId(conversationId) });
  }

  async #request(routeName, { id, payload } = {}) {
    const route = ROUTES[routeName];
    if (!route) throw new TypeError("Unsupported AionUi route");

    const url = new URL(route.path(id), this.#baseUrl);
    const headers = { ...this.#headers };
    const init = { method: route.method, headers, redirect: "manual" };
    if (route.method === "POST") {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(payload ?? {});
    }

    const controller = new AbortController();
    init.signal = controller.signal;
    let timedOut = false;
    let timer;
    const request = (async () => {
      let response;
      try {
        response = await this.#fetch(url.href, init);
      } catch {
        throw new AionUiWebClientError("NETWORK_ERROR", "AionUi request failed");
      }

      const status = responseStatus(response);
      if (response?.type === "opaqueredirect" || (status >= 300 && status < 400)) {
        throw new AionUiWebClientError("REDIRECT_BLOCKED", "AionUi redirects are blocked", status || undefined);
      }
      if (response?.url) {
        try {
          const finalUrl = new URL(response.url);
          if (finalUrl.origin !== url.origin
            || finalUrl.pathname !== url.pathname
            || finalUrl.search !== url.search
            || finalUrl.hash !== url.hash) {
            throw new AionUiWebClientError("REDIRECT_BLOCKED", "AionUi redirects are blocked");
          }
        } catch (error) {
          if (error instanceof AionUiWebClientError) throw error;
          throw new AionUiWebClientError("REDIRECT_BLOCKED", "AionUi redirects are blocked");
        }
      }
      if (status === 401) {
        throw new AionUiWebClientError("AUTH_REQUIRED", "AionUi authentication is required", status);
      }
      if (status < 200 || status >= 300) {
        throw new AionUiWebClientError("HTTP_ERROR", `AionUi request failed with HTTP ${status}`, status);
      }
      if (status === 204) return null;
      try {
        return await response.json();
      } catch {
        throw new AionUiWebClientError("INVALID_RESPONSE", "AionUi returned an invalid JSON response", status);
      }
    })();

    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new AionUiWebClientError("TIMEOUT", "AionUi request timed out"));
      }, this.#timeoutMs);
    });

    try {
      return await Promise.race([request, timeout]);
    } catch (error) {
      if (timedOut) throw new AionUiWebClientError("TIMEOUT", "AionUi request timed out");
      if (error instanceof AionUiWebClientError) throw error;
      throw new AionUiWebClientError("NETWORK_ERROR", "AionUi request failed");
    } finally {
      clearTimeout(timer);
    }
  }
}

export default AionUiWebClient;
