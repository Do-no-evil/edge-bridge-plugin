import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../src/http.mjs';
import { callTool, MCP_TOOLS } from '../src/mcp.mjs';
import { bindingIdFor } from '../src/routing.mjs';
import {
  createBridgeTaskRouteAdapters,
  FixedTaskRouteRegistry,
  TaskRouteError,
  verifyMikaIssueAssignment,
  verifyMikaRunIdentity,
  writeTaskRouteRegistry,
} from '../src/task-routes.mjs';

const CHAT_ID = 'chatgpt_route_test_01';
const BINDING_ID = 'bind_aaaaaaaaaaaaaaaaaaaaaaaa';
const ISSUE_ID = '00000000-0000-4000-8000-000000000011';
const AGENT_ID = '00000000-0000-4000-8000-000000000012';
const RUNTIME_ID = 'runtime_test_mika_01';
const WORKSPACE_ID = '00000000-0000-4000-8000-000000000013';
const PROJECT_ID = '00000000-0000-4000-8000-000000000014';

function fixture(t, { enabled = true, authorized = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixed-task-route-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const filePath = path.join(dataDir, 'task-routes.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const route = {
    enabled,
    authorized,
    generation: 4,
    binding: { id: BINDING_ID, revision: 7 },
    agent: { type: 'mika', id: AGENT_ID, runtime_id: RUNTIME_ID, name: 'Mika' },
    target: {
      issue_id: ISSUE_ID,
      workspace_id: WORKSPACE_ID,
      project_id: PROJECT_ID,
      workspace: path.join(root, 'workspace'),
    },
  };
  fs.mkdirSync(route.target.workspace);
  writeTaskRouteRegistry(filePath, { 'report-daily': route });
  const binding = {
    binding_id: BINDING_ID,
    binding_revision: 7,
    chatgpt_conversation_id: CHAT_ID,
    status: 'active',
    target_type: 'mika',
    agent_type: 'mika',
    // This null is deliberate: it is not accepted as proof of agent identity.
    agent_id: null,
    issue_id: ISSUE_ID,
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    workspace: route.target.workspace,
  };
  const state = { submitted: [], verifies: 0, bindingReads: 0, idem: new Map() };
  const adapters = {
    resolveBinding: async () => {
      state.bindingReads += 1;
      return binding;
    },
    verifyTarget: async () => {
      state.verifies += 1;
      return {
        verified: true,
        issue_id: ISSUE_ID,
        workspace_id: WORKSPACE_ID,
        project_id: PROJECT_ID,
        agent_id: AGENT_ID,
        runtime_id: RUNTIME_ID,
      };
    },
    findByIdempotencyKey: (key) => state.idem.get(key) || null,
    submit: (actualRoute, actualBinding, input) => {
      state.submitted.push({ actualRoute, actualBinding, input });
      const task = { id: `task_route_${state.submitted.length}`, status: 'queued' };
      state.idem.set(input.idempotency_key, task);
      return { task, duplicate: false };
    },
  };
  const registry = new FixedTaskRouteRegistry({ filePath, adapters });
  return { root, filePath, route, binding, state, adapters, registry };
}

const dispatchInput = (overrides = {}) => ({
  task_key: 'report-daily',
  generation: 4,
  prompt: '汇总已核验的日报事实。',
  idempotency_key: '2026-12-04',
  ...overrides,
});

test('fixed dispatch uses the registered target without caller chat or target fields', async (t) => {
  const f = fixture(t);
  const result = await f.registry.dispatch(dispatchInput());
  assert.equal(result.ok, true);
  assert.equal(result.task_id, 'task_route_1');
  assert.equal(result.binding_id, BINDING_ID);
  assert.equal(f.state.bindingReads, 2, 'binding is re-read after asynchronous target verification');
  assert.equal(f.state.verifies, 1);
  assert.equal(f.state.submitted.length, 1);
  assert.equal(f.state.submitted[0].actualBinding.chatgpt_conversation_id, CHAT_ID);
  assert.deepEqual(Object.keys(f.state.submitted[0].input).sort(), ['goal', 'idempotency_key', 'prompt']);
});

test('the dispatcher itself rejects caller-supplied chat, agent, issue, and workspace fields', async (t) => {
  const f = fixture(t);
  await assert.rejects(
    f.registry.dispatch(dispatchInput({
      chatgpt_conversation_id: CHAT_ID,
      agent: 'mika',
      issue_id: ISSUE_ID,
      workspace: f.route.target.workspace,
    })),
    (error) => error.code === 'invalid_task_route_input',
  );
  assert.equal(f.state.bindingReads, 0);
  assert.equal(f.state.submitted.length, 0);
});

test('disabled, unauthorized, and stale generations reject before adapter access', async (t) => {
  for (const options of [{ enabled: false }, { authorized: false }]) {
    const f = fixture(t, options);
    await assert.rejects(f.registry.dispatch(dispatchInput()), TaskRouteError);
    assert.equal(f.state.bindingReads, 0);
    assert.equal(f.state.submitted.length, 0);
  }
  const f = fixture(t);
  await assert.rejects(
    f.registry.dispatch(dispatchInput({ generation: 3 })),
    (error) => error.code === 'task_route_generation_mismatch',
  );
  assert.equal(f.state.verifies, 0);
  assert.equal(f.state.submitted.length, 0);
});

test('binding generation and target mismatches fail closed before submit', async (t) => {
  const stale = fixture(t);
  stale.adapters.resolveBinding = async () => ({ ...stale.binding, binding_revision: 8 });
  await assert.rejects(
    stale.registry.dispatch(dispatchInput()),
    (error) => error.code === 'task_route_binding_generation_mismatch',
  );
  assert.equal(stale.state.submitted.length, 0);

  const wrongTarget = fixture(t);
  wrongTarget.adapters.verifyTarget = async () => ({
    verified: true,
    issue_id: ISSUE_ID,
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    agent_id: '00000000-0000-4000-8000-000000000099',
  });
  await assert.rejects(
    wrongTarget.registry.dispatch(dispatchInput()),
    (error) => error.code === 'execution_identity_unverified',
  );
  assert.equal(wrongTarget.state.submitted.length, 0);
});

test('route changes during asynchronous preflight are detected before submit', async (t) => {
  const f = fixture(t);
  f.adapters.verifyTarget = async () => {
    const changed = structuredClone(f.route);
    changed.generation = 5;
    writeTaskRouteRegistry(f.filePath, { 'report-daily': changed });
    return {
      verified: true,
      issue_id: ISSUE_ID,
      workspace_id: WORKSPACE_ID,
      project_id: PROJECT_ID,
      agent_id: AGENT_ID,
      runtime_id: RUNTIME_ID,
    };
  };
  await assert.rejects(
    f.registry.dispatch(dispatchInput()),
    (error) => error.code === 'task_route_generation_mismatch',
  );
  assert.equal(f.state.submitted.length, 0);
});

test('a queued task is rejected if its route is disabled or its generation changed before execution', async (t) => {
  const f = fixture(t);
  const fixed = {
    task_key: 'report-daily', generation: 4, binding_id: BINDING_ID, binding_revision: 7,
  };
  assert.equal(await f.registry.assertTaskCurrent(fixed), true);
  const changed = structuredClone(f.route);
  changed.generation = 5;
  writeTaskRouteRegistry(f.filePath, { 'report-daily': changed });
  await assert.rejects(
    f.registry.assertTaskCurrent(fixed),
    (error) => error.code === 'task_route_generation_mismatch',
  );
  changed.generation = 4;
  changed.enabled = false;
  writeTaskRouteRegistry(f.filePath, { 'report-daily': changed });
  await assert.rejects(
    f.registry.assertTaskCurrent(fixed),
    (error) => error.code === 'task_route_disabled',
  );
});

test('namespaced idempotency persists across registry instances and does not revalidate/re-submit', async (t) => {
  const f = fixture(t);
  const first = await f.registry.dispatch(dispatchInput());
  const secondRegistry = new FixedTaskRouteRegistry({ filePath: f.filePath, adapters: f.adapters });
  const second = await secondRegistry.dispatch(dispatchInput());
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.task_id, first.task_id);
  assert.equal(f.state.submitted.length, 1);
  assert.equal(f.state.verifies, 1);
});

