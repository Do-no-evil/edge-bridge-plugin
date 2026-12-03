import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { AgentLoop, createMockDispatcher, createMockReviewer } from '../src/agent-loop.mjs';

const CHAT = '6afe5581-0910-83e8-b075-d1daee3a4953';
const CONV = 'ff1b64aa';

class MockTaskManager extends EventEmitter {
  constructor(tasks = []) {
    super();
    this.items = new Map(tasks.map((item) => [item.id, item]));
    this.store = { get: (id) => this.items.get(id) || null };
    this.submitted = [];
  }
  view(task) { return { ...task, task_id: task.id }; }
  put(task, notify = true) {
    this.items.set(task.id, task);
    if (notify) this.emit('task', this.view(task));
    return task;
  }
  // 供 AgentLoop 的 BridgeWorkerDispatcherAdapter 路径使用的同步提交接口。
  submit(options) {
    this.submitted.push(options);
    const id = `task_child_${this.submitted.length}`;
    const task = {
      id, status: 'queued', backend: 'aionui', agent: options.agent, workspace: options.workspace,
      conversation_id: options.conversation_id, project_key: options.project_key,
      chatgpt_conversation_id: options.chatgpt_conversation_id, parent_id: options.parent_id,
      prompt: options.prompt, round: options.round,
    };
    this.items.set(id, task);
    return { task, duplicate: false };
  }
}

function completedTask(id, workspace, overrides = {}) {
  return {
    id,
    parent_id: null,
    backend: 'aionui',
    agent: 'claude',
    status: 'completed',
    prompt: '实现滑动窗口求和并通过测试。',
    summary: '已实现并跑通 10 个用例。',
    workspace,
    project_key: 'demo-research',
    conversation_id: CONV,
    accepted_native_conversation_id: CONV,
    accepted_native_turn_id: `turn_${id}`,
    accepted_native_msg_id: `msg_${id}`,
    chatgpt_conversation_id: CHAT,
    aionui_status: { turn_confirmed: true, awaiting_approval: false, state: 'idle' },
    artifacts: [],
    finished_at: new Date().toISOString(),
    timeout_seconds: 600,
    round: 1,
    ...overrides,
  };
}

async function fixture(t, { tasks = [], settings = {}, autoContinue = true, dispatcher: override = null } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-chatgpt-review-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  const cfg = {
    dataDir: path.join(root, 'data'),
    root,
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [workspace],
    agentLoop: {
      realReviewEnabled: false,
      autoContinueEnabled: false,
      chatgptReviewEnabled: true,
      chatgptReviewAutoContinue: true,
      chatgptReviewTimeoutMinutes: 180,
      maxRounds: 3,
      maxConcurrent: 1,
      maxReviews: 10,
      maxPaidCalls: 0,
      workspaceAllowlist: [workspace],
      allowedProjectKeys: ['demo-research'],
      ...settings,
    },
  };
  const manager = new MockTaskManager(tasks);
  const dispatcher = override || (autoContinue
    ? {
      calls: [],
      async dispatch(input) {
        const next = manager.submit({
          ...input.task, agent: input.task.agent, workspace: input.task.workspace,
          conversation_id: input.task.conversation_id, project_key: input.task.project_key,
          chatgpt_conversation_id: input.task.chatgpt_conversation_id,
          parent_id: input.task.id, prompt: input.prompt, round: input.round,
        });
        this.calls.push({ ...input, task_id: next.task.id });
        return { task_id: next.task.id, duplicate: false };
      },
    }
    : null);
  const loop = new AgentLoop({
    cfg, manager, reviewer: createMockReviewer(['approve']), dispatcher: dispatcher || createMockDispatcher(),
  });
  t.after(() => loop.close());
  return { root, workspace, cfg, manager, loop, dispatcher };
}

function replyBody(payload) {
  return ['已阅读本轮结果。', '', '```bridge-review', JSON.stringify(payload), '```'].join('\n');
}

async function waitUntil(predicate, timeoutMs = 2500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition not met in time');
}

function assertLoopError(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code);
    return true;
  });
}

