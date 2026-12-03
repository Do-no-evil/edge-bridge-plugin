import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AionUiNativeTeamCreatePreviewError,
  previewAionUiNativeTeamCreate,
} from '../src/aionui-native-team-create-preview.mjs';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';

const validInput = {
  name: 'Research team preview',
  agents: [
    { assistant_id: 'assistant_lead_01', assistant_name: 'Lead', role: 'leader' },
    { assistant_id: 'assistant_research_02', assistant_name: 'Researcher', role: 'teammate' },
  ],
};

test('native Team create preview maps the official Leader role and remains non-executable', () => {
  const result = previewAionUiNativeTeamCreate(validInput);
  assert.equal(result.ok, true);
  assert.equal(result.operation, 'team_create_preview');
  assert.equal(result.endpoint.method, 'POST');
  assert.equal(result.endpoint.path, '/api/teams');
  assert.equal(result.request_sent, false);
  assert.equal(result.execution_enabled, false);
  assert.equal(result.model_call_performed, false);
  assert.deepEqual(result.preview, {
    name: 'Research team preview',
    agents: [
      { assistant_id: 'assistant_lead_01', assistant_name: 'Lead', role: 'lead' },
      { assistant_id: 'assistant_research_02', assistant_name: 'Researcher', role: 'teammate' },
    ],
  });
  assert.deepEqual(result.identity, {
    verified: false,
    user_id_accepted: false,
    installed_ui_path: 'AionUi UI 使用登录 cookie 与 CSRF header；映射后的 POST body 不含 user_id',
  });
  assert.equal(result.validation.lineup_source_verified, false);
  assert.equal(result.validation.assistant_ids_verified, false);
  assert.equal(result.validation.model_resolved, false);
  assert.equal(result.validation.duplicate_ids_rejected_by_bridge_preview, true);
  assert.equal(result.validation.installed_ui_allows_repeated_assistant_slots, true);
  assert.deepEqual(result.side_effects, {
    preview_model_calls: 0,
    create_starts_agent: 'unverified',
    create_model_cost: 'unverified',
  });
  assert.equal(result.creation_gate.enabled, false);
  assert.equal(result.creation_gate.explicit_approval_received, false);
  assert.equal(result.scope, 'offline_input_validation_only');
});

test('native Team create preview rejects invalid names and missing or malformed lineups', () => {
  const cases = [
    [{ ...validInput, name: '   ' }, 'TEAM_CREATE_INVALID_NAME'],
    [{ ...validInput, name: `x${'a'.repeat(80)}` }, 'TEAM_CREATE_INVALID_NAME'],
    [{ ...validInput, name: 'unsafe\nname' }, 'TEAM_CREATE_INVALID_NAME'],
    [{ ...validInput, agents: [] }, 'TEAM_CREATE_INVALID_LINEUP'],
    [{ ...validInput, agents: [validInput.agents[0]] }, 'TEAM_CREATE_INVALID_LINEUP'],
    [{ ...validInput, agents: [{ ...validInput.agents[0], role: 'teammate' }, validInput.agents[1]] }, 'TEAM_CREATE_LEADER_REQUIRED'],
    [{ ...validInput, agents: validInput.agents.map((agent) => ({ ...agent, role: 'leader' })) }, 'TEAM_CREATE_LEADER_REQUIRED'],
    [{ ...validInput, agents: [{ ...validInput.agents[0], assistant_id: '../secret' }, validInput.agents[1]] }, 'TEAM_CREATE_INVALID_LINEUP'],
    [{ ...validInput, agents: [{ ...validInput.agents[0], role: 'lead' }, validInput.agents[1]] }, 'TEAM_CREATE_INVALID_LINEUP'],
  ];
  for (const [input, code] of cases) {
    assert.throws(() => previewAionUiNativeTeamCreate(input), (error) => {
      assert.ok(error instanceof AionUiNativeTeamCreatePreviewError);
      assert.equal(error.code, code);
      return true;
    });
  }
});

test('native Team create preview rejects repeated assistant IDs and oversized lineups', () => {
  assert.throws(
    () => previewAionUiNativeTeamCreate({
      ...validInput,
      agents: [validInput.agents[0], { ...validInput.agents[1], assistant_id: validInput.agents[0].assistant_id }],
    }),
    (error) => error.code === 'TEAM_CREATE_DUPLICATE_ASSISTANT_ID',
  );
  assert.throws(
    () => previewAionUiNativeTeamCreate({
      ...validInput,
      agents: Array.from({ length: 9 }, (_, index) => ({
        assistant_id: `assistant_${index}`,
        assistant_name: `Agent ${index}`,
        role: index === 0 ? 'leader' : 'teammate',
      })),
    }),
    (error) => error.code === 'TEAM_CREATE_INVALID_LINEUP',
  );
});

test('native Team create preview rejects identity, approval, workspace, model and credential fields without echoing them', () => {
  const secret = 'private-preview-secret';
  for (const input of [
    { ...validInput, user_id: 'forged-user' },
    { ...validInput, workspace: '/private/path' },
    { ...validInput, approval_confirmed: true },
    { ...validInput, cookie: secret },
    { ...validInput, agents: validInput.agents.map((agent) => ({ ...agent, model: secret })) },
    { ...validInput, agents: validInput.agents.map((agent, index) => index ? agent : ({ ...agent, api_key: secret })) },
  ]) {
    assert.throws(() => previewAionUiNativeTeamCreate(input), (error) => {
      assert.ok(['TEAM_CREATE_INVALID_INPUT', 'TEAM_CREATE_INVALID_LINEUP'].includes(error.code));
      assert.equal(error.message.includes(secret), false);
      assert.equal(error.message.includes('forged-user'), false);
      return true;
    });
  }
});

test('MCP create preview is strict, offline, identity-neutral, and has no create execution tool', async () => {
  const tool = MCP_TOOLS.find(({ name }) => name === 'aionui_native_team_create_preview');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ['name', 'agents']);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.equal(Object.hasOwn(tool.inputSchema.properties, 'user_id'), false);
  assert.equal(MCP_TOOLS.some(({ name }) => name === 'aionui_native_team_create'), false);
  assert.match(tool.description, /不访问网络/u);
  assert.match(tool.description, /不创建 Team/u);

  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error('Unexpected network access'); };
  try {
    const result = await callTool('aionui_native_team_create_preview', validInput, { manager: {}, cfg: {} });
    assert.equal(result.structuredContent.request_sent, false);
    assert.equal(result.structuredContent.identity.verified, false);
    assert.equal(result.structuredContent.creation_gate.enabled, false);
    assert.equal(Object.hasOwn(result.structuredContent, 'user_id'), false);
    assert.equal(fetchCalls, 0);

    const forbiddenApproval = await callTool('aionui_native_team_create_preview', {
      ...validInput,
      approval_confirmed: true,
      http_status: 200,
    }, { manager: {}, cfg: {} });
    assert.equal(forbiddenApproval.structuredContent.request_sent, false);
    assert.equal(forbiddenApproval.structuredContent.code, 'TEAM_CREATE_INVALID_INPUT');
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('MCP preview errors are bounded and do not relay rejected input values', async () => {
  const result = await callTool('aionui_native_team_create_preview', {
    ...validInput,
    name: 'secret-token-value',
    agents: [],
  }, { manager: {}, cfg: {} });
  assert.equal(result.structuredContent.ok, false);
  assert.equal(result.structuredContent.request_sent, false);
  assert.equal(result.structuredContent.code, 'TEAM_CREATE_INVALID_LINEUP');
  assert.equal(JSON.stringify(result.structuredContent).includes('secret-token-value'), false);
});
