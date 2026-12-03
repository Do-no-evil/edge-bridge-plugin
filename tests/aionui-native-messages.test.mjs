import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { createPairedSessionStore } from "../scripts/aionui-pair.mjs";
import {
  createNativeConversation,
  findNativeSmokeConversation,
  readNativeProgress,
  readNativeTurnProgress,
  submitNativeMessage,
} from "../src/aionui-native-messages.mjs";

const CSRF_TOKEN = "0123456789abcdef".repeat(4);
const CONVERSATION = {
  id: "native_conv-123",
  name: "ChatGPT Bridge 原生会话连通性测试",
  type: "acp",
  extra: { backend: "codex" },
};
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
  ],
};

async function makeStore(t) {
  const root = await mkdtemp(path.join(process.cwd(), ".aionui-native-messages-test-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const store = createPairedSessionStore({ filePath: path.join(root, "private", "session.json") });
  await store.save(SESSION);
  return store;
}

async function makeWorkspace(t) {
  const workspace = await mkdtemp(path.join(process.cwd(), ".aionui-native-create-test-"));
  t.after(async () => rm(workspace, { recursive: true, force: true }));
  return workspace;
}

function response(status, { body = null, setCookies = [] } = {}) {
  return {
    status,
    headers: { getSetCookie() { return setCookies; } },
    async json() { return body; },
  };
}

function listResponse(items = [CONVERSATION], status = 200) {
  return response(status, {
    body: { success: true, data: { items } },
    setCookies: [`aionui-csrf-token=${CSRF_TOKEN}; Path=/; SameSite=Lax`],
  });
}

function detailResponse(data = CONVERSATION, status = 200) {
  return response(status, { body: { success: true, data } });
}

function assertRequestBasics(init) {
  assert.equal(init.redirect, "manual");
  assert.equal(init.credentials, "omit");
  assert.equal(init.signal.aborted, false);
}

test("finds the unique exact-name native conversation", async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const result = await findNativeSmokeConversation({
    store,
    fetchImpl: async (url, init) => {
      calls.push({ url: new URL(url), init });
      assertRequestBasics(init);
      assert.equal(init.method, "GET");
      assert.equal(calls[0].url.href, "http://127.0.0.1:25808/api/conversations");
      return listResponse();
    },
  });

  assert.deepEqual(result, { ok: true, conversation_id: CONVERSATION.id });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].init.headers, {
    accept: "application/json",
    Cookie: "aionui-webhost-session=host-test-value; aionui-session=session-test-value",
  });
});

test("POST 202 carries the CSRF cookie and header exactly once", async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const result = await submitNativeMessage({
    store,
    content: "Offline test message",
    fetchImpl: async (url, init) => {
      const requestUrl = new URL(url);
      calls.push({ requestUrl, init });
      assertRequestBasics(init);
      if (calls.length === 1) {
        assert.equal(requestUrl.pathname, "/api/conversations");
        assert.equal(init.method, "GET");
        return listResponse();
      }
      assert.equal(requestUrl.pathname, `/api/conversations/${CONVERSATION.id}/messages`);
      assert.equal(init.method, "POST");
      assert.equal(init.headers.Cookie,
        `aionui-webhost-session=host-test-value; aionui-session=session-test-value; aionui-csrf-token=${CSRF_TOKEN}`);
      assert.equal(init.headers["x-csrf-token"], CSRF_TOKEN);
      assert.deepEqual(JSON.parse(init.body), { content: "Offline test message" });
      return response(202, {
        body: {
          success: true,
          data: { msg_id: "msg_1", turn_id: "turn_1", runtime: { state: "running" } },
        },
      });
    },
  });

  assert.deepEqual(result, {
    ok: true,
    conversation_id: CONVERSATION.id,
    msg_id: "msg_1",
    turn_id: "turn_1",
    accepted_http_status: 202,
    request_sent: true,
    runtime_state: "running",
  });
  assert.equal(calls.length, 2);
  assert.equal(calls.filter(({ init }) => init.method === "POST").length, 1);
});

