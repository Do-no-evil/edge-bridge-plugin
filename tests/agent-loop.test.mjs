import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { AgentLoop, createMockDispatcher, createMockReviewer } from '../src/agent-loop.mjs';
import { callTool, MCP_TOOLS } from '../src/mcp.mjs';
import { TaskManager } from '../src/tasks.mjs';

class MockTaskManager extends EventEmitter {
  constructor(tasks = []) {
    super();
    this.items = new Map(tasks.map((task) => [task.id, task]));
    this.store = { get: (id) => this.items.get(id) || null };
  }

  view(task) { return { ...task, task_id: task.id }; }
  put(task, notify = true) {
    this.items.set(task.id, task);
    if (notify) this.emit('task', this.view(task));
    return task;
  }
}

function taskFixture(id, workspace, overrides = {}) {
  return {
    id,
    parent_id: null,
    backend: 'aionui',
    agent: 'codex',
    status: 'completed',
    prompt: 'Complete the mock task.',
    summary: 'Mock output is complete.',
    workspace,
    project_key: 'agent-loop-fixture',
    conversation_id: 'conversation_mock_1234',
    accepted_native_conversation_id: 'conversation_mock_1234',
    accepted_native_turn_id: `turn_${id}_1234`,
    accepted_native_msg_id: `message_${id}_1234`,
    aionui_status: { turn_confirmed: true, awaiting_approval: false, state: 'idle' },
    artifacts: [],
    finished_at: new Date().toISOString(),
    timeout_seconds: 60,
    round: 1,
    ...overrides,
  };
}

async function fixture(t, { initialTasks = [], reviewer, dispatcher, maxRounds = 3, autoContinueEnabled = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-agent-loop-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [workspace],
    agentLoop: {
      mode: 'mock', realReviewEnabled: false, autoContinueEnabled,
      maxRounds, maxConcurrent: 1, maxReviews: 10, workspaceAllowlist: [workspace],
    },
  };
  const manager = new MockTaskManager(initialTasks);
  const loop = new AgentLoop({
    cfg, manager,
    reviewer: reviewer || createMockReviewer(['approve']),
    dispatcher: dispatcher || createMockDispatcher(),
  });
  t.after(() => loop.close());
  return { root, workspace, cfg, manager, loop };
}

async function waitUntil(predicate, timeoutMs = 2500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition timed out');
}

test('MOCK E2E: completed → revise → same conversation continuation → approve, dedupes and writes JSONL', async (t) => {
  const rootTask = taskFixture('task_root_1234', '/tmp/workspace');
  const review = createMockReviewer(['revise', 'approve']);
  const dispatcher = createMockDispatcher();
  const f = await fixture(t, { initialTasks: [rootTask], reviewer: review, dispatcher });
  rootTask.workspace = f.workspace;
  f.manager.put(rootTask, false);
  f.loop.registerTask(rootTask.id);
  await waitUntil(() => f.loop.get(rootTask.id).reviews.length === 1);
  const first = f.loop.get(rootTask.id).events[0];
  assert.equal(first.event.outcome, 'completed');
  assert.equal(first.status, 'continued');
  assert.equal(dispatcher.calls.length, 1);
  assert.equal(dispatcher.calls[0].task.conversation_id, rootTask.conversation_id);
  assert.equal(dispatcher.calls[0].task.project_key, rootTask.project_key);
  assert.match(dispatcher.calls[0].idempotency_key, /^agent-loop:/u);
  assert.equal(dispatcher.calls[0].round, 1);

  const child = taskFixture(dispatcher.calls[0].task_id, f.workspace, {
    parent_id: rootTask.id, status: 'completed', accepted_native_turn_id: 'turn_child_1234',
    accepted_native_msg_id: 'message_child_1234', finished_at: new Date(Date.now() + 10).toISOString(),
  });
  f.manager.put(child, false);
  f.loop.registerTask(child.id);
  await Promise.all([
    f.loop.observeTask(child.id),
    f.loop.observeTask(child.id),
    (async () => { f.manager.emit('task', f.manager.view(child)); })(),
  ]);
  await waitUntil(() => f.loop.get(rootTask.id).reviews.length === 2);
  const history = f.loop.get(rootTask.id);
  assert.equal(history.events.length, 2);
  assert.equal(history.events[1].status, 'approved');
  assert.equal(history.reviews[1].decision, 'approve');
  assert.equal(dispatcher.calls.length, 1);
  const rows = (await readFile(path.join(f.cfg.dataDir, 'agent-loop', 'events.jsonl'), 'utf8'))
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map((row) => row.event_id)).size, 2);
});

