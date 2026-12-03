import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { AionUiReviewerAdapter, parseReviewerResult } from '../src/agent-loop-reviewer-adapter.mjs';

class MockManager {
  constructor(responses = []) {
    this.responses = [...responses];
    this.tasks = new Map();
    this.calls = [];
    this.created = new Map();
    this.store = {
      get: (id) => this.tasks.get(id) || null,
      getProjectSession: () => null,
    };
  }
  submit(options) {
    this.calls.push(options);
    if (this.created.has(options.idempotency_key)) return { task: this.created.get(options.idempotency_key), duplicate: true };
    const task = {
      id: `review_task_${this.created.size + 1}`,
      status: 'completed', backend: 'aionui', agent: options.agent,
      workspace: options.workspace, conversation_id: 'review_conversation_1234',
      project_key: options.project_key, prompt: options.prompt,
      summary: this.responses.shift() ?? '{"decision":"approve","evidence":["mock verified"],"next_prompt":""}',
      agent_loop_role: options.agent_loop_role,
    };
    this.tasks.set(task.id, task);
    this.created.set(options.idempotency_key, task);
    return { task, duplicate: false };
  }
  async waitForTerminal(id) { return this.tasks.get(id); }
}

function validInput(workspace, overrides = {}) {
  const event = {
    event_id: 'evt_abcd1234abcd1234abcd1234', task_id: 'worker_task_1234',
    conversation_id: 'worker_conversation_1234', turn_id: 'worker_turn_1234',
    message_id: 'worker_message_1234', project_key: 'worker_project', workspace,
    outcome: 'completed', evidence: { source_verified: true, artifacts: [{ path: 'result.md', size: 12, sha256: 'a'.repeat(64), verified: true }] },
    ...overrides.event,
  };
  const task = {
    task_id: event.task_id, id: event.task_id, backend: 'aionui', agent: 'codex', status: 'completed',
    workspace, project_key: 'worker_project', conversation_id: event.conversation_id,
    accepted_native_turn_id: event.turn_id, accepted_native_msg_id: event.message_id,
    prompt: 'PRIVATE WORKER PROMPT MUST NOT REACH REVIEWER', summary: 'Structured worker summary.',
    validation_results: { status: 'passed', summary: 'Mock checks passed.' }, aionui_status: { awaiting_approval: false },
    ...overrides.task,
  };
  return { event, task, evidence: event.evidence, idempotency_key: `review:${event.event_id}` };
}

