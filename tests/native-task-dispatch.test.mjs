import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { TaskManager } from '../src/tasks.mjs';
import { snapshotWorkspaceFiles } from '../src/artifacts.mjs';
import { callTool, handleRpc, MCP_TOOLS } from '../src/mcp.mjs';

function makeFixture(t, nativeApi) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.native-task-dispatch-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root],
    execution: {
      backend: 'aionui',
      timeoutSeconds: 10,
      maxTimeoutSeconds: 60,
      maxConcurrentPerWorkspace: 1,
    },
    aionui: { pollIntervalMs: 500 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  return { manager: new TaskManager(cfg, nativeApi), workspace };
}

function submitWithoutScheduling(manager, options) {
  const { task } = manager.submit(options);
  const queue = manager.queues.get(task.workspace);
  const index = queue.indexOf(task.id);
  if (index >= 0) queue.splice(index, 1);
  return task;
}

function makeCompletingNativeApi() {
  const calls = { create: 0, inspect: 0, submit: 0, progress: 0 };
  const conversations = new Map();
  const turns = new Map();
  return {
    calls,
    api: {
      createNativeConversation: async ({ workspace }) => {
        calls.create += 1;
        const conversationId = `conversation_${calls.create}`;
        conversations.set(conversationId, workspace);
        return { ok: true, conversation_id: conversationId, workspace, agent: 'codex' };
      },
      inspectNativeConversation: async ({ conversationId }) => {
        calls.inspect += 1;
        return {
          ok: true,
          conversation_id: conversationId,
          workspace: conversations.get(conversationId),
          agent: 'codex',
        };
      },
      submitNativeMessage: async ({ conversationId }) => {
        calls.submit += 1;
        const turnId = `turn_native_${calls.submit}`;
        const msgId = `message_native_${calls.submit}`;
        turns.set(turnId, { conversationId, msgId, result: `Offline result ${calls.submit}` });
        return { ok: true, conversation_id: conversationId, turn_id: turnId, msg_id: msgId };
      },
      readNativeTurnProgress: async ({ conversationId, turnId, msgId }) => {
        calls.progress += 1;
        const turn = turns.get(turnId);
        assert.ok(turn);
        assert.equal(turn.conversationId, conversationId);
        assert.equal(turn.msgId, msgId);
        return {
          ok: true,
          conversation_id: conversationId,
          turn_id: turnId,
          turn_confirmed: true,
          runtime_state: 'idle',
          status: 'finish',
          last_assistant_text: turn.result,
        };
      },
    },
  };
}

test('explicit native conversation sends once and completes only its accepted turn', async (t) => {
  const conversationId = 'conversation_1234';
  const turnId = 'turn_1234';
  const calls = { inspect: 0, submit: 0, progress: 0 };
  const { manager, workspace } = makeFixture(t, {
    inspectNativeConversation: async ({ conversationId: requestedId }) => {
      calls.inspect += 1;
      assert.equal(requestedId, conversationId);
      return { ok: true, conversation_id: conversationId, workspace, agent: 'codex' };
    },
    submitNativeMessage: async ({ conversationId: requestedId, content, expectedWorkspace }) => {
      calls.submit += 1;
      assert.equal(requestedId, conversationId);
      assert.equal(content, 'Run the offline fixture');
      assert.equal(expectedWorkspace, workspace);
      return {
        ok: true,
        conversation_id: conversationId,
        turn_id: turnId,
        msg_id: 'message_1234',
        runtime_state: 'queued',
      };
    },
    readNativeTurnProgress: async ({ conversationId: requestedId, turnId: requestedTurnId, msgId }) => {
      calls.progress += 1;
      assert.equal(requestedId, conversationId);
      assert.equal(requestedTurnId, turnId);
      assert.equal(msgId, 'message_1234');
      return {
        ok: true,
        conversation_id: conversationId,
        turn_id: turnId,
        turn_confirmed: true,
        runtime_state: 'idle',
        status: 'finish',
        last_assistant_text: 'Offline result',
      };
    },
  });

  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    conversation_id: conversationId,
    prompt: 'Run the offline fixture',
    workspace,
  });
  await manager._run(task);

  assert.deepEqual(calls, { inspect: 1, submit: 1, progress: 1 });
  assert.equal(task.status, 'completed');
  assert.equal(task.summary, 'Offline result');
  assert.equal(task.accepted_native_turn_id, turnId);
  assert.equal(task.accepted_native_msg_id, 'message_1234');
  assert.equal(task.aionui_status.turn_confirmed, true);
});

test('AionUi finalization publishes task artifacts only for completed output', async (t) => {
  const { manager, workspace } = makeFixture(t, {});
  const completed = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'offline artifact completion fixture', workspace,
  });
  completed.status = 'running';
  completed.started_at = new Date(Date.now() - 1000).toISOString();
  completed.artifact_baseline = snapshotWorkspaceFiles({ workspace, cfg: manager.cfg });
  completed.artifact_baseline_status = completed.artifact_baseline.status;
  manager.store.save(completed);
  fs.writeFileSync(path.join(workspace, 'final-result.md'), 'completed output');
  manager._finalizeAionUi(completed, { status: 'completed', summary: 'done' });

  assert.equal(completed.status, 'completed');
  assert.equal(manager.view(completed).artifacts[0].task_id, completed.id);
  assert.equal(manager.view(completed).artifacts[0].path, 'final-result.md');

  const failed = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'offline failed artifact fixture', workspace,
  });
  failed.status = 'running';
  failed.started_at = new Date(Date.now() - 1000).toISOString();
  failed.artifact_baseline = snapshotWorkspaceFiles({ workspace, cfg: manager.cfg });
  failed.artifact_baseline_status = failed.artifact_baseline.status;
  manager.store.save(failed);
  fs.writeFileSync(path.join(workspace, 'partial-result.txt'), 'partial output');
  manager._finalizeAionUi(failed, { status: 'failed', error: 'fixture failure' });

  assert.equal(failed.status, 'failed');
  assert.deepEqual(manager.view(failed).artifacts, []);
});

test('MOCK ONLY: one completed AionUi task lists and retrieves a.md, b.csv, and c.txt', async (t) => {
  const outputs = {
    'a.md': '# Mock result\n',
    'b.csv': 'name,value\nalpha,1\n',
    'c.txt': 'Mock task complete.\n',
  };
  const conversationId = 'conversation_artifact_1234';
  const { manager, workspace } = makeFixture(t, {
    inspectNativeConversation: async () => ({ ok: true, conversation_id: conversationId, workspace, agent: 'codex' }),
    submitNativeMessage: async () => ({
      ok: true, conversation_id: conversationId, turn_id: 'turn_artifact_1234', msg_id: 'message_artifact_1234',
    }),
    readNativeTurnProgress: async () => {
      for (const [rel, content] of Object.entries(outputs)) fs.writeFileSync(path.join(workspace, rel), content);
      return {
        ok: true, conversation_id: conversationId, turn_id: 'turn_artifact_1234',
        turn_confirmed: true, runtime_state: 'idle', status: 'finish', last_assistant_text: 'Created three mock files.',
      };
    },
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', conversation_id: conversationId, prompt: 'MOCK fixture only', workspace,
  });
  await manager._run(task);

  const taskResult = await callTool('get_task', { task_id: task.id }, { manager, cfg: manager.cfg });
  assert.equal(taskResult.structuredContent.status, 'completed');
  assert.equal(taskResult.structuredContent.artifact_collection_status, 'ready');
  const artifacts = taskResult.structuredContent.artifacts;
  assert.deepEqual(artifacts.map((item) => item.path).sort(), Object.keys(outputs).sort());
  assert.ok(artifacts.every((item) => item.task_id === task.id));

  for (const [rel, expected] of Object.entries(outputs)) {
    const textResult = await callTool('get_artifact', { task_id: task.id, path: rel }, { manager, cfg: manager.cfg });
    const binaryResult = await callTool('get_artifact_binary', { task_id: task.id, path: rel }, { manager, cfg: manager.cfg });
    assert.equal(textResult.structuredContent.content, expected);
    assert.equal(Buffer.from(binaryResult.structuredContent.data_base64, 'base64').toString('utf8'), expected);
  }
});

test('MOCK ONLY: incomplete task-end snapshot exposes unknown status and no partial artifact list', async (t) => {
  const { manager, workspace } = makeFixture(t, {
    inspectNativeConversation: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, workspace, agent: 'codex' }),
    submitNativeMessage: async ({ conversationId }) => ({
      ok: true, conversation_id: conversationId, turn_id: 'turn_budget_1234', msg_id: 'message_budget_1234',
    }),
    readNativeTurnProgress: async () => {
      for (const [name, content] of Object.entries({ 'a.md': 'a', 'b.csv': 'b', 'c.txt': 'c' })) {
        fs.writeFileSync(path.join(workspace, name), content);
      }
      return {
        ok: true, conversation_id: 'conversation_budget_1234', turn_id: 'turn_budget_1234',
        turn_confirmed: true, runtime_state: 'idle', status: 'finish', last_assistant_text: 'Created files.',
      };
    },
  });
  manager.cfg.artifacts.maxScanEntries = 2;
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', conversation_id: 'conversation_budget_1234', prompt: 'MOCK fixture only', workspace,
  });
  await manager._run(task);

  const taskResult = await callTool('get_task', { task_id: task.id }, { manager, cfg: manager.cfg });
  assert.equal(taskResult.structuredContent.status, 'completed');
  assert.equal(taskResult.structuredContent.artifact_collection_status, 'unknown');
  assert.deepEqual(taskResult.structuredContent.artifacts, []);
});