test('invalid, unreadable, and symbolic-link registries are rejected explicitly', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.filePath, '{broken');
  await assert.rejects(
    f.registry.dispatch(dispatchInput()),
    (error) => error.code === 'task_route_registry_invalid',
  );
  fs.rmSync(f.filePath);
  const target = path.join(f.root, 'linked-registry.json');
  fs.writeFileSync(target, JSON.stringify({ version: 1, routes: {} }));
  fs.symlinkSync(target, f.filePath);
  await assert.rejects(
    f.registry.dispatch(dispatchInput()),
    (error) => error.code === 'task_route_registry_invalid',
  );
});

test('Multica target verification rejects missing contract, assignee, project, or agent evidence', async () => {
  const route = {
    agent: { id: AGENT_ID, runtime_id: RUNTIME_ID, name: 'Mika' },
    target: { issue_id: ISSUE_ID, workspace_id: WORKSPACE_ID, project_id: PROJECT_ID },
  };
  let calls = 0;
  const unsupported = {
    workspaceId: WORKSPACE_ID,
    getIssue: async () => { calls += 1; return {}; },
    listAgents: async () => [],
  };
  await assert.rejects(
    verifyMikaIssueAssignment({ client: unsupported, route }),
    (error) => error.code === 'execution_identity_contract_unavailable',
  );
  assert.equal(calls, 0, 'unsupported identity contract fails before reading/dispatch');

  const client = {
    workspaceId: WORKSPACE_ID,
    verificationCapabilities: { issueAssigneeId: true, runAgentId: true, agentRuntimeId: true },
    getIssue: async () => ({
      id: ISSUE_ID, workspace_id: WORKSPACE_ID, project_id: PROJECT_ID,
      assignee_type: 'agent', assignee_id: AGENT_ID,
    }),
    listAgents: async () => [{ id: AGENT_ID, name: 'Mika', runtime_id: RUNTIME_ID, archived: false }],
  };
  const proof = await verifyMikaIssueAssignment({ client, route });
  assert.equal(proof.verified, true);
  assert.equal(proof.agent_id, AGENT_ID);
  assert.equal(proof.runtime_id, RUNTIME_ID);

  client.getIssue = async () => ({ id: ISSUE_ID, workspace_id: WORKSPACE_ID, project_id: PROJECT_ID });
  await assert.rejects(
    verifyMikaIssueAssignment({ client, route }),
    (error) => error.code === 'execution_identity_unavailable',
  );
  client.getIssue = async () => ({
    id: ISSUE_ID, workspace_id: WORKSPACE_ID, project_id: PROJECT_ID, assignee_id: AGENT_ID,
    assignee_type: 'agent',
  });
  client.listAgents = async () => [{ id: AGENT_ID, name: 'Mika', archived: true }];
  await assert.rejects(
    verifyMikaIssueAssignment({ client, route }),
    (error) => error.code === 'execution_agent_mismatch',
  );
  client.listAgents = async () => [{ id: AGENT_ID, name: 'Mika', runtime_id: 'other_runtime', archived: false }];
  await assert.rejects(
    verifyMikaIssueAssignment({ client, route }),
    (error) => error.code === 'execution_runtime_mismatch',
  );
  client.listAgents = async () => [{ id: AGENT_ID, name: 'Mika', runtime_id: RUNTIME_ID, archived: false }];
  client.getIssue = async () => ({
    id: ISSUE_ID, workspace_id: WORKSPACE_ID, project_id: PROJECT_ID,
    assignee_type: 'user', assignee_id: AGENT_ID,
  });
  await assert.rejects(
    verifyMikaIssueAssignment({ client, route }),
    (error) => error.code === 'execution_identity_unavailable',
  );
});

