import { readNativeProgress } from './aionui-native-messages.mjs';
import {
  AIONUI_NATIVE_CLAUDE_PROGRESS_TARGET,
  readAionUiNativeClaudeProgress,
} from './aionui-native-claude-progress.mjs';
import { readAionUiNativeAionrsProgress } from './aionui-native-aionrs-progress.mjs';

export const AIONUI_UNIFIED_AGENT_STATUS_AGENTS = Object.freeze(['codex', 'claude', 'aionrs']);
export const AIONUI_UNIFIED_AGENT_STATUS_CONVERSATIONS = Object.freeze({
  claude: AIONUI_NATIVE_CLAUDE_PROGRESS_TARGET.conversation_id,
  aionrs: 'be95ef2f',
});

const NOT_OBSERVED = 'not_observed';
const CODEX_REPLY_TEXT_LIMIT = 3000;
const OBSERVED_OUTCOMES = {
  claude: new Set(['USER_MESSAGE_NOT_FOUND', 'ASSISTANT_REPLY_PENDING']),
  aionrs: new Set(['USER_MESSAGE_NOT_FOUND', 'TARGET_USER_MESSAGE_NOT_FOUND', 'ASSISTANT_REPLY_PENDING']),
};

function output({
  ok = false,
  agent,
  conversationId,
  runtimeState = NOT_OBSERVED,
  userMessagePresent = NOT_OBSERVED,
  assistantReplyPresent = NOT_OBSERVED,
  assistantReplyComplete = NOT_OBSERVED,
  expectedReplyMatch = NOT_OBSERVED,
  errorCode = null,
}) {
  return {
    ok,
    agent,
    conversation_id: conversationId,
    conversation_runtime_state: typeof runtimeState === 'string' && runtimeState
      ? runtimeState : NOT_OBSERVED,
    user_message_present: userMessagePresent,
    assistant_reply_present: assistantReplyPresent,
    assistant_reply_complete: assistantReplyComplete,
    expected_reply_match: expectedReplyMatch,
    error_code: errorCode,
  };
}

function errorOf(payload) {
  return typeof payload?.error_code === 'string' ? payload.error_code
    : typeof payload?.code === 'string' ? payload.code
      : null;
}

function checkedId(payload, requestedId) {
  return payload?.conversation_id === requestedId;
}

function normalizeCodex(payload, input) {
  const errorCode = errorOf(payload);
  if (payload?.ok !== true) {
    return output({ agent: 'codex', conversationId: input.conversation_id, errorCode: errorCode || 'READ_FAILED' });
  }
  if (!checkedId(payload, input.conversation_id)) {
    return output({ agent: 'codex', conversationId: input.conversation_id, errorCode: 'CONVERSATION_ID_MISMATCH' });
  }
  const status = typeof payload.status === 'string' ? payload.status : null;
  const replyText = typeof payload.last_assistant_text === 'string' ? payload.last_assistant_text : null;
  const assistantPresent = status !== null || (replyText !== null && replyText.length > 0);
  let complete = NOT_OBSERVED;
  if (assistantPresent && status === 'finish') complete = true;
  else if (assistantPresent && ['streaming', 'pending', 'running'].includes(status)) complete = false;

  let expectedReplyMatch = NOT_OBSERVED;
  if (input.expected_reply !== undefined && complete === true && replyText !== null
    && replyText.length < CODEX_REPLY_TEXT_LIMIT) {
    expectedReplyMatch = replyText === input.expected_reply;
  }
  return output({
    ok: true,
    agent: 'codex',
    conversationId: input.conversation_id,
    runtimeState: payload.runtime_state,
    userMessagePresent: NOT_OBSERVED,
    assistantReplyPresent: assistantPresent ? true : NOT_OBSERVED,
    assistantReplyComplete: complete,
    expectedReplyMatch,
  });
}