test('AionUi approval wait is visible and resumes the same accepted turn after UI approval', async (t) => {
  const conversationId = 'conversation_approval_1234';
  const turnId = 'turn_approval_1234';
  const msgId = 'message_approval_1234';
  const calls = { inspect: 0, submit: 0, progress: 0 };
  const { manager, workspace } = makeFixture(t, {
    inspectNativeConversation: async ({ conversationId: requestedId }) => {
      calls.inspect += 1;
      assert.equal(requestedId, conversationId);
      return { ok: true, conversation_id: conversationId, workspace, agent: 'codex' };
    },
    submitNativeMessage: async ({ conversationId: requestedId }) => {
      calls.submit += 1;
      assert.equal(requestedId, conversationId);
      return { ok: true, conversation_id: conversationId, turn_id: turnId, msg_id: msgId };
    },
    readNativeTurnProgress: async ({ conversationId: requestedId, turnId: requestedTurnId, msgId: requestedMsgId }) => {
      calls.progress += 1;
      assert.equal(requestedId, conversationId);
      assert.equal(requestedTurnId, turnId);
      assert.equal(requestedMsgId, msgId);
      if (calls.progress === 1) {
        return {
          ok: true,
          conversation_id: conversationId,
          turn_id: turnId,
          runtime_state: 'running',
          awaiting_approval: false,
          pending_confirmation_count: 1,
          turn_confirmed: false,
          pending_action: { secret: 'NEVER_EXPOSE_THIS' },
        };
      }
      return {
        ok: true,
        conversation_id: conversationId,
        turn_id: turnId,
        runtime_state: 'idle',
        awaiting_approval: false,
        pending_confirmation_count: 0,
        turn_confirmed: true,
        status: 'finish',
        last_assistant_text: 'Completed after the user approved in AionUi.',
      };
    },
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    conversation_id: conversationId,
    prompt: 'Run the offline approval fixture',
    workspace,
  });
  const approvalObserved = new Promise((resolve) => {
    const onTask = (view) => {
      if (view.task_id === task.id && view.aionui_status?.awaiting_approval) {
        manager.off('task', onTask);
        resolve(view);
      }
    };
    manager.on('task', onTask);
  });
  const running = manager._run(task);
  const approvalView = await approvalObserved;

  assert.equal(approvalView.status, 'running');
  assert.equal(approvalView.user_action_required, true);
  assert.equal(approvalView.aionui_status.pending_confirmation_count, 1);
  assert.equal(JSON.stringify(approvalView).includes('NEVER_EXPOSE_THIS'), false);

  const ctx = { manager, cfg: manager.cfg };
  const getResult = await callTool('get_task', { task_id: task.id }, ctx);
  assert.equal(getResult.structuredContent.status, 'completed');
  assert.equal(getResult.structuredContent.effective_status, 'completed');
  assert.equal(getResult.structuredContent.user_action_required, false);
  assert.equal(getResult.structuredContent.aionui_status.approval_resolution, 'cleared');

  const waitResult = await callTool('wait_task', { task_id: task.id, timeout_seconds: 15 }, ctx);
  assert.equal(waitResult.structuredContent.status, 'completed');
  assert.equal(waitResult.structuredContent.terminal, true);
  assert.equal(waitResult.structuredContent.user_action_required, false);

  await running;
  assert.deepEqual(calls, { inspect: 1, submit: 1, progress: 2 });
  assert.equal(task.status, 'completed');
  assert.equal(task.summary, 'Completed after the user approved in AionUi.');
  assert.equal(task.aionui_status.awaiting_approval, false);
  assert.equal(manager.view(task).user_action_required, false);
  const resumedWait = await callTool('wait_task', { task_id: task.id, timeout_seconds: 15 }, ctx);
  assert.equal(resumedWait.structuredContent.status, 'completed');
  assert.equal(resumedWait.structuredContent.summary, 'Completed after the user approved in AionUi.');
});

test('an explicit native runtime error after approval wait ends as failed, never completed', async (t) => {
  const conversationId = 'conversation_rejected_1234';
  const turnId = 'turn_rejected_1234';
  let progressCalls = 0;
  const { manager, workspace } = makeFixture(t, {
    inspectNativeConversation: async () => ({ ok: true, conversation_id: conversationId, workspace, agent: 'codex' }),
    submitNativeMessage: async () => ({
      ok: true, conversation_id: conversationId, turn_id: turnId, msg_id: 'message_rejected_1234',
    }),
    readNativeTurnProgress: async () => {
      progressCalls += 1;
      return progressCalls === 1
        ? {
            ok: true, conversation_id: conversationId, turn_id: turnId,
            runtime_state: 'waiting_confirmation', awaiting_approval: true,
            pending_confirmation_count: 1, turn_confirmed: false,
          }
        : {
            ok: true, conversation_id: conversationId, turn_id: turnId,
            runtime_state: 'error', awaiting_approval: false,
            pending_confirmation_count: 0, turn_confirmed: false,
          };
    },
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', conversation_id: conversationId,
    prompt: 'Run offline rejection boundary fixture', workspace,
  });

  const approvalObserved = new Promise((resolve) => {
    const onTask = (view) => {
      if (view.task_id === task.id && view.aionui_status?.awaiting_approval) {
        manager.off('task', onTask);
        resolve();
      }
    };
    manager.on('task', onTask);
  });
  const running = manager._run(task);
  await approvalObserved;
  assert.throws(() => manager.cancel(task.id), /请在 AionUi 会话中停止本轮任务/u);
  assert.equal(task.status, 'running');
  await running;
  assert.equal(progressCalls, 2);
  assert.equal(task.status, 'failed');
  assert.notEqual(task.status, 'completed');
  assert.equal(task.aionui_status.awaiting_approval, false);
  assert.equal(manager.view(task).user_action_required, false);
});

test('approval wait reaches the configured timeout without claiming approval or completion', async (t) => {
  const conversationId = 'conversation_timeout_1234';
  const turnId = 'turn_timeout_1234';
  let progressCalls = 0;
  const { manager, workspace } = makeFixture(t, {
    readNativeTurnProgress: async () => {
      progressCalls += 1;
      return {
        ok: true, conversation_id: conversationId, turn_id: turnId,
        runtime_state: 'waiting_confirmation', awaiting_approval: true,
        pending_confirmation_count: 1, turn_confirmed: false,
      };
    },
  });
  manager.cfg.aionui.approvalTimeoutSeconds = 1;
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', conversation_id: conversationId,
    prompt: 'Run offline timeout boundary fixture', workspace,
  });
  task.status = 'running';
  task.started_at = new Date(Date.now() - 11_000).toISOString();
  task.accepted_native_msg_id = 'message_timeout_1234';
  task.accepted_native_turn_id = turnId;
  manager.store.save(task);

  await manager._pollPairedNativeTurn(task, conversationId, turnId);

  assert.ok(progressCalls >= 1);
  assert.equal(task.status, 'timeout');
  assert.equal(task.aionui_status.timeout_reason, 'approval_wait_timeout');
  assert.equal(task.aionui_status.awaiting_approval, true);
  assert.equal(manager.view(task).user_action_required, true);
  assert.equal(task.summary, null);
  const result = await callTool('get_task', { task_id: task.id }, { manager, cfg: manager.cfg });
  assert.equal(result.structuredContent.terminal, true);
  assert.match(result.structuredContent.next_action, /已到终态并停止轮询/u);
});

test('get_task records late completion proof for the exact timed-out native turn without rescheduling', async (t) => {
  const conversationId = 'conversation_late_1234';
  const turnId = 'turn_late_1234';
  const msgId = 'message_late_1234';
  let progressCalls = 0;
  const { manager, workspace } = makeFixture(t, {
    readNativeTurnProgress: async (input) => {
      progressCalls += 1;
      assert.deepEqual(input, { conversationId, turnId, msgId });
      return {
        ok: true, conversation_id: conversationId, turn_id: turnId,
        runtime_state: 'idle', turn_confirmed: true, status: 'finish',
        last_assistant_text: 'late result must not become the task summary',
      };
    },
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', conversation_id: conversationId,
    prompt: 'late completion fixture', workspace,
  });
  task.status = 'timeout';
  task.timed_out = true;
  task.accepted_native_turn_id = turnId;
  task.accepted_native_msg_id = msgId;
  task.started_at = new Date(Date.now() - 20_000).toISOString();
  manager.store.save(task);

  // Drain the constructor's initial scheduler microtask before measuring this
  // read-only reconciliation call for accidental task scheduling.
  await new Promise((resolve) => queueMicrotask(resolve));
  let scheduleCalls = 0;
  const originalSchedule = manager._schedule.bind(manager);
  manager._schedule = (...args) => { scheduleCalls += 1; return originalSchedule(...args); };
  const [first, second] = await Promise.all([
    callTool('get_task', { task_id: task.id }, { manager, cfg: manager.cfg }),
    callTool('get_task', { task_id: task.id }, { manager, cfg: manager.cfg }),
  ]);

  assert.equal(progressCalls, 1);
  assert.equal(first.structuredContent.status, 'timeout');
  assert.equal(first.structuredContent.effective_status, 'late_completed');
  assert.equal(first.structuredContent.aionui_status.reconciliation.status, 'late_completed');
  assert.equal(first.structuredContent.aionui_status.reconciliation.matched, true);
  assert.equal(second.structuredContent.aionui_status.reconciliation.message_anchor_verified, true);
  // 迟到完成成立时，get_task 顶层的 summary 来自完成证据（R2 起统一成果视图），
  // 但任务记录上的 summary 保持 null；result_source 标明顶层取的是哪一份。
  assert.equal(task.summary, null);
  assert.equal(first.structuredContent.summary, 'late result must not become the task summary');
  assert.equal(first.structuredContent.result_source, 'late_completion');
  assert.equal(first.structuredContent.preserved_timeout.status, 'timeout');
  // 这个用例没有基线：收集如实报 scan_incomplete / baseline_missing，不编造清单。
  assert.equal(first.structuredContent.artifact_collection_status, 'unknown');
  assert.match(first.structuredContent.artifact_collection_reason, /baseline_missing/u);
  assert.equal(first.structuredContent.terminal, true);
  assert.match(first.structuredContent.next_action, /late_completed/u);
  assert.equal(task.status, 'timeout');
  assert.equal(manager.running.has(task.id), false);
  assert.equal(manager.queues.get(workspace).includes(task.id), false);
  assert.equal(scheduleCalls, 0);
});

