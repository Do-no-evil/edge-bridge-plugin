import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { BridgeWorkerDispatcherAdapter } from '../src/agent-loop-dispatcher-adapter.mjs';

class MockManager {
  constructor(workspace) {
    this.workspace = workspace;
    this.calls = [];
    this.tasksByKey = new Map();
    this.created = new Map();
  }
  submit(options) {
    this.calls.push(options);
    if (this.tasksByKey.has(options.idempotency_key)) return { task: this.tasksByKey.get(options.idempotency_key), duplicate: true };
    const task = {
      id: `worker_round_${this.created.size + 2}`, status: 'queued', backend: options.backend,
      workspace: options.workspace, conversation_id: options.conversation_id, project_key: options.project_key,
      chatgpt_conversation_id: options.chatgpt_conversation_id,
    };
    this.tasksByKey.set(options.idempotency_key, task);
    this.created.set(task.id, options);
    return { task, duplicate: false };
  }
}

async function fixture(t, settings = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-dispatch-adapter-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const cfg = {
    allowedWorkspaceRoots: [workspace],
    agentLoop: {
      autoContinueEnabled: true,
      workspaceAllowlist: [workspace],
      allowedProjectKeys: ['worker_project'],
      ...settings,
    },
  };
  const manager = new MockManager(workspace);
  const adapter = new BridgeWorkerDispatcherAdapter({ cfg, manager });
  const input = {
    task: {
      id: 'worker_task_1234', task_id: 'worker_task_1234', backend: 'aionui', agent: 'codex',
      status: 'completed', workspace, conversation_id: 'worker_conversation_1234', project_key: 'worker_project',
      accepted_native_turn_id: 'worker_turn_1234', accepted_native_msg_id: 'worker_message_1234',
      summary: 'Previous summary', prompt: 'Original worker instruction', timeout_seconds: 60,
      chatgpt_conversation_id: '6afe5581-0910-83e8-b075-d1daee3a4953',
      aionui_status: { awaiting_approval: false },
    },
    event: {
      event_id: 'evt_abcd1234abcd1234abcd1234', task_id: 'worker_task_1234',
      conversation_id: 'worker_conversation_1234', turn_id: 'worker_turn_1234', message_id: 'worker_message_1234',
      project_key: 'worker_project', workspace, outcome: 'completed', evidence: { source_verified: true },
    },
    decision: { decision: 'revise', evidence: ['One acceptance condition is missing.'], next_prompt: 'Add the missing acceptance condition.' },
    prompt: 'Original worker instruction\nReviewer feedback: Add the missing acceptance condition.',
    round: 2,
    idempotency_key: `agent-loop:${crypto.createHash('sha256').update(`worker_task_1234|2|evt_abcd1234abcd1234abcd1234`).digest('hex').slice(0, 48)}`,
  };
  return { workspace, cfg, manager, adapter, input };
}

test('dispatches a revise on the same Worker conversation and project with stable idempotency', async (t) => {
  const f = await fixture(t);
  const first = await f.adapter.dispatch(f.input);
  const duplicate = await f.adapter.dispatch(f.input);
  assert.equal(first.conversation_id, f.input.task.conversation_id);
  assert.equal(first.project_key, f.input.task.project_key);
  assert.equal(duplicate.duplicate, true);
  assert.equal(f.manager.created.size, 1);
  const options = f.manager.calls[0];
  assert.equal(options.agent_loop_role, 'worker');
  assert.equal(options.parent_id, f.input.task.id);
  assert.equal(options.round, 2);
  assert.equal(options.idempotency_key, f.input.idempotency_key);
  assert.equal(options.conversation_id, f.input.task.conversation_id);
  assert.equal(options.project_key, f.input.task.project_key);
  // 续派必须落在父任务那条已核验的 ChatGPT 对话上，不能留给 presence 推断。
  assert.equal(options.chatgpt_conversation_id, f.input.task.chatgpt_conversation_id);
  assert.equal(first.chatgpt_conversation_id, f.input.task.chatgpt_conversation_id);
});

