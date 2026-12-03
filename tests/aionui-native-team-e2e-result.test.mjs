import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET as target,
} from '../src/aionui-native-team-e2e-observation.mjs';
import { verifyAionUiNativeTeamE2EResult } from '../src/aionui-native-team-e2e-result.mjs';

function sendContext(overrides = {}) {
  return {
    team_id: target.team_id,
    message_id: target.message_id,
    run_id: target.run_id,
    leader_slot_id: target.leader_slot_id,
    leader_role: 'leader',
    ...overrides,
  };
}

function sentActivity(overrides = {}) {
  return {
    kind: 'message',
    id: target.message_id,
    message: { id: target.message_id, team_id: target.team_id },
    ...overrides,
  };
}

function runRecord(overrides = {}) {
  return {
    success: true,
    data: {
      team_id: target.team_id,
      run_id: target.run_id,
      source_message_id: target.message_id,
      status: 'completed',
      reply: {
        message_id: 'leader_reply_1',
        team_id: target.team_id,
        conversation_id: target.leader_conversation_id,
        slot_id: target.leader_slot_id,
        slot_role: 'leader',
        message_role: 'assistant',
      },
      ...overrides,
    },
  };
}

function reply(overrides = {}) {
  return {
    id: 'leader_reply_1',
    conversation_id: target.leader_conversation_id,
    role: 'assistant',
    content: target.expected_reply,
    ...overrides,
  };
}

function evidence(overrides = {}) {
  return {
    send_context: sendContext(),
    activity_items: [sentActivity()],
    activity_complete: true,
    run_record_response: runRecord(),
    leader_messages: [reply()],
    leader_messages_complete: true,
    ...overrides,
  };
}

test('matches only a completed native run linking the fixed source to the exact Leader reply ID', () => {
  const result = verifyAionUiNativeTeamE2EResult(evidence());
  assert.equal(result.status, 'matched_exact_reply');
  assert.equal(result.exact_reply_observed, true);
  assert.equal(result.causal_association_sufficient, true);
  assert.equal(result.source_message_id, target.message_id);
  assert.equal(result.reply_message_id, 'leader_reply_1');
  assert.equal(result.run_status, 'completed');
  assert.equal(result.team_id, target.team_id);
  assert.equal(result.leader_slot_id, target.leader_slot_id);
  assert.equal(Object.hasOwn(result, 'content'), false);
  assert.equal(JSON.stringify(result).includes(target.expected_reply), false);
});

test('rejects each wrong source, run, Team, Leader, reply identity, or role', () => {
  const wrongTeam = runRecord({ team_id: 'other_team' });
  const wrongRun = runRecord({ run_id: 'other_run' });
  const wrongSource = runRecord({ source_message_id: 'other_source' });
  const wrongLeader = runRecord({
    reply: { ...runRecord().data.reply, slot_id: 'other_slot' },
  });
  const wrongLeaderRole = runRecord({
    reply: { ...runRecord().data.reply, slot_role: 'teammate' },
  });
  const wrongReplyRole = runRecord({
    reply: { ...runRecord().data.reply, message_role: 'user' },
  });

  for (const run_record_response of [wrongTeam, wrongRun, wrongSource, wrongLeader, wrongLeaderRole, wrongReplyRole]) {
    const result = verifyAionUiNativeTeamE2EResult(evidence({ run_record_response }));
    assert.equal(result.status, 'insufficient_evidence');
    assert.equal(result.reason, 'RUN_CORRELATION_UNAVAILABLE');
    assert.equal(result.causal_association_sufficient, false);
  }
});

test('does not infer completion from a live run or map an unrelated reply ID to it', () => {
  const running = verifyAionUiNativeTeamE2EResult(evidence({
    run_record_response: runRecord({ status: 'running' }),
  }));
  const unobservedReplyId = verifyAionUiNativeTeamE2EResult(evidence({
    leader_messages: [reply({ id: 'different_reply' })],
  }));

  assert.equal(running.status, 'insufficient_evidence');
  assert.equal(running.reason, 'RUN_NOT_COMPLETED');
  assert.equal(running.run_status, 'running');
  assert.equal(unobservedReplyId.status, 'ambiguous');
  assert.equal(unobservedReplyId.causal_association_sufficient, false);
});

test('a different reply is not observed and does not leak its text', () => {
  const privateText = 'synthetic unrelated reply text';
  const result = verifyAionUiNativeTeamE2EResult(evidence({
    leader_messages: [reply({ content: privateText })],
  }));
  assert.equal(result.status, 'not_observed');
  assert.equal(result.exact_reply_observed, false);
  assert.equal(JSON.stringify(result).includes(privateText), false);
});

test('rejects wrong source Activity and does not accept ACK or completed task-board state alone', () => {
  const wrongActivity = verifyAionUiNativeTeamE2EResult(evidence({
    activity_items: [sentActivity({ message: { id: target.message_id, team_id: 'other_team' } })],
  }));
  const ackOnly = verifyAionUiNativeTeamE2EResult({
    send_context: sendContext(),
    acknowledgement: { enqueue_status: 'accepted', message_id: target.message_id, run_id: target.run_id },
    task_board: [{ status: 'completed' }],
    activity_items: [], activity_complete: true,
    leader_messages: [], leader_messages_complete: true,
  });
  assert.equal(wrongActivity.status, 'insufficient_evidence');
  assert.equal(ackOnly.status, 'insufficient_evidence');
  assert.equal(ackOnly.exact_reply_observed, null);
});

test('missing run DTO, missing fields, or incomplete pagination stays insufficient', () => {
  const noRunRecord = verifyAionUiNativeTeamE2EResult(evidence({ run_record_response: undefined }));
  const missingReplyId = runRecord();
  delete missingReplyId.data.reply.message_id;
  const malformedRun = verifyAionUiNativeTeamE2EResult(evidence({ run_record_response: missingReplyId }));
  const incomplete = verifyAionUiNativeTeamE2EResult(evidence({ leader_messages_complete: false }));
  const wrongRunContext = verifyAionUiNativeTeamE2EResult(evidence({
    send_context: sendContext({ run_id: 'other_run' }),
  }));
  assert.equal(noRunRecord.status, 'insufficient_evidence');
  assert.equal(noRunRecord.reason, 'RUN_CORRELATION_UNAVAILABLE');
  assert.equal(malformedRun.status, 'insufficient_evidence');
  assert.equal(malformedRun.reason, 'RUN_CORRELATION_UNAVAILABLE');
  assert.equal(incomplete.status, 'insufficient_evidence');
  assert.equal(incomplete.reason, 'PAGINATION_INCOMPLETE');
  assert.equal(wrongRunContext.status, 'insufficient_evidence');
});

test('duplicate reply IDs and exact text outside the authoritative reply ID remain ambiguous', () => {
  const duplicateIds = verifyAionUiNativeTeamE2EResult(evidence({
    leader_messages: [reply(), reply({ content: 'another body' })],
  }));
  const unlinkedExact = verifyAionUiNativeTeamE2EResult(evidence({
    run_record_response: runRecord({ reply: { ...runRecord().data.reply, message_id: 'other_reply' } }),
  }));
  assert.equal(duplicateIds.status, 'insufficient_evidence');
  assert.equal(unlinkedExact.status, 'ambiguous');
  assert.equal(unlinkedExact.reason, 'RUN_CORRELATION_UNAVAILABLE');
});
