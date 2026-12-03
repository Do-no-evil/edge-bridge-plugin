import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendAionUiNativeAionrsTestMessage } from './aionui-native-aionrs-session.mjs';
import { sendAionUiNativeClaudeTestMessage } from './aionui-native-claude-session.mjs';
import { inspectNativeConversation, submitNativeMessage } from './aionui-native-messages.mjs';

export const AIONUI_UNIFIED_AGENT_SEND_WORKSPACE =
  path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'workspaces', 'demo-research');

export const AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS = Object.freeze({
  claude: '304a6a5a',
  aionrs: 'be95ef2f',
});

const REQUIRED_KEYS = Object.freeze([
  'agent',
  'conversation_id',
  'workspace',
  'content',
  'approved_content',
  'approval_confirmed',
  'model_cost_acknowledged',
]);
const ALLOWED_KEYS = new Set(REQUIRED_KEYS);
const CONTROL_CHARACTERS = /\p{Cc}/u;
const SAFE_ACK_ID = /^[A-Za-z0-9._:-]{1,256}$/u;
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_CONTENT_LENGTH = 200_000;
const SAFE_ERROR_CODES = new Set([
  'INVALID_INPUT',
  'INVALID_AGENT',
  'APPROVAL_REQUIRED',
  'MODEL_COST_ACKNOWLEDGEMENT_REQUIRED',
  'EXACT_APPROVED_CONTENT_REQUIRED',
  'CONTROL_CHARACTERS_REJECTED',
  'FIXED_WORKSPACE_REQUIRED',
  'FIXED_CONVERSATION_REQUIRED',
  'UNSUPPORTED_AGENT',
  'DUPLICATE_REQUEST',
  'SEND_UNAVAILABLE',
  'DELEGATE_BLOCKED',
  'OUTCOME_UNCONFIRMED',
  'ACK_UNCONFIRMED',
  'SERVER_CONTRACT_UNVERIFIED',
  'HTTP_UNAVAILABLE',
  'WORKSPACE_NOT_ALLOWED',
  'PAIRED_SESSION_UNAVAILABLE',
  'CSRF_UNAVAILABLE',
  'CSRF_REQUIRED',
  'AUTH_REQUIRED',
  'PERMISSION_DENIED',
  'CONVERSATION_NOT_OWNED_BY_CURRENT_USER',
  'NOT_NATIVE_ACP',
  'WORKSPACE_CHANGED',
  'CLAUDE_BINDING_NOT_UNIQUE',
  'AIONRS_BINDING_NOT_UNIQUE',
  'SEND_POST_OUTCOME_UNKNOWN',
  'SEND_ACK_UNCONFIRMED',
]);

function safeAgent(agent) {
  return ['codex', 'claude', 'aionrs'].includes(agent) ? agent : null;
}

function safeConversationId(conversationId) {
  return typeof conversationId === 'string' && SAFE_CONVERSATION_ID.test(conversationId)
    ? conversationId : null;
}

function normalized(input, {
  ok = false,
  status = 'blocked',
  sent = false,
  requestSent = false,
  msgId = null,
  turnId = null,
  errorCode = null,
} = {}) {
  return {
    ok,
    agent: safeAgent(input?.agent),
    conversation_id: safeConversationId(input?.conversation_id),
    status,
    sent,
    request_sent: requestSent,
    msg_id: msgId,
    turn_id: turnId,
    error_code: errorCode,
  };
}

function rejected(input, errorCode) {
  return normalized(input, { status: 'blocked', errorCode });
}

function outcomeUnknown(input, errorCode = 'OUTCOME_UNCONFIRMED') {
  return normalized(input, {
    status: 'outcome_unknown',
    requestSent: true,
    errorCode,
  });
}

function safeDelegateError(code) {
  return typeof code === 'string' && SAFE_ERROR_CODES.has(code) ? code : 'DELEGATE_BLOCKED';
}

function validAckId(value) {
  return typeof value === 'string' && SAFE_ACK_ID.test(value);
}

