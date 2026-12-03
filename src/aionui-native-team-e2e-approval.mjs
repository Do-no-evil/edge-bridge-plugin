export const AIONUI_NATIVE_TEAM_E2E_APPROVAL_TARGET = Object.freeze({
  team_id: '01a1df6d-9e88-7cd2-a439-7dadc13e17c9',
  leader_slot_id: '01a1df6d-9e89-7e83-b46a-50a42d185809',
  content: 'Bridge-E2E-Test：请只回复 TEAM-BRIDGE-E2E-OK，不调用工具，不创建子任务。',
});

// This is an opaque per-attempt marker, not a credential or proof of identity.
export const AIONUI_NATIVE_TEAM_E2E_APPROVAL_TOKEN_PATTERN = /^team-e2e_[a-f0-9]{32}$/u;

const INPUT_FIELDS = new Set([
  'team_id',
  'leader_slot_id',
  'content',
  'exact_message_approved',
  'model_costs_approved',
  'one_post_only_approved',
  'approval_token',
]);

function blocked(code) {
  return {
    ok: false,
    status: 'blocked',
    code,
    approval_validated: false,
    request_sent: false,
    writer_enabled: false,
  };
}

/**
 * Purely validate one exact, caller-approved E2E proposal. This function does
 * not read or mutate storage, send requests, or enable any writer. The caller
 * owns and maintains the in-memory usedApprovalTokens set.
 */
export function validateAionUiNativeTeamE2EApproval(input = {}, options = {}) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || !options || typeof options !== 'object' || Array.isArray(options)) {
      return blocked('INVALID_APPROVAL_INPUT');
    }
    if (Object.keys(input).some((key) => !INPUT_FIELDS.has(key))) {
      return blocked('INVALID_APPROVAL_INPUT');
    }

    const target = AIONUI_NATIVE_TEAM_E2E_APPROVAL_TARGET;
    if (input.team_id !== target.team_id) return blocked('TEAM_MISMATCH');
    if (input.leader_slot_id !== target.leader_slot_id) return blocked('LEADER_MISMATCH');
    if (input.content !== target.content) return blocked('MESSAGE_NOT_EXACT');

    if (input.exact_message_approved !== true
      || input.model_costs_approved !== true
      || input.one_post_only_approved !== true) {
      return blocked('EXPLICIT_APPROVALS_REQUIRED');
    }

    if (typeof input.approval_token !== 'string'
      || !AIONUI_NATIVE_TEAM_E2E_APPROVAL_TOKEN_PATTERN.test(input.approval_token)) {
      return blocked('APPROVAL_TOKEN_INVALID');
    }

    const { usedApprovalTokens } = options;
    if (!(usedApprovalTokens instanceof Set)) return blocked('USED_TOKEN_SET_REQUIRED');
    if (usedApprovalTokens.has(input.approval_token)) return blocked('APPROVAL_TOKEN_REUSED');

    return {
      ok: true,
      status: 'validated_preparation_only',
      team_id: target.team_id,
      leader_slot_id: target.leader_slot_id,
      content: target.content,
      approval_validated: true,
      request_sent: false,
      writer_enabled: false,
    };
  } catch {
    return blocked('INVALID_APPROVAL_INPUT');
  }
}