test('late-turn reconciliation rejects cross-session evidence and keeps timeout unchanged', async (t) => {
  const { manager, workspace } = makeFixture(t, {
    readNativeTurnProgress: async () => ({
      ok: true, conversation_id: 'other_conversation_1234', turn_id: 'other_turn_1234',
      runtime_state: 'idle', turn_confirmed: true, status: 'finish',
    }),
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', conversation_id: 'conversation_expected_1234',
    prompt: 'scope fixture', workspace,
  });
  Object.assign(task, {
    status: 'timeout', accepted_native_turn_id: 'turn_expected_1234',
    accepted_native_msg_id: 'message_expected_1234',
  });
  manager.store.save(task);

  await callTool('get_task', { task_id: task.id }, { manager, cfg: manager.cfg });
  assert.equal(task.status, 'timeout');
  assert.equal(task.aionui_status.reconciliation.status, 'scope_mismatch');
  assert.equal(task.aionui_status.reconciliation.matched, null);
  assert.equal(task.summary, null);
});

test('native idle without the accepted message anchor keeps the effective result at timeout', async (t) => {
  const conversationId = 'conversation_idle_unanchored_1234';
  const turnId = 'turn_idle_unanchored_1234';
  const msgId = 'message_idle_unanchored_1234';
  const { manager, workspace } = makeFixture(t, {
    readNativeTurnProgress: async (input) => {
      assert.deepEqual(input, { conversationId, turnId, msgId });
      return {
        ok: true, conversation_id: conversationId, turn_id: turnId,
        runtime_state: 'idle', turn_confirmed: false, status: 'finish',
      };
    },
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', conversation_id: conversationId,
    prompt: 'unanchored idle fixture', workspace,
  });
  Object.assign(task, {
    status: 'timeout', accepted_native_turn_id: turnId, accepted_native_msg_id: msgId,
  });
  manager.store.save(task);

  const payload = await callTool('get_task', { task_id: task.id }, { manager, cfg: manager.cfg });
  assert.equal(payload.structuredContent.status, 'timeout');
  assert.equal(payload.structuredContent.effective_status, 'timeout');
  assert.equal(payload.structuredContent.aionui_status.reconciliation.status, 'runtime_observed');
  assert.equal(payload.structuredContent.aionui_status.reconciliation.message_anchor_verified, false);
  assert.equal(payload.structuredContent.aionui_status.reconciliation.matched, false);
});

test('late-turn reconciliation preserves approval wait and reports network loss separately', async (t) => {
  const { manager, workspace } = makeFixture(t, {
    readNativeTurnProgress: async () => ({
      ok: true, conversation_id: 'conversation_wait_1234', turn_id: 'turn_wait_1234',
      runtime_state: 'waiting_confirmation', awaiting_approval: true,
      turn_confirmed: true, status: 'finish',
    }),
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', conversation_id: 'conversation_wait_1234',
    prompt: 'approval fixture', workspace,
  });
  Object.assign(task, {
    status: 'timeout', accepted_native_turn_id: 'turn_wait_1234',
    accepted_native_msg_id: 'message_wait_1234',
  });
  manager.store.save(task);
  await manager.reconcileTimedOutAionUiTask(task.id);
  assert.equal(task.status, 'timeout');
  assert.equal(task.aionui_status.reconciliation.status, 'awaiting_approval');

  manager.nativeApi.readNativeTurnProgress = async () => ({ ok: false, code: 'HTTP_UNAVAILABLE' });
  await manager.reconcileTimedOutAionUiTask(task.id);
  assert.equal(task.status, 'timeout');
  assert.equal(task.aionui_status.reconciliation.status, 'unavailable');
  assert.equal(task.aionui_status.reconciliation.error_code, 'HTTP_UNAVAILABLE');
});

test('an intervening native user message makes the accepted task fail uncertain', async (t) => {
  const conversationId = 'conversation_1234';
  const turnId = 'turn_1234';
  const calls = { inspect: 0, submit: 0, progress: 0 };
  const { manager, workspace } = makeFixture(t, {
    inspectNativeConversation: async () => {
      calls.inspect += 1;
      return { ok: true, conversation_id: conversationId, workspace, agent: 'codex' };
    },
    submitNativeMessage: async () => {
      calls.submit += 1;
      return {
        ok: true,
        conversation_id: conversationId,
        turn_id: turnId,
        msg_id: 'message_1234',
      };
    },
    readNativeTurnProgress: async ({ conversationId: requestedId, turnId: requestedTurnId, msgId }) => {
      calls.progress += 1;
      assert.equal(requestedId, conversationId);
      assert.equal(requestedTurnId, turnId);
      assert.equal(msgId, 'message_1234');
      return {
        ok: true,
        conversation_id: conversationId,
        turn_id: turnId,
        turn_confirmed: false,
        intervening_user_message: true,
        runtime_state: 'idle',
      };
    },
  });

  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    conversation_id: conversationId,
    prompt: 'Run the offline fixture',
    workspace,
  });
  await manager._run(task);

  assert.deepEqual(calls, { inspect: 1, submit: 1, progress: 1 });
  assert.equal(task.status, 'failed');
  assert.match(task.error, /FAILED_UNCERTAIN_NEEDS_MANUAL_RECONCILIATION \(INTERVENING_USER_MESSAGE\)/u);
  assert.equal(task.summary, null);
});

test('a recovered accepted turn without a message ID fails uncertain without polling', async (t) => {
  let progressCalls = 0;
  const conversationId = 'conversation_1234';
  const { manager, workspace } = makeFixture(t, {
    readNativeTurnProgress: async () => { progressCalls += 1; },
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    conversation_id: conversationId,
    prompt: 'Resume only with a safe anchor',
    workspace,
  });
  task.accepted_native_conversation_id = conversationId;
  task.accepted_native_turn_id = 'turn_1234';
  task.accepted_native_msg_id = null;
  manager.store.save(task);

  await manager._run(task);

  assert.equal(progressCalls, 0);
  assert.equal(task.status, 'failed');
  assert.match(task.error, /FAILED_UNCERTAIN_NEEDS_MANUAL_RECONCILIATION \(ACCEPTED_MESSAGE_ID_MISSING\)/u);
});

test('native conversation rejects prompts longer than 200000 characters before dispatch', (t) => {
  const calls = { create: 0, inspect: 0, submit: 0, progress: 0 };
  const { manager, workspace } = makeFixture(t, {
    createNativeConversation: async () => { calls.create += 1; },
    inspectNativeConversation: async () => { calls.inspect += 1; },
    submitNativeMessage: async () => { calls.submit += 1; },
    readNativeTurnProgress: async () => { calls.progress += 1; },
  });

  assert.throws(
    () => manager.submit({
      backend: 'aionui',
      agent: 'codex',
      prompt: 'x'.repeat(200001),
      workspace,
    }),
    /prompt 过长（>200000 字符）/u,
  );
  assert.deepEqual(calls, { create: 0, inspect: 0, submit: 0, progress: 0 });
});

test('native conversation sends the complete prompt longer than 5000 characters', async (t) => {
  const conversationId = 'conversation_long_prompt';
  const turnId = 'turn_long_prompt';
  const prompt = 'x'.repeat(5001);
  let receivedContent;
  const { manager, workspace } = makeFixture(t, {
    inspectNativeConversation: async ({ conversationId: requestedId }) => ({
      ok: true,
      conversation_id: requestedId,
      workspace,
      agent: 'codex',
    }),
    submitNativeMessage: async ({ content }) => {
      receivedContent = content;
      return {
        ok: true,
        conversation_id: conversationId,
        turn_id: turnId,
        msg_id: 'message_long_prompt',
      };
    },
    readNativeTurnProgress: async () => ({
      ok: true,
      conversation_id: conversationId,
      turn_id: turnId,
      turn_confirmed: true,
      runtime_state: 'idle',
      status: 'finish',
      last_assistant_text: 'Offline result',
    }),
  });

  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    agent: 'codex',
    conversation_id: conversationId,
    prompt,
    workspace,
  });
  await manager._run(task);

  assert.equal(task.status, 'completed');
  assert.equal(receivedContent.length, prompt.length);
  assert.equal(receivedContent, prompt);
});

test('a Claude task runs on the same paired native path as codex', async (t) => {
  const conversationId = 'claude1234';
  const turnId = 'turn_claude_1234';
  const calls = { create: 0, inspect: 0, submit: 0, progress: 0 };
  let task;
  const { manager, workspace } = makeFixture(t, {
    createNativeConversation: async ({ workspace: requestedWorkspace, name, backend }) => {
      calls.create += 1;
      assert.equal(requestedWorkspace, workspace);
      assert.equal(name, `ChatGPT Bridge ${task.id}`);
      // 新建会话必须把请求的 Agent 原样传给 AionUi，不能悄悄退回 codex。
      assert.equal(backend, 'claude');
      return { ok: true, conversation_id: conversationId, workspace, agent: 'claude' };
    },
    inspectNativeConversation: async ({ conversationId: requestedId, backend }) => {
      calls.inspect += 1;
      assert.equal(requestedId, conversationId);
      assert.equal(backend, 'claude');
      return { ok: true, conversation_id: conversationId, workspace, agent: 'claude' };
    },
    submitNativeMessage: async ({ conversationId: requestedId, backend }) => {
      calls.submit += 1;
      assert.equal(requestedId, conversationId);
      assert.equal(backend, 'claude');
      return { ok: true, conversation_id: conversationId, turn_id: turnId, msg_id: 'message_claude_1234' };
    },
    readNativeTurnProgress: async ({ conversationId: requestedId, turnId: requestedTurnId, backend }) => {
      calls.progress += 1;
      assert.equal(requestedId, conversationId);
      assert.equal(requestedTurnId, turnId);
      assert.equal(backend, 'claude');
      return {
        ok: true,
        conversation_id: conversationId,
        turn_id: turnId,
        turn_confirmed: true,
        runtime_state: 'idle',
        status: 'finish',
        last_assistant_text: 'Claude result',
      };
    },
  });

  task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    agent: 'claude',
    prompt: 'Run on claude',
    workspace,
  });
  await manager._run(task);

  assert.deepEqual(calls, { create: 1, inspect: 1, submit: 1, progress: 1 });
  assert.equal(task.status, 'completed');
  assert.equal(task.summary, 'Claude result');
  assert.equal(task.agent, 'claude');
});

