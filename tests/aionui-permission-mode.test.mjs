import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_PERMISSION_PRESET,
  PERMISSION_PRESETS,
  applyConversationPermission,
  readConversationBackend,
  readConversationPermission,
  resolvePresetMode,
} from "../src/aionui-permission-mode.mjs";

const CID = "ff1b64aa";
const CSRF = "a".repeat(64);

function storeOf(cookies = [
  { name: "aionui-webhost-session", value: "web-token" },
  { name: "aionui-session", value: "sess-token" },
  { name: "other", value: "ignored" },
]) {
  return { load: async () => ({ version: 1, cookies }) };
}

function jsonResponse(status, body, setCookies = []) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { getSetCookie: () => setCookies },
    async json() { return body; },
  };
}

function modeOptions(current, values = ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"]) {
  return [{ category: "mode", current_value: current, options: values.map((value) => ({ value })) }];
}

/**
 * 一个按 URL 分派的假 fetch，记录每次调用，便于断言「到底打了几次、带了什么」。
 */
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const parsed = new URL(url);
    calls.push({ path: parsed.pathname, method: init.method || "GET", headers: init.headers || {}, body: init.body });
    const key = `${init.method || "GET"} ${parsed.pathname}`;
    const handler = routes[key];
    if (!handler) throw new Error(`unexpected ${key}`);
    return handler(parsed, init);
  };
  impl.calls = calls;
  return impl;
}

test("preset mapping differs per backend and rejects unknown backends", () => {
  assert.equal(resolvePresetMode({ preset: "read", backend: "claude" }), "default");
  assert.equal(resolvePresetMode({ preset: "full", backend: "claude" }), "bypassPermissions");
  assert.equal(resolvePresetMode({ preset: "read", backend: "codex" }), "read-only");
  assert.equal(resolvePresetMode({ preset: "full", backend: "codex" }), "full-access");
  assert.equal(resolvePresetMode({ preset: "read", backend: "gemini" }), null);
  assert.equal(resolvePresetMode({ preset: "everything", backend: "claude" }), null);
});

test("the negotiated option list is authoritative over the static table", () => {
  // 后端升级把名字改了：宁可放弃，也不按旧表瞎写一个它不认识的值。
  assert.equal(resolvePresetMode({
    preset: "full", backend: "claude", availableModes: ["default", "plan"],
  }), null);
  assert.equal(resolvePresetMode({
    preset: "full", backend: "claude", availableModes: ["default", "bypassPermissions"],
  }), "bypassPermissions");
});

test("default preset is full, matching the user's chosen default", () => {
  // 2026-11-19 用户明确改的默认值。依据是实测：`allow_always`（总是允许）对
  // claude 后端不跨请求生效，一个任务里连写 3 个文件会问 3 次，读 19 个飞书
  // 文档就会问 19 次。只有 full 能真正免掉连环审批。
  assert.equal(DEFAULT_PERMISSION_PRESET, PERMISSION_PRESETS.full);
  assert.deepEqual(Object.values(PERMISSION_PRESETS).sort(), ["full", "read"]);
});

const CSRF_ROUTE = ['GET /api/conversations', () => jsonResponse(200, {}, [`aionui-csrf-token=${CSRF}; Path=/; HttpOnly`])];

test("readConversationPermission surfaces current mode and negotiated values", async () => {
  const fetchImpl = fakeFetch({
    ...Object.fromEntries([CSRF_ROUTE]),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true,
      data: { config_options: modeOptions("default") },
    }),
  });
  const result = await readConversationPermission({
    store: storeOf(), conversationId: CID, fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.current, "default");
  assert.deepEqual(result.modes, ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"]);
  // AionUi 的 runtime/ensure 实测也要求 CSRF，必须带上，否则真实环境永远 403。
  const ensure = fetchImpl.calls.find((call) => call.path.includes("/runtime/ensure"));
  assert.equal(ensure.headers["x-csrf-token"], CSRF);
  assert.match(ensure.headers.cookie, new RegExp(`aionui-csrf-token=${CSRF}`, "u"));
});