test("sends full message content longer than 5000 characters", async (t) => {
  const store = await makeStore(t);
  const content = "x".repeat(5001);
  const calls = [];
  const result = await submitNativeMessage({
    store,
    content,
    fetchImpl: async (url, init) => {
      const requestUrl = new URL(url);
      calls.push({ requestUrl, init });
      assertRequestBasics(init);
      if (calls.length === 1) {
        assert.equal(requestUrl.pathname, "/api/conversations");
        assert.equal(init.method, "GET");
        return listResponse();
      }
      assert.equal(requestUrl.pathname, `/api/conversations/${CONVERSATION.id}/messages`);
      assert.equal(init.method, "POST");
      const sentBody = JSON.parse(init.body);
      assert.equal(sentBody.content.length, content.length);
      assert.equal(sentBody.content, content);
      return response(202, {
        body: {
          success: true,
          data: { msg_id: "msg_long", turn_id: "turn_long", runtime: { state: "running" } },
        },
      });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.msg_id, "msg_long");
  assert.equal(calls.filter(({ init }) => init.method === "POST").length, 1);
});

test("POST network failure is marked sent and is not retried", async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const result = await submitNativeMessage({
    store,
    content: "Synthetic network failure test",
    fetchImpl: async (url, init) => {
      calls.push({ url: new URL(url), init });
      assertRequestBasics(init);
      if (init.method === "GET") return listResponse();
      throw new Error("synthetic POST network failure");
    },
  });

  assert.deepEqual(result, { ok: false, code: "HTTP_UNAVAILABLE", request_sent: true });
  assert.equal(calls.filter(({ init }) => init.method === "POST").length, 1);
});

test("POST 202 malformed JSON and invalid ACK are marked sent without retries", async (t) => {
  await t.test("malformed JSON", async (t) => {
    const store = await makeStore(t);
    const calls = [];
    const result = await submitNativeMessage({
      store,
      content: "Synthetic malformed JSON test",
      fetchImpl: async (url, init) => {
        calls.push({ url: new URL(url), init });
        assertRequestBasics(init);
        if (init.method === "GET") return listResponse();
        return {
          status: 202,
          headers: { getSetCookie() { return []; } },
          async json() { throw new SyntaxError("synthetic malformed JSON"); },
        };
      },
    });

    assert.deepEqual(result, { ok: false, code: "UNSUPPORTED_RESPONSE", request_sent: true });
    assert.equal(calls.filter(({ init }) => init.method === "POST").length, 1);
  });

  await t.test("invalid ACK", async (t) => {
    const store = await makeStore(t);
    const calls = [];
    const result = await submitNativeMessage({
      store,
      content: "Synthetic invalid ACK test",
      fetchImpl: async (url, init) => {
        calls.push({ url: new URL(url), init });
        assertRequestBasics(init);
        if (init.method === "GET") return listResponse();
        return response(202, { body: { success: true, data: { msg_id: "msg_1", turn_id: "" } } });
      },
    });

    assert.deepEqual(result, { ok: false, code: "UNSUPPORTED_RESPONSE", request_sent: true });
    assert.equal(calls.filter(({ init }) => init.method === "POST").length, 1);
  });
});

test("rejects content over 200000 characters without an HTTP POST", async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const result = await submitNativeMessage({
    store,
    content: "x".repeat(200001),
    fetchImpl: async (_url, init) => {
      calls.push(init.method);
      throw new Error("invalid content must not fetch");
    },
  });

  assert.deepEqual(result, { ok: false, code: "INVALID_CONTENT" });
  assert.equal(calls.includes("POST"), false);
  assert.equal(calls.length, 0);
});

test("403 returns CSRF_REQUIRED without a second POST", async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const result = await submitNativeMessage({
    store,
    conversationId: CONVERSATION.id,
    content: "Offline test message",
    fetchImpl: async (url, init) => {
      calls.push({ url: new URL(url), init });
      assertRequestBasics(init);
      if (init.method === "GET" && calls.length === 1) return listResponse();
      if (init.method === "GET") return detailResponse();
      return response(403, { body: { error: "must not be returned" } });
    },
  });

  assert.deepEqual(result, { ok: false, code: "CSRF_REQUIRED", http_status: 403, request_sent: true });
  assert.equal(calls.filter(({ init }) => init.method === "POST").length, 1);
  assert.equal(calls.length, 3);
});

