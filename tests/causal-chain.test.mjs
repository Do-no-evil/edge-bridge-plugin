import assert from 'node:assert/strict';
import test from 'node:test';
import { CHAIN_LEVELS, describeCausalChain } from '../src/causal-chain.mjs';

// 这些用例守的是一条底线：不能把「Agent 回合结束」说成「业务目标完成」，也不能把
// 「事件已生成」说成「回传已送达」，更不能把「没观察到回复」说成「ChatGPT 没回」。

function completedTask(overrides = {}) {
  return {
    id: 'task_20261120000000_aaaaaa',
    status: 'completed',
    backend: 'aionui',
    project_key: 'demo-research',
    conversation_id: '160edef8',
    accepted_native_conversation_id: '160edef8',
    ...overrides,
  };
}

function byName(chain) {
  return Object.fromEntries(chain.levels.map((item) => [item.level, item]));
}

test('the six levels are always reported in order, even when nothing is known yet', () => {
  const chain = describeCausalChain({});
  assert.deepEqual(chain.levels.map((item) => item.level), [...CHAIN_LEVELS]);
  for (const item of chain.levels) assert.equal(item.state, 'unknown', item.level);
});

test('a finished turn with a verified business result still does not claim ChatGPT replied', () => {
  const chain = describeCausalChain({
    task: completedTask({ business_result: { status: 'completed', code: 'verified' } }),
    events: [{ status: 'sent' }],
  });
  const levels = byName(chain);
  assert.equal(levels.agent_turn.state, 'done');
  assert.equal(levels.business_goal.state, 'done');
  assert.equal(levels.return_sent.state, 'done');
  // 关键：没有回复观察证据，就是 unknown，不是 failed。
  assert.equal(levels.chatgpt_replied.state, 'unknown');
  assert.equal(chain.summary, 'delivered_awaiting_reply');
});

test('a rejected write is partial at the tool level even though the turn completed', () => {
  const chain = describeCausalChain({
    task: completedTask({ business_result: { status: 'attention_required', code: 'write_rejected' } }),
    events: [{ status: 'sent' }],
  });
  const levels = byName(chain);
  assert.equal(levels.agent_turn.state, 'done', 'the turn itself did finish');
  assert.equal(levels.tool_success.state, 'partial');
  assert.equal(levels.business_goal.state, 'failed');
  // 业务目标没达成，就不能报 delivered 以外的成功口径。
  assert.equal(chain.summary, 'delivered');
});

test('an event that is generated but not sent is only partial delivery', () => {
  const levels = byName(describeCausalChain({ task: completedTask(), events: [{ status: 'queued' }] }));
  assert.equal(levels.agent_turn.state, 'done');
  assert.equal(levels.return_sent.state, 'partial');
  assert.equal(levels.next_dispatched.state, 'unknown');
});

test('an uncertain delivery is unknown, never done and never failed', () => {
  const chain = describeCausalChain({ task: completedTask(), events: [{ status: 'uncertain' }] });
  const levels = byName(chain);
  assert.equal(levels.return_sent.state, 'unknown');
  assert.equal(levels.return_sent.evidence, 'delivery_uncertain');
  assert.equal(chain.summary, 'delivery_uncertain');
});

test('a task with no return event at all is reported as not delivered, not as pending', () => {
  const chain = describeCausalChain({ task: completedTask(), events: [] });
  assert.equal(byName(chain).return_sent.state, 'failed');
  assert.equal(chain.summary, 'return_not_delivered');
});

test('a skipped return keeps its reason instead of looking like an unknown state', () => {
  const chain = describeCausalChain({
    task: completedTask(),
    events: [{ status: 'skipped', reason: 'binding_superseded' }],
  });
  assert.equal(byName(chain).return_sent.state, 'failed');
  assert.equal(byName(chain).return_sent.evidence, 'binding_superseded');
});

test('a wrapper timeout is unknown, because the native turn may still be running', () => {
  const chain = describeCausalChain({ task: completedTask({ status: 'timeout' }) });
  const levels = byName(chain);
  assert.equal(levels.agent_turn.state, 'unknown');
  assert.equal(levels.agent_turn.evidence, 'wrapper_timeout');
});