test("unpaired or invalid input fails closed instead of guessing a mode", async () => {
  assert.deepEqual(
    await readConversationPermission({ store: storeOf([]), conversationId: CID, fetchImpl: fakeFetch({}) }),
    { ok: false, reason: "not_paired" },
  );
  assert.deepEqual(
    await readConversationPermission({ store: storeOf(), conversationId: "../etc", fetchImpl: fakeFetch({}) }),
    { ok: false, reason: "invalid_conversation_id" },
  );
  assert.deepEqual(
    await readConversationPermission({
      store: { load: async () => { throw new Error("disk"); } }, conversationId: CID, fetchImpl: fakeFetch({}),
    }),
    { ok: false, reason: "session_unavailable" },
  );
});

test("a backend that exposes no mode option is reported, not silently skipped", async () => {
  const fetchImpl = fakeFetch({
    ...Object.fromEntries([CSRF_ROUTE]),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true, data: { config_options: [{ category: "model", current_value: "x", options: [] }] },
    }),
  });
  const result = await readConversationPermission({ store: storeOf(), conversationId: CID, fetchImpl });
  assert.deepEqual(result, { ok: false, reason: "mode_option_unavailable" });
});

test("applyConversationPermission writes the mode via CSRF and reports immediate effect", async () => {
  const fetchImpl = fakeFetch({
    [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: { backend: "claude" } } }),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true, data: { recovered: false, config_options: modeOptions("default") },
    }),
    "GET /api/conversations": () => jsonResponse(200, {}, [`aionui-csrf-token=${CSRF}; Path=/; HttpOnly`]),
    [`PUT /api/conversations/${CID}/config-options/mode`]: () => jsonResponse(200, {
      success: true,
      data: { confirmation: "observed", config_options: modeOptions("bypassPermissions") },
    }),
  });

  const result = await applyConversationPermission({
    store: storeOf(), conversationId: CID, preset: "full", fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.backend, "claude");
  assert.equal(result.mode, "bypassPermissions");
  assert.equal(result.previous, "default");
  assert.equal(result.effective, "immediate");
  // 读到可信的旧值且确实不同，才是真的改了权限。
  assert.equal(result.write_reason, "mode_changed");

  const put = fetchImpl.calls.find((call) => call.method === "PUT");
  assert.deepEqual(JSON.parse(put.body), { value: "bypassPermissions" });
  assert.equal(put.headers["x-csrf-token"], CSRF);
  // 只有两个会话 cookie 会被带出去，其它 cookie 不能外泄。
  assert.match(put.headers.cookie, /aionui-webhost-session=web-token/u);
  assert.doesNotMatch(put.headers.cookie, /other=ignored/u);
});

test("an already-matching mode is not rewritten", async () => {
  const fetchImpl = fakeFetch({
    [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: { backend: "claude" } } }),
    ...Object.fromEntries([CSRF_ROUTE]),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true, data: { recovered: false, config_options: modeOptions("default") },
    }),
  });
  const result = await applyConversationPermission({
    store: storeOf(), conversationId: CID, preset: "read", fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.equal(fetchImpl.calls.some((call) => call.method === "PUT"), false);
});

test("read never tightens a mode the user already made wider", async () => {
  // 用户自己在 AionUi 里把会话设成 bypassPermissions；默认 read 档不能把它
  // 压回 default，否则等于 Bridge 替他改严，反而制造新的逐条审批。
  const fetchImpl = fakeFetch({
    [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: { backend: "claude" } } }),
    ...Object.fromEntries([CSRF_ROUTE]),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true, data: { recovered: false, config_options: modeOptions("bypassPermissions") },
    }),
  });
  const result = await applyConversationPermission({
    store: storeOf(), conversationId: CID, preset: "read", fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.equal(result.mode, "bypassPermissions");
  assert.equal(result.retained, "looser_than_preset");
  assert.equal(fetchImpl.calls.some((call) => call.method === "PUT"), false);
});

