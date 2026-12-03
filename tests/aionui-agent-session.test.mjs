import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  AIONUI_AGENT_SESSION_WRITES_ENABLED,
  createAionUiNativeAgentSession,
  getAionUiNativeAgentSession,
  preflightAionUiNativeAgentSession,
  previewAionUiNativeAgentSessionCreate,
  sendAionUiNativeAgentSessionMessage,
} from '../src/aionui-agent-session.mjs';
import { callTool, MCP_TOOLS } from '../src/mcp.mjs';

const CLAUDE_ID = '2d23ff1c';
const CLAUDE_ASSISTANT = 'bare:2d23ff1c';
const AIONRS_ID = '632f31d2';
const USER_SECRET = 'must-not-appear-user-id';
const CREDENTIAL_SECRET = 'must-not-appear-session-cookie';
const PROMPT_SECRET = 'must-not-appear-private-prompt';

const claudeAgent = (overrides = {}) => ({
  id: CLAUDE_ID,
  name: 'Claude Code',
  backend: 'claude',
  agent_type: 'acp',
  installed: true,
  enabled: true,
  status: 'online',
  actual_availability: true,
  command: '/private/claude',
  env: { token: CREDENTIAL_SECRET },
  prompt: PROMPT_SECRET,
  user_id: USER_SECRET,
  ...overrides,
});

const aionrsAgent = (overrides = {}) => ({
  id: AIONRS_ID,
  name: 'Aion CLI',
  backend: null,
  agent_type: 'aionrs',
  installed: true,
  enabled: true,
  status: 'online',
  actual_availability: true,
  ...overrides,
});

const assistant = (id, agentId, overrides = {}) => ({
  id,
  name: `${id} display name`,
  agent_id: agentId,
  enabled: true,
  prompt: PROMPT_SECRET,
  ...overrides,
});

const catalog = ({ agents = [claudeAgent()], assistants = [assistant(CLAUDE_ASSISTANT, CLAUDE_ID)] } = {}) => ({
  ok: true,
  registry_complete: true,
  scope: 'authenticated_current_user',
  agents,
  assistants,
});

test('preflight resolves exact Claude ACP IDs and emits only safe metadata', async () => {
  const value = catalog();
  const result = await preflightAionUiNativeAgentSession({ agent_id: CLAUDE_ID }, {
    getCatalog: async () => value,
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'management_available');
  assert.equal(result.agent.id, CLAUDE_ID);
  assert.equal(result.assistant.id, CLAUDE_ASSISTANT);
  assert.equal(result.creation_supported, false);
  assert.equal(result.direct_session_unverified, true);
  assert.equal(result.request_sent, false);
  const json = JSON.stringify(result);
  for (const secret of [USER_SECRET, CREDENTIAL_SECRET, PROMPT_SECRET, '/private/claude', 'command', 'env']) {
    assert.equal(json.includes(secret), false, secret);
  }
});

test('preflight uses exact live AionRS binding and never chooses among multiple enabled assistants', async () => {
  const assistants = [
    assistant('aion-assistant-one', AIONRS_ID),
    assistant('aion-assistant-two', AIONRS_ID),
    assistant('aion-assistant-disabled', AIONRS_ID, { enabled: false }),
  ];
  const getCatalog = async () => catalog({ agents: [aionrsAgent()], assistants });
  const ambiguous = await preflightAionUiNativeAgentSession({ agent_id: AIONRS_ID }, { getCatalog });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'ASSISTANT_SELECTION_REQUIRED');
  assert.deepEqual(ambiguous.assistant_choices.map((item) => item.id), ['aion-assistant-one', 'aion-assistant-two']);
  const selected = await preflightAionUiNativeAgentSession({ assistant_id: 'aion-assistant-two' }, { getCatalog });
  assert.equal(selected.ok, true);
  assert.equal(selected.agent.id, AIONRS_ID);
  assert.equal(selected.assistant.id, 'aion-assistant-two');
  assert.equal(selected.assistant_ids.length, 2);
});