test("read, CSRF, and identity preflight failures never claim a POST was sent", async (t) => {
  await t.test("read failure", async (t) => {
    const store = await makeStore(t);
    const calls = [];
    const result = await submitNativeMessage({
      store,
      content: "Synthetic read failure test",
      fetchImpl: async (url, init) => {
        calls.push({ url: new URL(url), init });
        return response(401, { body: { error: "synthetic" } });
      },
    });

    assert.deepEqual(result, { ok: false, code: "CSRF_REQUIRED", http_status: 401 });
    assert.equal(calls.some(({ init }) => init.method === "POST"), false);
    assert.equal(Object.hasOwn(result, "request_sent"), false);
  });

  await t.test("missing CSRF", async (t) => {
    const store = await makeStore(t);
    const calls = [];
    const result = await submitNativeMessage({
      store,
      content: "Synthetic CSRF failure test",
      fetchImpl: async (url, init) => {
        calls.push({ url: new URL(url), init });
        return response(200, { body: { success: true, data: { items: [CONVERSATION] } } });
      },
    });

    assert.deepEqual(result, { ok: false, code: "CSRF_REQUIRED" });
    assert.equal(calls.some(({ init }) => init.method === "POST"), false);
    assert.equal(Object.hasOwn(result, "request_sent"), false);
  });

  await t.test("identity mismatch", async (t) => {
    const store = await makeStore(t);
    const calls = [];
    const result = await submitNativeMessage({
      store,
      conversationId: CONVERSATION.id,
      content: "Synthetic identity failure test",
      fetchImpl: async (url, init) => {
        calls.push({ url: new URL(url), init });
        if (new URL(url).pathname === "/api/conversations") return listResponse();
        // claude 也是受支持的原生后端，所以这里用非原生后端触发身份不匹配。
        return detailResponse({ ...CONVERSATION, extra: { backend: "aionrs" } });
      },
    });

    assert.deepEqual(result, { ok: false, code: "NOT_NATIVE_ACP" });
    assert.equal(calls.some(({ init }) => init.method === "POST"), false);
    assert.equal(Object.hasOwn(result, "request_sent"), false);
  });

  await t.test("backend mismatch", async (t) => {
    const store = await makeStore(t);
    const calls = [];
    const result = await submitNativeMessage({
      store,
      conversationId: CONVERSATION.id,
      content: "Synthetic backend mismatch test",
      backend: "claude",
      fetchImpl: async (url, init) => {
        calls.push({ url: new URL(url), init });
        if (new URL(url).pathname === "/api/conversations") return listResponse();
        return detailResponse(CONVERSATION);
      },
    });

    // 请求 claude、实际 codex：必须在发送前拒绝，不能把消息投到别的 Agent 会话。
    assert.deepEqual(result, { ok: false, code: "BACKEND_MISMATCH" });
    assert.equal(calls.some(({ init }) => init.method === "POST"), false);
  });
});

test("invalid input and ambiguous lookup refuse to send", async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  const noNetwork = async () => {
    calls += 1;
    throw new Error("must not fetch");
  };
  assert.deepEqual(await submitNativeMessage({
    store,
    conversationId: "bad/id",
    content: "valid content",
    fetchImpl: noNetwork,
  }), { ok: false, code: "INVALID_CONVERSATION_ID" });
  assert.deepEqual(await submitNativeMessage({
    store,
    content: "  ",
    fetchImpl: noNetwork,
  }), { ok: false, code: "INVALID_CONTENT" });

  const ambiguousStore = await makeStore(t);
  const duplicate = { ...CONVERSATION, id: "another_id" };
  const result = await submitNativeMessage({
    store: ambiguousStore,
    content: "Offline test message",
    fetchImpl: async (_url, init) => {
      calls += 1;
      assert.equal(init.method, "GET");
      return listResponse([CONVERSATION, duplicate]);
    },
  });
  assert.deepEqual(result, { ok: false, code: "AMBIGUOUS", count: 2 });
  assert.equal(calls, 1);
});