test('an explicit conversation whose real agent differs from the request is never sent to', async (t) => {
  const conversationId = 'codex_only_1234';
  const calls = { submit: 0, progress: 0 };
  const { manager, workspace } = makeFixture(t, {
    inspectNativeConversation: async ({ conversationId: requestedId }) => {
      assert.equal(requestedId, conversationId);
      return { ok: true, conversation_id: conversationId, workspace, agent: 'codex' };
    },
    submitNativeMessage: async () => { calls.submit += 1; },
    readNativeTurnProgress: async () => { calls.progress += 1; },
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    agent: 'claude',
    conversation_id: conversationId,
    prompt: 'Do not send to the wrong agent',
    workspace,
  });
  await manager._run(task);

  assert.deepEqual(calls, { submit: 0, progress: 0 });
  assert.equal(task.status, 'failed');
  assert.equal(task.aionui_status.native_error_code, 'AGENT_MISMATCH');
  assert.match(task.error, /未发送/u);
});

test('the native create call places the new conversation in the requested AionUi project', async (t) => {
  const conversationId = 'proj12345';
  const projectId = 'project_01a1ce7a-1076-73e2-b546-603f89eff13e';
  let receivedProjectId;
  const { manager, workspace } = makeFixture(t, {
    createNativeConversation: async ({ projectId: requested }) => {
      receivedProjectId = requested;
      return { ok: true, conversation_id: conversationId, workspace, agent: 'claude', project_id: projectId };
    },
    inspectNativeConversation: async ({ conversationId: requestedId }) => ({
      ok: true, conversation_id: requestedId, workspace, agent: 'claude',
    }),
    submitNativeMessage: async ({ conversationId: requestedId }) => ({
      ok: true, conversation_id: requestedId, turn_id: 'turn_proj_1234', msg_id: 'message_proj_1234',
    }),
    readNativeTurnProgress: async ({ conversationId: requestedId, turnId, msgId }) => ({
      ok: true, conversation_id: requestedId, turn_id: turnId, msg_id: msgId,
      turn_confirmed: true, runtime_state: 'idle', status: 'finish', last_assistant_text: 'Project result',
    }),
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'claude', prompt: 'Run inside the project', workspace,
  });
  task.aionui_project_id = projectId;
  manager.store.save(task);
  await manager._run(task);

  assert.equal(receivedProjectId, projectId);
  assert.equal(task.status, 'completed');
  assert.equal(task.aionui_project_id, projectId);
});

test('a task without a conversation creates one native session and completes', async (t) => {
  const conversationId = 'abc12345';
  const turnId = 'turn_created_1234';
  const calls = { create: 0, inspect: 0, submit: 0, progress: 0 };
  let task;
  const { manager, workspace } = makeFixture(t, {
    createNativeConversation: async ({ workspace: requestedWorkspace, name }) => {
      calls.create += 1;
      assert.equal(requestedWorkspace, workspace);
      assert.equal(name, `ChatGPT Bridge ${task.id}`);
      return { ok: true, conversation_id: conversationId, workspace, agent: 'codex' };
    },
    inspectNativeConversation: async ({ conversationId: requestedId }) => {
      calls.inspect += 1;
      assert.equal(requestedId, conversationId);
      return { ok: true, conversation_id: conversationId, workspace, agent: 'codex' };
    },
    submitNativeMessage: async ({ conversationId: requestedId, content, expectedWorkspace }) => {
      calls.submit += 1;
      assert.equal(requestedId, conversationId);
      assert.equal(content, 'Run in a newly created native session');
      assert.equal(expectedWorkspace, workspace);
      return {
        ok: true,
        conversation_id: conversationId,
        turn_id: turnId,
        msg_id: 'message_created_1234',
        runtime_state: 'queued',
      };
    },
    readNativeTurnProgress: async ({ conversationId: requestedId, turnId: requestedTurnId, msgId }) => {
      calls.progress += 1;
      assert.equal(requestedId, conversationId);
      assert.equal(requestedTurnId, turnId);
      assert.equal(msgId, 'message_created_1234');
      return {
        ok: true,
        conversation_id: conversationId,
        turn_id: turnId,
        turn_confirmed: true,
        runtime_state: 'idle',
        status: 'finish',
        last_assistant_text: 'Created session result',
      };
    },
  });

  task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    agent: 'codex',
    prompt: 'Run in a newly created native session',
    workspace,
  });
  await manager._run(task);

  assert.deepEqual(calls, { create: 1, inspect: 1, submit: 1, progress: 1 });
  assert.equal(task.status, 'completed');
  assert.equal(task.summary, 'Created session result');
  assert.equal(task.conversation_id, conversationId);
  assert.equal(task.native_conversation_created, true);
});

test('a completed project task reuses its conversation for the same project and workspace', async (t) => {
  const { calls, api } = makeCompletingNativeApi();
  const { manager, workspace } = makeFixture(t, api);
  const first = submitWithoutScheduling(manager, {
    backend: 'aionui',
    agent: 'codex',
    project_key: 'isfai',
    prompt: 'First project task',
    workspace,
  });
  await manager._run(first);

  const second = submitWithoutScheduling(manager, {
    backend: 'aionui',
    agent: 'codex',
    project_key: 'isfai',
    prompt: 'Second project task',
    workspace: path.join(workspace, '.'),
  });
  await manager._run(second);

  assert.equal(first.status, 'completed');
  assert.equal(second.status, 'completed');
  assert.equal(second.conversation_id, first.conversation_id);
  assert.equal(second.project_conversation_reused, true);
  assert.equal(manager.view(second).project_key, 'isfai');
  assert.equal(manager.view(second).project_conversation_reused, true);
  assert.deepEqual(calls, { create: 1, inspect: 2, submit: 2, progress: 2 });
});

test('requests without project_key keep the legacy independent-session behavior', async (t) => {
  const { calls, api } = makeCompletingNativeApi();
  const { manager, workspace } = makeFixture(t, api);
  const first = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'codex', prompt: 'Legacy request one', workspace,
  });
  await manager._run(first);
  const second = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'codex', prompt: 'Legacy request two', workspace,
  });
  await manager._run(second);

  assert.equal(first.status, 'completed');
  assert.equal(second.status, 'completed');
  assert.notEqual(first.conversation_id, second.conversation_id);
  assert.equal(first.project_key, null);
  assert.equal(second.project_conversation_reused, false);
  assert.deepEqual(calls, { create: 2, inspect: 2, submit: 2, progress: 2 });
});

test('project conversation mappings survive TaskManager restart', async (t) => {
  const { calls, api } = makeCompletingNativeApi();
  const { manager, workspace } = makeFixture(t, api);
  const first = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'codex', project_key: 'restart-check',
    prompt: 'Create the persistent project session', workspace,
  });
  await manager._run(first);

  const persisted = JSON.parse(fs.readFileSync(
    path.join(manager.cfg.dataDir, 'project-sessions.json'),
    'utf8',
  ));
  const storedSession = Object.values(persisted.sessions).find((session) =>
    session.project_key === 'restart-check'
  );
  assert.deepEqual({
    project_key: storedSession?.project_key,
    workspace: storedSession?.workspace,
    agent: storedSession?.agent,
    conversation_id: storedSession?.conversation_id,
    state: storedSession?.state,
  }, {
    project_key: 'restart-check',
    workspace,
    agent: 'codex',
    conversation_id: first.conversation_id,
    state: 'ready',
  });

  const restartedManager = new TaskManager(manager.cfg, api);
  const second = submitWithoutScheduling(restartedManager, {
    backend: 'aionui', agent: 'codex', project_key: 'restart-check',
    prompt: 'Reuse the persistent project session', workspace,
  });
  assert.equal(second.conversation_id, first.conversation_id);
  assert.equal(second.project_conversation_reused, true);
  await restartedManager._run(second);

  assert.equal(second.status, 'completed');
  assert.deepEqual(calls, { create: 1, inspect: 2, submit: 2, progress: 2 });
});

test('legacy confirmed project tasks seed the persistent mapping on restart', async (t) => {
  const { calls, api } = makeCompletingNativeApi();
  const { manager, workspace } = makeFixture(t, api);
  const legacyTask = {
    id: 'task_legacy_project', status: 'completed', backend: 'aionui', agent: 'codex',
    project_key: 'legacy-project', workspace, conversation_id: 'conversation_legacy',
    accepted_native_msg_id: 'message_legacy', accepted_native_turn_id: 'turn_legacy',
    aionui_status: { turn_confirmed: true }, finished_at: '2026-11-12T10:00:00.000Z',
  };
  fs.writeFileSync(
    path.join(manager.cfg.dataDir, 'tasks', `${legacyTask.id}.json`),
    JSON.stringify(legacyTask),
  );

  const legacyApi = {
    ...api,
    inspectNativeConversation: async ({ conversationId }) => conversationId === legacyTask.conversation_id
      ? { ok: true, conversation_id: conversationId, workspace, agent: 'codex' }
      : api.inspectNativeConversation({ conversationId }),
  };
  const restartedManager = new TaskManager(manager.cfg, legacyApi);
  const second = submitWithoutScheduling(restartedManager, {
    backend: 'aionui', project_key: 'legacy-project', prompt: 'Reuse the previous confirmed session', workspace,
  });
  assert.equal(second.conversation_id, legacyTask.conversation_id);
  assert.equal(second.project_conversation_reused, true);
  await restartedManager._run(second);
  assert.equal(calls.create, 0);
  assert.equal(calls.submit, 1);
});