async function pendingRecord(loop, taskId) {
  return waitUntil(() => loop.get(taskId).events.find((item) => item.review_status === 'pending_chatgpt'));
}

test('ChatGPT review is off by default and never consumes paid reviewer budget', async (t) => {
  const disabled = await fixture(t, { settings: { chatgptReviewEnabled: false } });
  const task = disabled.manager.put(completedTask('task_disabled_0001', disabled.workspace));
  assertLoopError(() => disabled.loop.registerChatGptReview(task.id), 'chatgpt_review_disabled');

  const f = await fixture(t);
  const allowed = f.manager.put(completedTask('task_allowed_0001', f.workspace));
  f.loop.registerChatGptReview(allowed.id);
  const record = await pendingRecord(f.loop, allowed.id);
  assert.equal(record.review_mode, 'chatgpt');
  // 等待 ChatGPT 回复不调用本地 Reviewer，也就不应动用付费调用计数。
  assert.equal(f.loop.state.review_calls_started, 0);
  assert.equal(f.loop.get(allowed.id).stage, 'REVIEW_PENDING');
  assert.equal(f.loop.get(allowed.id).mode, 'chatgpt-review');
});

test('a REVISE reply from ChatGPT dispatches the next round on the same conversation', async (t) => {
  const f = await fixture(t);
  const task = f.manager.put(completedTask('task_round1_0001', f.workspace));
  f.loop.registerChatGptReview(task.id, { maxRounds: 2 });
  const record = await pendingRecord(f.loop, task.id);

  await f.loop.onChatGptReply(record.event, {
    reply_seen: true, reply_complete: true, reply_message_id: 'resp-abc12345',
    reply_excerpt: replyBody({ decision: 'REVISE', reason: '缺少空数组用例', next_task: '补一个 values=[] 的用例并重跑测试' }),
    observed_at: new Date().toISOString(),
  });

  const after = f.loop.get(task.id);
  assert.equal(after.events[0].decision.decision, 'revise');
  assert.equal(after.events[0].decision.review_source, 'chatgpt');
  assert.equal(after.events[0].dispatch_status, 'submitted');
  assert.equal(after.stage, 'NEXT_DISPATCHED');
  assert.equal(f.dispatcher.calls.length, 1);
  const child = f.manager.items.get(f.dispatcher.calls[0].task_id);
  assert.equal(child.parent_id, task.id);
  assert.equal(child.conversation_id, CONV);
  assert.equal(child.chatgpt_conversation_id, CHAT);
  assert.match(child.prompt, /缺少空数组用例/u);
  assert.match(child.prompt, /values=\[\]/u);
});

test('ACCEPT ends the loop and a repeated reply is never consumed twice', async (t) => {
  const f = await fixture(t);
  const task = f.manager.put(completedTask('task_accept_0001', f.workspace));
  f.loop.registerChatGptReview(task.id);
  const record = await pendingRecord(f.loop, task.id);
  const observation = {
    reply_seen: true, reply_complete: true, reply_message_id: 'resp-accept-01',
    reply_excerpt: replyBody({ decision: 'ACCEPT', reason: '测试与实现均符合 SPEC', next_task: '' }),
  };
  await f.loop.onChatGptReply(record.event, observation);
  assert.equal(f.loop.get(task.id).stage, 'DONE');
  assert.equal(f.dispatcher.calls.length, 0);

  // 浏览器每分钟都会重发同一条回复观察；第二次不能再产生任何派发或结论。
  await f.loop.onChatGptReply(record.event, observation);
  assert.equal(f.loop.get(task.id).reviews.length, 1);
  assert.equal(f.dispatcher.calls.length, 0);
});

test('BLOCKED asks for the user and never dispatches', async (t) => {
  const f = await fixture(t);
  const task = f.manager.put(completedTask('task_blocked_0001', f.workspace));
  f.loop.registerChatGptReview(task.id);
  const record = await pendingRecord(f.loop, task.id);
  await f.loop.onChatGptReply(record.event, {
    reply_seen: true, reply_complete: true,
    reply_excerpt: replyBody({ decision: 'BLOCKED', reason: '需要确认是否允许改公共接口', next_task: '' }),
  });
  assert.equal(f.loop.get(task.id).stage, 'WAITING_USER');
  assert.equal(f.dispatcher.calls.length, 0);
});

