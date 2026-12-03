import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AIONUI_NATIVE_TEAM_SEND_TARGET,
  sendAionUiNativeTeamMessage,
} from '../src/aionui-native-team-send.mjs';
import { callTool, MCP_TOOLS } from '../src/mcp.mjs';

const TEAM_ID = AIONUI_NATIVE_TEAM_SEND_TARGET.team_id;
const MESSAGE = 'Synthetic fail-closed writer assertion.';
const BLOCKED = {
  ok: false,
  status: 'blocked',
  code: 'SERVER_WRITE_CONTRACT_UNVERIFIED',
};

test('writer is contract-disabled before paired-store access or any network request', async () => {
  let filePathReads = 0;
  let storeLoads = 0;
  let storeFactoryCalls = 0;
  let fetchCalls = 0;
  const options = {
    get store() {
      filePathReads += 1;
      throw new Error('paired store must not be inspected');
    },
    get fetchImpl() {
      fetchCalls += 1;
      throw new Error('network adapter must not be inspected');
    },
  };

  const inputs = [
    {
      team_id: TEAM_ID,
      content: MESSAGE,
      approval_confirmed: true,
      team_ui_session_confirmed: true,
    },
    {},
    null,
    ['unexpected'],
  ];
  for (const input of inputs) {
    assert.deepEqual(await sendAionUiNativeTeamMessage(input, options), BLOCKED);
  }

  assert.deepEqual(await sendAionUiNativeTeamMessage({
    team_id: TEAM_ID,
    content: MESSAGE,
    approval_confirmed: true,
    team_ui_session_confirmed: true,
  }, {
    fetchImpl: async () => { fetchCalls += 1; throw new Error('network must not be used'); },
    storeFactory: () => {
      storeFactoryCalls += 1;
      return store;
    },
  }), BLOCKED);
  assert.deepEqual(await sendAionUiNativeTeamMessage({}, null), BLOCKED);

  assert.equal(storeFactoryCalls, 0);
  assert.equal(filePathReads, 0);
  assert.equal(storeLoads, 0);
  assert.equal(fetchCalls, 0);
});

test('public writer metadata and MCP dispatch both remain disabled, including injected sender', async () => {
  assert.equal(AIONUI_NATIVE_TEAM_SEND_TARGET.public_mcp_tool, true);
  assert.equal(AIONUI_NATIVE_TEAM_SEND_TARGET.enabled_by_default, false);
  assert.equal(AIONUI_NATIVE_TEAM_SEND_TARGET.contract_verified, false);
  assert.equal('can_send' in AIONUI_NATIVE_TEAM_SEND_TARGET, false);

  const tool = MCP_TOOLS.find(({ name }) => name === 'aionui_native_team_send_test_message');
  assert.ok(tool);
  assert.match(tool.description, /当前禁用/u);
  assert.match(tool.description, /SERVER_WRITE_CONTRACT_UNVERIFIED/u);
  assert.deepEqual(tool.inputSchema.required, ['team_id', 'content', 'approval_confirmed', 'team_ui_session_confirmed']);

  let injectedSenderCalls = 0;
  const ctx = {
    aionuiNativeTeamSendApi: {
      async sendMessage() {
        injectedSenderCalls += 1;
        return { ok: true };
      },
    },
  };
  const result = await callTool('aionui_native_team_send_test_message', {
    team_id: TEAM_ID,
    content: MESSAGE,
    approval_confirmed: true,
    team_ui_session_confirmed: true,
  }, ctx);

  assert.deepEqual(result.structuredContent, BLOCKED);
  assert.equal(result.isError, true);
  assert.equal(injectedSenderCalls, 0);
});
