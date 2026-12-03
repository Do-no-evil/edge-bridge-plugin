const SUPPORTED_AGENTS = new Set(["aionrs", "claude", "codex"]);

function isPayload(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function blocked(status, reason, extra = {}) {
  return { status, blocked: true, reason, ...extra };
}

function hasVerifiedPayloadFactory(factory) {
  return factory?.verified === true
    && typeof factory.version === "string"
    && factory.version.trim().length > 0
    && typeof factory.buildConversationPayload === "function"
    && typeof factory.buildMessagePayload === "function";
}

function validConversationId(id) {
  return typeof id === "string"
    && id.length > 0
    && id !== "."
    && id !== ".."
    && !/[\\/\u0000-\u001f\u007f]/.test(id);
}

function isAuthRequired(error) {
  return error?.code === "AUTH_REQUIRED" || error?.status === 401;
}

/**
 * Route exactly one task into an already visible, authenticated AionUi session.
 * The caller supplies version-verified payload builders and the ID extractor;
 * this module deliberately does not infer AionUi's request or response schema.
 */
export async function submitSingleTask({
  agent,
  prompt,
  workspace,
  guiVisible,
  authorizationState,
  webClient,
  conversationPayloadFactory,
  extractConversationId,
} = {}) {
  if (authorizationState === "AUTH_REQUIRED") {
    return blocked("auth_required", "AUTH_REQUIRED");
  }
  if (guiVisible !== true) {
    return blocked("blocked", "gui_unavailable");
  }
  if (authorizationState !== "authorized") {
    return blocked("auth_required", "authorization_unverified");
  }
  if (!hasVerifiedPayloadFactory(conversationPayloadFactory)
    || typeof extractConversationId !== "function") {
    return blocked("blocked", "protocol_unverified");
  }
  if (!SUPPORTED_AGENTS.has(agent)) {
    return blocked("blocked", "unsupported_agent");
  }
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    return blocked("blocked", "task_required");
  }
  if (typeof webClient?.createConversation !== "function"
    || typeof webClient?.sendMessage !== "function") {
    return blocked("blocked", "web_client_unavailable");
  }

  const context = Object.freeze({ agent, prompt, workspace });
  let conversationPayload;
  let messagePayload;
  try {
    conversationPayload = await conversationPayloadFactory.buildConversationPayload(context);
    messagePayload = await conversationPayloadFactory.buildMessagePayload(context);
  } catch {
    return blocked("blocked", "protocol_unverified");
  }
  if (!isPayload(conversationPayload) || !isPayload(messagePayload)) {
    return blocked("blocked", "protocol_unverified");
  }

  let created;
  try {
    created = await webClient.createConversation(conversationPayload);
  } catch (error) {
    if (isAuthRequired(error)) return blocked("auth_required", "AUTH_REQUIRED");
    return blocked("blocked", "conversation_create_failed");
  }

  let conversationId;
  try {
    conversationId = extractConversationId(created);
  } catch {
    return blocked("blocked", "protocol_unverified", { conversationCreated: true });
  }
  if (!validConversationId(conversationId)) {
    return blocked("blocked", "protocol_unverified", { conversationCreated: true });
  }

  try {
    await webClient.sendMessage(conversationId, messagePayload);
  } catch (error) {
    if (isAuthRequired(error)) return blocked("auth_required", "AUTH_REQUIRED", { conversationId });
    return blocked("blocked", "message_send_failed", { conversationId });
  }

  return {
    status: "submitted",
    blocked: false,
    conversationId,
    agent,
    requiredHumanReview: true,
    protocolVersion: conversationPayloadFactory.version,
  };
}
