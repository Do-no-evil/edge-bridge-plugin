import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  createPairedSessionStore,
  getPairedAionUiAgentCatalog,
} from '../scripts/aionui-pair.mjs';
import {
  getAionUiNativeAgentCatalog,
  toListAgentsFromCatalog,
} from '../src/aionui-agent-catalog.mjs';
import { callTool, MCP_TOOLS } from '../src/mcp.mjs';

const COOKIE_SECRET = 'fake-cookie-secret-value';
const USER_ID = 'authenticated-current-user-secret';

async function makeStore(t) {
  const root = await mkdtemp(path.join(process.cwd(), '.agent-catalog-test-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const store = createPairedSessionStore({ filePath: path.join(root, 'private', 'session.json') });
  await store.save({
    version: 1,
    cookies: [
      { name: 'aionui-webhost-session', value: COOKIE_SECRET, path: '/', secure: false, httpOnly: true, expiresAt: null },
      { name: 'aionui-session', value: 'fake-session-cookie', path: '/', secure: false, httpOnly: true, expiresAt: null },
    ],
  });
  return store;
}

const agent = (overrides = {}) => ({
  id: 'agent-real-claude-id',
  name: 'Claude Code',
  backend: 'claude',
  agent_type: 'acp',
  agent_source: 'builtin',
  installed: true,
  enabled: true,
  status: 'online',
  team_capable: false,
  command: '/private/bin/claude',
  args: ['--private'],
  env: { API_KEY: 'do-not-leak-agent-api-key' },
  prompt: 'do-not-leak-agent-prompt',
  user_id: USER_ID,
  ...overrides,
});

const assistant = (overrides = {}) => ({
  id: 'assistant-real-id',
  name: 'Claude Assistant',
  agent_id: 'agent-real-claude-id',
  enabled: true,
  system_prompt: 'do-not-leak-assistant-prompt',
  api_key: 'do-not-leak-assistant-key',
  user_id: USER_ID,
  ...overrides,
});

function response(status, body = null, { jsonReads } = {}) {
  return {
    status,
    headers: { getSetCookie() { return []; }, get() { return null; } },
    async json() {
      if (jsonReads) jsonReads.count += 1;
      return body;
    },
  };
}

function catalogFetch({ agents = [agent()], assistants = [assistant()], statusFor } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    calls.push(parsed.pathname);
    assert.equal(parsed.origin, 'http://127.0.0.1:25808');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    assert.match(init.headers.Cookie, /fake-cookie-secret-value/u);
    const forcedStatus = statusFor?.(parsed.pathname);
    if (forcedStatus) return response(forcedStatus, { detail: `private ${COOKIE_SECRET}` });
    if (parsed.pathname === '/auth/status') return response(200, { user: { id: USER_ID } });
    if (parsed.pathname === '/api/agents/management') return response(200, { success: true, data: agents });
    if (parsed.pathname === '/api/assistants') return response(200, { success: true, data: assistants });
    throw new Error(`Unexpected GET ${parsed.pathname}`);
  };
  return { calls, fetchImpl };
}

test('paired catalog uses only same-origin authenticated GETs and keeps exact aionrs binding', async (t) => {
  const store = await makeStore(t);
  const { calls, fetchImpl } = catalogFetch({
    agents: [agent({ id: 'aion-cli-internal-id', name: 'Aion CLI', agent_type: 'aionrs', backend: null })],
    assistants: [assistant({ id: 'aion-cli-assistant-id', agent_id: 'aion-cli-internal-id', name: 'Aion CLI Assistant' })],
  });
  const catalog = await getAionUiNativeAgentCatalog({ store, fetchImpl });
  assert.deepEqual(calls, ['/auth/status', '/api/agents/management', '/api/assistants']);
  assert.equal(catalog.registry_complete, true);
  assert.equal(catalog.agents[0].id, 'aion-cli-internal-id');
  assert.equal(catalog.agents[0].agent_type, 'aionrs');
  assert.equal(catalog.agents[0].backend, null);
  assert.equal(catalog.assistants[0].id, 'aion-cli-assistant-id');
  assert.equal(catalog.assistants[0].agent_id, 'aion-cli-internal-id');
  assert.equal(catalog.agents[0].actual_availability, true);
});

for (const [status, expectedCode] of [
  [401, 'AGENT_CATALOG_AUTH_REQUIRED'],
  [403, 'AGENT_CATALOG_PERMISSION_DENIED'],
  [404, 'AGENT_CATALOG_ENDPOINT_UNAVAILABLE'],
]) {
  test(`catalog returns incomplete on management GET HTTP ${status} without reading error body`, async (t) => {
    const store = await makeStore(t);
    const reads = { count: 0 };
    let calls = 0;
    const result = await getAionUiNativeAgentCatalog({
      store,
      fetchImpl: async (url, init) => {
        calls += 1;
        const parsed = new URL(url);
        assert.equal(parsed.origin, 'http://127.0.0.1:25808');
        assert.equal(init.redirect, 'manual');
        if (parsed.pathname === '/auth/status') return response(200, { user: { id: USER_ID } });
        return response(status, { detail: COOKIE_SECRET }, { jsonReads: reads });
      },
    });
    assert.equal(calls, 2);
    assert.equal(reads.count, 0);
    assert.equal(result.registry_complete, false);
    assert.equal(result.error_code, expectedCode);
    assert.deepEqual(result.agents, []);
    assert.equal(JSON.stringify(result).includes(COOKIE_SECRET), false);
    assert.equal(JSON.stringify(result).includes(USER_ID), false);
  });
}

test('catalog rejects malformed Agent schema and duplicate Agent or Assistant IDs', async () => {
  const malformed = await getAionUiNativeAgentCatalog({
    getCatalog: async () => ({ agents: [agent({ status: undefined })], assistants: [assistant()] }),
  });
  assert.equal(malformed.registry_complete, false);
  assert.equal(malformed.error_code, 'AGENT_CATALOG_INVALID_RESPONSE');

  const duplicateAgents = await getAionUiNativeAgentCatalog({
    getCatalog: async () => ({ agents: [agent(), agent()], assistants: [assistant()] }),
  });
  assert.equal(duplicateAgents.registry_complete, false);

  const duplicateAssistants = await getAionUiNativeAgentCatalog({
    getCatalog: async () => ({ agents: [agent()], assistants: [assistant(), assistant()] }),
  });
  assert.equal(duplicateAssistants.registry_complete, false);
});

test('catalog distinguishes unknown status and refuses to infer availability from installed/enabled', async () => {
  const result = await getAionUiNativeAgentCatalog({
    getCatalog: async () => ({
      agents: [agent({ status: 'checking' }), agent({ id: 'agent-not-installed', installed: true, enabled: true, status: 'unknown' })],
      assistants: [assistant(), assistant({ id: 'assistant-for-unknown', agent_id: 'agent-not-installed' })],
    }),
  });
  assert.equal(result.registry_complete, true);
  assert.equal(result.agents[0].actual_availability, null);
  assert.equal(result.agents[0].availability_reason, 'status_unknown');
  assert.equal(result.agents[1].actual_availability, null);
});

test('catalog accepts schema-optional Agent fields and retains unmatched Assistants safely', async () => {
  const sparseUnchecked = agent({ id: 'agent-sparse-unchecked', status: 'unchecked', backend: null });
  delete sparseUnchecked.backend;
  delete sparseUnchecked.agent_source;
  delete sparseUnchecked.team_capable;
  const orphanAssistant = assistant({ id: 'assistant-orphan', agent_id: 'agent-not-in-catalog' });
  const result = await getAionUiNativeAgentCatalog({
    getCatalog: async () => ({
      agents: [sparseUnchecked, agent({ id: 'agent-ready-status', status: 'ready' })],
      assistants: [
        assistant({ agent_id: 'agent-sparse-unchecked' }),
        assistant({ id: 'assistant-ready-status', agent_id: 'agent-ready-status' }),
        orphanAssistant,
      ],
    }),
  });

  assert.equal(result.registry_complete, true);
  assert.equal(result.agents[0].backend, null);
  assert.equal(result.agents[0].agent_source, null);
  assert.equal(result.agents[0].team_capable, null);
  assert.equal(result.agents[0].actual_availability, null);
  assert.equal(result.agents[0].availability_reason, 'status_unknown');
  assert.equal(result.agents[1].actual_availability, null);
  assert.equal(result.agents[1].availability_reason, 'status_unknown');
  assert.equal(result.assistants[2].unmatched, true);
  assert.ok(result.warnings.some((warning) => warning.code === 'AGENT_OPTIONAL_FIELDS_MISSING'
    && warning.fields.backend === 1
    && warning.fields.agent_source === 1
    && warning.fields.team_capable === 1));
  assert.ok(result.warnings.some((warning) => warning.code === 'UNMATCHED_ASSISTANTS' && warning.count === 1));
});

test('safe catalog output removes commands, secrets, prompts and user identifiers', async (t) => {
  const store = await makeStore(t);
  const { fetchImpl } = catalogFetch();
  const catalog = await getAionUiNativeAgentCatalog({ store, fetchImpl });
  const json = JSON.stringify(catalog);
  for (const secret of [
    COOKIE_SECRET,
    USER_ID,
    '/private/bin/claude',
    'do-not-leak-agent-api-key',
    'do-not-leak-agent-prompt',
    'do-not-leak-assistant-prompt',
    'do-not-leak-assistant-key',
    'system_prompt',
    'command',
    'args',
    'env',
    'api_key',
  ]) assert.equal(json.includes(secret), false, secret);
});

test('redirects are rejected without following or reading response content', async (t) => {
  const store = await makeStore(t);
  const reads = { count: 0 };
  let calls = 0;
  const result = await getAionUiNativeAgentCatalog({
    store,
    fetchImpl: async (_url, init) => {
      calls += 1;
      assert.equal(init.redirect, 'manual');
      return response(302, { detail: COOKIE_SECRET }, { jsonReads: reads });
    },
  });
  assert.equal(calls, 1);
  assert.equal(reads.count, 0);
  assert.equal(result.registry_complete, false);
  assert.equal(result.error_code, 'AGENT_CATALOG_UNAVAILABLE');
});

test('list_agents shows exact management IDs but marks direct-session support unverified', async () => {
  const catalog = await getAionUiNativeAgentCatalog({
    getCatalog: async () => ({ agents: [agent()], assistants: [assistant()] }),
  });
  const listed = toListAgentsFromCatalog(catalog);
  assert.equal(listed[0].agent, 'agent-real-claude-id');
  assert.equal(listed[0].assistant_id, 'assistant-real-id');
  assert.equal(listed[0].actual_availability, true);
  assert.equal(listed[0].direct_session_support, false);

  const response = await callTool('list_agents', {}, {
    manager: { running: new Map() },
    cfg: {},
    getAionUiNativeAgentCatalog: async () => catalog,
  });
  assert.equal(response.structuredContent.registry_complete, true);
  assert.equal(response.structuredContent.agents[0].agent, 'agent-real-claude-id');
  assert.equal(response.structuredContent.agents[0].direct_session_support, false);
});

test('list_agents uses only the incomplete desktopPairing Codex fallback after catalog failure', async () => {
  const response = await callTool('list_agents', {}, {
    manager: { running: new Map() },
    cfg: {},
    getAionUiNativeAgentCatalog: async () => ({ ok: false, registry_complete: false, error_code: 'AGENT_CATALOG_ENDPOINT_UNAVAILABLE' }),
    getPairedAionUiStatus: async () => ({ authenticated: true }),
  });
  assert.equal(response.structuredContent.registry_complete, false);
  assert.equal(response.structuredContent.catalog_error_code, 'AGENT_CATALOG_ENDPOINT_UNAVAILABLE');
  // 配对原生路径对 codex 与 claude 共用同一套创建/发送/读取契约；目录不可验证时
  // 只列这两项，不臆造其他 Agent。
  assert.deepEqual(response.structuredContent.agents.map((item) => item.agent), ['codex', 'claude']);
  assert.equal(response.structuredContent.agents[0].direct_session_support, 'verified_native_codex');
  assert.equal(response.structuredContent.agents[1].direct_session_support, 'verified_native_claude');
});

test('native Agent catalog MCP tool is registered read-only and keeps Agent and Assistant identities separate', async () => {
  const tool = MCP_TOOLS.find((item) => item.name === 'aionui_native_agent_catalog');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
  const catalog = await getAionUiNativeAgentCatalog({
    getCatalog: async () => ({ agents: [agent()], assistants: [assistant()] }),
  });
  const response = await callTool('aionui_native_agent_catalog', {}, {
    manager: { running: new Map() },
    cfg: {},
    getAionUiNativeAgentCatalog: async () => catalog,
  });
  assert.equal(response.structuredContent.agents[0].id, 'agent-real-claude-id');
  assert.equal(response.structuredContent.assistants[0].id, 'assistant-real-id');
  assert.equal(response.structuredContent.assistants[0].agent_id, 'agent-real-claude-id');
  assert.equal(response.isError, false);
});
