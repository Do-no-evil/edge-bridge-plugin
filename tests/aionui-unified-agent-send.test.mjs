import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';
import {
  AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS,
  AIONUI_UNIFIED_AGENT_SEND_WORKSPACE,
  createAionUiUnifiedAgentSendFacade,
} from '../src/aionui-unified-agent-send.mjs';

const BASE = Object.freeze({
  workspace: AIONUI_UNIFIED_AGENT_SEND_WORKSPACE,
  content: 'Synthetic approved test message',
  approved_content: 'Synthetic approved test message',
  approval_confirmed: true,
  model_cost_acknowledged: true,
});
const DELEGATE_KEYS = [
  'conversation_id', 'workspace', 'content', 'approved_content',
  'approval_confirmed', 'model_cost_acknowledged',
].sort();

function delegatePayload(value) {
  return Object.fromEntries(DELEGATE_KEYS.map((key) => [key, value[key]]));
}

function input(agent, overrides = {}) {
  const conversation_id = agent === 'claude'
    ? AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude
    : agent === 'aionrs'
      ? AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.aionrs
      : 'unverified-codex-conversation';
  return { ...BASE, agent, conversation_id, ...overrides };
}

test('registers the unified send tool with every approval field required', () => {
  const tool = MCP_TOOLS.find(({ name }) => name === 'aionui_unified_agent_send_test_message');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, [
    'agent', 'conversation_id', 'workspace', 'content', 'approved_content',
    'approval_confirmed', 'model_cost_acknowledged',
  ]);
  assert.deepEqual(tool.inputSchema.properties.agent.enum, ['codex', 'claude', 'aionrs']);
  assert.equal(tool.inputSchema.properties.workspace.const, AIONUI_UNIFIED_AGENT_SEND_WORKSPACE);
  assert.equal(tool.inputSchema.additionalProperties, false);
});