test("an explicit read choice really does tighten a fully-open session", async () => {
  // 用户先在弹窗里选了「全部放开」，之后明确改回「只读」。这时如果还按
  // 「read 是下限」保留 bypassPermissions，下拉显示只读、会话却全放开——
  // 这是最危险的错配。exact 让 read 变成「就是这个值」。
  const fetchImpl = fakeFetch({
    [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: { backend: "claude" } } }),
    ...Object.fromEntries([CSRF_ROUTE]),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true, data: { recovered: false, config_options: modeOptions("bypassPermissions") },
    }),
    [`PUT /api/conversations/${CID}/config-options/mode`]: () => jsonResponse(200, {
      success: true, data: { recovered: false, config_options: modeOptions("default") },
    }),
  });
  const result = await applyConversationPermission({
    store: storeOf(), conversationId: CID, preset: "read", exact: true, fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.mode, "default");
  assert.equal(result.previous, "bypassPermissions");
  assert.equal(result.retained, undefined);

  const put = fetchImpl.calls.find((call) => call.method === "PUT");
  assert.deepEqual(JSON.parse(put.body), { value: "default" });
});

test("tightening that AionUi refuses is reported, never assumed", async () => {
  const fetchImpl = fakeFetch({
    [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: { backend: "claude" } } }),
    ...Object.fromEntries([CSRF_ROUTE]),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true, data: { recovered: false, config_options: modeOptions("bypassPermissions") },
    }),
    // AionUi 收下了请求，但当前值仍是 bypassPermissions。
    [`PUT /api/conversations/${CID}/config-options/mode`]: () => jsonResponse(200, {
      success: true, data: { recovered: false, config_options: modeOptions("bypassPermissions") },
    }),
  });
  const result = await applyConversationPermission({
    store: storeOf(), conversationId: CID, preset: "read", exact: true, fetchImpl,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "mode_not_observed");
});

test("pending_next_turn is reported as next_turn, not as already effective", async () => {
  const fetchImpl = fakeFetch({
    [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: { backend: "codex" } } }),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true, data: { recovered: false, config_options: modeOptions("read-only", ["read-only", "auto", "full-access"]) },
    }),
    "GET /api/conversations": () => jsonResponse(200, {}, [`aionui-csrf-token=${CSRF}`]),
    [`PUT /api/conversations/${CID}/config-options/mode`]: () => jsonResponse(200, {
      success: true,
      data: { confirmation: "pending_next_turn", config_options: modeOptions("full-access", ["read-only", "auto", "full-access"]) },
    }),
  });
  const result = await applyConversationPermission({
    store: storeOf(), conversationId: CID, preset: "full", fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.effective, "next_turn");
});

test("a write that the runtime does not observe is a failure, not a success", async () => {
  const fetchImpl = fakeFetch({
    [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: { backend: "claude" } } }),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true, data: { recovered: false, config_options: modeOptions("default") },
    }),
    "GET /api/conversations": () => jsonResponse(200, {}, [`aionui-csrf-token=${CSRF}`]),
    [`PUT /api/conversations/${CID}/config-options/mode`]: () => jsonResponse(200, {
      success: true, data: { recovered: false, config_options: modeOptions("default") },
    }),
  });
  const result = await applyConversationPermission({
    store: storeOf(), conversationId: CID, preset: "full", fetchImpl,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "mode_not_observed");
  assert.equal(result.observed, "default");
});

test("a freshly recovered runtime's current value is reported as optimistic, not as truth", async () => {
  // 实测（2026-11-20）：新建会话不带 session_mode 时，ensure 报
  // bypassPermissions，但真正跑起来的第一轮落盘是 default。所以这个值只能当
  // 「预设回显」，不能当会话真值。
  const fetchImpl = fakeFetch({
    ...Object.fromEntries([CSRF_ROUTE]),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true, data: { recovered: true, config_options: modeOptions("bypassPermissions") },
    }),
  });
  const result = await readConversationPermission({ store: storeOf(), conversationId: CID, fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.current, "bypassPermissions");
  assert.equal(result.optimistic, true);
});

