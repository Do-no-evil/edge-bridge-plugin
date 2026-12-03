import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { TaskManager } from '../src/tasks.mjs';
import { callTool } from '../src/mcp.mjs';
import { AgentLoop, createMockDispatcher, createMockReviewer } from '../src/agent-loop.mjs';

const CONVERSATION_ID = 'native_conv_123';
const TURN_ID = 'turn_approval_123';
const MSG_ID = 'msg_approval_123';

function approvalEvent(id, summary = 'Run lark-cli docs +create') {
  return {
    approval_event_id: `approval_${id}`,
    action_summary: summary,
    reason: 'Create the user requested Docx',
    scope: 'current AionUi conversation',
    risk: 'high-risk-write',
    available_grant_types: ['proceed_once', 'proceed_always_tool'],
    grant_type: 'unavailable',
  };
}

function progress(state, overrides = {}) {
  const confirmed = state === 'idle';
  return {
    ok: true,
    conversation_id: CONVERSATION_ID,
    turn_id: TURN_ID,
    runtime_state: state,
    awaiting_approval: state === 'waiting_confirmation',
    pending_confirmation_count: state === 'waiting_confirmation' ? 1 : 0,
    pending_confirmation_count_status: 'observed',
    turn_confirmed: confirmed,
    status: confirmed ? 'finish' : null,
    last_assistant_text: confirmed ? 'Docx 任务已完成。' : '',
    approval_details: state === 'waiting_confirmation'
      ? { status: 'available', source: 'aionui_ui_confirmation_list', reason: 'unavailable', events: [approvalEvent('a'.repeat(24))] }
      : { status: 'available', source: 'aionui_ui_confirmation_list', events: [] },
    ...overrides,
  };
}

async function createFixture(t, readProgress, { approvalTimeoutSeconds = 1 } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-approval-test-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const cfg = {
    root,
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [workspace],
    execution: { backend: 'aionui', timeoutSeconds: 1800, maxTimeoutSeconds: 7200, maxConcurrentPerWorkspace: 1 },
    aionui: { pollIntervalMs: 500, approvalTimeoutSeconds },
    artifacts: { ignoreDirs: ['.bridge'], maxFiles: 20, maxBytesPerFile: 100_000 },
  };
  let sendCalls = 0;
  const manager = new TaskManager(cfg, {
    async inspectNativeConversation({ conversationId }) {
      return { ok: true, conversation_id: conversationId, workspace, agent: 'codex' };
    },
    async submitNativeMessage({ conversationId }) {
      sendCalls += 1;
      return {
        ok: true,
        conversation_id: conversationId,
        turn_id: TURN_ID,
        msg_id: MSG_ID,
        accepted_http_status: 202,
        runtime_state: 'running',
      };
    },
    readNativeTurnProgress: readProgress,
  });
  return { cfg, workspace, manager, get sendCalls() { return sendCalls; } };
}

function submit(manager, workspace, idempotencyKey = 'publish-once') {
  return manager.submit({
    prompt: 'Mock-only task',
    backend: 'aionui',
    conversation_id: CONVERSATION_ID,
    workspace,
    idempotency_key: idempotencyKey,
    timeout_seconds: 60,
  });
}

async function waitUntil(predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition timed out');
}

