import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, lstat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AionUiAuthError,
  AionUiLocalAuth,
  createSessionStore,
} from "../src/aionui-local-auth.mjs";

function jsonResponse(status, body, headers = {}) {
  return {
    status,
    headers,
    async json() { return body; },
  };
}

test("login reads aionui-refresh without printing token values", async () => {
  const calls = [];
  const auth = new AionUiLocalAuth({
    fetch: async (url, init) => {
      calls.push({ url: new URL(url), init });
      return jsonResponse(200, { success: true, token: "access-login" }, {
        getSetCookie: () => ["aionui-refresh=refresh-login; Path=/; HttpOnly"],
      });
    },
  });

  let output = "";
  const originalWrite = process.stdout.write;
  process.stdout.write = function capture(chunk, ...args) {
    output += String(chunk);
    return true;
  };
  let accessToken;
  try {
    accessToken = await auth.login("test-user", "test-password");
  } finally {
    process.stdout.write = originalWrite;
  }

  assert.equal(accessToken, "access-login");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, "/login");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(output.includes("access-login"), false);
  assert.equal(output.includes("refresh-login"), false);
});

test("refresh sends the current token and adopts the rotated token", async () => {
  const requestBodies = [];
  const auth = new AionUiLocalAuth({
    session: { accessToken: "access-0", refreshToken: "refresh-0" },
    fetch: async (_url, init) => {
      requestBodies.push(JSON.parse(init.body));
      const generation = requestBodies.length;
      return jsonResponse(200, {
        success: true,
        token: `access-${generation}`,
        refresh_token: `refresh-${generation}`,
      });
    },
  });

  assert.equal(await auth.refresh(), "access-1");
  assert.equal(await auth.refresh(), "access-2");
  assert.deepEqual(requestBodies, [{ token: "refresh-0" }, { token: "refresh-1" }]);
  assert.equal(auth.getAccessToken(), "access-2");
});

test("401 refresh errors do not reveal session secrets", async () => {
  const auth = new AionUiLocalAuth({
    session: { accessToken: "secret-access", refreshToken: "secret-refresh" },
    fetch: async (url) => new URL(url).pathname === "/api/private"
      ? jsonResponse(401, null)
      : jsonResponse(401, { error: "secret-access secret-refresh" }),
  });

  await assert.rejects(
    auth.fetchAuthenticated("/api/private"),
    (error) => {
      assert.ok(error instanceof AionUiAuthError);
      assert.equal(error.code, "REFRESH_REJECTED");
      assert.equal(error.message.includes("secret-access"), false);
      assert.equal(error.message.includes("secret-refresh"), false);
      return true;
    },
  );
});

test("session store writes mode 0600, loads the session, and cleans up", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "aionui-auth-test-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const store = createSessionStore({ filePath: path.join(root, "private", "session.json") });
  const session = { accessToken: "access-file", refreshToken: "refresh-file" };

  await store.save(session);
  const info = await lstat(store.filePath);
  assert.equal(info.mode & 0o777, 0o600);
  assert.deepEqual(await store.load(), session);
});