test('the next round is only evidenced by a task that names this one as its parent', () => {
  const withReply = describeCausalChain({
    task: completedTask({ business_result: { status: 'completed' } }),
    events: [{ status: 'sent' }],
    reply: { observed: true, message_id: 'msg_abc' },
    continuations: ['task_20261120001000_bbbbbb'],
  });
  assert.equal(withReply.summary, 'collaboration_round_tripped');
  assert.equal(byName(withReply).next_dispatched.evidence, 'task_20261120001000_bbbbbb');

  const noContinuation = describeCausalChain({
    task: completedTask({ business_result: { status: 'completed' } }),
    events: [{ status: 'sent' }],
    reply: { observed: true },
  });
  assert.equal(noContinuation.summary, 'reply_received');
  // 回传送到了但还没续派：是「在等」，不是「没续派」。
  assert.equal(byName(noContinuation).next_dispatched.state, 'partial');
});

test('a fabricated continuation id is not evidence', () => {
  const chain = describeCausalChain({ task: completedTask(), events: [{ status: 'sent' }], continuations: ['', null, 42] });
  assert.equal(byName(chain).next_dispatched.state, 'partial');
});

test('an unfamiliar business status is unknown rather than optimistically completed', () => {
  const chain = describeCausalChain({ task: completedTask({ business_result: { status: 'weird' } }) });
  assert.equal(byName(chain).business_goal.state, 'unknown');
});

test('a reply that is still streaming is not counted as a finished reply', () => {
  const chain = describeCausalChain({
    task: completedTask({ business_result: { status: 'completed' } }),
    events: [{ status: 'sent' }],
    reply: { observed: true, complete: false },
  });
  const levels = byName(chain);
  assert.equal(levels.chatgpt_replied.state, 'partial');
  assert.equal(levels.chatgpt_replied.evidence, 'still_streaming');
  // 关键：不能落进 delivered_awaiting_reply，把「正在写的回复」说成没有回复。
  assert.equal(chain.summary, 'reply_streaming');
});

test('a finished reply is distinguished from an old observation with no completion flag', () => {
  const complete = describeCausalChain({
    task: completedTask({ business_result: { status: 'completed' } }),
    events: [{ status: 'sent' }],
    reply: { observed: true, complete: true },
  });
  assert.equal(byName(complete).chatgpt_replied.state, 'done');
  assert.equal(byName(complete).chatgpt_replied.completion, 'complete');
  assert.equal(complete.summary, 'reply_received');

  const unknown = describeCausalChain({
    task: completedTask({ business_result: { status: 'completed' } }),
    events: [{ status: 'sent' }],
    reply: { observed: true },
  });
  // 老观察只有「看到了」：状态仍是 done，但明确标出「是否写完不知道」。
  assert.equal(byName(unknown).chatgpt_replied.state, 'done');
  assert.equal(byName(unknown).chatgpt_replied.completion, 'unknown');
});

test('stage_since is reported per stage and never invented', () => {
  const delivered = describeCausalChain({
    task: completedTask({ finished_at: '2026-11-27T00:00:00.000Z' }),
    events: [{ status: 'sent', delivered_at: '2026-11-27T00:05:00.000Z' }],
    timeline: { agent_finished_at: '2026-11-27T00:00:00.000Z', return_delivered_at: '2026-11-27T00:05:00.000Z' },
  });
  assert.equal(delivered.summary, 'delivered');
  assert.equal(delivered.stage_since, '2026-11-27T00:05:00.000Z', '送达阶段从送达时刻算起');

  const replied = describeCausalChain({
    task: completedTask({ finished_at: '2026-11-27T00:00:00.000Z', business_result: { status: 'completed' } }),
    events: [{ status: 'sent', delivered_at: '2026-11-27T00:05:00.000Z' }],
    reply: { observed: true, complete: true },
    timeline: {
      agent_finished_at: '2026-11-27T00:00:00.000Z',
      return_delivered_at: '2026-11-27T00:05:00.000Z',
      reply_observed_at: '2026-11-27T00:09:00.000Z',
    },
  });
  assert.equal(replied.summary, 'reply_received');
  assert.equal(replied.stage_since, '2026-11-27T00:09:00.000Z');

  // 什么都没跑完：没有阶段时间就不编。
  assert.equal(describeCausalChain({}).stage_since, null);
});
