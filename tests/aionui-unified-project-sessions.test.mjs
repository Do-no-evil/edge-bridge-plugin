import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';
import { AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS } from '../src/aionui-unified-agent-send.mjs';
import { AIONUI_UNIFIED_PROJECT_SESSION_WORKSPACE } from '../src/aionui-unified-project-sessions.mjs';

function createMemoryStore() {
  const sessions = new Map();
  let writes = 0;
  let created = 0;
  const scope = (projectKey, workspace, agent) => JSON.stringify([projectKey, workspace, agent]);
  return {
    get writes() { return writes; },
    get created() { return created; },
    bindExplicitProjectSession({ projectKey, workspace, agent, conversationId }) {
      writes += 1;
      const key = scope(projectKey, workspace, agent);
      const existing = sessions.get(key);
      if (existing?.state === 'ready' && existing.conversation_id === conversationId) {
        return { ok: true, created: false, session: existing };
      }
      if (existing) return { ok: false, conflict: true, reason: 'project_already_bound', session: existing };
      const other = [...sessions.values()].find((item) => item.state === 'ready'
        && item.workspace === workspace && item.agent === agent
        && item.project_key !== projectKey && item.conversation_id === conversationId);
      if (other) return { ok: false, conflict: true, reason: 'conversation_bound_to_other_project', session: other };
      const session = {
        project_key: projectKey,
        workspace,
        agent,
        state: 'ready',
        conversation_id: conversationId,
      };
      sessions.set(key, session);
      created += 1;
      return { ok: true, created: true, session };
    },
    getProjectSession(projectKey, workspace, agent) {
      return sessions.get(scope(projectKey, workspace, agent)) || null;
    },
  };
}

function context({ store = createMemoryStore(), inspectCodex, readClaude, readAionrs } = {}) {
  return {
    manager: { store },
    cfg: { allowedWorkspaceRoots: ['/synthetic/workspaces'] },
    aionuiUnifiedProjectSessionsApi: { checkWorkspace: async () => true },
    aionuiNativeConversationApi: inspectCodex
      ? { inspectConversation: inspectCodex } : undefined,
    aionuiNativeClaudeProgressApi: readClaude ? { readProgress: readClaude } : undefined,
    aionuiNativeAionrsDiagnosticsApi: readAionrs ? { readDiagnostics: readAionrs } : undefined,
  };
}

const CODEx_ID = 'synthetic-codex-test';
const BASE = {
  project_key: 'phase1d-demo',
  workspace: AIONUI_UNIFIED_PROJECT_SESSION_WORKSPACE,
  approval_confirmed: true,
};

function bindInput(agent, conversation_id, overrides = {}) {
  return { ...BASE, agent, conversation_id, ...overrides };
}

function identityMocks({ codex = true, claude = true, aionrs = true } = {}) {
  return {
    inspectCodex: async ({ conversationId }) => codex === true ? ({
      ok: true,
      conversation_id: conversationId,
      agent: 'codex',
      type: 'acp',
      team: false,
      test_conversation: true,
      workspace: AIONUI_UNIFIED_PROJECT_SESSION_WORKSPACE,
    }) : { ok: false, conversation_id: conversationId },
    readClaude: async ({ conversation_id }) => claude === true
      ? { ok: true, conversation_id } : { ok: false, conversation_id },
    readAionrs: async ({ conversation_id }) => aionrs === true
      ? { ok: true, conversation_id, assistant_binding_verified: true }
      : { ok: false, conversation_id, assistant_binding_verified: false },
  };
}

test('registers strict bind and read-only resolve tools', () => {
  const bind = MCP_TOOLS.find(({ name }) => name === 'aionui_unified_project_session_bind');
  const resolve = MCP_TOOLS.find(({ name }) => name === 'aionui_unified_project_session_resolve');
  assert.ok(bind);
  assert.ok(resolve);
  assert.deepEqual(bind.inputSchema.required, [
    'project_key', 'agent', 'conversation_id', 'workspace', 'approval_confirmed',
  ]);
  assert.equal(bind.inputSchema.properties.approval_confirmed.const, true);
  assert.equal(bind.inputSchema.additionalProperties, false);
  assert.deepEqual(resolve.inputSchema.required, ['project_key', 'agent', 'workspace']);
  assert.equal(resolve.inputSchema.additionalProperties, false);
});

test('binds synthetic verified Codex, Claude, and AionRS sessions', async () => {
  const store = createMemoryStore();
  const mocks = identityMocks();
  const ctx = context({ store, ...mocks });
  const pairs = [
    ['codex', CODEx_ID],
    ['claude', AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude],
    ['aionrs', AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.aionrs],
  ];
  for (const [agent, conversationId] of pairs) {
    const response = await callTool('aionui_unified_project_session_bind', bindInput(agent, conversationId), ctx);
    assert.equal(response.structuredContent.ok, true);
    assert.deepEqual(response.structuredContent, {
      ok: true,
      bound: true,
      created: true,
      project_key: BASE.project_key,
      agent,
      conversation_id: conversationId,
      workspace: BASE.workspace,
    });
    assert.equal(response.isError, false);
  }
  assert.equal(store.created, 3);
});

