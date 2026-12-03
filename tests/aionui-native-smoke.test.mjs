import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createSmoke } from "../scripts/aionui-native-smoke.mjs";
import { DEMO_WORKSPACE } from "../src/paths.mjs";

const CSRF_TOKEN = "0123456789abcdef".repeat(4);
const SESSION = {
  version: 1,
  cookies: [
    {
      name: "aionui-webhost-session",
      value: "host-test-value",
      path: "/",
      secure: false,
      expiresAt: null,
    },
    {
      name: "aionui-session",
      value: "session-test-value",
      path: "/api",
      secure: false,
      expiresAt: null,
    },
    {
      name: "aionui-csrf-token",
      value: "must-not-be-sent",
      path: "/",
      secure: false,
      expiresAt: null,
    },
    {
      name: "unrecognized-cookie",
      value: "must-not-be-sent-either",
      path: "/",
      secure: false,
      expiresAt: null,
    },
  ],
};

async function makeStore(t, session = SESSION) {
  const directory = await mkdtemp(path.join(process.cwd(), ".aionui-native-smoke-test-"));
  await chmod(directory, 0o700);
  const filePath = path.join(directory, "aionui-paired-session.json");
  await writeFile(filePath, "offline test fixture", { mode: 0o600 });
  await chmod(filePath, 0o600);
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return { filePath, async load() { return session; } };
}

async function makeAllowlistedWorkspace(t) {
  const workspaceRoot = path.join(process.cwd(), "workspaces", "demo-research");
  const workspace = await mkdtemp(path.join(workspaceRoot, ".aionui-native-smoke-workspace-"));
  t.after(async () => rm(workspace, { recursive: true, force: true }));
  return workspace;
}

function response(status, { body, setCookies, combinedSetCookie } = {}) {
  const headers = {
    get(name) {
      if (name.toLowerCase() === "set-cookie") return combinedSetCookie ?? null;
      return null;
    },
  };
  if (setCookies !== undefined) headers.getSetCookie = () => setCookies;
  return {
    status,
    headers,
    async json() { return body; },
  };
}

function validCsrfResponse() {
  return response(200, {
    setCookies: [`aionui-csrf-token=${CSRF_TOKEN}; Path=/api/conversations; SameSite=Lax`],
  });
}

function assertRequestBasics(init) {
  assert.equal(init.redirect, "manual");
  assert.match(init.signal.constructor.name, /AbortSignal/u);
  assert.equal(init.signal.aborted, false);
}

test("creates one empty native conversation and checks API visibility", async (t) => {
  const store = await makeStore(t);
  const calls = [];
  let initialOrVerifyJsonReads = 0;
  const result = await createSmoke({
    store,
    fetchImpl: async (url, init) => {
      const requestUrl = new URL(url);
      calls.push({ requestUrl, init });
      assertRequestBasics(init);
      if (calls.length === 1) return validCsrfResponse();
      if (calls.length === 2) {
        return response(201, { body: { success: true, data: { id: "conv_123-ABC" } } });
      }
      const verify = response(200);
      verify.json = async () => { initialOrVerifyJsonReads += 1; throw new Error("must not read GET body"); };
      return verify;
    },
  });

  assert.deepEqual(result, { status: "created", id: "conv_123-ABC", visibleStatus: 200 });
  assert.equal(calls.length, 3);
  assert.equal(initialOrVerifyJsonReads, 0);
  assert.equal(calls[0].requestUrl.href, "http://127.0.0.1:25808/api/conversations");
  assert.equal(calls[0].init.method, "GET");
  assert.deepEqual(calls[0].init.headers, {
    Cookie: "aionui-webhost-session=host-test-value; aionui-session=session-test-value",
  });
  assert.equal(calls[1].requestUrl.href, "http://127.0.0.1:25808/api/conversations");
  assert.equal(calls[1].init.method, "POST");
  assert.deepEqual(calls[1].init.headers, {
    Cookie: `aionui-webhost-session=host-test-value; aionui-session=session-test-value; aionui-csrf-token=${CSRF_TOKEN}`,
    "x-csrf-token": CSRF_TOKEN,
    "Content-Type": "application/json",
  });
  assert.equal(Object.hasOwn(calls[1].init.headers, "Authorization"), false);
  const body = JSON.parse(calls[1].init.body);
  assert.deepEqual(body, {
    type: "acp",
    name: "ChatGPT Bridge 原生会话连通性测试",
    extra: { backend: "codex" },
  });
  assert.equal(Object.hasOwn(body, "messages"), false);
  assert.equal(Object.hasOwn(body, "prompt"), false);
  assert.equal(calls[2].requestUrl.href, "http://127.0.0.1:25808/api/conversations/conv_123-ABC");
  assert.equal(calls[2].init.method, "GET");
  assert.deepEqual(calls[2].init.headers, {
    Cookie: "aionui-webhost-session=host-test-value; aionui-session=session-test-value",
  });
});

test("includes the optional workspace and name in the create request", async (t) => {
  const store = await makeStore(t);
  const workspace = await makeAllowlistedWorkspace(t);
  const calls = [];
  const result = await createSmoke({
    store,
    workspace,
    name: "ChatGPT Bridge 原生工作会话",
    fetchImpl: async (url, init) => {
      calls.push({ url: new URL(url), init });
      assertRequestBasics(init);
      if (calls.length === 1) return validCsrfResponse();
      if (calls.length === 2) {
        return response(201, { body: { success: true, data: { id: "workspace_123" } } });
      }
      return response(200);
    },
  });

  assert.deepEqual(result, { status: "created", id: "workspace_123", visibleStatus: 200 });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[1].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    type: "acp",
    name: "ChatGPT Bridge 原生工作会话",
    extra: {
      backend: "codex",
      workspace,
    },
  });
  assert.equal(calls[2].init.method, "GET");
});

