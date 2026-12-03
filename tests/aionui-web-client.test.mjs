import test from "node:test";
import assert from "node:assert/strict";
import { AionUiWebClient, AionUiWebClientError } from "../src/aionui-web-client.mjs";

function jsonResponse(data, { status = 200, url = "" } = {}) {
  return { status, url, json: async () => data };
}

test("maps HTTP 401 to AUTH_REQUIRED without exposing credentials", async () => {
  const secret = "short-lived-secret";
  let observedRequest;
  const client = new AionUiWebClient({
    bearerToken: secret,
    fetch: async (url, init) => {
      observedRequest = { url, init };
      return jsonResponse({ message: secret }, { status: 401 });
    },
  });

  await assert.rejects(client.health(), (error) => {
    assert.equal(error.code, "AUTH_REQUIRED");
    assert.equal(error.status, 401);
    assert.equal(error.message.includes(secret), false);
    assert.equal(JSON.stringify(error).includes(secret), false);
    return true;
  });
  assert.equal(observedRequest.init.headers.authorization, `Bearer ${secret}`);
  assert.equal(observedRequest.url, "http://127.0.0.1:25808/api/auth/status");
});

test("passes through successful response data unchanged and uses the allowed read routes", async () => {
  const payloads = [
    { ok: true, data: { state: "ready" } },
    [{ id: "c1", type: "codex_cli" }],
    { id: "c1", nested: { state: "running" } },
    { messages: [{ content: "hello" }] },
  ];
  const requests = [];
  const client = new AionUiWebClient({
    fetch: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse(payloads[requests.length - 1]);
    },
  });

  assert.deepEqual(await client.health(), payloads[0]);
  assert.deepEqual(await client.listConversations(), payloads[1]);
  assert.deepEqual(await client.getConversation("c1"), payloads[2]);
  assert.deepEqual(await client.getMessages("c1"), payloads[3]);
  assert.deepEqual(requests.map(({ url, init }) => [init.method, url]), [
    ["GET", "http://127.0.0.1:25808/api/auth/status"],
    ["GET", "http://127.0.0.1:25808/api/conversations"],
    ["GET", "http://127.0.0.1:25808/api/conversations/c1"],
    ["GET", "http://127.0.0.1:25808/api/conversations/c1/messages"],
  ]);
});

test("encodes conversation IDs as a single URI path segment", async () => {
  let observedUrl;
  const client = new AionUiWebClient({
    fetch: async (url) => {
      observedUrl = url;
      return jsonResponse([]);
    },
  });

  await client.getMessages("id ?#雪");
  assert.equal(observedUrl, "http://127.0.0.1:25808/api/conversations/id%20%3F%23%E9%9B%AA/messages");
  assert.throws(() => client.getConversation("../outside"), TypeError);
});

test("passes the requested agent type and task body through without reshaping", async () => {
  const requests = [];
  const client = new AionUiWebClient({
    cookie: "session=custom-cookie",
    fetch: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse({ accepted: true });
    },
  });
  const conversation = {
    type: "codex_cli",
    name: "work",
    model: "model-x",
    assistant: "assistant-y",
    extra: { preserved: [1, 2] },
  };
  const message = { content: "continue", files: ["f1"], sessions: { original: "s1" }, inject_skills: ["skill"] };

  await client.createConversation(conversation);
  await client.sendMessage("conversation-1", message);
  await client.cancelConversation("conversation-1");

  assert.deepEqual(JSON.parse(requests[0].init.body), conversation);
  assert.equal(JSON.parse(requests[0].init.body).type, "codex_cli");
  assert.deepEqual(JSON.parse(requests[1].init.body), message);
  assert.equal(requests[0].init.headers.cookie, "session=custom-cookie");
  assert.equal(requests[0].init.headers.authorization, undefined);
  assert.deepEqual(requests.map(({ url, init }) => [init.method, url]), [
    ["POST", "http://127.0.0.1:25808/api/conversations"],
    ["POST", "http://127.0.0.1:25808/api/conversations/conversation-1/messages"],
    ["POST", "http://127.0.0.1:25808/api/conversations/conversation-1/cancel"],
  ]);
});

test("rejects non-loopback URLs, redirects, and ambiguous credentials", async () => {
  assert.throws(() => new AionUiWebClient({ baseUrl: "https://127.0.0.1:25808" }), TypeError);
  assert.throws(() => new AionUiWebClient({ baseUrl: "http://example.com" }), TypeError);
  assert.throws(() => new AionUiWebClient({ bearerToken: "a", cookie: "b" }), TypeError);

  const client = new AionUiWebClient({
    fetch: async () => jsonResponse({}, { url: "https://example.com/api/conversations" }),
  });
  await assert.rejects(client.listConversations(), (error) => error.code === "REDIRECT_BLOCKED");
});

test("reports timeout and fetch exceptions without exposing underlying details", async () => {
  const secret = "private-error-detail";
  const slowClient = new AionUiWebClient({
    timeoutMs: 10,
    fetch: () => new Promise(() => {}),
  });
  await assert.rejects(slowClient.health(), (error) => error.code === "TIMEOUT");

  const failingClient = new AionUiWebClient({
    fetch: async () => { throw new Error(secret); },
  });
  await assert.rejects(failingClient.listConversations(), (error) => {
    assert.equal(error.code, "NETWORK_ERROR");
    assert.equal(error.message.includes(secret), false);
    return true;
  });
});

test("never invokes a route outside the fixed method and path allowlist", async () => {
  const requests = [];
  const client = new AionUiWebClient({
    fetch: async (url, init) => {
      requests.push({ url: new URL(url), init });
      return jsonResponse({ ok: true });
    },
  });
  await client.health();
  await client.listConversations();
  await client.getConversation("c");
  await client.getMessages("c");
  await client.createConversation({ type: "aionrs" });
  await client.sendMessage("c", { content: "x" });
  await client.cancelConversation("c");

  const allowed = new Set([
    "GET /api/auth/status",
    "GET /api/conversations",
    "GET /api/conversations/c",
    "GET /api/conversations/c/messages",
    "POST /api/conversations",
    "POST /api/conversations/c/messages",
    "POST /api/conversations/c/cancel",
  ]);
  assert.equal(requests.length, 7);
  for (const { url, init } of requests) {
    assert.equal(url.origin, "http://127.0.0.1:25808");
    assert.equal(allowed.has(`${init.method} ${url.pathname}`), true);
    assert.equal(init.redirect, "manual");
  }
});