test('delegates once to only the matching sender and returns normalized ACK metadata', async () => {
  const calls = [];
  const facade = createAionUiUnifiedAgentSendFacade({
    sendClaude: async (payload, options) => {
      calls.push({ engine: 'claude', payload, options });
      return {
        ok: true, status: 'accepted', msg_id: 'msg_claude_1', turn_id: 'turn_claude_1',
        content: 'do not expose', request_sent: true,
      };
    },
    sendAionrs: async (payload, options) => {
      calls.push({ engine: 'aionrs', payload, options });
      return { ok: true, status: 'accepted', msg_id: 'msg_aionrs_1', turn_id: 'turn_aionrs_1' };
    },
  });
  const claudeInput = input('claude');
  const aionrsInput = input('aionrs', { content: 'Synthetic AionRS message', approved_content: 'Synthetic AionRS message' });
  const claude = await facade(claudeInput, { cfg: { marker: 'synthetic' }, getCatalog: () => {} });
  const aionrs = await facade(aionrsInput);

  assert.deepEqual(claude, {
    ok: true, agent: 'claude', conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude,
    status: 'accepted', sent: true, request_sent: true,
    msg_id: 'msg_claude_1', turn_id: 'turn_claude_1', error_code: null,
  });
  assert.deepEqual(aionrs, {
    ok: true, agent: 'aionrs', conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.aionrs,
    status: 'accepted', sent: true, request_sent: true,
    msg_id: 'msg_aionrs_1', turn_id: 'turn_aionrs_1', error_code: null,
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(({ engine }) => engine), ['claude', 'aionrs']);
  assert.deepEqual(Object.keys(calls[0].payload).sort(), DELEGATE_KEYS);
  assert.deepEqual(calls[0].payload, delegatePayload(claudeInput));
  assert.deepEqual(Object.keys(calls[1].payload).sort(), DELEGATE_KEYS);
  assert.deepEqual(calls[0].options, { cfg: { marker: 'synthetic' }, getCatalog: calls[0].options.getCatalog });
  assert.equal(Object.hasOwn(claude, 'content'), false);
  assert.equal(Object.hasOwn(claude, 'request_sent'), true);
});

test('rejects missing approvals, changed text, controls, other workspaces, and cross-engine sessions before delegation', async () => {
  let calls = 0;
  const facade = createAionUiUnifiedAgentSendFacade({
    sendClaude: async () => { calls += 1; return {}; },
    sendAionrs: async () => { calls += 1; return {}; },
  });
  const rejectedInputs = [
    input('claude', { approval_confirmed: false }),
    input('claude', { model_cost_acknowledged: false }),
    input('claude', { approved_content: 'different' }),
    input('claude', { content: 'line\nbreak', approved_content: 'line\nbreak' }),
    input('claude', { workspace: '/tmp/other' }),
    input('claude', { conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.aionrs }),
    input('aionrs', { conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude }),
    input('claude', { conversation_id: 'some-other-conversation' }),
    (() => { const value = input('claude'); delete value.model_cost_acknowledged; return value; })(),
    { ...input('claude'), unexpected: 'must not pass through' },
  ];
  for (const value of rejectedInputs) {
    const result = await facade(value);
    assert.equal(result.agent, value.agent);
    assert.equal(result.conversation_id, value.conversation_id ?? null);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
    assert.equal(result.sent, false);
    assert.equal(result.request_sent, false);
    assert.equal(result.msg_id, null);
    assert.equal(result.turn_id, null);
    assert.equal(typeof result.error_code, 'string');
  }
  assert.equal(calls, 0);
});

test('Codex blocks when the native test conversation identity is not verified', async () => {
  let sends = 0;
  const facade = createAionUiUnifiedAgentSendFacade({
    inspectCodex: async () => ({ ok: false, code: 'UNAVAILABLE' }),
    sendCodex: async () => { sends += 1; },
  });
  const result = await facade(input('codex'));
  assert.deepEqual(result, {
    ok: false, agent: 'codex', conversation_id: 'unverified-codex-conversation',
    status: 'blocked', sent: false, request_sent: false,
    msg_id: null, turn_id: null, error_code: 'SERVER_CONTRACT_UNVERIFIED',
  });
  assert.equal(sends, 0);
});

test('Codex sends once only after strict identity verification and blocks duplicate content', async () => {
  const inspections = [];
  const sends = [];
  const facade = createAionUiUnifiedAgentSendFacade({
    inspectCodex: async ({ conversationId }) => {
      inspections.push({ conversationId });
      return {
        ok: true,
        conversation_id: conversationId,
        agent: 'codex',
        type: 'acp',
        workspace: AIONUI_UNIFIED_AGENT_SEND_WORKSPACE,
        team: false,
        test_conversation: true,
      };
    },
    sendCodex: async (payload) => {
      sends.push(payload);
      return {
        ok: true,
        conversation_id: payload.conversationId,
        msg_id: 'msg_codex_1',
        turn_id: 'turn_codex_1',
        accepted_http_status: 202,
        request_sent: true,
      };
    },
  });
  const codexInput = input('codex', { conversation_id: 'verified-test-conversation' });

  const first = await facade(codexInput);
  const second = await facade(codexInput);

  assert.deepEqual(first, {
    ok: true, agent: 'codex', conversation_id: codexInput.conversation_id,
    status: 'accepted', sent: true, request_sent: true,
    msg_id: 'msg_codex_1', turn_id: 'turn_codex_1', error_code: null,
  });
  assert.equal(inspections.length, 2);
  assert.deepEqual(inspections[0], { conversationId: codexInput.conversation_id });
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0], {
    conversationId: codexInput.conversation_id,
    content: codexInput.content,
    expectedWorkspace: codexInput.workspace,
  });
  assert.deepEqual(second, {
    ok: false, agent: 'codex', conversation_id: codexInput.conversation_id,
    status: 'blocked', sent: false, request_sent: false,
    msg_id: null, turn_id: null, error_code: 'DUPLICATE_REQUEST',
  });
});

test('Codex incomplete ACK is outcome-unknown and cannot be resent', async () => {
  let sends = 0;
  const facade = createAionUiUnifiedAgentSendFacade({
    inspectCodex: async ({ conversationId }) => ({
      ok: true,
      conversation_id: conversationId,
      agent: 'codex',
      type: 'acp',
      workspace: AIONUI_UNIFIED_AGENT_SEND_WORKSPACE,
      team: false,
      test_conversation: true,
    }),
    sendCodex: async () => {
      sends += 1;
      return { ok: true, request_sent: true, msg_id: 'msg_only' };
    },
  });
  const codexInput = input('codex', { conversation_id: 'verified-test-conversation' });
  const first = await facade(codexInput);
  const second = await facade(codexInput);

  assert.deepEqual(first, {
    ok: false, agent: 'codex', conversation_id: codexInput.conversation_id,
    status: 'outcome_unknown', sent: false, request_sent: true,
    msg_id: null, turn_id: null, error_code: 'ACK_UNCONFIRMED',
  });
  assert.equal(second.error_code, 'DUPLICATE_REQUEST');
  assert.equal(sends, 1);
});