test('refuses to continue a task with no recorded ChatGPT conversation', async (t) => {
  const f = await fixture(t);
  f.input.task.chatgpt_conversation_id = null;
  await assert.rejects(f.adapter.dispatch(f.input), /worker_chatgpt_conversation_missing/u);
  assert.equal(f.manager.calls.length, 0);
});

test('the ChatGPT review switch enables dispatch without the local-model switch', async (t) => {
  const f = await fixture(t, { autoContinueEnabled: false, chatgptReviewAutoContinue: true });
  f.input.decision = {
    decision: 'revise', review_source: 'chatgpt', evidence: ['缺少空数组用例'], next_prompt: '补一个空数组用例',
  };
  const result = await f.adapter.dispatch(f.input);
  assert.equal(result.project_key, f.input.task.project_key);
  assert.equal(f.manager.created.size, 1);
});

test('neither switch lets the other review mode dispatch', async (t) => {
  // 只开本地模型续派时，ChatGPT 审查派不出去。
  const onlyLocal = await fixture(t, { autoContinueEnabled: true, chatgptReviewAutoContinue: false });
  onlyLocal.input.decision = { decision: 'revise', review_source: 'chatgpt', evidence: ['x'], next_prompt: 'y' };
  await assert.rejects(onlyLocal.adapter.dispatch(onlyLocal.input), /opt_in_disabled/u);
  // 只开 ChatGPT 续派时，本地模型审查也派不出去。
  const onlyChatGpt = await fixture(t, { autoContinueEnabled: false, chatgptReviewAutoContinue: true });
  await assert.rejects(onlyChatGpt.adapter.dispatch(onlyChatGpt.input), /opt_in_disabled/u);
  assert.equal(onlyLocal.manager.calls.length + onlyChatGpt.manager.calls.length, 0);
});

test('requires the dispatcher switch, explicit project permission and verified same-turn evidence', async (t) => {
  const disabled = await fixture(t, { autoContinueEnabled: false });
  await assert.rejects(disabled.adapter.dispatch(disabled.input), /opt_in_disabled/u);
  assert.equal(disabled.manager.calls.length, 0);

  const projectDenied = await fixture(t, { allowedProjectKeys: ['another_project'] });
  await assert.rejects(projectDenied.adapter.dispatch(projectDenied.input), /project_not_explicitly_allowed/u);
  assert.equal(projectDenied.manager.calls.length, 0);

  const workspaceDenied = await fixture(t, { workspaceAllowlist: [] });
  await assert.rejects(workspaceDenied.adapter.dispatch(workspaceDenied.input), /workspace_not_allowlisted/u);
  assert.equal(workspaceDenied.manager.calls.length, 0);

  const approval = await fixture(t);
  approval.input.task.aionui_status.awaiting_approval = true;
  await assert.rejects(approval.adapter.dispatch(approval.input), /waiting_for_user_approval/u);
  assert.equal(approval.manager.calls.length, 0);

  const anchor = await fixture(t);
  anchor.input.event.message_id = null;
  await assert.rejects(anchor.adapter.dispatch(anchor.input), /anchor_mismatch/u);
  assert.equal(anchor.manager.calls.length, 0);

  const outcome = await fixture(t);
  outcome.input.event.outcome = 'timeout';
  await assert.rejects(outcome.adapter.dispatch(outcome.input), /verified_completion_event_required/u);
  assert.equal(outcome.manager.calls.length, 0);

  const key = await fixture(t);
  key.input.idempotency_key = `agent-loop:${'b'.repeat(48)}`;
  await assert.rejects(key.adapter.dispatch(key.input), /idempotency_key_invalid/u);
  assert.equal(key.manager.calls.length, 0);

  const rounds = await fixture(t, { maxRounds: 1 });
  await assert.rejects(rounds.adapter.dispatch(rounds.input), /round_limit_reached/u);
  assert.equal(rounds.manager.calls.length, 0);
});