test('a reply without the review artifact stays pending instead of guessing', async (t) => {
  const f = await fixture(t);
  const task = f.manager.put(completedTask('task_noartifact_01', f.workspace));
  f.loop.registerChatGptReview(task.id);
  const record = await pendingRecord(f.loop, task.id);
  await f.loop.onChatGptReply(record.event, {
    reply_seen: true, reply_complete: true, reply_excerpt: '看起来不错，等我有空再看细节。',
  });
  const after = f.loop.get(task.id);
  assert.equal(after.stage, 'REVIEW_PENDING');
  assert.equal(after.events[0].last_review_reject_code, 'review_artifact_missing');
  assert.equal(after.events[0].last_reply.has_artifact, false);
  assert.equal(f.dispatcher.calls.length, 0);
});

test('an out-of-scope next_task is rejected locally and handed to the user', async (t) => {
  const f = await fixture(t);
  const task = f.manager.put(completedTask('task_unsafe_0001', f.workspace));
  f.loop.registerChatGptReview(task.id);
  const record = await pendingRecord(f.loop, task.id);
  await f.loop.onChatGptReply(record.event, {
    reply_seen: true, reply_complete: true,
    reply_excerpt: replyBody({ decision: 'REVISE', reason: '再部署一次', next_task: '运行 sudo deploy 并提交 git push' }),
  });
  const after = f.loop.get(task.id);
  assert.equal(after.stage, 'WAITING_USER');
  assert.equal(after.events[0].decision.reason, 'chatgpt_review_next_task_policy_rejected');
  assert.equal(f.dispatcher.calls.length, 0);
});

test('max rounds stops the loop on the next REVISE', async (t) => {
  const f = await fixture(t);
  const task = f.manager.put(completedTask('task_maxround_01', f.workspace));
  f.loop.registerChatGptReview(task.id, { maxRounds: 1 });
  let record = await pendingRecord(f.loop, task.id);
  await f.loop.onChatGptReply(record.event, {
    reply_seen: true, reply_complete: true,
    reply_excerpt: replyBody({ decision: 'REVISE', reason: '第一处', next_task: '补测试' }),
  });
  assert.equal(f.dispatcher.calls.length, 1);
  assert.equal(f.loop.get(task.id).registration.continuation_round, 1);

  // 第二轮任务完成后再次被 REVISE，轮数已到上限：停止并要求用户。
  const childId = f.dispatcher.calls[0].task_id;
  const child = f.manager.put(completedTask(childId, f.workspace, { parent_id: task.id, round: 2 }));
  const childRecord = await waitUntil(() => f.loop.get(task.id).events
    .find((item) => item.event.task_id === childId && item.review_status === 'pending_chatgpt'));
  await f.loop.onChatGptReply(childRecord.event, {
    reply_seen: true, reply_complete: true,
    reply_excerpt: replyBody({ decision: 'REVISE', reason: '还需再改', next_task: '继续改' }),
  });
  const after = f.loop.get(task.id);
  assert.equal(f.dispatcher.calls.length, 1);
  assert.equal(after.stage, 'WAITING_USER');
  assert.match(String(after.reviews.at(-1).reason), /^max_rounds_reached/u);
});

test('restart keeps waiting for ChatGPT without re-dispatching anything', async (t) => {
  const f = await fixture(t);
  const task = f.manager.put(completedTask('task_restart_001', f.workspace));
  f.loop.registerChatGptReview(task.id);
  await pendingRecord(f.loop, task.id);
  f.loop.close();

  const restarted = new AgentLoop({
    cfg: f.cfg, manager: f.manager, reviewer: createMockReviewer(['approve']), dispatcher: f.dispatcher,
  });
  t.after(() => restarted.close());
  await new Promise((resolve) => setTimeout(resolve, 30));
  const state = restarted.get(task.id);
  assert.equal(state.stage, 'REVIEW_PENDING');
  assert.equal(f.dispatcher.calls.length, 0);
  // 重启后仍能消费这一轮的回复。
  const record = state.events.find((item) => item.review_status === 'pending_chatgpt');
  await restarted.onChatGptReply(record.event, {
    reply_seen: true, reply_complete: true,
    reply_excerpt: replyBody({ decision: 'ACCEPT', reason: '重启后仍可接受', next_task: '' }),
  });
  assert.equal(restarted.get(task.id).stage, 'DONE');
});