test('replays a pending idempotent continuation after restart', async (t) => {
  const f = await fixture(t, { reviewer: createMockReviewer(['revise']) });
  const rootTask = taskFixture('task_restart_1234', f.workspace);
  f.manager.put(rootTask, false);
  const shared = new Map();
  const calls = [];
  const firstDispatcher = {
    async dispatch(input) {
      calls.push(input.idempotency_key);
      if (!shared.has(input.idempotency_key)) {
        const child = taskFixture('task_restart_child_1234', f.workspace, { parent_id: rootTask.id, status: 'queued' });
        f.manager.put(child, false);
        shared.set(input.idempotency_key, { task_id: child.id });
        return new Promise(() => {}); // simulate process exit after acceptance but before the ACK is recorded
      }
      return { ...shared.get(input.idempotency_key), duplicate: true };
    },
  };
  f.loop.close();
  const oldLoop = new AgentLoop({ cfg: f.cfg, manager: f.manager, reviewer: createMockReviewer(['revise']), dispatcher: firstDispatcher });
  oldLoop.registerTask(rootTask.id);
  await waitUntil(() => Object.values(oldLoop.state.events).some((item) => item.dispatch_status === 'pending'));
  oldLoop.close();

  const recoveredDispatcher = {
    async dispatch(input) {
      calls.push(input.idempotency_key);
      return { ...shared.get(input.idempotency_key), duplicate: true };
    },
  };
  const restarted = new AgentLoop({ cfg: f.cfg, manager: f.manager, reviewer: createMockReviewer(), dispatcher: recoveredDispatcher });
  t.after(() => restarted.close());
  await waitUntil(() => Object.values(restarted.state.events).some((item) => item.dispatch_status === 'submitted'));
  assert.equal(calls.length, 2);
  assert.equal(new Set(calls).size, 1);
  assert.equal(restarted.get(rootTask.id).events[0].status, 'continued');
});

test('stops after configured continuation limit', async (t) => {
  const f = await fixture(t, { reviewer: createMockReviewer(['revise', 'revise']), maxRounds: 1 });
  const task = taskFixture('task_limit_1234', f.workspace);
  f.manager.put(task, false);
  const sent = new Map();
  let dispatchCount = 0;
  f.loop.dispatcher = {
    async dispatch(input) {
      dispatchCount += 1;
      const childId = 'task_limit_child_1234';
      f.manager.put(taskFixture(childId, f.workspace, {
        parent_id: task.id, status: 'queued', accepted_native_turn_id: 'turn_limit_child', accepted_native_msg_id: 'message_limit_child',
      }), false);
      const result = { task_id: childId, duplicate: false };
      sent.set(input.idempotency_key, result);
      return result;
    },
  };
  f.loop.registerTask(task.id);
  await waitUntil(() => f.loop.get(task.id).events[0]?.status === 'continued');
  const child = f.manager.store.get('task_limit_child_1234');
  child.status = 'completed';
  child.finished_at = new Date(Date.now() + 10).toISOString();
  f.manager.put(child);
  await waitUntil(() => f.loop.get(task.id).events.length === 2 && f.loop.get(task.id).events[1].status === 'stopped');
  assert.equal(f.loop.get(task.id).reviews[0].decision, 'revise');
  assert.equal(f.loop.get(task.id).reviews[1].decision, 'stop');
  assert.match(f.loop.get(task.id).reviews[1].reason, /max_rounds_reached:1/u);
  assert.equal(dispatchCount, 1);
  assert.equal(sent.size, 1);
});

