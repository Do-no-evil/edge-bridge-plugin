/** Offline verifier for the fixed Team run -> source -> Leader reply contract. */
import { AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET as TARGET } from './aionui-native-team-e2e-observation.mjs';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const RUN_STATUSES = new Set(['pending', 'queued', 'running', 'completed', 'failed', 'cancelled']);

function isRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function outcome(status, details = {}) {
  return {
    status,
    exact_reply_observed: status === 'matched_exact_reply' ? true
      : status === 'not_observed' ? false : null,
    causal_association_sufficient: status === 'matched_exact_reply',
    source_message_id: TARGET.message_id,
    team_id: TARGET.team_id,
    leader_slot_id: TARGET.leader_slot_id,
    conversation_id: TARGET.leader_conversation_id,
    message_id: TARGET.message_id,
    run_id: TARGET.run_id,
    ...(details.reason ? { reason: details.reason } : {}),
    ...((details.run_status || details.status)
      ? { run_status: details.run_status || details.status } : {}),
    ...(details.reply_message_id ? { reply_message_id: details.reply_message_id } : {}),
  };
}

function validSendContext(value) {
  return isRecord(value)
    && value.team_id === TARGET.team_id
    && value.message_id === TARGET.message_id
    && value.run_id === TARGET.run_id
    && value.leader_slot_id === TARGET.leader_slot_id
    && value.leader_role === 'leader';
}

function verifySentActivity(items) {
  if (!Array.isArray(items)) return { valid: false, count: 0 };
  let count = 0;
  for (const item of items) {
    if (!isRecord(item)) return { valid: false, count: 0 };
    if (item.kind === 'task') {
      if (item.id === TARGET.message_id) return { valid: false, count: 0 };
      continue;
    }
    if (item.kind !== 'message') return { valid: false, count: 0 };
    const message = item.message;
    const outerMatches = item.id === TARGET.message_id;
    const innerMatches = isRecord(message) && message.id === TARGET.message_id;
    if (!outerMatches && !innerMatches) continue;
    if (!isRecord(message)
      || !outerMatches
      || !innerMatches
      || message.team_id !== TARGET.team_id) return { valid: false, count: 0 };
    count += 1;
  }
  return { valid: true, count };
}

/** Validate the proposed GET /api/teams/{team_id}/runs/{run_id} DTO. */
function parseRunRecord(response) {
  if (!isRecord(response) || response.success !== true || !isRecord(response.data)) return null;
  const run = response.data;
  const reply = run.reply;
  if (run.team_id !== TARGET.team_id
    || run.run_id !== TARGET.run_id
    || run.source_message_id !== TARGET.message_id
    || !RUN_STATUSES.has(run.status)
    || !isRecord(reply)
    || !validId(reply.message_id)
    || reply.team_id !== TARGET.team_id
    || reply.conversation_id !== TARGET.leader_conversation_id
    || reply.slot_id !== TARGET.leader_slot_id
    || reply.slot_role !== 'leader'
    || reply.message_role !== 'assistant') return null;
  return {
    status: run.status,
    reply_message_id: reply.message_id,
  };
}

function inspectLeaderMessages(messages) {
  if (!Array.isArray(messages)) return { valid: false, exact: [], byId: new Map() };
  const exact = [];
  const byId = new Map();
  for (const message of messages) {
    if (!isRecord(message)
      || !validId(message.id)
      || message.conversation_id !== TARGET.leader_conversation_id
      || typeof message.role !== 'string'
      || typeof message.content !== 'string') {
      return { valid: false, exact: [], byId: new Map() };
    }
    if (byId.has(message.id)) return { valid: false, exact: [], byId: new Map() };
    byId.set(message.id, message);
    if (message.role === 'assistant' && message.content === TARGET.expected_reply) exact.push(message);
  }
  return { valid: true, exact, byId };
}

/**
 * Evaluate offline-normalized evidence. A match requires a complete Activity
 * feed plus a run DTO that names the source message and the exact Leader reply
 * message. Conversation time or backend_turn_id is never a correlation input.
 */
export function verifyAionUiNativeTeamE2EResult(input = {}) {
  if (!isRecord(input) || !validSendContext(input.send_context)) {
    return outcome('insufficient_evidence', { reason: 'RUN_CORRELATION_UNAVAILABLE' });
  }
  if (input.activity_complete !== true || input.leader_messages_complete !== true) {
    return outcome('insufficient_evidence', { reason: 'PAGINATION_INCOMPLETE' });
  }
  if (!Array.isArray(input.activity_items) || !Array.isArray(input.leader_messages)) {
    return outcome('insufficient_evidence', { reason: 'RUN_CORRELATION_UNAVAILABLE' });
  }

  const activity = verifySentActivity(input.activity_items);
  if (!activity.valid || activity.count !== 1) {
    return outcome(activity.valid && activity.count > 1 ? 'ambiguous' : 'insufficient_evidence');
  }

  const run = parseRunRecord(input.run_record_response);
  const replies = inspectLeaderMessages(input.leader_messages);
  if (!run || !replies.valid) {
    return outcome('insufficient_evidence', { reason: 'RUN_CORRELATION_UNAVAILABLE' });
  }
  if (run.status !== 'completed') return outcome('insufficient_evidence', {
    ...run, reason: 'RUN_NOT_COMPLETED',
  });

  const linkedReply = replies.byId.get(run.reply_message_id);
  if (linkedReply?.role === 'assistant' && linkedReply.content === TARGET.expected_reply) {
    return outcome('matched_exact_reply', run);
  }
  if (replies.exact.length > 0) return outcome('ambiguous', {
    ...run, reason: 'RUN_CORRELATION_UNAVAILABLE',
  });
  return outcome('not_observed', run);
}