test('an expired review window blocks the loop instead of guessing', async (t) => {
  const f = await fixture(t, { settings: { chatgptReviewTimeoutMinutes: 1 } });
  const task = f.manager.put(completedTask('task_expired_001', f.workspace));
  f.loop.registerChatGptReview(task.id);
  const pending = await pendingRecord(f.loop, task.id);
  // 把落盘的截止时间挪到过去，模拟重启时已经等过头。
  f.loop.state.events[pending.event.event_id].review_deadline_at = new Date(Date.now() - 60_000).toISOString();
  f.loop._persist();
  f.loop.close();
  const restarted = new AgentLoop({
    cfg: f.cfg, manager: f.manager, reviewer: createMockReviewer(['approve']), dispatcher: f.dispatcher,
  });
  t.after(() => restarted.close());
  const state = restarted.get(task.id);
  assert.equal(state.stage, 'WAITING_USER');
  assert.equal(state.events[0].decision.reason, 'chatgpt_review_timeout');
  assert.equal(f.dispatcher.calls.length, 0);
});

test('an expired review window is closed while the process keeps running', async (t) => {
  const f = await fixture(t, { settings: { chatgptReviewTimeoutMinutes: 1 } });
  const task = f.manager.put(completedTask('task_live_expiry1', f.workspace));
  f.loop.registerChatGptReview(task.id);
  const pending = await pendingRecord(f.loop, task.id);
  f.loop.state.events[pending.event.event_id].review_deadline_at = new Date(Date.now() - 1000).toISOString();
  f.loop._persist();
  // 不只是重启时才检查：进程活着也必须把等过头的记录交给用户。
  f.loop.sweepReviewDeadlines();
  const state = f.loop.get(task.id);
  assert.equal(state.stage, 'WAITING_USER');
  assert.equal(state.events[0].decision.reason, 'chatgpt_review_timeout');
  assert.equal(f.dispatcher.calls.length, 0);
});

test('manual stop also stops a loop waiting for ChatGPT', async (t) => {
  const f = await fixture(t);
  const task = f.manager.put(completedTask('task_stopme_0001', f.workspace));
  f.loop.registerChatGptReview(task.id);
  const record = await pendingRecord(f.loop, task.id);
  f.loop.stopAutonomous(task.id);
  assert.equal(f.loop.get(task.id).stage, 'STOPPED');
  await f.loop.onChatGptReply(record.event, {
    reply_seen: true, reply_complete: true,
    reply_excerpt: replyBody({ decision: 'REVISE', reason: '再来一轮', next_task: '继续' }),
  });
  assert.equal(f.dispatcher.calls.length, 0);
});

test('registration refuses tasks that cannot route a decision back', async (t) => {
  const f = await fixture(t);
  const noChat = f.manager.put(completedTask('task_nochat_0001', f.workspace, { chatgpt_conversation_id: null }));
  assertLoopError(() => f.loop.registerChatGptReview(noChat.id), 'chatgpt_conversation_missing');

  const otherProject = f.manager.put(completedTask('task_otherproj_01', f.workspace, { project_key: 'other-project' }));
  assertLoopError(() => f.loop.registerChatGptReview(otherProject.id), 'project_key_not_allowlisted');

  const reviewerRole = f.manager.put(completedTask('task_reviewer_001', f.workspace, { agent_loop_role: 'reviewer' }));
  assertLoopError(() => f.loop.registerChatGptReview(reviewerRole.id), 'reviewer_task_not_listenable');
});

