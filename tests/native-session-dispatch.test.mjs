import test from "node:test";
import assert from "node:assert/strict";
import { submitSingleTask } from "../src/native-session-dispatch.mjs";

function fixture(overrides = {}) {
  const calls = [];
  const webClient = {
    createConversation: async (payload) => {
      calls.push(["createConversation", payload]);
      return { opaque: "conversation-result" };
    },
    sendMessage: async (id, payload) => {
      calls.push(["sendMessage", id, payload]);
      return { accepted: true };
    },
  };
  const conversationPayloadFactory = {
    verified: true,
    version: "fixture-aionui-1",
    buildConversationPayload: ({ agent, workspace }) => ({ appAgent: agent, workspace }),
    buildMessagePayload: ({ prompt }) => ({ body: prompt }),
  };
  return {
    calls,
    input: {
      agent: "aionrs",
      prompt: "Review this change",
      workspace: "/workspace",
      guiVisible: true,
      authorizationState: "authorized",
      webClient,
      conversationPayloadFactory,
      extractConversationId: (result) => result?.opaque === "conversation-result" ? "conv-1" : null,
      ...overrides,
    },
  };
}

test("blocks when the native AionUi GUI is not confirmed visible", async () => {
  const { calls, input } = fixture({ guiVisible: false });
  assert.deepEqual(await submitSingleTask(input), {
    status: "blocked",
    blocked: true,
    reason: "gui_unavailable",
  });
  assert.deepEqual(calls, []);
});

test("blocks an authentication barrier without attempting a write", async () => {
  const { calls, input } = fixture({ authorizationState: "AUTH_REQUIRED" });
  assert.deepEqual(await submitSingleTask(input), {
    status: "auth_required",
    blocked: true,
    reason: "AUTH_REQUIRED",
  });
  assert.deepEqual(calls, []);
});

test("blocks unknown authorization state instead of trusting the injected client", async () => {
  const { calls, input } = fixture({ authorizationState: "unknown" });
  assert.equal((await submitSingleTask(input)).status, "auth_required");
  assert.deepEqual(calls, []);
});

test("requires an explicitly version-verified payload factory before writes", async () => {
  const { calls, input } = fixture({ conversationPayloadFactory: undefined });
  assert.deepEqual(await submitSingleTask(input), {
    status: "blocked",
    blocked: true,
    reason: "protocol_unverified",
  });
  assert.deepEqual(calls, []);
});

test("submits once with unchanged business agent and requires human review", async () => {
  const seenAgents = [];
  const { calls, input } = fixture({
    agent: "claude",
    conversationPayloadFactory: {
      verified: true,
      version: "verified-fixture-v7",
      buildConversationPayload: ({ agent, workspace }) => {
        seenAgents.push(agent);
        return { opaqueConversationPayload: { workspace } };
      },
      buildMessagePayload: ({ agent, prompt }) => {
        seenAgents.push(agent);
        return { opaqueMessagePayload: prompt };
      },
    },
  });

  assert.deepEqual(await submitSingleTask(input), {
    status: "submitted",
    blocked: false,
    conversationId: "conv-1",
    agent: "claude",
    requiredHumanReview: true,
    protocolVersion: "verified-fixture-v7",
  });
  assert.deepEqual(seenAgents, ["claude", "claude"]);
  assert.deepEqual(calls, [
    ["createConversation", { opaqueConversationPayload: { workspace: "/workspace" } }],
    ["sendMessage", "conv-1", { opaqueMessagePayload: "Review this change" }],
  ]);
  assert.equal(calls.some(([name]) => name.toLowerCase().includes("team")), false);
});

test("marks unknown conversation ID shape as protocol unverified and does not send", async () => {
  const { calls, input } = fixture({ extractConversationId: () => null });
  assert.deepEqual(await submitSingleTask(input), {
    status: "blocked",
    blocked: true,
    reason: "protocol_unverified",
    conversationCreated: true,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "createConversation");
});

test("maps an authentication failure from the injected client to auth_required", async () => {
  const { calls, input } = fixture({
    webClient: {
      createConversation: async () => {
        calls.push(["createConversation"]);
        throw Object.assign(new Error("private detail"), { code: "AUTH_REQUIRED", status: 401 });
      },
      sendMessage: async (...args) => calls.push(["sendMessage", ...args]),
    },
  });
  assert.deepEqual(await submitSingleTask(input), {
    status: "auth_required",
    blocked: true,
    reason: "AUTH_REQUIRED",
  });
  assert.deepEqual(calls, [["createConversation"]]);
});