test("rejects workspaces outside the allowlist before making HTTP requests", async (t) => {
  const store = await makeStore(t);
  for (const workspace of [
    path.join(DEMO_WORKSPACE, ".."),
    "workspaces/demo-research",
  ]) {
    let calls = 0;
    const result = await createSmoke({
      store,
      workspace,
      fetchImpl: async () => {
        calls += 1;
        return validCsrfResponse();
      },
    });
    assert.deepEqual(result, { status: "workspace_rejected" });
    assert.equal(calls, 0);
  }
});

test("supports combined Set-Cookie headers with Expires commas", async (t) => {
  const store = await makeStore(t);
  const combined = `other=value; Expires=Wed, 21 Oct 2030 07:28:00 GMT, aionui-csrf-token=${CSRF_TOKEN}; Path=/api; SameSite=Lax`;
  let calls = 0;
  const result = await createSmoke({
    store,
    fetchImpl: async (_url, init) => {
      calls += 1;
      if (calls === 1) return response(200, { combinedSetCookie: combined });
      if (init.method === "POST") return response(403);
      return response(200);
    },
  });
  assert.deepEqual(result, { status: "auth_required", httpStatus: 403 });
  assert.equal(calls, 2);
});

test("missing CSRF cookie stops before POST", async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  const result = await createSmoke({
    store,
    fetchImpl: async () => {
      calls += 1;
      return response(200, { setCookies: ["other=value; Path=/"] });
    },
  });
  assert.deepEqual(result, { status: "csrf_cookie_missing" });
  assert.equal(calls, 1);
});

test("rejects unsafe CSRF cookies before POST", async (t) => {
  const cases = [
    ["HttpOnly", `aionui-csrf-token=${CSRF_TOKEN}; Path=/api/conversations; HttpOnly`],
    ["invalid token", "aionui-csrf-token=not-a-64-character-hex-token; Path=/api/conversations"],
    ["wrong path", `aionui-csrf-token=${CSRF_TOKEN}; Path=/other`],
    ["Secure on local HTTP", `aionui-csrf-token=${CSRF_TOKEN}; Path=/api/conversations; Secure`],
  ];
  for (const [label, setCookie] of cases) {
    await t.test(label, async (t) => {
      const store = await makeStore(t);
      let calls = 0;
      const result = await createSmoke({
        store,
        fetchImpl: async () => {
          calls += 1;
          return response(200, { setCookies: [setCookie] });
        },
      });
      assert.deepEqual(result, { status: "csrf_cookie_rejected" });
      assert.equal(calls, 1);
    });
  }
});

test("403 reports auth or CSRF need without retrying", async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  const result = await createSmoke({
    store,
    fetchImpl: async (_url, init) => {
      calls += 1;
      if (init.method === "GET") return validCsrfResponse();
      return response(403, { body: { error: "private response must not be printed" } });
    },
  });
  assert.deepEqual(result, { status: "auth_required", httpStatus: 403 });
  assert.equal(calls, 2);
});

test("401 reports auth need without retrying", async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  const result = await createSmoke({
    store,
    fetchImpl: async (_url, init) => {
      calls += 1;
      return init.method === "GET" ? validCsrfResponse() : response(401);
    },
  });
  assert.deepEqual(result, { status: "auth_required", httpStatus: 401 });
  assert.equal(calls, 2);
});

test("rejects redirects without following or issuing another POST", async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  const result = await createSmoke({
    store,
    fetchImpl: async (_url, init) => {
      calls += 1;
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "manual");
      return response(302, { body: { location: "https://example.invalid/private" } });
    },
  });
  assert.deepEqual(result, { status: "redirect_rejected", httpStatus: 302 });
  assert.equal(calls, 1);
});

test("rejects a POST redirect without following it or retrying", async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  const result = await createSmoke({
    store,
    fetchImpl: async (_url, init) => {
      calls += 1;
      if (init.method === "GET") return validCsrfResponse();
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "manual");
      return response(302, { body: { location: "https://example.invalid/private" } });
    },
  });
  assert.deepEqual(result, { status: "redirect_rejected", httpStatus: 302 });
  assert.equal(calls, 2);
});

test("reports a non-200 initial GET status and does not POST", async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  const result = await createSmoke({ store, fetchImpl: async () => {
    calls += 1;
    return response(503);
  } });
  assert.deepEqual(result, { status: "initial_get_rejected", httpStatus: 503 });
  assert.equal(calls, 1);
});

test("does not call AionUi when a required session cookie is unsafe", async (t) => {
  const unsafe = structuredClone(SESSION);
  unsafe.cookies[1].value = "unsafe;cookie";
  const store = await makeStore(t, unsafe);
  let calls = 0;
  const result = await createSmoke({
    store,
    fetchImpl: async () => {
      calls += 1;
      return response(201, { body: { data: { id: "should-not-exist" } } });
    },
  });
  assert.deepEqual(result, { status: "auth_required" });
  assert.equal(calls, 0);
});