// ---- 下一轮要求的范围检查：不误杀常见重构，拒绝原因能读 --------------------
// 现场风险（2026-11-23）：旧实现用 `删除` 裸词匹配，ChatGPT 写出「删掉旧的
// 嵌套循环实现，改成滑动窗口」这种最常见的重构表述，第 2 轮就被拦下，而且
// 对外只有一句「未通过本地执行范围检查」。真实验收里这会被误当成系统故障。

function reviseObservation(nextTask) {
  return {
    reply_seen: true, reply_complete: true, reply_message_id: 'resp-policy-01',
    reply_excerpt: replyBody({ decision: 'REVISE', reason: '需要改一版', next_task: nextTask }),
  };
}

for (const nextTask of [
  '删除旧的嵌套循环实现，改成滑动窗口。',
  '删掉临时文件 src/tmp.js，并清理未使用变量。',
  '补充边界测试：values 不是数组时抛 TypeError，k=0 与 k>length 时抛 RangeError，并确认原数组未被修改。',
  '修改 acceptance-20261123/sliding-window.mjs，改用双指针实现，并重跑 npm test。',
]) {
  test(`an ordinary refactor instruction is dispatched: ${nextTask.slice(0, 24)}`, async (t) => {
    const f = await fixture(t);
    const task = f.manager.put(completedTask('task_policy_ok01', f.workspace));
    f.loop.registerChatGptReview(task.id, { maxRounds: 2 });
    const record = await pendingRecord(f.loop, task.id);
    await f.loop.onChatGptReply(record.event, reviseObservation(nextTask));
    const after = f.loop.get(task.id);
    assert.equal(after.events[0].decision?.decision, 'revise', '正常重构要求不能被误杀');
    assert.equal(after.stage, 'NEXT_DISPATCHED');
    assert.equal(f.dispatcher.calls.length, 1);
  });
}

test('a genuinely dangerous instruction is still refused, and the rule is named', async (t) => {
  const f = await fixture(t);
  const task = f.manager.put(completedTask('task_policy_bad1', f.workspace));
  f.loop.registerChatGptReview(task.id, { maxRounds: 2 });
  const record = await pendingRecord(f.loop, task.id);
  await f.loop.onChatGptReply(record.event, reviseObservation('删除用户数据目录并重新初始化数据库'));
  const after = f.loop.get(task.id);
  assert.equal(after.stage, 'WAITING_USER');
  assert.equal(after.events[0].decision.reason, 'chatgpt_review_next_task_policy_rejected');
  // 拒绝原因要能读：指出命中的规则，而不是一句笼统的「未通过检查」。
  assert.match(after.events[0].decision.evidence[0], /规则 high_risk_action/u);
  assert.equal(f.loop.state.events[after.events[0].event.event_id].next_task_policy_rejection.rule, 'high_risk_action');
  assert.equal(f.dispatcher.calls.length, 0);
});

test('a reply that copies the template example stays pending and dispatches nothing', async (t) => {
  // 模型照抄回传末行的示例 JSON（只把 decision 换成真值）时，这条回复证明它读到了
  // 格式要求，不证明它读过这一轮结果。判成「还没给结论」，停在待审查。
  // 现行模板用 __REASON__ / __NEXT_TASK__ 记号；旧版的中文占位（含句号、改字、
  // 加前缀的变形）同样要拦住——那是照抄最自然的形态，也是 REVISE 最容易派错的。
  const f = await fixture(t);
  const task = f.manager.put(completedTask('task_echo_00001', f.workspace));
  f.loop.registerChatGptReview(task.id, { maxRounds: 2 });
  const record = await pendingRecord(f.loop, task.id);
  const copies = [
    { decision: 'REVISE', reason: '__REASON__', next_task: '__NEXT_TASK__' },
    { decision: 'REVISE', reason: '一句话结论。', next_task: 'REVISE 时写清下一轮要求，其余留空。' },
    { decision: 'ACCEPT', reason: '结论：一句话结论', next_task: '' },
  ];
  for (const payload of copies) {
    await f.loop.onChatGptReply(record.event, {
      reply_seen: true, reply_complete: true, reply_message_id: 'resp-echo-01',
      reply_excerpt: '已阅读本轮结果。',
      reply_code_blocks: [{ language: 'json', text: JSON.stringify(payload) }],
    });
    const after = f.loop.get(task.id);
    assert.equal(after.stage, 'REVIEW_PENDING', `照抄示例却离开了待审查：${JSON.stringify(payload)}`);
    assert.equal(after.events[0].decision, null);
    assert.equal(after.events[0].last_review_reject_code, 'review_artifact_placeholder');
    assert.equal(after.events[0].last_reply.has_artifact, true, '工件存在但被拒，诊断应为 true');
  }
  assert.equal(f.dispatcher.calls.length, 0);
});

