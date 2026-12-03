import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, lstat, readFile, rm } from "node:fs/promises";
import path from "node:path";
import {
  PairError,
  createPairedSessionStore,
  pairWithCode,
} from "../scripts/aionui-pair.mjs";

async function makeStore(t) {
  const root = await mkdtemp(path.join(process.cwd(), ".aionui-pair-test-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  return createPairedSessionStore({ filePath: path.join(root, "private", "session.json") });
}

function response(status, { body = null, cookies = [] } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      getSetCookie() { return cookies; },
      get() { return null; },
    },
    async json() { return body; },
  };
}

function initializedResponse() {
  return response(200, {
    body: { mode: "desktopPairing", authenticated: false },
    cookies: [
      "aionui-webhost-session=host-initial; Path=/; HttpOnly",
      "aionui-csrf-token=csrf%2Fvalue; Path=/; SameSite=Lax",
    ],
  });
}

function initializedHostSessionOnlyResponse() {
  return response(200, {
    body: { mode: "desktopPairing", authenticated: false },
    cookies: ["aionui-webhost-session=host-initial; Path=/; HttpOnly"],
  });
}

test("pair verifies conversations before saving a private session", async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: new URL(url), init });
    assert.equal(init.redirect, "manual");
    if (calls.length === 1) return initializedResponse();
    if (calls.length === 2) {
      assert.equal(calls[1].url.pathname, "/auth/pair");
      assert.equal(init.headers["x-csrf-token"], "csrf/value");
      assert.match(init.headers.Cookie, /aionui-webhost-session=host-initial/u);
      assert.match(init.headers.Cookie, /aionui-csrf-token=csrf%2Fvalue/u);
      assert.deepEqual(JSON.parse(init.body), { code: "AB12CD" });
      return response(200, {
        body: { status: "approved" },
        cookies: [
          "aionui-webhost-session=host-paired; Path=/; HttpOnly",
          "aionui-session=session-paired; Path=/; HttpOnly",
        ],
      });
    }
    assert.equal(calls[2].url.origin, "http://127.0.0.1:25808");
    assert.equal(calls[2].url.pathname, "/api/conversations");
    assert.match(init.headers.Cookie, /aionui-webhost-session=host-paired/u);
    assert.match(init.headers.Cookie, /aionui-session=session-paired/u);
    return response(200, { body: { conversations: ["private response"] } });
  };

  assert.deepEqual(await pairWithCode(" ab12cd ", { fetchImpl, store }), { status: 200 });
  assert.equal(calls.length, 3);
  const directory = await lstat(path.dirname(store.filePath));
  const file = await lstat(store.filePath);
  assert.equal(directory.mode & 0o777, 0o700);
  assert.equal(file.mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(store.filePath, "utf8"));
  assert.deepEqual(saved.cookies.map(({ name }) => name), ["aionui-webhost-session", "aionui-session"]);
  assert.equal(JSON.stringify(saved).includes("csrf/value"), false);
});

test("pair submits without a CSRF cookie and accepts a successful response", async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: new URL(url), init });
    if (calls.length === 1) return initializedHostSessionOnlyResponse();
    if (calls.length === 2) {
      assert.equal(calls[1].url.pathname, "/auth/pair");
      assert.equal(Object.hasOwn(init.headers, "x-csrf-token"), false);
      assert.match(init.headers.Cookie, /aionui-webhost-session=host-initial/u);
      assert.doesNotMatch(init.headers.Cookie, /aionui-csrf-token/u);
      assert.deepEqual(JSON.parse(init.body), { code: "AB12CD" });
      return response(200, {
        body: { status: "approved" },
        cookies: [
          "aionui-webhost-session=host-paired; Path=/; HttpOnly",
          "aionui-session=session-paired; Path=/; HttpOnly",
        ],
      });
    }
    assert.equal(calls[2].url.pathname, "/api/conversations");
    assert.match(init.headers.Cookie, /aionui-webhost-session=host-paired/u);
    assert.match(init.headers.Cookie, /aionui-session=session-paired/u);
    return response(200, { body: { conversations: [] } });
  };

  assert.deepEqual(await pairWithCode("ab12cd", { fetchImpl, store }), { status: 200 });
  assert.equal(calls.length, 3);
  const saved = JSON.parse(await readFile(store.filePath, "utf8"));
  assert.deepEqual(saved.cookies.map(({ name }) => name), ["aionui-webhost-session", "aionui-session"]);
});

test("HTTP 401 does not save a paired session", async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  await assert.rejects(pairWithCode("AB12", {
    store,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return initializedResponse();
      return response(401, { body: { error: "must not be printed" } });
    },
  }), (error) => error instanceof PairError && error.code === "PAIR_REJECTED");
  assert.equal(calls, 2);
  await assert.rejects(lstat(store.filePath), { code: "ENOENT" });
});

test("redirects are rejected without following them", async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  await assert.rejects(pairWithCode("AB12", {
    store,
    fetchImpl: async (_url, init) => {
      calls += 1;
      assert.equal(init.redirect, "manual");
      return response(302);
    },
  }), (error) => error instanceof PairError && error.code === "REDIRECT_REJECTED");
  assert.equal(calls, 1);
  await assert.rejects(lstat(store.filePath), { code: "ENOENT" });
});

test("approved but unauthenticated sessions are not saved", async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  await assert.rejects(pairWithCode("AB12", {
    store,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return initializedResponse();
      if (calls === 2) return response(200, {
        body: { status: "approved" },
        cookies: [
          "aionui-webhost-session=host-paired; Path=/",
          "aionui-session=session-paired; Path=/",
        ],
      });
      return response(401);
    },
  }), (error) => error instanceof PairError && error.code === "SESSION_UNVERIFIED");
  assert.equal(calls, 3);
  await assert.rejects(lstat(store.filePath), { code: "ENOENT" });
});