function normalizePairedAgent(agent, payload, input) {
  const errorCode = errorOf(payload);
  if (!checkedId(payload, input.conversation_id)) {
    return output({ agent, conversationId: input.conversation_id, errorCode: 'CONVERSATION_ID_MISMATCH' });
  }
  const observed = payload?.ok === true || OBSERVED_OUTCOMES[agent].has(errorCode);
  if (!observed) {
    return output({ agent, conversationId: input.conversation_id, errorCode: errorCode || 'READ_FAILED' });
  }

  const userPresent = typeof payload.user_message_present === 'boolean'
    ? payload.user_message_present : NOT_OBSERVED;
  const assistantPresent = typeof payload.assistant_reply_present === 'boolean'
    ? payload.assistant_reply_present : NOT_OBSERVED;
  let complete = NOT_OBSERVED;
  if (typeof payload.assistant_reply_complete === 'boolean') {
    complete = payload.assistant_reply_complete;
  } else if (agent === 'claude') {
    if (errorCode === 'ASSISTANT_REPLY_PENDING') complete = false;
    else if (payload.ok === true && assistantPresent === true) complete = true;
    else if (userPresent === true && assistantPresent === false) complete = false;
  }

  let expectedReplyMatch = NOT_OBSERVED;
  if (input.expected_reply !== undefined && complete === true
    && typeof payload.expected_reply_match === 'boolean') {
    expectedReplyMatch = payload.expected_reply_match;
  }
  return output({
    ok: true,
    agent,
    conversationId: input.conversation_id,
    runtimeState: payload.conversation_runtime_state,
    userMessagePresent: userPresent,
    assistantReplyPresent: assistantPresent,
    assistantReplyComplete: complete,
    expectedReplyMatch,
    errorCode,
  });
}

/** Read status through the fixed, engine-specific read-only adapters only. */
export async function readAionUiUnifiedAgentStatus(input = {}, {
  codexReader = ({ conversation_id }) => readNativeProgress({ conversationId: conversation_id }),
  claudeReader = (args) => readAionUiNativeClaudeProgress(args),
  aionrsReader = (args) => readAionUiNativeAionrsProgress(args),
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['agent', 'conversation_id', 'msg_id', 'expected_reply'].includes(key))) {
    return output({ agent: typeof input?.agent === 'string' ? input.agent : NOT_OBSERVED,
      conversationId: typeof input?.conversation_id === 'string' ? input.conversation_id : NOT_OBSERVED,
      errorCode: 'INVALID_INPUT' });
  }
  const { agent, conversation_id: conversationId, msg_id: msgId, expected_reply: expectedReply } = input;
  const base = { agent, conversationId: typeof conversationId === 'string' ? conversationId : NOT_OBSERVED };
  if (!AIONUI_UNIFIED_AGENT_STATUS_AGENTS.includes(agent)) return output({ ...base, errorCode: 'UNSUPPORTED_AGENT' });
  if (typeof conversationId !== 'string' || !conversationId) return output({ ...base, errorCode: 'INVALID_CONVERSATION_ID' });
  if (msgId !== undefined && (typeof msgId !== 'string' || msgId.length < 1 || msgId.length > 256)) {
    return output({ ...base, errorCode: 'INVALID_MSG_ID' });
  }
  if (expectedReply !== undefined && (typeof expectedReply !== 'string' || expectedReply.length > 200000)) {
    return output({ ...base, errorCode: 'INVALID_EXPECTED_REPLY' });
  }
  if (agent === 'claude' && conversationId !== AIONUI_UNIFIED_AGENT_STATUS_CONVERSATIONS.claude) {
    return output({ ...base, errorCode: 'FIXED_CONVERSATION_REQUIRED' });
  }
  if (agent === 'aionrs' && conversationId !== AIONUI_UNIFIED_AGENT_STATUS_CONVERSATIONS.aionrs) {
    return output({ ...base, errorCode: 'FIXED_CONVERSATION_REQUIRED' });
  }
  if (agent !== 'aionrs' && msgId !== undefined) return output({ ...base, errorCode: 'MSG_ID_UNSUPPORTED_FOR_AGENT' });
  if (agent === 'claude' && expectedReply !== undefined) {
    return output({ ...base, errorCode: 'EXPECTED_REPLY_UNSUPPORTED_FOR_AGENT' });
  }

  try {
    if (agent === 'codex') {
      const payload = await codexReader({ conversation_id: conversationId });
      return normalizeCodex(payload, { ...input, conversation_id: conversationId });
    }
    if (agent === 'claude') {
      const payload = await claudeReader({ conversation_id: conversationId });
      return normalizePairedAgent(agent, payload, { ...input, conversation_id: conversationId });
    }
    const payload = await aionrsReader({
      conversation_id: conversationId,
      ...(msgId !== undefined ? { msg_id: msgId } : {}),
      ...(expectedReply !== undefined ? { expected_reply: expectedReply } : {}),
    });
    return normalizePairedAgent(agent, payload, { ...input, conversation_id: conversationId });
  } catch {
    return output({ ...base, errorCode: 'READ_FAILED' });
  }
}