test('no approval completes normally and the same idempotency key never resubmits', async (t) => {
  let current = progress('running');
  const fixture = await createFixture(t, async () => current);
  const first = submit(fixture.manager, fixture.workspace, 'same-publish-key');
  const duplicate = submit(fixture.manager, fixture.workspace, 'same-publish-key');
  assert.equal(first.duplicate, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(first.task.id, duplicate.task.id);
  assert.equal(fixture.sendCalls, 0);
  await waitUntil(() => fixture.sendCalls === 1);
  current = progress('idle');
  const done = await fixture.manager.waitForTerminal(first.task.id, 3_000);
  assert.equal(done.status, 'completed');
  assert.equal(done.aionui_status.awaiting_approval, false);
  assert.equal(fixture.sendCalls, 1);
});

test('one user approval clears waiting state and resumes the same turn', async (t) => {
  let current = progress('waiting_confirmation');
  const fixture = await createFixture(t, async () => current);
  const { task } = submit(fixture.manager, fixture.workspace, 'approval-resume-key');
  const waiting = await waitUntil(() => {
    const value = fixture.manager.store.get(task.id);
    return value?.aionui_status?.awaiting_approval ? value : null;
  });
  assert.equal(waiting.status, 'running');
  assert.equal(waiting.aionui_status.approval_events[0].action_summary, 'Run lark-cli docs +create');
  assert.equal(waiting.aionui_status.approval_events[0].grant_type, 'unavailable');
  const reply = await callTool('wait_task', { task_id: task.id, timeout_seconds: 1 }, {
    manager: fixture.manager,
    cfg: fixture.cfg,
  });
  assert.equal(reply.structuredContent.user_action_required, true);
  assert.match(reply.structuredContent.next_action, /Run lark-cli docs \+create/u);
  assert.match(reply.structuredContent.next_action, /原因：Create the user requested Docx/u);
  assert.match(reply.structuredContent.next_action, /范围：current AionUi conversation/u);
  assert.match(reply.structuredContent.next_action, /风险：high-risk-write/u);
  assert.match(reply.structuredContent.next_action, /proceed_once/u);
  assert.match(reply.structuredContent.next_action, /待处理数：1/u);
  assert.match(reply.structuredContent.next_action, /Bridge 不会代为批准/u);

  current = progress('idle');
  const completed = await fixture.manager.waitForTerminal(task.id, 3_000);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.aionui_status.approval_resolution, 'cleared');
  assert.equal(completed.conversation_id, CONVERSATION_ID);
  assert.equal(fixture.sendCalls, 1);
});

test('repeated observations deduplicate one approval event and a new event is alerted separately', async (t) => {
  let current = progress('waiting_confirmation', {
    approval_details: { status: 'available', events: [approvalEvent('a'.repeat(24), 'Create Docx')] },
  });
  let reads = 0;
  const fixture = await createFixture(t, async () => {
    reads += 1;
    return current;
  });
  const { task } = submit(fixture.manager, fixture.workspace, 'dedupe-approval-key');
  await waitUntil(() => fixture.manager.store.get(task.id)?.aionui_status?.approval_events?.length === 1);
  await waitUntil(() => reads >= 2);
  let view = fixture.manager.view(fixture.manager.store.get(task.id));
  assert.equal(view.aionui_status.approval_events[0].repeated, true);
  assert.equal(view.aionui_status.approval_events[0].newly_observed, false);
  const repeatedReply = await callTool('get_task', { task_id: task.id }, { manager: fixture.manager, cfg: fixture.cfg });
  assert.match(repeatedReply.structuredContent.next_action, /重复观察/u);

  current = progress('waiting_confirmation', {
    approval_details: { status: 'available', events: [approvalEvent('b'.repeat(24), 'Insert one image')] },
  });
  const newReply = await callTool('get_task', { task_id: task.id }, { manager: fixture.manager, cfg: fixture.cfg });
  assert.match(newReply.structuredContent.next_action, /Insert one image/u);
  view = fixture.manager.view(fixture.manager.store.get(task.id));
  assert.equal(view.aionui_status.approval_events[0].approval_event_id, `approval_${'b'.repeat(24)}`);
  assert.equal(view.aionui_status.approval_events[0].newly_observed, true);
  assert.equal(view.aionui_status.approval_event_history.length, 2);
  current = progress('idle');
  await fixture.manager.waitForTerminal(task.id, 3_000);
});