/** Build an isolated facade so tests can inject senders without network access. */
export function createAionUiUnifiedAgentSendFacade({
  sendClaude = sendAionUiNativeClaudeTestMessage,
  sendAionrs = sendAionUiNativeAionrsTestMessage,
  inspectCodex = inspectNativeConversation,
  sendCodex = submitNativeMessage,
} = {}) {
  const reservedDigests = new Set();

  return async function aionuiUnifiedAgentSendTestMessage(input = {}, options = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !ALLOWED_KEYS.has(key))
      || REQUIRED_KEYS.some((key) => !Object.hasOwn(input, key))) {
      return rejected(input, 'INVALID_INPUT');
    }

    if (!['codex', 'claude', 'aionrs'].includes(input.agent)) return rejected(input, 'INVALID_AGENT');
    if (typeof input.conversation_id !== 'string' || input.conversation_id.length === 0
      || typeof input.workspace !== 'string' || typeof input.content !== 'string'
      || typeof input.approved_content !== 'string') {
      return rejected(input, 'INVALID_INPUT');
    }
    if (input.approval_confirmed !== true) return rejected(input, 'APPROVAL_REQUIRED');
    if (input.model_cost_acknowledged !== true) {
      return rejected(input, 'MODEL_COST_ACKNOWLEDGEMENT_REQUIRED');
    }
    if (input.content.length === 0 || input.content.trim().length === 0
      || input.content.length > MAX_CONTENT_LENGTH
      || input.approved_content !== input.content) {
      return rejected(input, 'EXACT_APPROVED_CONTENT_REQUIRED');
    }
    if (CONTROL_CHARACTERS.test(input.content)) return rejected(input, 'CONTROL_CHARACTERS_REJECTED');
    if (input.workspace !== AIONUI_UNIFIED_AGENT_SEND_WORKSPACE) {
      return rejected(input, 'FIXED_WORKSPACE_REQUIRED');
    }

    if (input.agent === 'claude'
      && input.conversation_id !== AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude) {
      return rejected(input, 'FIXED_CONVERSATION_REQUIRED');
    }
    if (input.agent === 'aionrs'
      && input.conversation_id !== AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.aionrs) {
      return rejected(input, 'FIXED_CONVERSATION_REQUIRED');
    }
    const {
      sendClaude: injectedClaude,
      sendAionrs: injectedAionrs,
      inspectCodex: injectedInspectCodex,
      sendCodex: injectedSendCodex,
      ...senderOptions
    } = options || {};

    if (input.agent === 'codex') {
      const inspector = injectedInspectCodex || inspectCodex;
      if (typeof inspector !== 'function') return rejected(input, 'SEND_UNAVAILABLE');
      let identity;
      try {
        identity = await inspector({ conversationId: input.conversation_id });
      } catch {
        return rejected(input, 'SERVER_CONTRACT_UNVERIFIED');
      }
      if (identity?.ok !== true
        || identity.conversation_id !== input.conversation_id
        || identity.agent !== 'codex'
        || identity.type !== 'acp'
        || identity.team !== false
        || identity.test_conversation !== true
        || identity.workspace !== AIONUI_UNIFIED_AGENT_SEND_WORKSPACE) {
        return rejected(input, 'SERVER_CONTRACT_UNVERIFIED');
      }
    }

    const sender = input.agent === 'codex'
      ? (injectedSendCodex || sendCodex)
      : input.agent === 'claude'
        ? (injectedClaude || sendClaude)
        : (injectedAionrs || sendAionrs);
    if (typeof sender !== 'function') return rejected(input, 'SEND_UNAVAILABLE');

    const digest = createHash('sha256')
      .update(JSON.stringify([
        input.agent,
        input.conversation_id,
        input.workspace,
        input.content,
      ]))
      .digest('hex');
    if (reservedDigests.has(digest)) return rejected(input, 'DUPLICATE_REQUEST');
    reservedDigests.add(digest);

    try {
      if (input.agent === 'codex') {
        const payload = await sender({
          conversationId: input.conversation_id,
          content: input.content,
          expectedWorkspace: input.workspace,
        });
        if (payload?.ok === true) {
          if (payload.conversation_id !== input.conversation_id
            || !validAckId(payload.msg_id)
            || !validAckId(payload.turn_id)
            || ![200, 202].includes(payload.accepted_http_status)
            || payload.request_sent !== true) {
            return outcomeUnknown(input, 'ACK_UNCONFIRMED');
          }
          return normalized(input, {
            ok: true,
            status: 'accepted',
            sent: true,
            requestSent: true,
            msgId: payload.msg_id,
            turnId: payload.turn_id,
          });
        }
        // submitNativeMessage omits request_sent only for its pre-POST failures;
        // every failure after it attempts POST explicitly carries request_sent:true.
        if (payload?.ok === false && typeof payload.code === 'string'
          && payload.request_sent !== true) {
          return rejected(input, safeDelegateError(payload.code));
        }
        return outcomeUnknown(input, 'OUTCOME_UNCONFIRMED');
      }

      const payload = await sender({
        conversation_id: input.conversation_id,
        workspace: input.workspace,
        content: input.content,
        approved_content: input.approved_content,
        approval_confirmed: input.approval_confirmed,
        model_cost_acknowledged: input.model_cost_acknowledged,
      }, senderOptions);
      if (payload?.ok === true && payload?.status === 'accepted') {
        if (!validAckId(payload.msg_id) || !validAckId(payload.turn_id)) {
          return outcomeUnknown(input, 'ACK_UNCONFIRMED');
        }
        return normalized(input, {
          ok: true,
          status: 'accepted',
          sent: true,
          requestSent: true,
          msgId: payload.msg_id,
          turnId: payload.turn_id,
        });
      }

      if (payload?.status === 'blocked' && payload?.sent !== true && payload?.request_sent !== true) {
        return rejected(input, safeDelegateError(payload.code));
      }
      if (payload?.status === 'outcome_unconfirmed' || payload?.status === 'outcome_unknown'
        || payload?.request_sent === true) {
        return outcomeUnknown(input);
      }
      // Missing explicit proof that the adapter stopped before POST is an unknown outcome.
      return outcomeUnknown(input);
    } catch {
      return outcomeUnknown(input);
    }
  };
}

const defaultFacade = createAionUiUnifiedAgentSendFacade();

export function sendAionUiUnifiedAgentTestMessage(input = {}, options = {}) {
  return defaultFacade(input, options);
}