test('preflight rejects wrong, unknown, disabled, unavailable and unbound identities', async () => {
  const base = catalog({
    agents: [claudeAgent(), aionrsAgent({ id: 'offline-agent', status: 'offline', actual_availability: false })],
    assistants: [
      assistant(CLAUDE_ASSISTANT, CLAUDE_ID),
      assistant('offline-assistant', 'offline-agent'),
      assistant('disabled-assistant', CLAUDE_ID, { enabled: false }),
    ],
  });
  const getCatalog = async () => base;
  for (const [input, code] of [
    [{ agent_id: 'unknown-agent' }, 'AGENT_ID_NOT_FOUND'],
    [{ assistant_id: 'unknown-assistant' }, 'ASSISTANT_ID_NOT_FOUND'],
    [{ agent_id: 'offline-agent' }, 'AGENT_NOT_AVAILABLE'],
    [{ assistant_id: 'disabled-assistant' }, 'ASSISTANT_NOT_ENABLED'],
    [{ agent_id: CLAUDE_ID, assistant_id: 'offline-assistant' }, 'AGENT_ASSISTANT_BINDING_MISMATCH'],
    [{ agent_id: 'bad/id' }, 'INVALID_AGENT_OR_ASSISTANT_ID'],
    [{}, 'AGENT_OR_ASSISTANT_ID_REQUIRED'],
  ]) {
    const result = await preflightAionUiNativeAgentSession(input, { getCatalog });
    assert.equal(result.code, code);
  }
});

test('preflight safely maps authentication and catalog response failures', async () => {
  for (const code of ['AGENT_CATALOG_AUTH_REQUIRED', 'AGENT_CATALOG_PERMISSION_DENIED']) {
    const result = await preflightAionUiNativeAgentSession({ agent_id: CLAUDE_ID }, {
      getCatalog: async () => ({ ok: false, registry_complete: false, error_code: code }),
    });
    assert.equal(result.code, code);
    assert.equal(result.creation_supported, false);
  }
  const unknown = await preflightAionUiNativeAgentSession({ agent_id: CLAUDE_ID }, {
    getCatalog: async () => { throw new Error(`private ${CREDENTIAL_SECRET}`); },
  });
  assert.equal(unknown.code, 'AGENT_CATALOG_UNAVAILABLE');
  assert.equal(JSON.stringify(unknown).includes(CREDENTIAL_SECRET), false);
  const unscoped = await preflightAionUiNativeAgentSession({ agent_id: CLAUDE_ID }, {
    getCatalog: async () => ({ ...catalog(), scope: 'unknown' }),
  });
  assert.equal(unscoped.code, 'AUTHENTICATED_CATALOG_SCOPE_UNVERIFIED');
});