test('waiting_confirmation becomes blocked and never invokes reviewer or dispatcher', async (t) => {
  let reviewCalls = 0;
  const reviewer = { async review() { reviewCalls += 1; return { decision: 'revise', next_prompt: 'continue' }; } };
  const dispatcher = createMockDispatcher();
  const f = await fixture(t, { reviewer, dispatcher });
  const task = taskFixture('task_approval_1234', f.workspace, {
    status: 'running', summary: null, finished_at: null,
    aionui_status: { state: 'waiting_confirmation', awaiting_approval: true, approval_observation_id: 'approval_obs_1' },
  });
  f.manager.put(task, false);
  f.loop.registerTask(task.id);
  await waitUntil(() => f.loop.get(task.id).events.length === 1);
  await Promise.all([f.loop.observeTask(task.id), f.loop.observeTask(task.id)]);
  const record = f.loop.get(task.id).events[0];
  assert.equal(record.event.outcome, 'blocked');
  assert.equal(record.status, 'blocked');
  assert.equal(record.decision.reason, 'waiting_confirmation');
  assert.equal(reviewCalls, 0);
  assert.equal(dispatcher.calls.length, 0);
});

test('timeout and verified late_completed produce one distinct event each under concurrent observations', async (t) => {
  const f = await fixture(t, { reviewer: createMockReviewer(['approve']) });
  const task = taskFixture('task_late_1234', f.workspace, { status: 'timeout' });
  f.manager.put(task, false);
  f.loop.registerTask(task.id);
  await waitUntil(() => f.loop.get(task.id).events.length === 1);
  task.aionui_status.reconciliation = {
    status: 'late_completed', matched: true, message_anchor_verified: true,
    runtime_state: 'idle', assistant_status: 'finish', observed_at: new Date().toISOString(),
  };
  f.manager.put(task);
  await Promise.all([f.loop.observeTask(task.id), f.loop.observeTask(task.id)]);
  await waitUntil(() => f.loop.get(task.id).events.length === 2);
  const outcomes = f.loop.get(task.id).events.map((record) => record.event.outcome).sort();
  assert.deepEqual(outcomes, ['late_completed', 'timeout']);
  assert.equal(f.loop.get(task.id).events.filter((record) => record.event.outcome === 'late_completed').length, 1);
});

test('denies out-of-allowlist workspaces and blocks unverified delivery evidence', async (t) => {
  const f = await fixture(t);
  const outsider = path.join(f.root, 'outside');
  await mkdir(outsider);
  const denied = taskFixture('task_outside_1234', outsider);
  f.manager.put(denied, false);
  assert.throws(() => f.loop.registerTask(denied.id), { code: 'workspace_denied' });

  const unverified = taskFixture('task_unanchored_1234', f.workspace, {
    accepted_native_msg_id: null, aionui_message_id: null,
  });
  f.manager.put(unverified, false);
  f.loop.registerTask(unverified.id);
  await waitUntil(() => f.loop.get(unverified.id).events[0]?.status === 'blocked');
  assert.equal(f.loop.get(unverified.id).events[0].status, 'blocked');
  assert.equal(f.loop.get(unverified.id).events[0].decision.reason, 'delivery_source_or_evidence_unverified');
});

test('MCP exposes explicit registration and review history tools', async (t) => {
  const task = taskFixture('task_mcp_loop_1234', '/tmp/workspace');
  const f = await fixture(t, { initialTasks: [task], autoContinueEnabled: false });
  task.workspace = f.workspace;
  f.manager.put(task, false);
  assert.ok(MCP_TOOLS.some((tool) => tool.name === 'register_agent_loop'));
  assert.ok(MCP_TOOLS.some((tool) => tool.name === 'get_agent_loop'));
  const registered = await callTool('register_agent_loop', { task_id: task.id }, { cfg: f.cfg, manager: f.manager, agentLoop: f.loop });
  assert.equal(registered.structuredContent.registered, true);
  await waitUntil(() => f.loop.get(task.id).events[0]?.status === 'approved');
  const history = await callTool('get_agent_loop', { task_id: task.id }, { cfg: f.cfg, manager: f.manager, agentLoop: f.loop });
  assert.equal(history.structuredContent.events.length, 1);
  assert.equal(history.structuredContent.reviews[0].decision, 'approve');
});