test('an explicit conversation binds a project, and another explicit one does not disturb it', async (t) => {
  const { calls, api } = makeCompletingNativeApi();
  const { manager, workspace } = makeFixture(t, api);
  // 同项目里另一条真实存在的会话（不是这次任务新建的）。fixture 的 workspace
  // 只有建好之后才知道，所以在这里覆盖已经装进 manager 的检查函数。
  manager.nativeApi.inspectNativeConversation = async ({ conversationId }) => conversationId === 'conversation_other'
    ? { ok: true, conversation_id: conversationId, workspace, agent: 'codex' }
    : api.inspectNativeConversation({ conversationId });

  const first = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'codex', project_key: 'explicit-binding',
    prompt: 'Create project conversation', workspace,
  });
  await manager._run(first);

  // 同项目的第二条会话被显式点名：任务进它自己，项目默认位仍归第一条。
  // 过去这里抛「拒绝覆盖」，真实后果是同项目的第二个会话无法派发。
  const other = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'codex', project_key: 'explicit-binding',
    conversation_id: 'conversation_other', prompt: 'Use the caller-named conversation', workspace,
  });
  assert.equal(other.conversation_id, 'conversation_other');
  assert.equal(other.project_conversation_reused, false);
  assert.equal(
    manager.store.getProjectSession('explicit-binding', workspace, 'codex').conversation_id,
    first.conversation_id,
  );
  await manager._run(other);
  assert.equal(other.status, 'completed');
  assert.equal(
    manager.store.getProjectSession('explicit-binding', workspace, 'codex').conversation_id,
    first.conversation_id,
    'the project default must not be rewritten by a caller-named conversation',
  );

  const explicitReuse = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'codex', project_key: 'explicit-binding',
    conversation_id: first.conversation_id, prompt: 'Explicitly continue the binding', workspace,
  });
  assert.equal(explicitReuse.project_conversation_reused, false);
  await manager._run(explicitReuse);

  const automaticReuse = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'codex', project_key: 'explicit-binding',
    prompt: 'Automatically continue the binding', workspace,
  });
  assert.equal(automaticReuse.conversation_id, first.conversation_id);
  assert.equal(automaticReuse.project_conversation_reused, true);
  assert.equal(calls.create, 1);
});

test('an explicit conversation can establish a new project binding', async (t) => {
  const conversationId = 'conversation_existing';
  const calls = { create: 0, submit: 0 };
  const { manager, workspace } = makeFixture(t, {
    createNativeConversation: async () => { calls.create += 1; },
    inspectNativeConversation: async ({ conversationId: requestedId }) => ({
      ok: true, conversation_id: requestedId, workspace, agent: 'codex',
    }),
    submitNativeMessage: async ({ conversationId: requestedId }) => {
      calls.submit += 1;
      return {
        ok: true, conversation_id: requestedId,
        turn_id: `turn_explicit_${calls.submit}`, msg_id: `message_explicit_${calls.submit}`,
      };
    },
    readNativeTurnProgress: async ({ conversationId: requestedId, turnId, msgId }) => ({
      ok: true, conversation_id: requestedId, turn_id: turnId, msg_id: msgId,
      turn_confirmed: true, runtime_state: 'idle', status: 'finish',
      last_assistant_text: 'Explicit project binding result',
    }),
  });
  const first = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'codex', project_key: 'explicit-first', conversation_id: conversationId,
    prompt: 'Bind this existing conversation', workspace,
  });
  await manager._run(first);
  assert.equal(first.status, 'completed');
  assert.equal(first.project_conversation_reused, false);

  const second = submitWithoutScheduling(manager, {
    backend: 'aionui', project_key: 'explicit-first',
    prompt: 'Reuse the explicit binding', workspace,
  });
  assert.equal(second.conversation_id, conversationId);
  assert.equal(second.agent, 'codex');
  assert.equal(second.project_conversation_reused, true);
  await manager._run(second);
  assert.deepEqual(calls, { create: 0, submit: 2 });
});

test('same-project queued tasks serialize and create one conversation', async (t) => {
  const { calls, api } = makeCompletingNativeApi();
  const { manager, workspace } = makeFixture(t, api);
  manager.submit({
    backend: 'aionui', agent: 'codex', project_key: 'concurrent-project',
    prompt: 'First queued project task', workspace,
  });
  const secondSubmit = manager.submit({
    backend: 'aionui', agent: 'codex', project_key: 'concurrent-project',
    prompt: 'Second queued project task', workspace,
  });

  const second = await manager.waitForTerminal(secondSubmit.task.id, 2_000);
  assert.equal(second.status, 'completed');
  assert.equal(second.project_conversation_reused, true);
  assert.equal(calls.create, 1);
  assert.equal(calls.submit, 2);
});

test('idempotent project submit returns the original task without a second creation', async (t) => {
  const { calls, api } = makeCompletingNativeApi();
  const { manager, workspace } = makeFixture(t, api);
  const options = {
    backend: 'aionui', agent: 'codex', project_key: 'idempotent-project',
    prompt: 'Submit exactly once', workspace, idempotency_key: 'project-once',
  };
  const first = submitWithoutScheduling(manager, options);
  const replay = manager.submit(options);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.task.id, first.id);
  assert.equal(manager.store.all().length, 1);
  await manager._run(first);
  assert.equal(calls.create, 1);
});

test('project mappings isolate agents and require an agent when selection is ambiguous', (t) => {
  const { manager, workspace } = makeFixture(t, {});
  for (const [agent, conversationId, taskId] of [
    ['codex', 'conversation_codex', 'task_codex'],
    ['claude', 'conversation_claude', 'task_claude'],
  ]) {
    assert.equal(manager.store.claimProjectSession({
      projectKey: 'multi-agent', workspace, agent, taskId,
    }).status, 'claimed');
    assert.equal(manager.store.bindProjectSession({
      projectKey: 'multi-agent', workspace, agent, taskId, conversationId,
    }).ok, true);
  }
  assert.equal(manager.store.getProjectSession('multi-agent', workspace, 'codex').conversation_id, 'conversation_codex');
  assert.equal(manager.store.getProjectSession('multi-agent', workspace, 'claude').conversation_id, 'conversation_claude');
  assert.throws(
    () => manager.submit({ backend: 'aionui', project_key: 'multi-agent', prompt: 'Choose agent', workspace }),
    (err) => err.code === 'bad_request' && /多个 Agent/u.test(err.message),
  );
});

test('a prior create attempt fails uncertain before reusing a completed project conversation', async (t) => {
  const { calls, api } = makeCompletingNativeApi();
  const { manager, workspace } = makeFixture(t, api);
  const completed = submitWithoutScheduling(manager, {
    backend: 'aionui',
    agent: 'codex',
    project_key: 'isfai',
    prompt: 'Completed project task',
    workspace,
  });
  await manager._run(completed);

  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    agent: 'codex',
    project_key: 'isfai',
    prompt: 'Do not reuse after an uncertain create attempt',
    workspace,
  });
  task.native_create_attempted = true;
  task.conversation_id = null;
  task.project_conversation_reused = false;
  manager.store.save(task);
  const callsAfterCompletedTask = { ...calls };

  await manager._runPairedNative(task);

  assert.deepEqual(calls, callsAfterCompletedTask);
  assert.equal(task.conversation_id, null);
  assert.equal(task.project_conversation_reused, false);
  assert.equal(task.status, 'failed');
  assert.match(task.error, /FAILED_UNCERTAIN_NEEDS_MANUAL_RECONCILIATION \(CREATE_PREVIOUSLY_ATTEMPTED_WITHOUT_ID\)/u);
  assert.equal(task.aionui_status.state, 'uncertain');
});

test('different project keys or workspaces create separate native conversations', async (t) => {
  const { calls, api } = makeCompletingNativeApi();
  const { manager, workspace } = makeFixture(t, api);
  const otherWorkspace = path.join(path.dirname(workspace), 'other-workspace');
  fs.mkdirSync(otherWorkspace, { recursive: true });

  const first = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'codex', project_key: 'isfai',
    prompt: 'Project A task', workspace,
  });
  await manager._run(first);
  const otherProject = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'codex', project_key: 'another-project',
    prompt: 'Different project task', workspace,
  });
  await manager._run(otherProject);
  const otherWorkspaceTask = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'codex', project_key: 'isfai',
    prompt: 'Different workspace task', workspace: otherWorkspace,
  });
  await manager._run(otherWorkspaceTask);

  assert.equal(otherProject.project_conversation_reused, false);
  assert.equal(otherWorkspaceTask.project_conversation_reused, false);
  assert.notEqual(otherProject.conversation_id, first.conversation_id);
  assert.notEqual(otherWorkspaceTask.conversation_id, first.conversation_id);
  assert.deepEqual(calls, { create: 3, inspect: 3, submit: 3, progress: 3 });
});

test('invalid project keys and codex_cli project keys are rejected', (t) => {
  const { manager, workspace } = makeFixture(t, {});
  assert.throws(
    () => manager.submit({ backend: 'aionui', project_key: 'bad/key', prompt: 'Invalid key', workspace }),
    (err) => err.code === 'bad_request' && /project_key/u.test(err.message) && !err.stack.includes('INVALID_PROJECT_KEY'),
  );
  assert.throws(
    () => manager.submit({ backend: 'codex_cli', project_key: 'isfai', prompt: 'CLI key', workspace }),
    (err) => err.code === 'bad_request' && /project_key/u.test(err.message),
  );
});

test('codex_cli without project_key queues offline and explicit project_key is rejected', async (t) => {
  const { manager, workspace } = makeFixture(t, {});
  // Prevent the background scheduler from ever invoking runCodex in this test.
  manager._schedule = () => {};

  const result = await callTool('submit_task', {
    backend: 'codex_cli',
    prompt: 'Offline Codex CLI compatibility regression',
    workspace,
  }, { manager, cfg: manager.cfg });

  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.backend, 'codex_cli');
  assert.equal(result.structuredContent.status, 'queued');
  assert.equal(manager.running.size, 0);
  assert.equal(manager.store.all().length, 1);
  const indexedTask = await callTool('submit_task', {
    backend: 'codex_cli',
    deliverable_project: 'isfai',
    prompt: 'Offline Codex CLI task with a delivery index project',
    workspace,
  }, { manager, cfg: manager.cfg });
  assert.equal(indexedTask.isError, false);
  assert.equal(indexedTask.structuredContent.deliverable_project, 'isfai');
  assert.equal(manager.store.all().length, 2);
  assert.throws(
    () => manager.submit({
      backend: 'codex_cli', project_key: 'isfai',
      prompt: 'Explicit project key must be rejected', workspace,
    }),
    (err) => err.code === 'bad_request' && /project_key/u.test(err.message),
  );
});

