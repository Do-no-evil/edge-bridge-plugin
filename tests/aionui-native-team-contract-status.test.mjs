import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getAionUiNativeTeamContractStatus,
} from '../src/aionui-native-team-contract-status.mjs';
import {
  AIONUI_NATIVE_TEAM_SEND_TARGET,
  sendAionUiNativeTeamMessage,
} from '../src/aionui-native-team-send.mjs';
import { callTool, MCP_TOOLS } from '../src/mcp.mjs';

const EXPECTED_STATUS = {
  ok: true,
  source: 'bridge_static_contract',
  app_version_reference: '2.2.2',
  core_source_tag: 'v0.2.2',
  installed_core_commit_verified: false,
  team_message_route_documented: true,
  team_post_may_ensure_session: true,
  ack_means_completion: false,
  writer_enabled: false,
  real_post_allowed: false,
  readiness_only: true,
  requires_user_approval_for_live_test: true,
};

test('returns the fixed static Team route contract', () => {
  assert.deepEqual(getAionUiNativeTeamContractStatus(), EXPECTED_STATUS);
  assert.deepEqual(getAionUiNativeTeamContractStatus(), EXPECTED_STATUS);
});

test('registers and dispatches the status tool without reading paired state or invoking network adapters', async () => {
  const definition = MCP_TOOLS.find(({ name }) => name === 'aionui_native_team_contract_status');
  assert.ok(definition);
  assert.deepEqual(definition.inputSchema, {
    type: 'object',
    properties: {},
    additionalProperties: false,
  });
  assert.match(definition.description, /不证明本机安装二进制/u);
  assert.match(definition.description, /不调用本地 HTTP/u);

  let sideEffects = 0;
  const ctx = {
    manager: {},
    cfg: {},
    getPairedAionUiStatus() { sideEffects += 1; throw new Error('paired state accessed'); },
    aionuiNativeTeamSendApi: {
      preflightSend() { sideEffects += 1; throw new Error('readiness adapter invoked'); },
      sendMessage() { sideEffects += 1; throw new Error('writer adapter invoked'); },
    },
    aionuiNativeTeamRestApi: new Proxy({}, {
      get() { sideEffects += 1; throw new Error('Team REST adapter accessed'); },
    }),
    fetchImpl() { sideEffects += 1; throw new Error('network invoked'); },
  };
  const result = await callTool('aionui_native_team_contract_status', {}, ctx);

  assert.deepEqual(result.structuredContent, EXPECTED_STATUS);
  assert.equal(result.isError, false);
  assert.equal(sideEffects, 0);
});

test('keeps the existing Team writer fail-closed even with injected adapters', async () => {
  assert.equal(AIONUI_NATIVE_TEAM_SEND_TARGET.contract_verified, false);
  assert.equal(AIONUI_NATIVE_TEAM_SEND_TARGET.enabled_by_default, false);

  let sideEffects = 0;
  const blocked = {
    ok: false,
    status: 'blocked',
    code: 'SERVER_WRITE_CONTRACT_UNVERIFIED',
  };
  const sendArgs = {
    team_id: AIONUI_NATIVE_TEAM_SEND_TARGET.team_id,
    content: 'Synthetic test message',
    approval_confirmed: true,
    team_ui_session_confirmed: true,
  };
  const ctx = {
    manager: {},
    cfg: {},
    aionuiNativeTeamSendApi: {
      async sendMessage() { sideEffects += 1; return { ok: true }; },
    },
  };

  const direct = await sendAionUiNativeTeamMessage(sendArgs, {
    get store() { sideEffects += 1; throw new Error('paired store accessed'); },
    get fetchImpl() { sideEffects += 1; throw new Error('network adapter accessed'); },
  });
  const dispatched = await callTool('aionui_native_team_send_test_message', sendArgs, ctx);

  assert.deepEqual(direct, blocked);
  assert.deepEqual(dispatched.structuredContent, blocked);
  assert.equal(dispatched.isError, true);
  assert.equal(sideEffects, 0);
});