test("reads only target progress and caps assistant text", async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const longText = "x".repeat(3500);
  const result = await readNativeProgress({
    store,
    conversationId: CONVERSATION.id,
    fetchImpl: async (url, init) => {
      const requestUrl = new URL(url);
      calls.push({ requestUrl, init });
      assertRequestBasics(init);
      assert.equal(init.method, "GET");
      if (requestUrl.pathname === `/api/conversations/${CONVERSATION.id}`) {
        return detailResponse({ ...CONVERSATION, runtime: { state: "running" } });
      }
      assert.equal(requestUrl.pathname, `/api/conversations/${CONVERSATION.id}/messages`);
      assert.equal(requestUrl.search, "?limit=20");
      return response(200, {
        body: {
          success: true,
          data: { items: [
            { id: "user_1", type: "text", position: "right", content: { content: "ignored" }, status: "done" },
            { id: "assistant_1", type: "text", position: "left", content: { content: longText }, status: "streaming" },
          ] },
        },
      });
    },
  });

  assert.deepEqual(result, {
    ok: true,
    conversation_id: CONVERSATION.id,
    runtime_state: "running",
    status: "streaming",
    last_assistant_text: "x".repeat(3000),
  });
  assert.equal(calls.length, 2);
});

test("reads the left-side text message instead of the user message", async (t) => {
  const store = await makeStore(t);
  const result = await readNativeProgress({
    store,
    conversationId: CONVERSATION.id,
    fetchImpl: async (url, init) => {
      const requestUrl = new URL(url);
      assertRequestBasics(init);
      assert.equal(init.method, "GET");
      if (requestUrl.pathname === `/api/conversations/${CONVERSATION.id}`) {
        return detailResponse(CONVERSATION);
      }
      assert.equal(requestUrl.pathname, `/api/conversations/${CONVERSATION.id}/messages`);
      return response(200, {
        body: {
          success: true,
          data: { items: [
            { id: "user_1", type: "text", position: "right", content: { content: "USER_TEXT" } },
            { id: "assistant_1", type: "text", position: "left", content: { content: "BRIDGE_OK" } },
          ] },
        },
      });
    },
  });

  assert.equal(result.last_assistant_text, "BRIDGE_OK");
});

test("confirms the reply after its accepted message ID, independent of backend turn ID", async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const result = await readNativeTurnProgress({
    store,
    conversationId: CONVERSATION.id,
    turnId: "turn_cf7e015a",
    msgId: "ddab4646",
    fetchImpl: async (url, init) => {
      const requestUrl = new URL(url);
      calls.push(requestUrl);
      assertRequestBasics(init);
      assert.equal(init.method, "GET");
      if (requestUrl.pathname === `/api/conversations/${CONVERSATION.id}`) {
        return detailResponse({ ...CONVERSATION, runtime: { state: "idle" } });
      }
      assert.equal(requestUrl.pathname, `/api/conversations/${CONVERSATION.id}/messages`);
      assert.equal(requestUrl.search, "?limit=100");
      return response(200, {
        body: {
          success: true,
          data: { items: [
            { id: "ddab4646", type: "text", position: "right", content: { content: "accepted prompt" } },
            {
              id: "assistant_1",
              type: "text",
              position: "left",
              content: { content: "BRIDGE_NATIVE_E2E_OK" },
              status: "finish",
              backend_turn_id: "codex_actual_id_123",
            },
          ] },
        },
      });
    },
  });

  assert.deepEqual(result, {
    ok: true,
    conversation_id: CONVERSATION.id,
    turn_id: "turn_cf7e015a",
    runtime_state: "idle",
    awaiting_approval: false,
    pending_confirmation_count: 0,
    status: "finish",
    last_assistant_text: "BRIDGE_NATIVE_E2E_OK",
    turn_confirmed: true,
    intervening_user_message: false,
    // 本轮没有工具调用时如实回空数组，不能省略字段。
    turn_tool_calls: [],
    // 锚点之后 1 条；最新一条 id/状态/正文长度。
    activity_marker: "1:assistant_1:finish:20",
  });
  assert.equal(calls.length, 2);
});

/**
 * 长回合实测：第 3 轮产生 100+ 条 tool_call/thinking，`limit=100` 返回的最新一
 * 页起点已经越过本轮的用户锚点。旧实现只看这一页 → 锚点找不到 → turn_confirmed
 * 永远 false → 任务卡在 running、agent 早已给出最终答复却不回传。
 * 修法是按页面自己给的 oldest_cursor 走 before= 往前翻，直到锚点所在页。
 */