test('Multica run identity must match both pinned agent and runtime before output can be accepted', () => {
  assert.deepEqual(
    verifyMikaRunIdentity({ expectedAgentId: AGENT_ID, expectedRuntimeId: RUNTIME_ID,
      run: { id: 'run-1', agent_id: AGENT_ID, runtime_id: RUNTIME_ID } }),
    { verified: true, agent_id: AGENT_ID, runtime_id: RUNTIME_ID, run_id: 'run-1', source: 'multica_run_response' },
  );
  assert.throws(
    () => verifyMikaRunIdentity({ expectedAgentId: AGENT_ID, expectedRuntimeId: RUNTIME_ID, run: { id: 'run-1' } }),
    (error) => error.code === 'execution_run_agent_id_missing',
  );
  assert.throws(
    () => verifyMikaRunIdentity({ expectedAgentId: AGENT_ID, expectedRuntimeId: RUNTIME_ID,
      run: { agent_id: PROJECT_ID, runtime_id: RUNTIME_ID } }),
    (error) => error.code === 'execution_run_agent_mismatch',
  );
  assert.throws(
    () => verifyMikaRunIdentity({ expectedAgentId: AGENT_ID, expectedRuntimeId: RUNTIME_ID,
      run: { agent_id: AGENT_ID } }),
    (error) => error.code === 'execution_run_runtime_mismatch',
  );
  assert.throws(
    () => verifyMikaRunIdentity({ expectedAgentId: AGENT_ID, expectedRuntimeId: RUNTIME_ID,
      run: { agent_id: AGENT_ID, runtime_id: 'another_runtime' } }),
    (error) => error.code === 'execution_run_runtime_mismatch',
  );
});