test("a fresh conversation's optimistic bypassPermissions does not skip the full write", async () => {
  // 这就是 F07 现场那个 bug：ensure 说「已经是 bypassPermissions」，代码提前
  // 返回 already_set，会话却按 default 跑，写文件的每一步都在要审批。
  const fetchImpl = fakeFetch({
    [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: { backend: "claude" } } }),
    ...Object.fromEntries([CSRF_ROUTE]),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true, data: { recovered: true, config_options: modeOptions("bypassPermissions") },
    }),
    [`PUT /api/conversations/${CID}/config-options/mode`]: () => jsonResponse(200, {
      success: true, data: { config_options: modeOptions("bypassPermissions") },
    }),
  });
  const result = await applyConversationPermission({
    store: storeOf(), conversationId: CID, preset: "full", fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, "bypassPermissions");
  assert.equal(result.verified_write, true);
  // 写入前的值是预设回显，不能当成「原来是 default」记进执行记录。
  assert.equal(result.previous, undefined);
  // 这次写入是为了确认，不是发现模式被改过；记录里必须能分清。
  assert.equal(result.write_reason, "unverified_read");
  const put = fetchImpl.calls.find((call) => call.method === "PUT");
  assert.deepEqual(JSON.parse(put.body), { value: "bypassPermissions" });
});

test("an optimistic value is not taken as proof that the user widened the session", async () => {
  // 乐观值恒等于 bypassPermissions；如果拿它判「用户已经更宽」，每个新建会话
  // 都会命中 kept_wider，read 档位永远不会真正写下去。
  const fetchImpl = fakeFetch({
    [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: { backend: "claude" } } }),
    ...Object.fromEntries([CSRF_ROUTE]),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true, data: { recovered: true, config_options: modeOptions("bypassPermissions") },
    }),
    [`PUT /api/conversations/${CID}/config-options/mode`]: () => jsonResponse(200, {
      success: true, data: { config_options: modeOptions("default") },
    }),
  });
  const result = await applyConversationPermission({
    store: storeOf(), conversationId: CID, preset: "read", fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.retained, undefined);
  assert.equal(result.mode, "default");
  assert.equal(fetchImpl.calls.some((call) => call.method === "PUT"), true);
});

test("missing CSRF aborts before any mode write", async () => {
  const fetchImpl = fakeFetch({
    [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: { backend: "claude" } } }),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true, data: { recovered: false, config_options: modeOptions("default") },
    }),
    "GET /api/conversations": () => jsonResponse(200, {}, []),
  });
  const result = await applyConversationPermission({
    store: storeOf(), conversationId: CID, preset: "full", fetchImpl,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "csrf_unavailable");
  assert.equal(fetchImpl.calls.some((call) => call.method === "PUT"), false);
});

test("an unknown backend or rejected write surfaces the reason instead of pretending", async () => {
  const unknownBackend = fakeFetch({
    [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: {} } }),
  });
  assert.deepEqual(
    await applyConversationPermission({ store: storeOf(), conversationId: CID, preset: "read", fetchImpl: unknownBackend }),
    { ok: false, reason: "backend_unknown" },
  );

  const rejected = fakeFetch({
    [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: { backend: "claude" } } }),
    [`POST /api/conversations/${CID}/runtime/ensure`]: () => jsonResponse(200, {
      success: true, data: { recovered: false, config_options: modeOptions("default") },
    }),
    "GET /api/conversations": () => jsonResponse(200, {}, [`aionui-csrf-token=${CSRF}`]),
    [`PUT /api/conversations/${CID}/config-options/mode`]: () => jsonResponse(403, { error: "forbidden" }),
  });
  const result = await applyConversationPermission({
    store: storeOf(), conversationId: CID, preset: "full", fetchImpl: rejected,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "mode_write_rejected");
  assert.equal(result.backend, "claude");
});

test("readConversationBackend only accepts the two supported backends", async () => {
  assert.equal(await readConversationBackend({
    store: storeOf(), conversationId: CID,
    fetchImpl: fakeFetch({ [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: { backend: "claude" } } }) }),
  }), "claude");
  assert.equal(await readConversationBackend({
    store: storeOf(), conversationId: CID,
    fetchImpl: fakeFetch({ [`GET /api/conversations/${CID}`]: () => jsonResponse(200, { data: { extra: { backend: "aionrs" } } }) }),
  }), null);
  assert.equal(await readConversationBackend({
    store: storeOf(), conversationId: CID,
    fetchImpl: fakeFetch({ [`GET /api/conversations/${CID}`]: () => jsonResponse(404, {}) }),
  }), null);
});