test("pages back to the accepted message when a long turn pushed it out of the newest page", async (t) => {
  const store = await makeStore(t);
  const searched = [];
  const newestPage = Array.from({ length: 100 }, (_, index) => ({
    id: `tool_${index}`,
    type: "tool_call",
    position: "right",
    content: { name: `tool ${index}` },
  }));
  newestPage.push({
    id: "assistant_final",
    type: "text",
    position: "left",
    content: { content: "LONG_TURN_DONE" },
    status: "finish",
  });
  const olderPage = [
    { id: "ddab4646", type: "text", position: "right", content: { content: "accepted prompt" }, status: "finish" },
    { id: "thinking_1", type: "thinking", position: "left", content: { content: "plan" }, status: "finish" },
  ];
  const result = await readNativeTurnProgress({
    store,
    conversationId: CONVERSATION.id,
    turnId: "turn_long",
    msgId: "ddab4646",
    fetchImpl: async (url) => {
      const requestUrl = new URL(url);
      if (requestUrl.pathname === `/api/conversations/${CONVERSATION.id}`) {
        return detailResponse({ ...CONVERSATION, runtime: { state: "idle" } });
      }
      assert.equal(requestUrl.pathname, `/api/conversations/${CONVERSATION.id}/messages`);
      searched.push(requestUrl.search);
      if (requestUrl.searchParams.get("before") === "cursor_older") {
        return response(200, {
          body: {
            success: true,
            data: { items: olderPage, oldest_cursor: "cursor_oldest", has_more_before: false },
          },
        });
      }
      assert.equal(requestUrl.search, "?limit=100");
      return response(200, {
        body: {
          success: true,
          data: { items: newestPage, oldest_cursor: "cursor_older", has_more_before: true },
        },
      });
    },
  });

  assert.deepEqual(searched, ["?limit=100", "?limit=100&before=cursor_older"]);
  assert.equal(result.ok, true);
  assert.equal(result.turn_confirmed, true);
  assert.equal(result.status, "finish");
  assert.equal(result.last_assistant_text, "LONG_TURN_DONE");
});

test("does not page back when the accepted message is already in the newest page", async (t) => {
  const store = await makeStore(t);
  const searched = [];
  const result = await readNativeTurnProgress({
    store,
    conversationId: CONVERSATION.id,
    turnId: "turn_short",
    msgId: "ddab4646",
    fetchImpl: async (url) => {
      const requestUrl = new URL(url);
      if (requestUrl.pathname === `/api/conversations/${CONVERSATION.id}`) {
        return detailResponse({ ...CONVERSATION, runtime: { state: "idle" } });
      }
      searched.push(requestUrl.search);
      return response(200, {
        body: {
          success: true,
          data: {
            items: [
              { id: "ddab4646", type: "text", position: "right", content: { content: "p" }, status: "finish" },
              { id: "a1", type: "text", position: "left", content: { content: "OK" }, status: "finish" },
            ],
            oldest_cursor: "cursor_older",
            has_more_before: true,
          },
        },
      });
    },
  });
  assert.deepEqual(searched, ["?limit=100"]);
  assert.equal(result.turn_confirmed, true);
});

test("reports approval state without leaking runtime payload when UI details are not present", async (t) => {
  const store = await makeStore(t);
  const result = await readNativeTurnProgress({
    store,
    conversationId: CONVERSATION.id,
    turnId: "turn_cf7e015a",
    msgId: "ddab4646",
    fetchImpl: async (url) => {
      const requestUrl = new URL(url);
      if (requestUrl.pathname === `/api/conversations/${CONVERSATION.id}`) {
        return detailResponse({
          ...CONVERSATION,
          runtime: {
            state: "waiting_confirmation",
            pending_confirmations: 0,
            pending_action: { secret: "DO_NOT_RETURN_PENDING_ACTION" },
          },
        });
      }
      return response(200, {
        body: { success: true, data: { items: [
          { id: "ddab4646", type: "text", position: "right" },
        ] } },
      });
    },
  });

  assert.equal(result.awaiting_approval, true);
  assert.equal(result.pending_confirmation_count, 0);
  assert.equal(result.pending_confirmation_count_status, "observed");
  assert.equal(result.runtime_state, "waiting_confirmation");
  assert.equal(JSON.stringify(result).includes("DO_NOT_RETURN_PENDING_ACTION"), false);
  assert.equal(Object.hasOwn(result, "pending_action"), false);
  assert.equal(result.approval_details.status, "available");
  assert.deepEqual(result.approval_details.events, []);
});

