import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOOP_STAGES, TERMINAL_STAGES, deriveChainStage, deriveStage } from '../src/agent-loop-stages.mjs';

function record(overrides = {}) {
  return {
    event: { event_id: 'evt_1', task_id: 'task_1', evidence: { source_verified: true }, timestamp: '2026-11-23T00:00:00.000Z' },
    status: 'pending',
    review_status: 'pending',
    dispatch_status: null,
    decision: null,
    ...overrides,
  };
}

test('stage list is stable and every terminal stage is a member', () => {
  for (const stage of TERMINAL_STAGES) assert.ok(LOOP_STAGES.includes(stage));
});

test('derives the running stages from task status alone', () => {
  assert.equal(deriveStage({ task: { status: 'queued' } }), 'CREATED');
  assert.equal(deriveStage({ task: { status: 'running' } }), 'DISPATCHED');
  assert.equal(deriveStage({ task: { status: 'completed' } }), 'AGENT_TURN_COMPLETED');
  assert.equal(deriveStage({ task: { status: 'needs_input' } }), 'WAITING_USER');
  assert.equal(deriveStage({ task: { status: 'failed' } }), 'STOPPED');
  assert.equal(deriveStage({ task: { status: 'timeout' } }), 'RECOVERY_REQUIRED');
});

test('a verified event is RESULT_COLLECTED, an unverified one only has a finished turn', () => {
  assert.equal(deriveStage({ record: record() }), 'RESULT_COLLECTED');
  assert.equal(deriveStage({
    record: record({ event: { event_id: 'e', task_id: 't', evidence: { source_verified: false } } }),
  }), 'AGENT_TURN_COMPLETED');
});

test('review lifecycle maps to distinct stages, not one shared status', () => {
  assert.equal(deriveStage({ record: record({ review_status: 'reviewing' }) }), 'REVIEW_PENDING');
  assert.equal(deriveStage({ record: record({ review_status: 'pending_chatgpt' }) }), 'REVIEW_PENDING');
  assert.equal(deriveStage({
    record: record({ review_status: 'done', status: 'blocked', decision: { decision: 'blocked', reason: 'chatgpt_review_timeout' } }),
  }), 'WAITING_USER');
  assert.equal(deriveStage({
    record: record({ review_status: 'done', status: 'stopped', decision: { decision: 'stop', reason: 'max_rounds_reached:2' } }),
  }), 'WAITING_USER');
  assert.equal(deriveStage({
    record: record({ review_status: 'done', status: 'stopped', decision: { decision: 'stop', reason: 'task_timeout' } }),
  }), 'STOPPED');
});

test('revise only becomes NEXT_DISPATCHED after the dispatch is actually submitted', () => {
  const base = { review_status: 'done', decision: { decision: 'revise', reason: 'x', next_prompt: 'y' } };
  assert.equal(deriveStage({ record: record({ ...base, dispatch_status: 'pending' }) }), 'REVIEW_COMPLETED');
  assert.equal(deriveStage({ record: record({ ...base, dispatch_status: 'dry_run' }) }), 'REVIEW_COMPLETED');
  assert.equal(deriveStage({ record: record({ ...base, dispatch_status: 'submitted' }) }), 'NEXT_DISPATCHED');
  assert.equal(deriveStage({ record: record({ ...base, dispatch_status: 'failed' }) }), 'RECOVERY_REQUIRED');
});

test('a stopped registration wins over anything recorded on the event', () => {
  assert.equal(deriveStage({
    record: record({ decision: { decision: 'approve' } }),
    registration: { state: 'stopped' },
  }), 'STOPPED');
});

test('chain stage follows the newest round and stops at any terminal decision', () => {
  const round1Dispatched = record({
    event: { event_id: 'evt_1', task_id: 'task_1', evidence: {}, timestamp: '2026-11-23T00:00:00.000Z' },
    review_status: 'done',
    decision: { decision: 'revise', reason: 'x', next_prompt: 'y' },
    dispatch_status: 'submitted',
  });
  const round2Waiting = record({
    event: { event_id: 'evt_2', task_id: 'task_2', evidence: {}, timestamp: '2026-11-23T00:10:00.000Z' },
    review_status: 'pending_chatgpt',
  });
  // 第二轮在等审查：链的状态是等审查，不是第一轮的历史「已派发」。
  assert.equal(deriveChainStage([round1Dispatched, round2Waiting]), 'REVIEW_PENDING');
  // 顺序无关：按事件时间排序，不依赖数组次序。
  assert.equal(deriveChainStage([round2Waiting, round1Dispatched]), 'REVIEW_PENDING');
  assert.equal(deriveChainStage([record({ decision: { decision: 'approve' }, review_status: 'done' })]), 'DONE');
  // 终止结论一旦落盘，后面不会再出现新轮次，链就停在那里。
  assert.equal(deriveChainStage([
    record({
      event: { event_id: 'evt_1', task_id: 'task_1', evidence: {}, timestamp: '2026-11-23T00:00:00.000Z' },
      review_status: 'done',
      decision: { decision: 'blocked', reason: 'chatgpt_review_timeout' },
      status: 'blocked',
    }),
  ]), 'WAITING_USER');
});