test('unknown approval details remain unavailable and still direct the user to AionUi', async (t) => {
  let current = progress('waiting_confirmation', {
    pending_confirmation_count: null,
    pending_confirmation_count_status: 'unavailable',
    approval_details: { status: 'unavailable', source: 'unavailable', reason: 'route_unavailable', events: [] },
  });
  const fixture = await createFixture(t, async () => current);
  const { task } = submit(fixture.manager, fixture.workspace, 'unknown-approval-key');
  await waitUntil(() => fixture.manager.store.get(task.id)?.aionui_status?.awaiting_approval);
  const result = await callTool('wait_task', { task_id: task.id, timeout_seconds: 1 }, {
    manager: fixture.manager,
    cfg: fixture.cfg,
  });
  assert.equal(result.structuredContent.aionui_status.pending_confirmation_count_status, 'unavailable');
  assert.equal(result.structuredContent.aionui_status.approval_details_status, 'unavailable');
  assert.match(result.structuredContent.next_action, /待确认动作：unavailable/u);
  assert.match(result.structuredContent.next_action, /待处理数：unavailable/u);
  assert.match(result.structuredContent.next_action, /未能读取 AionUi 待确认详情/u);
  current = progress('idle');
  await fixture.manager.waitForTerminal(task.id, 3_000);
});

test('approval waiting has a finite separate timeout and does not consume execution time', async (t) => {
  const fixture = await createFixture(t, async () => progress('waiting_confirmation'), { approvalTimeoutSeconds: 1 });
  const { task } = submit(fixture.manager, fixture.workspace, 'approval-timeout-key');
  task.timeout_seconds = 0.05;
  task.approval_timeout_seconds = 1;
  fixture.manager.store.save(task);
  await waitUntil(() => fixture.manager.store.get(task.id)?.aionui_status?.awaiting_approval);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(fixture.manager.store.get(task.id).status, 'running');
  const timedOut = await waitUntil(() => {
    const value = fixture.manager.store.get(task.id);
    return value?.status === 'timeout' ? value : null;
  }, 3_000);
  assert.equal(timedOut.status, 'timeout');
  assert.equal(timedOut.aionui_status.timeout_reason, 'approval_wait_timeout');
});

test('business timeout keeps the accepted turn observed instead of closing it as timeout', async (t) => {
  let current = progress('running');
  const fixture = await createFixture(t, async () => current);
  const { task } = submit(fixture.manager, fixture.workspace, 'late-completed-key');
  const loop = new AgentLoop({
    cfg: fixture.cfg,
    manager: fixture.manager,
    reviewer: createMockReviewer(),
    dispatcher: createMockDispatcher(),
  });
  t.after(() => loop.close());
  loop.registerTask(task.id);
  task.timeout_seconds = 0.05;
  fixture.manager.store.save(task);
  await waitUntil(() => fixture.sendCalls === 1);
  // 回合已被接受、锚点齐备：业务超时只降频，不把任务判成 timeout。
  const softened = await waitUntil(() => {
    const value = fixture.manager.store.get(task.id);
    return value?.aionui_status?.soft_timeout ? value : null;
  }, 4_000);
  assert.equal(softened.status, 'running');
  assert.equal(softened.aionui_status.timeout_reason, 'execution_timeout_soft');
  assert.equal(softened.aionui_status.soft_timeout.status, 'extended');
  assert.equal(softened.timed_out, false);
  assert.equal(loop.get(task.id).events.length, 0, '软超时不是完成事件，也不发超时事件');

  // 回合在业务超时之后真正完成：正常收尾，摘要与真实产物都从这一回合收集。
  current = progress('idle');
  const completed = await fixture.manager.waitForTerminal(task.id, 5_000);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.summary, 'Docx 任务已完成。');
  assert.equal(completed.artifact_collection_status, 'ready');
  await waitUntil(() => loop.get(task.id).events.length === 1);
  assert.equal(loop.get(task.id).events[0].event.outcome, 'completed');
  const duplicate = submit(fixture.manager, fixture.workspace, 'late-completed-key');
  assert.equal(duplicate.duplicate, true);
  assert.equal(fixture.sendCalls, 1, '同一回合只发过一次消息');
});