test("reads and redacts one native pending confirmation event without calling confirmation POST", async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const fetchImpl = async (url, init) => {
    const requestUrl = new URL(url);
    calls.push({ requestUrl, init });
    assertRequestBasics(init);
    assert.equal(init.method, "GET");
    if (requestUrl.pathname === `/api/conversations/${CONVERSATION.id}`) {
      return detailResponse({
        ...CONVERSATION,
        runtime: { state: "waiting_confirmation", pending_confirmations: 1 },
      });
    }
    if (requestUrl.pathname === `/api/conversations/${CONVERSATION.id}/messages`) {
      return response(200, { body: { success: true, data: { items: [
        { id: "ddab4646", type: "text", position: "right" },
      ] } } });
    }
    assert.equal(requestUrl.pathname, `/api/conversations/${CONVERSATION.id}/confirmations`);
    return response(200, { body: [{
      call_id: "call-private-approval-1",
      msg_id: "message-private-1",
      data: {
        title: "Run lark-cli docs +create",
        reason: "Create the requested report",
        scope: "current conversation",
        risk: "high-risk-write",
        options: [
          { value: "proceed_once" },
          { value: "proceed_always_tool" },
        ],
        tool_call: {
          tool_call_id: "call-private-approval-1",
          raw_input: { command: "lark-cli docs +create --content SECRET_DOCUMENT_BODY" },
        },
      },
    }] });
  };

  const first = await readNativeTurnProgress({
    store, conversationId: CONVERSATION.id, turnId: "turn_cf7e015a", msgId: "ddab4646", fetchImpl,
  });
  const second = await readNativeTurnProgress({
    store, conversationId: CONVERSATION.id, turnId: "turn_cf7e015a", msgId: "ddab4646", fetchImpl,
  });
  assert.equal(first.approval_details.status, "available");
  assert.equal(first.approval_details.visible_pending_count, 1);
  assert.equal(first.approval_details.events.length, 1);
  assert.equal(first.approval_details.events[0].action_summary, "Run lark-cli docs +create");
  assert.equal(first.approval_details.events[0].reason, "Create the requested report");
  assert.equal(first.approval_details.events[0].scope, "current conversation");
  assert.equal(first.approval_details.events[0].risk, "high-risk-write");
  assert.deepEqual(first.approval_details.events[0].available_grant_types, ["proceed_once", "proceed_always_tool"]);
  assert.equal(first.approval_details.events[0].grant_type, "unavailable");
  assert.equal(first.approval_details.events[0].approval_event_id, second.approval_details.events[0].approval_event_id);
  assert.equal(JSON.stringify(first).includes("SECRET_DOCUMENT_BODY"), false);
  assert.equal(JSON.stringify(first).includes("call-private-approval-1"), false);
  assert.equal(calls.some(({ requestUrl }) => requestUrl.pathname.endsWith("/confirm")), false);
  assert.equal(calls.every(({ init }) => init.method === "GET"), true);
});

test("marks unavailable approval details and unknown count without inventing an action", async (t) => {
  const store = await makeStore(t);
  const result = await readNativeTurnProgress({
    store,
    conversationId: CONVERSATION.id,
    turnId: "turn_cf7e015a",
    msgId: "ddab4646",
    fetchImpl: async (url) => {
      const requestUrl = new URL(url);
      if (requestUrl.pathname === `/api/conversations/${CONVERSATION.id}`) {
        return detailResponse({ ...CONVERSATION, runtime: { state: "waiting_confirmation" } });
      }
      if (requestUrl.pathname === `/api/conversations/${CONVERSATION.id}/messages`) {
        return response(200, { body: { success: true, data: { items: [
          { id: "ddab4646", type: "text", position: "right" },
        ] } } });
      }
      return response(404, { body: { error: "private route unavailable" } });
    },
  });
  assert.equal(result.awaiting_approval, true);
  assert.equal(result.pending_confirmation_count, 0);
  assert.equal(result.pending_confirmation_count_status, "unavailable");
  assert.equal(result.approval_details.status, "unavailable");
  assert.equal(result.approval_details.source, "unavailable");
  assert.equal(result.approval_details.events.length, 0);
  assert.equal(result.approval_details.events.some((event) => event.action_summary !== "unavailable"), false);
});