test('MCP callers without an Agent Loop receive a safe unavailable result', async (t) => {
  const f = await fixture(t);
  const context = { cfg: f.cfg, manager: f.manager };
  for (const name of ['register_agent_loop', 'get_agent_loop']) {
    const result = await callTool(name, { task_id: 'task_legacy_caller_1234' }, context);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Agent Loop is unavailable/u);
  }
});

test('TaskManager completion event reaches MCP-registered Agent Loop once and restart does not review again', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-agent-loop-task-manager-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const cfg = {
    dataDir: path.join(root, 'data'), defaultWorkspace: workspace,
    allowedWorkspaceRoots: [workspace],
    agentLoop: {
      mode: 'mock', realReviewEnabled: false, autoContinueEnabled: false,
      maxRounds: 3, maxConcurrent: 1, maxReviews: 10, maxPaidCalls: 0,
      workspaceAllowlist: [workspace], allowedProjectKeys: [],
    },
    execution: { backend: 'aionui', timeoutSeconds: 60, maxTimeoutSeconds: 60 },
    artifacts: { ignoreDirs: ['.bridge'], maxFiles: 20, maxBytesPerFile: 100_000 },
  };
  const manager = new TaskManager(cfg);
  const task = taskFixture('task_real_manager_event_1234', workspace);
  manager.store.save(task);
  const reviewedEvents = [];
  const reviewer = {
    async review({ event }) {
      reviewedEvents.push(event.event_id);
      return { decision: 'approve', reason: 'mock approval', evidence: ['Synthetic completion anchor verified.'], next_prompt: '' };
    },
  };
  let loop = new AgentLoop({ cfg, manager, reviewer });
  manager.agentLoop = loop;
  const registered = await callTool('register_agent_loop', { task_id: task.id }, { cfg, manager });
  assert.equal(registered.structuredContent.registered, true);

  manager.emit('task', manager.view(task));
  manager.emit('task', manager.view(task));
  await waitUntil(() => loop.get(task.id).events[0]?.status === 'approved');
  const eventId = loop.get(task.id).events[0].event.event_id;
  assert.deepEqual(reviewedEvents, [eventId]);
  const queried = await callTool('get_agent_loop', { task_id: task.id }, { cfg, manager });
  assert.equal(queried.structuredContent.events.length, 1);
  assert.equal(queried.structuredContent.reviews[0].decision, 'approve');

  loop.close();
  loop = new AgentLoop({ cfg, manager, reviewer });
  manager.agentLoop = loop;
  await loop.observeTask(task.id);
  assert.equal(loop.get(task.id).events.length, 1);
  assert.deepEqual(reviewedEvents, [eventId]);
  loop.close();
});

test('Agent Loop permits only the configured demo workspace and explicit workspace roots', async (t) => {
  const f = await fixture(t);
  f.cfg.allowedWorkspaceRoots = [f.root];
  f.cfg.agentLoop.workspaceAllowlist = [];
  const other = path.join(f.root, 'other-workspace');
  await mkdir(other);
  const denied = taskFixture('task_non_demo_workspace_1234', other);
  f.manager.put(denied, false);
  assert.throws(() => f.loop.registerTask(denied.id), { code: 'workspace_denied' });

  f.cfg.agentLoop.workspaceAllowlist = [other];
  const explicitlyAllowed = taskFixture('task_explicit_workspace_1234', other);
  f.manager.put(explicitlyAllowed, false);
  assert.equal(f.loop.registerTask(explicitlyAllowed.id).registered, true);
});

test('Reviewer-role tasks cannot be explicitly registered into the Worker event loop', async (t) => {
  const f = await fixture(t);
  const reviewerTask = taskFixture('task_reviewer_role_1234', f.workspace, { agent_loop_role: 'reviewer' });
  f.manager.put(reviewerTask, false);
  assert.throws(() => f.loop.registerTask(reviewerTask.id), { code: 'reviewer_task_not_listenable' });
});