test('reserves a process-local digest before delegation to prevent concurrent re-entry', async () => {
  let release;
  let calls = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const facade = createAionUiUnifiedAgentSendFacade({
    sendClaude: async () => {
      calls += 1;
      await pending;
      return { ok: true, status: 'accepted', msg_id: 'msg_once', turn_id: 'turn_once' };
    },
  });
  const firstPromise = facade(input('claude'));
  const second = await facade(input('claude'));
  release();
  const first = await firstPromise;

  assert.equal(calls, 1);
  assert.deepEqual(second, {
    ok: false, agent: 'claude', conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude,
    status: 'blocked', sent: false, request_sent: false,
    msg_id: null, turn_id: null, error_code: 'DUPLICATE_REQUEST',
  });
  assert.deepEqual(first, {
    ok: true, agent: 'claude', conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude,
    status: 'accepted', sent: true, request_sent: true,
    msg_id: 'msg_once', turn_id: 'turn_once', error_code: null,
  });
});

test('a thrown delegate is outcome-unknown and the reserved request cannot delegate twice', async () => {
  let calls = 0;
  const throwing = createAionUiUnifiedAgentSendFacade({
    sendClaude: async () => {
      calls += 1;
      throw new Error('secret cookie and raw server body');
    },
  });
  const first = await throwing(input('claude'));
  const second = await throwing(input('claude'));

  assert.deepEqual(first, {
    ok: false, agent: 'claude', conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude,
    status: 'outcome_unknown', sent: false, request_sent: true,
    msg_id: null, turn_id: null, error_code: 'OUTCOME_UNCONFIRMED',
  });
  assert.equal(JSON.stringify(first).includes('secret cookie'), false);
  assert.equal(calls, 1);
  assert.equal(second.error_code, 'DUPLICATE_REQUEST');
  assert.equal(second.request_sent, false);
});

test('normalizes an explicit preflight block without delegating again', async () => {
  let calls = 0;
  const facade = createAionUiUnifiedAgentSendFacade({
    sendClaude: async () => {
      calls += 1;
      return {
        ok: false, status: 'blocked', sent: false, request_sent: false,
        code: 'APPROVAL_REQUIRED', message: 'must not pass through',
      };
    },
  });
  const first = await facade(input('claude'));
  const second = await facade(input('claude'));

  assert.deepEqual(first, {
    ok: false, agent: 'claude', conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude,
    status: 'blocked', sent: false, request_sent: false,
    msg_id: null, turn_id: null, error_code: 'APPROVAL_REQUIRED',
  });
  assert.equal(JSON.stringify(first).includes('must not pass'), false);
  assert.equal(calls, 1);
  assert.equal(second.error_code, 'DUPLICATE_REQUEST');
  assert.equal(calls, 1);
});

test('a native preflight block remains blocked without retrying', async () => {
  const facade = createAionUiUnifiedAgentSendFacade({
    sendClaude: async () => ({ ok: false, status: 'blocked', sent: false, code: 'AUTH_REQUIRED' }),
  });
  assert.deepEqual(await facade(input('claude')), {
    ok: false, agent: 'claude', conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude,
    status: 'blocked', sent: false, request_sent: false,
    msg_id: null, turn_id: null, error_code: 'AUTH_REQUIRED',
  });
});

test('a non-accepted result after request_sent is outcome-unknown', async () => {
  const facade = createAionUiUnifiedAgentSendFacade({
    sendClaude: async () => ({ ok: false, status: 'blocked', sent: false, request_sent: true, code: 'RAW' }),
  });
  assert.deepEqual(await facade(input('claude')), {
    ok: false, agent: 'claude', conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude,
    status: 'outcome_unknown', sent: false, request_sent: true,
    msg_id: null, turn_id: null, error_code: 'OUTCOME_UNCONFIRMED',
  });
});