async function makeWorkspace(t) {
  const root = await mkdtemp(path.join(process.cwd(), '.agent-session-test-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const allowed = path.join(root, 'allowed');
  const workspace = path.join(allowed, 'project');
  await mkdir(workspace, { recursive: true });
  return { root, allowed, workspace, cfg: { allowedWorkspaceRoots: [allowed], defaultWorkspace: workspace } };
}

test('create preview enforces real Bridge workspace roots and stays incomplete for non-Codex contract', async (t) => {
  const { root, allowed, workspace, cfg } = await makeWorkspace(t);
  const preview = await previewAionUiNativeAgentSessionCreate({ agent_id: CLAUDE_ID, workspace }, {
    cfg,
    getCatalog: async () => catalog(),
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.creation_supported, false);
  assert.equal(preview.workspace, workspace);
  assert.deepEqual(preview.known_request_fields, { assistant: { id: CLAUDE_ASSISTANT } });
  assert.equal(preview.payload_preview, null);
  assert.equal(preview.request_sent, false);
  assert.ok(preview.blocked_reasons.includes('workspace_extra_contract_verified_for_codex_only'));

  const outside = path.join(root, 'outside');
  await mkdir(outside);
  const blocked = await previewAionUiNativeAgentSessionCreate({ agent_id: CLAUDE_ID, workspace: outside }, {
    cfg,
    getCatalog: async () => catalog(),
  });
  assert.equal(blocked.code, 'WORKSPACE_NOT_ALLOWED');

  const linked = path.join(allowed, 'linked');
  await symlink(outside, linked);
  const symlinkBlocked = await previewAionUiNativeAgentSessionCreate({ agent_id: CLAUDE_ID, workspace: linked }, {
    cfg,
    getCatalog: async () => catalog(),
  });
  assert.equal(symlinkBlocked.code, 'WORKSPACE_NOT_ALLOWED');
});

test('create and send gates cannot POST, request CSRF, expose secrets, or invoke shell tools', async () => {
  assert.equal(AIONUI_AGENT_SESSION_WRITES_ENABLED, false);
  const calls = [];
  const result = await createAionUiNativeAgentSession({
    agent_id: CLAUDE_ID,
    workspace: process.cwd(),
    csrf_token: CREDENTIAL_SECRET,
    prompt: PROMPT_SECRET,
  }, {
    cfg: { allowedWorkspaceRoots: [process.cwd()], defaultWorkspace: process.cwd() },
    getCatalog: async () => catalog(),
    fetchImpl: async (...args) => { calls.push(args); throw new Error('must not fetch'); },
    spawn: (...args) => { calls.push(args); throw new Error('must not spawn'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CREATE_DISABLED_UNVERIFIED_CONTRACT');
  assert.equal(result.request_sent, false);
  assert.equal(calls.length, 0);

  const send = sendAionUiNativeAgentSessionMessage({
    conversation_id: 'conv_123',
    content: PROMPT_SECRET,
    approved_content: PROMPT_SECRET,
    approval_confirmed: true,
    current_user_authorized: true,
    conversation_owned_by_current_user: true,
    model_cost_acknowledged: true,
  });
  assert.equal(send.code, 'SEND_DISABLED_UNVERIFIED_CONTRACT');
  assert.equal(send.request_sent, false);
  assert.equal(JSON.stringify({ result, send }).includes(PROMPT_SECRET), false);
  assert.equal(JSON.stringify({ result, send }).includes(CREDENTIAL_SECRET), false);
  // Preview construction is pure JavaScript and has no CLI or child-process dependency.

  const noCsrf = await createAionUiNativeAgentSession({ agent_id: CLAUDE_ID, workspace: process.cwd() }, {
    cfg: { allowedWorkspaceRoots: [process.cwd()], defaultWorkspace: process.cwd() },
    getCatalog: async () => catalog(),
  });
  assert.equal(noCsrf.code, 'CREATE_DISABLED_UNVERIFIED_CONTRACT');
  assert.equal(noCsrf.request_sent, false);
});

test('send requires exact approval, cost acknowledgement, current-user ownership, and rejects Team sessions', () => {
  const base = {
    conversation_id: 'conv_123',
    content: 'explicit test content',
    approved_content: 'explicit test content',
    approval_confirmed: true,
    current_user_authorized: true,
    conversation_owned_by_current_user: true,
    model_cost_acknowledged: true,
  };
  assert.equal(sendAionUiNativeAgentSessionMessage({ ...base, approval_confirmed: false }).code, 'APPROVAL_REQUIRED');
  assert.equal(sendAionUiNativeAgentSessionMessage({ ...base, model_cost_acknowledged: false }).code,
    'MODEL_COST_ACKNOWLEDGEMENT_REQUIRED');
  assert.equal(sendAionUiNativeAgentSessionMessage({ ...base, conversation_owned_by_current_user: false }).code,
    'CONVERSATION_OWNERSHIP_UNVERIFIED');
  assert.equal(sendAionUiNativeAgentSessionMessage({ ...base, team_conversation: true }).code,
    'TEAM_CONVERSATION_FORBIDDEN');
  assert.equal(sendAionUiNativeAgentSessionMessage({ ...base, conversation_id: '../team' }).code,
    'INVALID_CONVERSATION_ID');
});

test('metadata GET fails closed on auth, ownership, Team, 401/403, timeout, and unknown response', async () => {
  const id = 'conv_readonly_1';
  assert.equal((await getAionUiNativeAgentSession({ conversation_id: id })).code, 'AUTH_REQUIRED');
  assert.equal((await getAionUiNativeAgentSession({ conversation_id: id }, {
    currentUserAuthorized: true,
  })).code, 'CONVERSATION_OWNERSHIP_UNVERIFIED');
  assert.equal((await getAionUiNativeAgentSession({ conversation_id: id }, {
    currentUserAuthorized: true,
    ownershipVerified: true,
    teamConversation: true,
  })).code, 'TEAM_CONVERSATION_FORBIDDEN');

  for (const [error, code] of [
    [{ status: 401 }, 'AUTH_REQUIRED'],
    [{ status: 403 }, 'PERMISSION_DENIED'],
    [{ code: 'TIMEOUT' }, 'GET_OUTCOME_UNKNOWN'],
    [{}, 'CONVERSATION_GET_UNAVAILABLE'],
  ]) {
    let calls = 0;
    const result = await getAionUiNativeAgentSession({ conversation_id: id }, {
      currentUserAuthorized: true,
      ownershipVerified: true,
      getConversation: async () => { calls += 1; throw error; },
    });
    assert.equal(result.code, code);
    assert.equal(calls, 1);
  }
  const unknown = await getAionUiNativeAgentSession({ conversation_id: id }, {
    currentUserAuthorized: true,
    ownershipVerified: true,
    getConversation: async () => ({ success: true, data: { id, prompt: PROMPT_SECRET } }),
  });
  assert.equal(unknown.code, 'CONVERSATION_RESPONSE_UNVERIFIED');
  const team = await getAionUiNativeAgentSession({ conversation_id: id }, {
    currentUserAuthorized: true,
    ownershipVerified: true,
    getConversation: async () => ({ id, type: 'team', extra: { team_id: 'team_1' } }),
  });
  assert.equal(team.code, 'CONVERSATION_RESPONSE_UNVERIFIED');
  assert.equal(JSON.stringify({ unknown, team }).includes(PROMPT_SECRET), false);
});

test('successful metadata GET returns a whitelist and does not read messages', async () => {
  const result = await getAionUiNativeAgentSession({ conversation_id: 'conv_readonly_2' }, {
    currentUserAuthorized: true,
    ownershipVerified: true,
    getConversation: async () => ({
      id: 'conv_readonly_2',
      type: 'acp',
      assistant: { id: CLAUDE_ASSISTANT },
      extra: { backend: 'claude', workspace: '/private/path', prompt: PROMPT_SECRET },
      messages: [{ content: PROMPT_SECRET }],
    }),
  });
  assert.deepEqual(result, {
    ok: true,
    status: 'metadata_read',
    conversation_id: 'conv_readonly_2',
    type: 'acp',
    assistant_id: CLAUDE_ASSISTANT,
    backend: 'claude',
    direct_session_unverified: true,
    message_content_read: false,
  });
  assert.equal(JSON.stringify(result).includes(PROMPT_SECRET), false);
});

test('preflight MCP tool is registered read-only and does not imply session execution', async () => {
  const tool = MCP_TOOLS.find((item) => item.name === 'aionui_native_agent_session_preflight');
  assert.ok(tool);
  assert.equal(tool.inputSchema.additionalProperties, false);
  const response = await callTool('aionui_native_agent_session_preflight', { agent_id: CLAUDE_ID }, {
    manager: { running: new Map() },
    cfg: {},
    getAionUiNativeAgentCatalog: async () => catalog(),
  });
  assert.equal(response.structuredContent.agent.id, CLAUDE_ID);
  assert.equal(response.structuredContent.creation_supported, false);
  assert.equal(response.structuredContent.direct_session_unverified, true);
  assert.equal(response.isError, false);
});