test('rejects unverified ownership or mismatched identity before any storage write', async () => {
  const store = createMemoryStore();
  const ctx = context({
    store,
    inspectCodex: async ({ conversationId }) => ({
      ok: true, conversation_id: 'some-other-id', agent: 'codex', type: 'acp',
      team: false, test_conversation: true, workspace: BASE.workspace,
    }),
    readClaude: async ({ conversation_id }) => ({ ok: false, conversation_id, error_code: 'CONVERSATION_NOT_OWNED_BY_CURRENT_USER' }),
    readAionrs: async ({ conversation_id }) => ({ ok: true, conversation_id, assistant_binding_verified: false }),
  });
  const attempts = [
    bindInput('codex', CODEx_ID),
    bindInput('claude', AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude),
    bindInput('aionrs', AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.aionrs),
  ];
  for (const input of attempts) {
    const result = (await callTool('aionui_unified_project_session_bind', input, ctx)).structuredContent;
    assert.deepEqual(result, { ok: false, bound: false, error_code: 'scope_unverified' });
  }
  assert.equal(store.writes, 0);
});

test('requires approval and performs no storage write without it', async () => {
  const store = createMemoryStore();
  const ctx = context({ store, ...identityMocks() });
  const input = bindInput('codex', CODEx_ID, { approval_confirmed: false });
  const result = (await callTool('aionui_unified_project_session_bind', input, ctx)).structuredContent;
  assert.deepEqual(result, { ok: false, bound: false, error_code: 'approval_required' });
  assert.equal(store.writes, 0);
});

test('rejects a workspace outside the configured safe check before identity reads or writes', async () => {
  const store = createMemoryStore();
  let identityReads = 0;
  const mocks = identityMocks();
  const ctx = context({
    store,
    ...mocks,
    inspectCodex: async (input) => {
      identityReads += 1;
      return mocks.inspectCodex(input);
    },
  });
  ctx.aionuiUnifiedProjectSessionsApi.checkWorkspace = async () => false;
  const result = (await callTool('aionui_unified_project_session_bind', bindInput('codex', CODEx_ID), ctx)).structuredContent;
  assert.deepEqual(result, { ok: false, bound: false, error_code: 'workspace_not_allowed' });
  assert.equal(identityReads, 0);
  assert.equal(store.writes, 0);
});

test('same binding is idempotent and existing mappings are not overwritten', async () => {
  const store = createMemoryStore();
  const ctx = context({ store, ...identityMocks() });
  const original = bindInput('codex', CODEx_ID);
  const first = (await callTool('aionui_unified_project_session_bind', original, ctx)).structuredContent;
  const repeat = (await callTool('aionui_unified_project_session_bind', original, ctx)).structuredContent;
  assert.equal(first.created, true);
  assert.equal(repeat.created, false);
  const conflict = (await callTool('aionui_unified_project_session_bind', {
    ...original, conversation_id: 'other-codex-test',
  }, ctx)).structuredContent;
  assert.deepEqual(conflict, { ok: false, bound: false, error_code: 'project_conflict' });
  assert.equal(store.created, 1);
});

test('rejects a conversation already bound to another project without revealing that project', async () => {
  const store = createMemoryStore();
  const ctx = context({ store, ...identityMocks() });
  const first = bindInput('aionrs', AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.aionrs, { project_key: 'project-one' });
  await callTool('aionui_unified_project_session_bind', first, ctx);
  const conflict = (await callTool('aionui_unified_project_session_bind', {
    ...first, project_key: 'project-two',
  }, ctx)).structuredContent;
  assert.deepEqual(conflict, { ok: false, bound: false, error_code: 'conversation_conflict' });
  assert.equal(JSON.stringify(conflict).includes('project-one'), false);
  assert.equal(store.created, 1);
});

test('keeps same-project sessions isolated by Agent', async () => {
  const store = createMemoryStore();
  const ctx = context({ store, ...identityMocks() });
  const codex = (await callTool('aionui_unified_project_session_bind', bindInput('codex', CODEx_ID), ctx)).structuredContent;
  const claude = (await callTool('aionui_unified_project_session_bind', bindInput(
    'claude', AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude,
  ), ctx)).structuredContent;
  assert.equal(codex.ok, true);
  assert.equal(claude.ok, true);
  assert.equal(store.created, 2);
});

test('resolve rechecks the stored identity and rejects stale mappings', async () => {
  const store = createMemoryStore();
  const validCtx = context({ store, ...identityMocks() });
  await callTool('aionui_unified_project_session_bind', bindInput('codex', CODEx_ID), validCtx);

  const staleCtx = context({
    store,
    ...identityMocks({ codex: false }),
  });
  const result = (await callTool('aionui_unified_project_session_resolve', {
    project_key: BASE.project_key,
    agent: 'codex',
    workspace: BASE.workspace,
  }, staleCtx)).structuredContent;
  assert.deepEqual(result, { ok: false, bound: false, error_code: 'scope_unverified' });
  assert.equal(store.writes, 1);
});

test('resolve returns only a freshly verified scoped session', async () => {
  const store = createMemoryStore();
  const ctx = context({ store, ...identityMocks() });
  await callTool('aionui_unified_project_session_bind', bindInput('codex', CODEx_ID), ctx);

  const result = (await callTool('aionui_unified_project_session_resolve', {
    project_key: BASE.project_key,
    agent: 'codex',
    workspace: BASE.workspace,
  }, ctx)).structuredContent;
  assert.deepEqual(result, {
    ok: true,
    agent: 'codex',
    project_key: BASE.project_key,
    conversation_id: CODEx_ID,
    workspace: BASE.workspace,
    reusable: true,
  });
  assert.equal(store.writes, 1);
});
