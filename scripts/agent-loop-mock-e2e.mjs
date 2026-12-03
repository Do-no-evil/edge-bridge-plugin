import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { AgentLoop } from '../src/agent-loop.mjs';
import { AionUiReviewerAdapter } from '../src/agent-loop-reviewer-adapter.mjs';
import { BridgeWorkerDispatcherAdapter } from '../src/agent-loop-dispatcher-adapter.mjs';

class MockBridge extends EventEmitter {
  constructor(rootTask, reviewerResults) {
    super();
    this.tasks = new Map([[rootTask.id, rootTask]]);
    this.results = [...reviewerResults];
    this.calls = [];
    this.byIdempotencyKey = new Map();
    this.store = {
      get: (id) => this.tasks.get(id) || null,
      getProjectSession: () => null,
    };
    this.actualModelCalls = 0;
  }
  view(task) { return { ...task, task_id: task.id }; }
  submit(options) {
    this.calls.push(options);
    if (this.byIdempotencyKey.has(options.idempotency_key)) {
      return { task: this.byIdempotencyKey.get(options.idempotency_key), duplicate: true };
    }
    let task;
    if (options.agent_loop_role === 'reviewer') {
      task = {
        id: `mock_reviewer_${this.calls.filter((call) => call.agent_loop_role === 'reviewer').length}`,
        status: 'completed', backend: 'aionui', agent: options.agent,
        workspace: options.workspace, project_key: options.project_key,
        conversation_id: 'mock_reviewer_conversation_1234', prompt: options.prompt,
        summary: JSON.stringify(this.results.shift()), agent_loop_role: 'reviewer',
      };
    } else {
      task = {
        id: 'mock_worker_round_2', status: 'queued', backend: options.backend,
        agent: options.agent, workspace: options.workspace, conversation_id: options.conversation_id,
        project_key: options.project_key, parent_id: options.parent_id,
        summary: null, finished_at: null, agent_loop_role: 'worker',
        prompt: options.prompt, timeout_seconds: options.timeout_seconds,
        aionui_status: { awaiting_approval: false },
        accepted_native_conversation_id: options.conversation_id,
        accepted_native_turn_id: 'mock_worker_turn_2', accepted_native_msg_id: 'mock_worker_msg_2',
      };
    }
    this.tasks.set(task.id, task);
    this.byIdempotencyKey.set(options.idempotency_key, task);
    this.emit('task', this.view(task));
    return { task, duplicate: false };
  }
  async waitForTerminal(id) { return this.tasks.get(id); }
  cancel(id) {
    const task = this.tasks.get(id);
    if (task?.status === 'queued') task.status = 'cancelled';
  }
}

const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-agent-loop-e2e-'));
const workspace = path.join(root, 'workspace');
await mkdir(workspace);
const cfg = {
  dataDir: path.join(root, 'data'),
  allowedWorkspaceRoots: [workspace],
  agentLoop: {
    mode: 'mock', realReviewEnabled: true, autoContinueEnabled: true,
    maxRounds: 3, maxConcurrent: 1, maxReviews: 10, maxPaidCalls: 2,
    reviewerProjectKey: 'agent-loop-reviewer', reviewerAgent: 'codex', reviewerTimeoutSeconds: 30,
    workspaceAllowlist: [workspace], allowedProjectKeys: ['mock-e2e'],
  },
};
const task = {
  id: 'mock_worker_round_1', status: 'completed', backend: 'aionui', agent: 'codex',
  prompt: 'Worker private instructions stay in the Worker session.', summary: 'Created mock artifact.', workspace,
  conversation_id: 'mock_worker_conversation_1234', accepted_native_conversation_id: 'mock_worker_conversation_1234',
  accepted_native_turn_id: 'mock_worker_turn_1', accepted_native_msg_id: 'mock_worker_msg_1',
  aionui_status: { turn_confirmed: true, awaiting_approval: false, state: 'idle' },
  project_key: 'mock-e2e', round: 1, timeout_seconds: 60, artifacts: [], finished_at: new Date().toISOString(),
};
const manager = new MockBridge(task, [
  { decision: 'revise', evidence: ['Mock summary is present; one acceptance note is missing.'], next_prompt: 'Add the missing acceptance note.' },
  { decision: 'approve', evidence: ['The follow-up summary confirms the acceptance note.'], next_prompt: '' },
]);
const loop = new AgentLoop({
  cfg,
  manager,
  reviewer: new AionUiReviewerAdapter({ cfg, manager }),
  dispatcher: new BridgeWorkerDispatcherAdapter({ cfg, manager }),
});

try {
  loop.registerTask(task.id);
  const until = async (predicate) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('mock adapter e2e timed out');
  };
  await until(() => loop.get(task.id).events[0]?.status === 'continued');
  const child = manager.store.get('mock_worker_round_2');
  child.status = 'completed';
  child.summary = 'Created mock artifact and added the acceptance note.';
  child.finished_at = new Date(Date.now() + 10).toISOString();
  child.aionui_status = { turn_confirmed: true, awaiting_approval: false, state: 'idle' };
  manager.emit('task', manager.view(child));
  await until(() => loop.get(task.id).events.some((item) => item.status === 'approved'));

  const result = loop.get(task.id);
  assert.equal(result.events.length, 2);
  assert.deepEqual(result.reviews.map((item) => item.decision), ['revise', 'approve']);
  assert.equal(manager.calls.filter((call) => call.agent_loop_role === 'reviewer').length, 2);
  assert.equal(manager.calls.filter((call) => call.agent_loop_role === 'worker').length, 1);
  assert.ok(manager.calls.filter((call) => call.agent_loop_role === 'reviewer')
    .every((call) => !call.prompt.includes('Worker private instructions')));
  assert.equal(manager.calls.find((call) => call.agent_loop_role === 'worker').conversation_id, task.conversation_id);
  assert.equal(manager.actualModelCalls, 0);
  console.log(JSON.stringify({ ok: true, adapters: ['AionUiReviewerAdapter', 'BridgeWorkerDispatcherAdapter'], events: 2, decisions: ['revise', 'approve'], worker_rounds_added: 1, actual_model_calls: 0 }));
} finally {
  loop.close();
  await rm(root, { recursive: true, force: true });
}