test('production Bridge adapter refuses dispatch while its public Multica contract lacks identity fields', async (t) => {
  const f = fixture(t);
  const actualBindingId = bindingIdFor(CHAT_ID, ISSUE_ID);
  const actualRoute = {
    ...f.route,
    binding: { id: actualBindingId, revision: 7 },
  };
  writeTaskRouteRegistry(f.filePath, { 'report-daily': actualRoute });
  const broker = {
    state: {
      bindings: {
        [CHAT_ID]: {
          chatgpt_conversation_id: CHAT_ID,
          binding_id: actualBindingId,
          binding_revision: 7,
          aionui_conversation_id: ISSUE_ID,
          status: 'active',
          identity: {
            target_type: 'mika', backend_type: 'mika', agent_id: null,
            workspace: actualRoute.target.workspace,
            multica: { issue_id: ISSUE_ID, workspace_id: WORKSPACE_ID, project_id: PROJECT_ID },
          },
        },
      },
    },
  };
  const manager = {
    multica: {
      configured: true,
      forWorkspace: () => ({
        workspaceId: WORKSPACE_ID,
        getIssue: async () => ({
          id: ISSUE_ID, workspace_id: WORKSPACE_ID, project_id: PROJECT_ID, assignee_id: AGENT_ID,
        }),
        listAgents: async () => [{ id: AGENT_ID, name: 'Mika', archived: false }],
      }),
    },
    submit() { throw new Error('must not submit without declared execution identity contract'); },
    store: { findByIdem: () => null },
  };
  const registry = new FixedTaskRouteRegistry({
    filePath: f.filePath,
    adapters: createBridgeTaskRouteAdapters({ broker, manager }),
  });
  await assert.rejects(
    registry.dispatch(dispatchInput()),
    (error) => error.code === 'execution_identity_contract_unavailable',
  );
});

test('MCP entrypoint has no conversation selector and delegates only the fixed-key payload', async () => {
  const tool = MCP_TOOLS.find((entry) => entry.name === 'dispatch_fixed_task');
  assert.ok(tool);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), [
    'generation', 'goal', 'idempotency_key', 'prompt', 'task_key',
  ]);
  assert.equal(tool.inputSchema.additionalProperties, false);
  let received;
  let dispatchCalls = 0;
  const ctx = {
    cfg: {},
    manager: {},
    taskRouteRegistry: { dispatch: async (args) => {
      dispatchCalls += 1;
      received = args;
      return { ok: true, task_id: 'task_1' };
    } },
  };
  const unauthenticated = await callTool('dispatch_fixed_task', dispatchInput(), ctx);
  assert.equal(unauthenticated.isError, true);
  assert.equal(unauthenticated.structuredContent.code, 'task_route_unauthorized');
  assert.equal(dispatchCalls, 0);
  const result = await callTool('dispatch_fixed_task', dispatchInput(), { ...ctx, mcpCredentialed: true });
  assert.equal(result.isError, false);
  assert.equal(received.task_key, 'report-daily');
  assert.equal(Object.hasOwn(received, 'chatgpt_conversation_id'), false);
  assert.equal(dispatchCalls, 1);
});

test('HTTP fixed-route dispatch still requires a presented credential when allowNoAuth is enabled', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixed-route-http-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let dispatchCalls = 0;
  const cfg = {
    host: '127.0.0.1',
    port: 0,
    basePath: '',
    auth: { allowNoAuth: true, token: 'bridge-test-token', secretPath: 'secret-path' },
    mcp: { path: '/mcp' },
    dataDir,
  };
  const manager = {
    running: new Map(),
    taskRouteRegistry: {
      dispatch: async () => {
        dispatchCalls += 1;
        return { ok: true, task_id: 'task_http_route_1' };
      },
    },
  };
  const { server } = createServer({ cfg, manager });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/mcp`;
  const rpc = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'dispatch_fixed_task', arguments: dispatchInput() },
  };
  const post = (headers = {}) => fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(rpc),
  });

  const anonymousResponse = await post();
  assert.equal(anonymousResponse.status, 200, 'allowNoAuth still permits ordinary MCP transport');
  const anonymous = await anonymousResponse.json();
  assert.equal(anonymous.result.isError, true);
  assert.equal(anonymous.result.structuredContent.code, 'task_route_unauthorized');
  assert.equal(dispatchCalls, 0);

  const credentialedResponse = await post({ authorization: 'Bearer bridge-test-token' });
  assert.equal(credentialedResponse.status, 200);
  const credentialed = await credentialedResponse.json();
  assert.equal(credentialed.result.isError, false);
  assert.equal(dispatchCalls, 1);
});