test('MCP omits undefined project_key when submitting a task', async () => {
  let submittedOptions;
  const task = { id: 'task_offline', status: 'queued', backend: 'codex_cli' };
  const manager = {
    submit(options) {
      submittedOptions = options;
      return { task, duplicate: false };
    },
    view(value) { return value; },
  };

  const result = await callTool('submit_task', {
    backend: 'codex_cli',
    prompt: 'Verify MCP omits undefined field',
  }, { manager, cfg: {} });

  assert.equal(result.isError, false);
  assert.equal(submittedOptions.backend, 'codex_cli');
  assert.equal(Object.hasOwn(submittedOptions, 'project_key'), false);
});

test('MCP forwards project_key and returns the project reuse state', async () => {
  let submittedOptions;
  const task = { id: 'task_project', status: 'completed', backend: 'aionui' };
  const manager = {
    submit(options) {
      submittedOptions = options;
      return { task, duplicate: false };
    },
    view() {
      return {
        task_id: task.id,
        status: task.status,
        project_key: 'mcp-project',
        project_conversation_reused: true,
      };
    },
  };
  const result = await callTool('submit_task', {
    prompt: 'Use a project mapping', project_key: 'mcp-project', backend: 'aionui',
  }, { manager, cfg: {} });

  assert.equal(submittedOptions.project_key, 'mcp-project');
  assert.equal(result.structuredContent.project_key, 'mcp-project');
  assert.equal(result.structuredContent.project_conversation_reused, true);
});

test('MCP exposes the safe optional project_key schema', () => {
  const schema = MCP_TOOLS.find((tool) => tool.name === 'submit_task').inputSchema;
  assert.equal(schema.properties.project_key.type, 'string');
  assert.equal(schema.properties.project_key.pattern, '^[A-Za-z0-9._-]{1,80}$');
  assert.equal(schema.properties.project_key.maxLength, 80);
  assert.equal(schema.required.includes('project_key'), false);
  assert.equal(schema.properties.deliverable_project.pattern, '^[A-Za-z0-9._-]{1,80}$');
  assert.equal(schema.required.includes('deliverable_project'), false);
});

test('MCP submit_task forwards the ChatGPT conversation id so dispatch can use the binding', async () => {
  let submittedOptions;
  const task = { id: 'task_bound', status: 'queued', backend: 'aionui' };
  const manager = {
    submit(options) {
      submittedOptions = options;
      return { task, duplicate: false };
    },
    view(value) { return value; },
  };
  const result = await callTool('submit_task', {
    prompt: 'Use the bound conversation',
    chatgpt_conversation_id: 'chatgpt_conversation_A1234567',
  }, { manager, cfg: {} });

  assert.equal(result.isError, false);
  assert.equal(submittedOptions.chatgpt_conversation_id, 'chatgpt_conversation_A1234567');
  // 没传就不该凭空造一个字段，否则绑定解析会以为调用方指定过。
  const omitted = await callTool('submit_task', { prompt: 'No chat id' }, { manager, cfg: {} });
  assert.equal(omitted.isError, false);
  assert.equal(Object.hasOwn(submittedOptions, 'chatgpt_conversation_id'), false);
});

test('submit_task schema promises no implicit Codex default', () => {
  const tool = MCP_TOOLS.find((item) => item.name === 'submit_task');
  assert.equal(tool.inputSchema.properties.chatgpt_conversation_id.type, 'string');
  assert.equal(tool.inputSchema.required.includes('chatgpt_conversation_id'), false);
  assert.doesNotMatch(tool.description, /默认新建并持久化 Codex 会话|默认 codex/u);
  assert.match(tool.description, /不会默认使用 Codex/u);
});

test('bridge_info and list_agents report the paired native Codex route when AionCore context is absent', async () => {
  const ctx = {
    manager: { running: new Map() },
    cfg: {
      execution: { backend: 'aionui' }, defaultWorkspace: '/work', allowedWorkspaceRoots: ['/work'],
      codex: { command: 'codex', sandbox: 'workspace-write', networkAccess: true },
    },
    getPairedAionUiStatus: async () => ({ authenticated: true, http_status: 200, mode: 'desktopPairing' }),
    getAionUiNativeAgentCatalog: async () => ({
      ok: false, registry_complete: false, error_code: 'AGENT_CATALOG_SESSION_UNAVAILABLE',
    }),
    aionuiRuntimeReady: () => ({ ready: false, missing: ['AIONUI_BASE_URL'], helper_exists: true }),
    listAionUiAgents: async () => {
      const error = new Error('missing runtime context');
      error.code = 'runtime_context_unavailable';
      throw error;
    },
  };
  const info = await callTool('bridge_info', {}, ctx);
  assert.equal(info.structuredContent.aionui.available, true);
  assert.equal(info.structuredContent.aionui.runtime_context_available, false);
  assert.equal(info.structuredContent.aionui.native_session_available, true);
  assert.deepEqual(info.structuredContent.aionui.availability_sources, {
    aioncore_runtime: false,
    desktop_pairing_native: true,
  });

  const agents = await callTool('list_agents', {}, ctx);
  assert.equal(agents.isError, false);
  assert.equal(agents.structuredContent.registry_complete, false);
  // 配对原生路径对 codex 与 claude 都可用，目录不可验证时列出这两项。
  assert.deepEqual(agents.structuredContent.agents.map((agent) => agent.agent), ['codex', 'claude']);
  assert.equal(agents.structuredContent.agents[0].actual_availability, true);
  assert.equal(agents.structuredContent.agents[0].availability_source, 'native_session');
});

test('an uncertain native session creation fails without sending', async (t) => {
  const calls = { create: 0, send: 0 };
  const { manager, workspace } = makeFixture(t, {
    createNativeConversation: async () => {
      calls.create += 1;
      return { ok: false, code: 'CREATE_RESULT_UNCERTAIN' };
    },
    submitNativeMessage: async () => { calls.send += 1; },
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    agent: 'codex',
    prompt: 'Do not send when creation is uncertain',
    workspace,
  });

  await manager._run(task);

  assert.deepEqual(calls, { create: 1, send: 0 });
  assert.equal(task.status, 'failed');
  assert.match(task.error, /FAILED_UNCERTAIN_NEEDS_MANUAL_RECONCILIATION \(CREATE_RESULT_UNCERTAIN\)/u);
  assert.equal(task.aionui_status.state, 'uncertain');
});

test('a prior create attempt without a conversation ID is never retried', async (t) => {
  const calls = { create: 0, send: 0 };
  const { manager, workspace } = makeFixture(t, {
    createNativeConversation: async () => { calls.create += 1; },
    submitNativeMessage: async () => { calls.send += 1; },
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    agent: 'codex',
    prompt: 'Do not retry an uncertain creation',
    workspace,
  });
  task.native_create_attempted = true;
  task.conversation_id = null;
  manager.store.save(task);

  await manager._runPairedNative(task);

  assert.deepEqual(calls, { create: 0, send: 0 });
  assert.equal(task.status, 'failed');
  assert.match(task.error, /FAILED_UNCERTAIN_NEEDS_MANUAL_RECONCILIATION \(CREATE_PREVIOUSLY_ATTEMPTED_WITHOUT_ID\)/u);
  assert.equal(task.aionui_status.state, 'uncertain');
});

test('a persisted send attempt without an accepted turn is never resent', async (t) => {
  const calls = { inspect: 0, submit: 0, progress: 0 };
  const { manager, workspace } = makeFixture(t, {
    inspectNativeConversation: async () => { calls.inspect += 1; },
    submitNativeMessage: async () => { calls.submit += 1; },
    readNativeTurnProgress: async () => { calls.progress += 1; },
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    conversation_id: 'conversation_1234',
    prompt: 'Do not send this twice',
    workspace,
  });
  task.native_send_attempted = true;
  manager.store.save(task);

  await manager._run(task);

  assert.deepEqual(calls, { inspect: 0, submit: 0, progress: 0 });
  assert.equal(task.status, 'failed');
  assert.match(task.error, /FAILED_UNCERTAIN_NEEDS_MANUAL_RECONCILIATION/u);
  assert.equal(task.aionui_status.native_error_code, 'RECOVERED_WITHOUT_ACCEPTED_TURN_ID');
});

test('parent_task_id is recorded as continuation causality and validated against real tasks', async (t) => {
  const { manager, workspace } = makeFixture(t, {});
  const parent = submitWithoutScheduling(manager, {
    backend: 'aionui', conversation_id: 'conversation_1234', prompt: 'Round one', workspace,
  });
  const child = submitWithoutScheduling(manager, {
    backend: 'aionui', conversation_id: 'conversation_1234', prompt: 'Round two', workspace,
    parent_id: parent.id,
  });
  assert.equal(child.parent_id, parent.id);
  assert.equal(manager.view(child).parent_task_id, parent.id);

  // 指向不存在的任务必须拒绝，否则「续派因果」里会混进无法核对的行。
  assert.throws(
    () => manager.submit({ backend: 'aionui', prompt: 'Orphan', workspace, parent_id: 'task_does_not_exist_1234' }),
    /parent_task_id 指向的任务不存在/u,
  );
  assert.throws(
    () => manager.submit({ backend: 'aionui', prompt: 'Bad id', workspace, parent_id: 'nope' }),
    /parent_task_id 格式不合法/u,
  );
});

test('an AionUi task with no agent and no target conversation never defaults to Codex', async (t) => {
  // 这里过去是 `resolveAionUiAgent(this.cfg, task.agent || 'codex')`：一条既没
  // 指明 Agent 也没有目标会话的任务，会被悄悄当成 Codex 去新建项目会话。
  let listedWith = null;
  const { manager, workspace } = makeFixture(t, {
    aionuiRuntimeReady: () => ({ ready: true, missing: [], helper_exists: true }),
    listAionUiAgents: async () => {
      listedWith = 'called';
      return [];
    },
    createAionUiConversation: async () => {
      throw new Error('must not create a conversation without an explicit agent');
    },
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    prompt: 'No agent, no conversation',
    workspace,
  });
  await assert.rejects(
    () => manager._runAionUi(task, 'No agent, no conversation'),
    (error) => error.code === 'agent_required' && /不会默认使用 Codex/u.test(error.message),
  );
  // 拒绝发生在解析 Agent 之前，连 Agent 清单都不该被判成「就是 Codex」。
  assert.equal(listedWith, null);
  assert.equal(task.agent, null);
});