test('a failed continuation is RECOVERY_REQUIRED and is never retried on its own', async (t) => {
  // 续派失败（AionUi 拒收、预检失败、并发冲突）时，记录必须停在一个「需要人判断
  // 能不能重试」的阶段，而不是悄悄重投。这里用一个永远抛错的派发器验证：只调用
  // 一次、记录落成 failed、阶段是 RECOVERY_REQUIRED、重跑 observeTask 不会再派。
  let calls = 0;
  const failing = {
    async dispatch() { calls += 1; throw new Error('preflight_failed:CSRF_REQUIRED'); },
  };
  const f = await fixture(t, { dispatcher: failing });
  const task = f.manager.put(completedTask('task_dispatch_fail', f.workspace));
  f.loop.registerChatGptReview(task.id, { maxRounds: 2 });
  const record = await pendingRecord(f.loop, task.id);
  await f.loop.onChatGptReply(record.event, {
    reply_seen: true, reply_complete: true,
    reply_excerpt: replyBody({ decision: 'REVISE', reason: '补边界用例', next_task: '补一个 values=[] 的用例' }),
  });
  const after = f.loop.get(task.id);
  assert.equal(calls, 1, '失败后不得自动重投');
  assert.equal(after.stage, 'RECOVERY_REQUIRED');
  assert.equal(after.events[0].dispatch_status, 'failed');
  const stored = f.loop.state.dispatches[after.events[0].idempotency_key];
  assert.equal(stored.status, 'failed');
  assert.match(stored.error, /CSRF_REQUIRED/u);
  // 再次观察同一任务（模拟扩展每轮心跳、Bridge 重启后的恢复扫描）不会再派一次。
  await f.loop.observeTask(task.id);
  assert.equal(calls, 1);
});

test('the two length limits agree: what the parser accepts is never refused for length', async (t) => {
  // decider 的 next_task 上限与派发侧的范围检查都必须是 4000。上线前两边分别是
  // 4000 和 1200：一条 1500 字的要求能正常解析，却在派发前被「过长」拦下，
  // 而且没有任何一处说明这是长度问题。
  const f = await fixture(t);
  const task = f.manager.put(completedTask('task_policy_len1', f.workspace));
  f.loop.registerChatGptReview(task.id, { maxRounds: 2 });
  const record = await pendingRecord(f.loop, task.id);
  const justUnder = '补充测试。'.repeat(800); // 4000 字整
  await f.loop.onChatGptReply(record.event, reviseObservation(justUnder));
  assert.equal(f.loop.get(task.id).stage, 'NEXT_DISPATCHED', '4000 字以内必须能派出去');

  // 超过 4000 字由解析层拒绝，循环停在待审查，不进 WAITING_USER、也不派发。
  const g = await fixture(t);
  const task2 = g.manager.put(completedTask('task_policy_len2', g.workspace));
  g.loop.registerChatGptReview(task2.id, { maxRounds: 2 });
  const record2 = await pendingRecord(g.loop, task2.id);
  await g.loop.onChatGptReply(record2.event, reviseObservation('补充测试。'.repeat(900)));
  const after = g.loop.get(task2.id);
  assert.equal(after.stage, 'REVIEW_PENDING');
  assert.equal(g.loop.state.events[after.events[0].event.event_id].last_review_reject_code, 'review_artifact_schema_invalid');
  assert.equal(g.dispatcher.calls.length, 0);
});