test("does not confirm or expose a reply after another user message intervenes", async (t) => {
  const store = await makeStore(t);
  const result = await readNativeTurnProgress({
    store,
    conversationId: CONVERSATION.id,
    turnId: "turn_cf7e015a",
    msgId: "ddab4646",
    fetchImpl: async (url, init) => {
      const requestUrl = new URL(url);
      assertRequestBasics(init);
      assert.equal(init.method, "GET");
      if (requestUrl.pathname === `/api/conversations/${CONVERSATION.id}`) {
        return detailResponse({ ...CONVERSATION, runtime: { state: "idle" } });
      }
      return response(200, {
        body: {
          success: true,
          data: { items: [
            { id: "ddab4646", type: "text", position: "right" },
            {
              id: "assistant_1",
              type: "text",
              position: "left",
              content: { content: "do not expose this older reply" },
              status: "finish",
            },
            { id: "other_user", type: "text", position: "right" },
          ] },
        },
      });
    },
  });

  assert.deepEqual(result, {
    ok: true,
    conversation_id: CONVERSATION.id,
    turn_id: "turn_cf7e015a",
    runtime_state: "idle",
    awaiting_approval: false,
    pending_confirmation_count: 0,
    status: null,
    last_assistant_text: "",
    turn_confirmed: false,
    intervening_user_message: true,
  });
});

test("creates and verifies one native ACP/Codex conversation", async (t) => {
  const store = await makeStore(t);
  const workspace = await makeWorkspace(t);
  const calls = [];
  const result = await createNativeConversation({
    workspace,
    name: "ChatGPT Bridge · unit test",
    store,
    fetchImpl: async (url, init) => {
      const requestUrl = new URL(url);
      calls.push({ requestUrl, init });
      assertRequestBasics(init);
      if (calls.length === 1) {
        assert.equal(requestUrl.pathname, "/api/conversations");
        assert.equal(init.method, "GET");
        return response(200, {
          body: { success: true, data: { items: [] } },
          setCookies: [`aionui-csrf-token=${CSRF_TOKEN}; Path=/; SameSite=Lax`],
        });
      }
      if (calls.length === 2) {
        assert.equal(requestUrl.pathname, "/api/conversations");
        assert.equal(init.method, "POST");
        assert.equal(init.headers.Cookie,
          `aionui-webhost-session=host-test-value; aionui-session=session-test-value; aionui-csrf-token=${CSRF_TOKEN}`);
        assert.equal(init.headers["x-csrf-token"], CSRF_TOKEN);
        assert.deepEqual(JSON.parse(init.body), {
          type: "acp",
          name: "ChatGPT Bridge · unit test",
          extra: { backend: "codex", workspace },
        });
        return response(201, {
          body: {
            success: true,
            data: { id: "created_native-1", type: "acp", extra: { backend: "codex", workspace } },
          },
        });
      }
      assert.equal(requestUrl.pathname, "/api/conversations/created_native-1");
      assert.equal(init.method, "GET");
      return detailResponse({
        id: "created_native-1",
        type: "acp",
        extra: { backend: "codex", workspace },
      });
    },
  });

  assert.deepEqual(result, {
    ok: true,
    conversation_id: "created_native-1",
    workspace,
    agent: "codex",
    // 未指定项目时如实回 null，调用方据此知道会话不在任何项目里。
    project_id: null,
  });
  assert.equal(calls.length, 3);
  assert.equal(calls.filter(({ init }) => init.method === "POST").length, 1);
});

