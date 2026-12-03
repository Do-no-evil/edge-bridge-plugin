import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AIONUI_NATIVE_TEAM_E2E_APPROVAL_TARGET as TARGET,
  validateAionUiNativeTeamE2EApproval,
} from '../src/aionui-native-team-e2e-approval.mjs';

const APPROVAL_TOKEN = `team-e2e_${'a'.repeat(32)}`;

function approvedInput(overrides = {}) {
  return {
    team_id: TARGET.team_id,
    leader_slot_id: TARGET.leader_slot_id,
    content: TARGET.content,
    exact_message_approved: true,
    model_costs_approved: true,
    one_post_only_approved: true,
    approval_token: APPROVAL_TOKEN,
    ...overrides,
  };
}

function blockedCode(result, code) {
  assert.deepEqual(result, {
    ok: false,
    status: 'blocked',
    code,
    approval_validated: false,
    request_sent: false,
    writer_enabled: false,
  });
}

test('validates only the exact fixed Team, Leader, text, and all explicit approvals', () => {
  const usedApprovalTokens = new Set();
  const result = validateAionUiNativeTeamE2EApproval(approvedInput(), { usedApprovalTokens });
  assert.deepEqual(result, {
    ok: true,
    status: 'validated_preparation_only',
    team_id: TARGET.team_id,
    leader_slot_id: TARGET.leader_slot_id,
    content: TARGET.content,
    approval_validated: true,
    request_sent: false,
    writer_enabled: false,
  });
  assert.equal(usedApprovalTokens.size, 0, 'the pure validator must not mutate caller state');
});

test('rejects any Team, Leader, or message mismatch', () => {
  const usedApprovalTokens = new Set();
  for (const [overrides, code] of [
    [{ team_id: 'another-team' }, 'TEAM_MISMATCH'],
    [{ leader_slot_id: 'another-leader' }, 'LEADER_MISMATCH'],
    [{ content: `${TARGET.content} ` }, 'MESSAGE_NOT_EXACT'],
    [{ content: 'reply anything' }, 'MESSAGE_NOT_EXACT'],
  ]) {
    blockedCode(validateAionUiNativeTeamE2EApproval(approvedInput(overrides), { usedApprovalTokens }), code);
  }
});

test('requires exact true for each independent approval and rejects unknown fields', () => {
  const usedApprovalTokens = new Set();
  for (const field of ['exact_message_approved', 'model_costs_approved', 'one_post_only_approved']) {
    for (const value of [undefined, false, 1, 'true']) {
      blockedCode(validateAionUiNativeTeamE2EApproval(approvedInput({ [field]: value }), { usedApprovalTokens }), 'EXPLICIT_APPROVALS_REQUIRED');
    }
  }
  blockedCode(validateAionUiNativeTeamE2EApproval(approvedInput({ extra: true }), { usedApprovalTokens }), 'INVALID_APPROVAL_INPUT');
});

test('requires a patterned, unused caller token set and does not persist or consume tokens', () => {
  const invalidTokenSet = new Set();
  blockedCode(validateAionUiNativeTeamE2EApproval(approvedInput({ approval_token: 'not-a-token' }), {
    usedApprovalTokens: invalidTokenSet,
  }), 'APPROVAL_TOKEN_INVALID');
  blockedCode(validateAionUiNativeTeamE2EApproval(approvedInput()), 'USED_TOKEN_SET_REQUIRED');

  const usedApprovalTokens = new Set([APPROVAL_TOKEN]);
  blockedCode(validateAionUiNativeTeamE2EApproval(approvedInput(), { usedApprovalTokens }), 'APPROVAL_TOKEN_REUSED');
  assert.deepEqual([...usedApprovalTokens], [APPROVAL_TOKEN]);
});

test('malformed inputs fail closed without throwing', () => {
  blockedCode(validateAionUiNativeTeamE2EApproval(null, { usedApprovalTokens: new Set() }), 'INVALID_APPROVAL_INPUT');
  blockedCode(validateAionUiNativeTeamE2EApproval([], { usedApprovalTokens: new Set() }), 'INVALID_APPROVAL_INPUT');
  blockedCode(validateAionUiNativeTeamE2EApproval(approvedInput(), null), 'INVALID_APPROVAL_INPUT');
});