test('a task with no agent and no conversation is refused for its identity, not for missing runtime', async (t) => {
  // 生产 Bridge 由 LaunchAgent 启动，进程里没有 AIONUI_* 变量。此时一条既没
  // Agent 也没目标会话的任务，报错必须是 agent_required（任务本身不合法），
  // 而不是 runtime_context_unavailable（这台机器的环境问题）——后者会把调用方
  // 引去查环境，而真正的修法是补上 Agent。
  const { manager, workspace } = makeFixture(t, {
    aionuiRuntimeReady: () => ({ ready: false, missing: ['AIONUI_BASE_URL'], helper_exists: true }),
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    prompt: 'No agent, no conversation, no runtime context',
    workspace,
  });
  await assert.rejects(
    () => manager._runAionUi(task, 'No agent, no conversation'),
    (error) => error.code === 'agent_required',
  );
});

test('a task with an agent still reports the missing runtime context, not a silently defaulted agent', async (t) => {
  // 顺序调整不能把运行时检查整个跳过：有 Agent、没有会话时，环境缺失仍要如实
  // 报 runtime_context_unavailable，也不能偷偷建会话。
  let created = 0;
  const { manager, workspace } = makeFixture(t, {
    aionuiRuntimeReady: () => ({ ready: false, missing: ['AIONUI_BASE_URL'], helper_exists: true }),
    createAionUiConversation: async () => {
      created += 1;
      return { conversation_id: 'conversation_should_not_exist' };
    },
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    agent: 'claude',
    prompt: 'Agent given, runtime missing',
    workspace,
  });
  await assert.rejects(
    () => manager._runAionUi(task, 'Agent given, runtime missing'),
    (error) => error.code === 'runtime_context_unavailable',
  );
  assert.equal(created, 0);
});

test('tool call outcomes from a finished turn are persisted, because a finished turn alone proves nothing', async (t) => {
  // 现场任务 `task_20261120014941_ad08f9` 的教训：摘要里原样写着「会把『写入
  // 被拒绝但回合结束』排进普通完成回传」，而那一轮实际改了 9 个文件。判定
  // 业务结果必须有结构化旁证，旁证就必须先落盘、并且在 get_task 里看得到。
  const { manager, workspace } = makeFixture(t, {
    inspectNativeConversation: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, workspace, agent: 'claude' }),
    submitNativeMessage: async ({ conversationId }) => ({
      ok: true, conversation_id: conversationId, turn_id: 'turn_tools', msg_id: 'msg_tools',
    }),
    readNativeTurnProgress: async ({ conversationId }) => ({
      ok: true, conversation_id: conversationId, turn_id: 'turn_tools',
      turn_confirmed: true, runtime_state: 'idle', status: 'finish',
      last_assistant_text: '改好了。',
      turn_tool_calls: [
        { name: 'Read', status: 'completed' },
        { name: 'Write src/a.mjs', status: 'completed' },
        { name: 'Write src/b.mjs', status: 'error' },
      ],
    }),
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'claude', conversation_id: 'conversation_tools',
    prompt: '修这两处', workspace,
  });
  await manager._run(task);

  assert.equal(task.status, 'completed');
  assert.deepEqual(task.aionui_turn_tools.map((call) => call.status), ['completed', 'completed', 'error']);
  const view = manager.view(task);
  assert.equal(view.aionui_turn_tools.total, 3);
  assert.deepEqual(view.aionui_turn_tools.failed, [{ name: 'Write src/b.mjs', status: 'error' }]);
  // 工具失败不改写任务状态：回合确实结束了。它只影响「业务结果是否达成」的表述。
  assert.equal(view.status, 'completed');
});

test('a finished turn with no tool records says so instead of implying none failed', async (t) => {
  const { manager, workspace } = makeFixture(t, {
    inspectNativeConversation: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, workspace, agent: 'claude' }),
    submitNativeMessage: async ({ conversationId }) => ({
      ok: true, conversation_id: conversationId, turn_id: 'turn_notools', msg_id: 'msg_notools',
    }),
    readNativeTurnProgress: async ({ conversationId }) => ({
      ok: true, conversation_id: conversationId, turn_id: 'turn_notools',
      turn_confirmed: true, runtime_state: 'idle', status: 'finish',
      last_assistant_text: '看不到工具记录。',
    }),
  });
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', agent: 'claude', conversation_id: 'conversation_notools',
    prompt: '看看', workspace,
  });
  await manager._run(task);
  assert.equal(manager.view(task).aionui_turn_tools, null);
});

// ---- 请求目录 ≠ 会话工作目录：报错必须指向请求侧 ----------------------------
// 真实发生过：把一个子目录当作 workspace 提交给一个工作目录在父目录的会话，
// 预检拒绝时报的是「与请求不一致或不在白名单内」，读起来像白名单没配好。
// 白名单判定本身是子目录包含、会通过；真正不通过的是精确相等。

function subdirFixture(t) {
  const fixture = makeFixture(t, {});
  const subdir = path.join(fixture.workspace, 'acceptance-20261123');
  fs.mkdirSync(subdir, { recursive: true });
  return { ...fixture, subdir };
}

test('a requested subdirectory is refused as a request mismatch, not as an allowlist failure', async (t) => {
  const { manager, workspace, subdir } = subdirFixture(t);
  manager.nativeApi = {
    inspectNativeConversation: async ({ conversationId }) => ({
      ok: true, conversation_id: conversationId, workspace, agent: 'codex',
    }),
    submitNativeMessage: async () => { throw new Error('must not send'); },
  };
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', conversation_id: 'conversation_subdir', prompt: '实现模块', workspace: subdir,
  });
  await manager._run(task);

  assert.equal(task.status, 'failed');
  assert.equal(task.aionui_status.state, 'preflight_failed');
  assert.equal(task.aionui_status.native_error_code, 'WORKSPACE_MISMATCH');
  assert.equal(task.aionui_status.native_send_attempted, false);
  assert.match(task.error, /不相等/u);
  assert.match(task.error, /不可由单条消息覆盖/u);
  // 子目录本身是在允许范围内的：错误措辞不能把它说成白名单问题。
  assert.doesNotMatch(task.error, /不在桥接白名单内/u);
});

test('a workspace outside the allowlist is still reported as WORKSPACE_REJECTED', async (t) => {
  const { manager, workspace } = makeFixture(t, {});
  const outside = fs.mkdtempSync(path.join(process.cwd(), '.outside-workspace-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  manager.nativeApi = {
    // 会话真实工作目录在允许范围外：这是配置问题，应当保留原来的错误码。
    inspectNativeConversation: async ({ conversationId }) => ({
      ok: true, conversation_id: conversationId, workspace: outside, agent: 'codex',
    }),
    submitNativeMessage: async () => { throw new Error('must not send'); },
  };
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', conversation_id: 'conversation_outside', prompt: '任意任务', workspace,
  });
  await manager._run(task);

  assert.equal(task.status, 'failed');
  assert.equal(task.aionui_status.native_error_code, 'WORKSPACE_REJECTED');
  assert.match(task.error, /不在桥接白名单内/u);
});

test('binding_context is a read-only tool that never claims to know the caller', async () => {
  const tool = MCP_TOOLS.find((item) => item.name === 'binding_context');
  assert.ok(tool, '没有只读绑定视图，ChatGPT 只能靠猜');
  assert.doesNotMatch(tool.description, /会新建|默认创建/u);
  assert.match(tool.description, /不改任何绑定/u);
  assert.equal(tool.inputSchema.required, undefined);

  const asked = [];
  const manager = {
    browserReturn: {
      describeBindingsForMcp(input) {
        asked.push(input);
        return { ok: true, caller_identity: { available: false }, bound_count: 0, bindings: [] };
      },
    },
  };
  const result = await callTool('binding_context', { resolve: true }, { manager, cfg: {} });
  assert.equal(result.isError, false);
  assert.deepEqual(asked, [{ chatgpt_conversation_id: undefined, resolve: true }]);

  // 没启用浏览器扩展回传时如实报错，而不是返回一份空列表让调用方以为「没绑定」。
  const unavailable = await callTool('binding_context', {}, { manager: {}, cfg: {} });
  assert.equal(unavailable.isError, true);
  assert.match(unavailable.structuredContent.error, /浏览器扩展/u);
});

test('the published submit_task schema tells the model round one needs no ids at all', () => {
  const tool = MCP_TOOLS.find((item) => item.name === 'submit_task');
  assert.match(tool.description, /用户刚在哪条已绑定对话里亲手发过消息/u);
  assert.match(tool.inputSchema.properties.chatgpt_conversation_id.description, /首轮派发留空即可/u);
  // 父任务是续派的首选来源，schema 里必须说清楚。
  assert.match(tool.inputSchema.properties.parent_task_id.description, /不用「哪个标签开着」去猜/u);
});

test('initialize instructions state the first-round contract before any tool is called', async () => {
  const initialized = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, {});
  const { instructions } = initialized.result;
  assert.match(instructions, /首轮派发不需要任何技术 ID/u);
  assert.match(instructions, /不会静默新建 Codex 会话/u);
  assert.match(instructions, /binding_context/u);
  // 客户端据此判断要不要重新拉工具列表；这个字段本身是事实，不能随手打开。
  assert.equal(initialized.result.capabilities.tools.listChanged, false);
});