async function fixture(t, { responses, maxPaidCalls = 2, settings = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-review-adapter-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const cfg = {
    dataDir: path.join(root, 'data'), allowedWorkspaceRoots: [workspace],
    agentLoop: {
      realReviewEnabled: true, autoContinueEnabled: false, maxPaidCalls,
      reviewerProjectKey: 'agent-loop-reviewer', reviewerAgent: 'codex',
      reviewerTimeoutSeconds: 30, workspaceAllowlist: [workspace], ...settings,
    },
  };
  const manager = new MockManager(responses);
  return { workspace, cfg, manager, adapter: new AionUiReviewerAdapter({ cfg, manager }) };
}

test('isolates the Reviewer project and sends only the approved structured review input', async (t) => {
  const output = JSON.stringify({ decision: 'revise', evidence: ['Deliverable is verified.'], next_prompt: 'Add the missing acceptance note.' });
  const f = await fixture(t, { responses: [output] });
  const result = await f.adapter.review(validInput(f.workspace));
  assert.equal(result.decision, 'revise');
  assert.equal(result.evidence[0], 'Deliverable is verified.');
  assert.equal(f.manager.calls.length, 1);
  const call = f.manager.calls[0];
  assert.equal(call.agent_loop_role, 'reviewer');
  assert.match(call.project_key, /^agent-loop-reviewer-[a-f0-9]{16}$/u);
  assert.notEqual(call.conversation_id, 'worker_conversation_1234');
  assert.equal(call.idempotency_key, 'agent-review:evt_abcd1234abcd1234abcd1234');
  assert.doesNotMatch(call.prompt, /PRIVATE WORKER PROMPT|worker_conversation_1234|worker_project/u);
  assert.match(call.prompt, /"validation_results":\{"status":"passed"/u);
  assert.match(call.prompt, /"path":"result.md"/u);
});

test('malformed JSON and incomplete Reviewer schemas fail closed as blocked', async (t) => {
  for (const summary of ['not JSON', '{"decision":"approve"}', '{"decision":"revise","evidence":["x"],"next_prompt":""}']) {
    await t.test(summary, async (st) => {
      const f = await fixture(st, { responses: [summary] });
      const result = await f.adapter.review(validInput(f.workspace));
      assert.equal(result.decision, 'blocked');
      assert.ok(result.evidence.length);
    });
  }
  assert.equal(parseReviewerResult('```json\n{}\n```').decision, 'blocked');
});

test('zero paid-call budget, workspace refusal, approval wait and cross-project reuse make no Reviewer submission', async (t) => {
  const noBudget = await fixture(t, { maxPaidCalls: 0 });
  assert.equal((await noBudget.adapter.review(validInput(noBudget.workspace))).decision, 'blocked');
  assert.equal(noBudget.manager.calls.length, 0);

  const workspaceDenied = await fixture(t);
  const outside = path.join(workspaceDenied.workspace, '..', 'outside');
  await mkdir(outside);
  assert.equal((await workspaceDenied.adapter.review(validInput(outside))).decision, 'blocked');
  assert.equal(workspaceDenied.manager.calls.length, 0);

  const noExplicitAllowlist = await fixture(t, { settings: { workspaceAllowlist: [] } });
  assert.equal((await noExplicitAllowlist.adapter.review(validInput(noExplicitAllowlist.workspace))).decision, 'blocked');
  assert.equal(noExplicitAllowlist.manager.calls.length, 0);

  const waiting = await fixture(t);
  const waitingInput = validInput(waiting.workspace, { task: { aionui_status: { awaiting_approval: true } } });
  assert.equal((await waiting.adapter.review(waitingInput)).decision, 'blocked');
  assert.equal(waiting.manager.calls.length, 0);

  const contaminated = await fixture(t, { settings: { reviewerProjectKey: 'worker_project' } });
  assert.equal((await contaminated.adapter.review(validInput(contaminated.workspace))).decision, 'blocked');
  assert.equal(contaminated.manager.calls.length, 0);
});

test('Reviewer waiting for human approval fails closed', async (t) => {
  const f = await fixture(t);
  f.manager.waitForTerminal = async (id) => ({
    ...f.manager.tasks.get(id), status: 'running', user_action_required: true,
    aionui_status: { awaiting_approval: true },
  });
  const result = await f.adapter.review(validInput(f.workspace));
  assert.equal(result.decision, 'blocked');
  assert.match(result.evidence[0], /waiting_for_approval/u);
});

test('Reviewer wait exceptions and terminal timeouts fail closed without a decision', async (t) => {
  const waitError = await fixture(t);
  waitError.manager.waitForTerminal = async () => { throw new Error('synthetic reviewer timeout'); };
  const failedWait = await waitError.adapter.review(validInput(waitError.workspace));
  assert.equal(failedWait.decision, 'blocked');
  assert.match(failedWait.evidence[0], /wait_failed/u);

  const timedOut = await fixture(t);
  timedOut.manager.waitForTerminal = async (id) => ({ ...timedOut.manager.tasks.get(id), status: 'timeout' });
  const timeoutResult = await timedOut.adapter.review(validInput(timedOut.workspace));
  assert.equal(timeoutResult.decision, 'blocked');
  assert.match(timeoutResult.evidence[0], /not_completed/u);
});

test('repeated review anchor reuses one paid-call reservation and the TaskManager idempotency key', async (t) => {
  const f = await fixture(t, { maxPaidCalls: 1 });
  const input = validInput(f.workspace);
  const first = await f.adapter.review(input);
  const duplicate = await f.adapter.review(input);
  assert.equal(first.decision, 'approve');
  assert.equal(duplicate.decision, 'approve');
  assert.equal(f.manager.created.size, 1);
  assert.equal(f.manager.calls[0].idempotency_key, f.manager.calls[1].idempotency_key);
  const ledger = JSON.parse(await (await import('node:fs/promises')).readFile(f.adapter.ledgerFile, 'utf8'));
  assert.equal(Object.keys(ledger.calls).length, 1);
  const anotherEvent = validInput(f.workspace, {
    event: { event_id: 'evt_efgh5678efgh5678efgh5678', task_id: 'worker_task_5678' },
    task: { id: 'worker_task_5678', task_id: 'worker_task_5678' },
  });
  const exhausted = await f.adapter.review(anotherEvent);
  assert.equal(exhausted.decision, 'blocked');
  assert.match(exhausted.evidence[0], /budget_exhausted/u);
  assert.equal(f.manager.created.size, 1);
});

test('different worker projects get distinct one-event Reviewer sessions', async (t) => {
  const output = JSON.stringify({ decision: 'approve', evidence: ['Mock verified.'], next_prompt: '' });
  const f = await fixture(t, { responses: [output, output] });
  const firstInput = validInput(f.workspace);
  const secondInput = validInput(f.workspace, {
    event: { event_id: 'evt_efgh5678efgh5678efgh5678', task_id: 'worker_task_5678', project_key: 'another_worker_project' },
    task: { id: 'worker_task_5678', task_id: 'worker_task_5678', project_key: 'another_worker_project' },
  });
  assert.equal((await f.adapter.review(firstInput)).decision, 'approve');
  assert.equal((await f.adapter.review(secondInput)).decision, 'approve');
  assert.notEqual(f.manager.calls[0].project_key, f.manager.calls[1].project_key);
  assert.equal(f.manager.calls[0].conversation_id, undefined);
  assert.equal(f.manager.calls[1].conversation_id, undefined);
});