test('an accepted response with an invalid ACK is outcome-unknown and cannot retry', async () => {
  let calls = 0;
  const malformedAck = createAionUiUnifiedAgentSendFacade({
    sendClaude: async () => {
      calls += 1;
      return {
        ok: true, status: 'accepted', request_sent: true,
        msg_id: 'safe-id', turn_id: 'bad\nturn',
      };
    },
  });
  const first = await malformedAck(input('claude'));
  const second = await malformedAck(input('claude'));

  assert.deepEqual(first, {
    ok: false, agent: 'claude', conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude,
    status: 'outcome_unknown', sent: false, request_sent: true,
    msg_id: null, turn_id: null, error_code: 'ACK_UNCONFIRMED',
  });
  assert.equal(second.error_code, 'DUPLICATE_REQUEST');
  assert.equal(calls, 1);
});

test('returns only a safe outcome when the delegated sender cannot confirm acceptance', async () => {
  const facade = createAionUiUnifiedAgentSendFacade({
    sendAionrs: async () => ({ ok: false, status: 'outcome_unknown', code: 'RAW', message: 'private' }),
  });
  assert.deepEqual(await facade(input('aionrs')), {
    ok: false, agent: 'aionrs', conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.aionrs,
    status: 'outcome_unknown', sent: false, request_sent: true,
    msg_id: null, turn_id: null, error_code: 'OUTCOME_UNCONFIRMED',
  });
});

test('MCP dispatch injects the matching Claude and AionRS senders with cfg and catalog', async () => {
  const received = [];
  const cfg = { marker: 'synthetic-config' };
  const catalog = async () => ({ marker: 'synthetic-catalog' });
  const ctx = {
    manager: {},
    cfg,
    getAionUiNativeAgentCatalog: catalog,
    aionuiNativeClaudeSessionApi: {
      sendMessage: async (payload, options) => {
        received.push({ engine: 'claude', payload, options });
        return { ok: true, status: 'accepted', msg_id: 'mock_claude_msg', turn_id: 'mock_claude_turn' };
      },
    },
    aionuiNativeAionrsSessionApi: {
      sendMessage: async (payload, options) => {
        received.push({ engine: 'aionrs', payload, options });
        return { ok: true, status: 'accepted', msg_id: 'mock_aionrs_msg', turn_id: 'mock_aionrs_turn' };
      },
    },
  };
  const claudeInput = input('claude', { content: 'MCP Claude mock', approved_content: 'MCP Claude mock' });
  const aionrsInput = input('aionrs', { content: 'MCP AionRS mock', approved_content: 'MCP AionRS mock' });
  const claude = await callTool('aionui_unified_agent_send_test_message', claudeInput, ctx);
  const aionrs = await callTool('aionui_unified_agent_send_test_message', aionrsInput, ctx);

  assert.equal(received.length, 2);
  assert.deepEqual(received.map(({ engine }) => engine), ['claude', 'aionrs']);
  assert.deepEqual(Object.keys(received[0].payload).sort(), DELEGATE_KEYS);
  assert.deepEqual(received[0].payload, delegatePayload(claudeInput));
  assert.deepEqual(Object.keys(received[1].payload).sort(), DELEGATE_KEYS);
  assert.deepEqual(received[1].payload, delegatePayload(aionrsInput));
  for (const call of received) {
    assert.equal(call.options.cfg, cfg);
    assert.equal(call.options.getCatalog, catalog);
  }
  assert.deepEqual(claude.structuredContent, {
    ok: true, agent: 'claude', conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude,
    status: 'accepted', sent: true, request_sent: true,
    msg_id: 'mock_claude_msg', turn_id: 'mock_claude_turn', error_code: null,
  });
  assert.deepEqual(aionrs.structuredContent, {
    ok: true, agent: 'aionrs', conversation_id: AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.aionrs,
    status: 'accepted', sent: true, request_sent: true,
    msg_id: 'mock_aionrs_msg', turn_id: 'mock_aionrs_turn', error_code: null,
  });
  assert.equal(claude.isError, false);
  assert.equal(aionrs.isError, false);
});