test('bridge_info carries the routing contract for clients whose tool schema is stale', async () => {
  // 连接器可能缓存着旧版 submit_task 描述（例如旧描述说默认新建 Codex 会话），
  // 服务端再改工具描述对那份缓存没有影响。bridge_info 是老连接器也认识的工具，
  // 把真实契约写在这里，模型读一次就知道首轮不该放弃或改派。
  const info = await callTool('bridge_info', {}, {
    manager: { running: new Map(), mcpTransport: { tools_list_count: 0 } },
    cfg: {
      execution: { backend: 'aionui' }, defaultWorkspace: '/work', allowedWorkspaceRoots: ['/work'],
      codex: { command: 'codex', sandbox: 'workspace-write', networkAccess: true },
    },
    getPairedAionUiStatus: async () => ({ authenticated: false, http_status: 401 }),
    getAionUiNativeAgentCatalog: async () => ({ ok: false }),
    aionuiRuntimeReady: () => ({ ready: false, missing: ['AIONUI_BASE_URL'], helper_exists: true }),
  });
  const contract = info.structuredContent.routing_contract;
  assert.equal(contract.first_round_needs_no_ids, true);
  assert.equal(contract.never_defaults_to, 'codex');
  assert.equal(contract.precedence[0], 'explicit chatgpt_conversation_id');
  assert.match(contract.precedence[2], /亲手发过消息/u);
  assert.equal(info.structuredContent.mcp_transport.tools_list_count, 0, '传输观测原样透出，不改写');
});

// ---- 工作目录内含 Bridge 自身数据目录：收集不能静默 unknown -------------------
// 2026-11-26 两条真实任务（task_20261126011434_2ed26a、task_20261126013842_429df1）
// 都写了文件却报 artifacts=[] 且 artifact_collection_status=unknown。

function makeRepoRootFixture(t) {
  // 工作目录就是 Bridge 仓库根，dataDir 在它内部——和本机实际配置同形。
  const repoRoot = fs.mkdtempSync(path.join(process.cwd(), '.native-task-repo-root-'));
  const dataDir = path.join(repoRoot, 'data');
  const workspace = path.join(repoRoot, 'src-workspace');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(workspace);
  for (let i = 0; i < 6000; i += 1) fs.writeFileSync(path.join(dataDir, `ledger-${i}.json`), '{}');
  for (let i = 0; i < 40; i += 1) fs.writeFileSync(path.join(repoRoot, `source-${i}.mjs`), 'export {};\n');
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const cfg = {
    dataDir,
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [repoRoot],
    execution: { backend: 'aionui', timeoutSeconds: 10, maxTimeoutSeconds: 60, maxConcurrentPerWorkspace: 1 },
    aionui: { pollIntervalMs: 500 },
    artifacts: { ignoreDirs: [] },
  };
  return { manager: new TaskManager(cfg, {}), repoRoot, workspace, dataDir };
}

test('a task whose workspace contains the Bridge dataDir still reports its real output', (t) => {
  const { manager, repoRoot } = makeRepoRootFixture(t);
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'repo-root artifact fixture', workspace: repoRoot,
  });
  task.status = 'running';
  task.started_at = new Date(Date.now() - 1000).toISOString();
  task.artifact_baseline = snapshotWorkspaceFiles({ workspace: repoRoot, cfg: manager.cfg });
  assert.equal(task.artifact_baseline.status, 'complete', 'dataDir 吃掉扫描预算就会让整条链路失败');
  task.artifact_baseline_status = task.artifact_baseline.status;
  manager.store.save(task);

  fs.mkdirSync(path.join(repoRoot, 'artifact-collection-report-20261126'));
  fs.writeFileSync(path.join(repoRoot, 'artifact-collection-report-20261126', 'DIAGNOSIS.md'), '# report\n');
  manager._finalizeAionUi(task, { status: 'completed', summary: 'wrote report' });

  const view = manager.view(task);
  assert.equal(view.artifact_collection_status, 'ready', JSON.stringify(view.artifact_collection_reason));
  assert.equal(view.artifact_collection_reason, null);
  assert.deepEqual(view.artifacts.map((item) => item.path), ['artifact-collection-report-20261126/DIAGNOSIS.md']);
  assert.equal(view.artifacts.some((item) => item.path.startsWith('data/')), false,
    '任务台账不是本任务的产出，不能进 artifacts');
});

test('an incomplete baseline turns into a named reason, not a bare unknown', (t) => {
  const { manager, repoRoot } = makeRepoRootFixture(t);
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'incomplete baseline fixture', workspace: repoRoot,
  });
  task.status = 'running';
  task.started_at = new Date(Date.now() - 1000).toISOString();
  // 真实故障的形状：基线在旧配置下没拍全。
  task.artifact_baseline = { status: 'incomplete', files: [], reason: 'scan_entry_budget_exceeded' };
  task.artifact_baseline_status = 'incomplete';
  manager.store.save(task);
  fs.writeFileSync(path.join(repoRoot, 'late-output.txt'), 'output');
  manager._finalizeAionUi(task, { status: 'completed', summary: 'done' });

  const view = manager.view(task);
  assert.equal(view.artifact_collection_status, 'unknown');
  assert.equal(view.artifact_collection_reason, 'baseline_incomplete baseline=scan_entry_budget_exceeded');
  assert.deepEqual(view.artifacts, []);
});

test('an unavailable task-start snapshot names the workspace cause', (t) => {
  const { manager, repoRoot } = makeRepoRootFixture(t);
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'unavailable baseline fixture', workspace: repoRoot,
  });
  task.status = 'running';
  task.started_at = new Date(Date.now() - 1000).toISOString();
  task.artifact_baseline = {
    status: 'unavailable', files: [], reason: 'workspace_unavailable_or_outside_allowed_roots',
  };
  task.artifact_baseline_status = 'unavailable';
  manager.store.save(task);
  manager._finalizeAionUi(task, { status: 'completed', summary: 'done' });

  const view = manager.view(task);
  assert.equal(view.artifact_collection_status, 'unknown');
  assert.equal(view.artifact_collection_reason,
    'baseline_workspace_unavailable baseline=workspace_unavailable_or_outside_allowed_roots');
});

test('a task-end scan that exceeds its budget says which budget', (t) => {
  const { manager, repoRoot } = makeRepoRootFixture(t);
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'task-end budget fixture', workspace: repoRoot,
  });
  task.status = 'running';
  task.started_at = new Date(Date.now() - 1000).toISOString();
  task.artifact_baseline = snapshotWorkspaceFiles({ workspace: repoRoot, cfg: manager.cfg });
  assert.equal(task.artifact_baseline.status, 'complete');
  task.artifact_baseline_status = 'complete';
  manager.store.save(task);

  // 结束时扫描预算被顶到：条目上限设成 1，任何目录都扫不完。
  manager.cfg.artifacts.maxScanEntries = 1;
  fs.writeFileSync(path.join(repoRoot, 'late.txt'), 'x');
  manager._finalizeAionUi(task, { status: 'completed', summary: 'done' });

  const view = manager.view(task);
  assert.equal(view.artifact_collection_status, 'unknown');
  assert.equal(view.artifact_collection_reason, 'current_scan_incomplete scan=scan_entry_budget_exceeded');
  assert.deepEqual(view.artifacts, []);
});

test('an unfinished task reports task_not_completed rather than a silent unknown', (t) => {
  const { manager, repoRoot } = makeRepoRootFixture(t);
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'failed fixture', workspace: repoRoot,
  });
  task.status = 'running';
  task.started_at = new Date(Date.now() - 1000).toISOString();
  task.artifact_baseline = snapshotWorkspaceFiles({ workspace: repoRoot, cfg: manager.cfg });
  task.artifact_baseline_status = 'complete';
  manager.store.save(task);
  fs.writeFileSync(path.join(repoRoot, 'partial.txt'), 'partial');
  manager._finalizeAionUi(task, { status: 'failed', error: 'fixture failure' });

  const view = manager.view(task);
  assert.equal(view.artifact_collection_status, 'not_completed');
  assert.equal(view.artifact_collection_reason, 'task_not_completed');
  assert.deepEqual(view.artifacts, []);
});

test('a historical unknown task without a stored reason is marked as such, not invented', (t) => {
  const { manager, repoRoot } = makeRepoRootFixture(t);
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'legacy fixture', workspace: repoRoot,
  });
  task.status = 'running';
  task.started_at = new Date(Date.now() - 1000).toISOString();
  task.artifact_baseline = snapshotWorkspaceFiles({ workspace: repoRoot, cfg: manager.cfg });
  task.artifact_baseline_status = 'complete';
  manager.store.save(task);
  manager._finalizeAionUi(task, { status: 'completed', summary: 'done' });
  // 模拟修复前写的旧记录：状态有、原因没有。
  delete task.artifact_collection_reason;
  task.artifact_collection_status = 'unknown';

  assert.equal(manager.view(task).artifact_collection_reason, 'reason_not_recorded_for_legacy_task');
});

test('a repo-root workspace task is listed and readable through get_task and get_artifact', async (t) => {
  const { manager, repoRoot } = makeRepoRootFixture(t);
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'repo-root readback fixture', workspace: repoRoot,
  });
  task.status = 'running';
  task.started_at = new Date(Date.now() - 1000).toISOString();
  task.artifact_baseline = snapshotWorkspaceFiles({ workspace: repoRoot, cfg: manager.cfg });
  task.artifact_baseline_status = task.artifact_baseline.status;
  manager.store.save(task);

  const payload = 'REPLY-CORRELATION-20261126\n47\n2209\n';
  fs.mkdirSync(path.join(repoRoot, 'reply-correlation-retest-20261126'));
  fs.writeFileSync(path.join(repoRoot, 'reply-correlation-retest-20261126', 'r1.txt'), payload);
  manager._finalizeAionUi(task, { status: 'completed', summary: 'wrote r1' });

  const listed = await callTool('get_task', { task_id: task.id }, { manager, cfg: manager.cfg });
  assert.equal(listed.structuredContent.artifact_collection_status, 'ready');
  assert.equal(listed.structuredContent.artifact_collection_reason, null);
  assert.deepEqual(listed.structuredContent.artifacts.map((item) => item.path),
    ['reply-correlation-retest-20261126/r1.txt']);
  assert.equal(listed.structuredContent.artifacts[0].task_id, task.id);

  const read = await callTool('get_artifact',
    { task_id: task.id, path: 'reply-correlation-retest-20261126/r1.txt' }, { manager, cfg: manager.cfg });
  assert.equal(read.structuredContent.content, payload);
  assert.equal(read.structuredContent.sha256,
    '66f317fa4787eabb92cc9392ac9d075da2696ccc2a80bc1872200cbe2aeba515');
});