test("a requested session mode is sent at creation and reported back as observed", async (t) => {
  const store = await makeStore(t);
  const workspace = await makeWorkspace(t);
  let posted = null;
  const result = await createNativeConversation({
    workspace,
    name: "ChatGPT Bridge · mode",
    store,
    sessionMode: "full-access",
    fetchImpl: async (url, init) => {
      const requestUrl = new URL(url);
      if (init.method === "GET" && requestUrl.pathname === "/api/conversations") {
        return response(200, {
          body: { success: true, data: { items: [] } },
          setCookies: [`aionui-csrf-token=${CSRF_TOKEN}; Path=/`],
        });
      }
      if (init.method === "POST") {
        posted = JSON.parse(init.body);
        return response(201, { body: { success: true, data: { id: "created_mode" } } });
      }
      return detailResponse({
        id: "created_mode",
        type: "acp",
        extra: { backend: "codex", workspace, session_mode: "read-only" },
      });
    },
  });

  // 建会话时就带上，运行时第一次起来就按它跑。
  assert.equal(posted.extra.session_mode, "full-access");
  // 回读到的才是真的：平台可能用 assistant 的默认权限覆盖请求，不能因为
  // 请求里写了就声称已生效。
  assert.deepEqual(result.session_mode, { requested: "full-access", observed: "read-only" });
});

test("a malformed session mode is rejected before any fetch", async (t) => {
  const store = await makeStore(t);
  const workspace = await makeWorkspace(t);
  let calls = 0;
  const result = await createNativeConversation({
    workspace,
    store,
    sessionMode: "../../etc/passwd",
    fetchImpl: async () => { calls += 1; throw new Error("must not fetch"); },
  });
  assert.deepEqual(result, { ok: false, code: "INVALID_SESSION_MODE" });
  assert.equal(calls, 0);
});

test("missing CSRF cookie prevents conversation creation POST", async (t) => {
  const store = await makeStore(t);
  const workspace = await makeWorkspace(t);
  const calls = [];
  const result = await createNativeConversation({
    workspace,
    store,
    fetchImpl: async (_url, init) => {
      calls.push(init.method);
      return response(200, { body: { success: true, data: { items: [] } } });
    },
  });

  assert.deepEqual(result, { ok: false, code: "CSRF_REQUIRED" });
  assert.deepEqual(calls, ["GET"]);
});

test("failed verification returns the created ID without retrying", async (t) => {
  const store = await makeStore(t);
  const workspace = await makeWorkspace(t);
  const calls = [];
  const result = await createNativeConversation({
    workspace,
    store,
    fetchImpl: async (url, init) => {
      const requestUrl = new URL(url);
      calls.push({ requestUrl, init });
      if (calls.length === 1) {
        return response(200, {
          setCookies: [`aionui-csrf-token=${CSRF_TOKEN}; Path=/`],
        });
      }
      if (init.method === "POST") {
        return response(201, { body: { success: true, data: { id: "created_once" } } });
      }
      return detailResponse({
        id: "created_once",
        type: "acp",
        extra: { backend: "codex", workspace: "/wrong/workspace" },
      });
    },
  });

  assert.deepEqual(result, {
    ok: false,
    code: "VERIFICATION_FAILED",
    conversation_id: "created_once",
  });
  assert.equal(calls.length, 3);
  assert.equal(calls.filter(({ init }) => init.method === "POST").length, 1);
});

test("invalid workspace is rejected before fetch", async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  const result = await createNativeConversation({
    workspace: `${process.cwd()}/../outside`,
    store,
    fetchImpl: async () => {
      calls += 1;
      throw new Error("must not fetch");
    },
  });

  assert.deepEqual(result, { ok: false, code: "INVALID_WORKSPACE" });
  assert.equal(calls, 0);
});

test("POST network failure reports uncertain creation and is not retried", async (t) => {
  const store = await makeStore(t);
  const workspace = await makeWorkspace(t);
  const calls = [];
  const result = await createNativeConversation({
    workspace,
    store,
    fetchImpl: async (_url, init) => {
      calls.push(init.method);
      if (init.method === "GET") {
        return response(200, {
          setCookies: [`aionui-csrf-token=${CSRF_TOKEN}; Path=/`],
        });
      }
      throw new Error("connection lost after sending request");
    },
  });

  assert.deepEqual(result, { ok: false, code: "CREATE_RESULT_UNCERTAIN" });
  assert.deepEqual(calls, ["GET", "POST"]);
});
