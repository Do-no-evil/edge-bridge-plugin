import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';
import {
  AIONUI_UNIFIED_AGENT_STATUS_CONVERSATIONS,
  readAionUiUnifiedAgentStatus,
} from '../src/aionui-unified-agent-status.mjs';

const CLAUDE_ID = AIONUI_UNIFIED_AGENT_STATUS_CONVERSATIONS.claude;
const AIONRS_ID = AIONUI_UNIFIED_AGENT_STATUS_CONVERSATIONS.aionrs;

test('registers a read-only unified tool and dispatches only through engine-specific readers', async () => {
  const definition = MCP_TOOLS.find((tool) => tool.name === 'aionui_unified_agent_status');
  assert.ok(definition);
  assert.deepEqual(definition.inputSchema.required, ['agent', 'conversation_id']);
  assert.equal(definition.inputSchema.additionalProperties, false);
  const reads = [];
  const result = await readAionUiUnifiedAgentStatus({
    agent: 'aionrs', conversation_id: AIONRS_ID, msg_id: 'ack-1', expected_reply: 'done',
  }, {
    codexReader: async () => { throw new Error('wrong engine'); },
    claudeReader: async () => { throw new Error('wrong engine'); },
    aionrsReader: async (args) => {
      reads.push(args);
      return {
        ok: true, conversation_id: AIONRS_ID, conversation_runtime_state: 'idle',
        user_message_present: true, assistant_reply_present: true,
        assistant_reply_complete: true, expected_reply_match: true,
      };
    },
  });
  assert.deepEqual(reads, [{ conversation_id: AIONRS_ID, msg_id: 'ack-1', expected_reply: 'done' }]);
  assert.deepEqual(result, {
    ok: true, agent: 'aionrs', conversation_id: AIONRS_ID,
    conversation_runtime_state: 'idle', user_message_present: true,
    assistant_reply_present: true, assistant_reply_complete: true,
    expected_reply_match: true, error_code: null,
  });
});

test('rejects wrong fixed-session IDs and unsupported options before calling a reader', async () => {
  let calls = 0;
  const readers = {
    codexReader: async () => { calls += 1; return {}; },
    claudeReader: async () => { calls += 1; return {}; },
    aionrsReader: async () => { calls += 1; return {}; },
  };
  const claude = await readAionUiUnifiedAgentStatus({ agent: 'claude', conversation_id: 'be95ef2f' }, readers);
  assert.equal(claude.error_code, 'FIXED_CONVERSATION_REQUIRED');
  assert.equal(claude.user_message_present, 'not_observed');
  const aionrs = await readAionUiUnifiedAgentStatus({ agent: 'aionrs', conversation_id: 'other-session' }, readers);
  assert.equal(aionrs.error_code, 'FIXED_CONVERSATION_REQUIRED');
  const codex = await readAionUiUnifiedAgentStatus({ agent: 'codex', conversation_id: 'native-1', msg_id: 'x' }, readers);
  assert.equal(codex.error_code, 'MSG_ID_UNSUPPORTED_FOR_AGENT');
  assert.equal(calls, 0);
  assert.equal(CLAUDE_ID, '304a6a5a');
});

test('preserves not-observed fields and never treats an accepted 202 as a completed reply', async () => {
  const pending = await readAionUiUnifiedAgentStatus({ agent: 'codex', conversation_id: 'native-1' }, {
    codexReader: async () => ({
      ok: true, conversation_id: 'native-1', runtime_state: 'running',
      accepted_http_status: 202,
    }),
  });
  assert.deepEqual(pending, {
    ok: true, agent: 'codex', conversation_id: 'native-1',
    conversation_runtime_state: 'running', user_message_present: 'not_observed',
    assistant_reply_present: 'not_observed', assistant_reply_complete: 'not_observed',
    expected_reply_match: 'not_observed', error_code: null,
  });
});

test('does not expose text and compares a Codex expected reply only after finish', async () => {
  const result = await readAionUiUnifiedAgentStatus({
    agent: 'codex', conversation_id: 'native-2', expected_reply: 'CODEX-OK',
  }, {
    codexReader: async () => ({
      ok: true, conversation_id: 'native-2', runtime_state: 'idle',
      status: 'finish', last_assistant_text: 'CODEX-OK',
    }),
  });
  assert.deepEqual(result, {
    ok: true, agent: 'codex', conversation_id: 'native-2',
    conversation_runtime_state: 'idle', user_message_present: 'not_observed',
    assistant_reply_present: true, assistant_reply_complete: true,
    expected_reply_match: true, error_code: null,
  });
  assert.equal(Object.hasOwn(result, 'reply_text_if_short'), false);
});

test('MCP dispatch allows synthetic reader injection without touching a paired session', async () => {
  const received = [];
  const ctx = {
    manager: {},
    aionuiNativeClaudeProgressApi: {
      readProgress: async (args) => {
        received.push(args);
        return {
          ok: true, conversation_id: CLAUDE_ID,
          conversation_runtime_state: 'idle', user_message_present: true,
          assistant_reply_present: true, reply_exact_match: true,
        };
      },
    },
  };
  const toolResult = await callTool('aionui_unified_agent_status', {
    agent: 'claude', conversation_id: CLAUDE_ID,
  }, ctx);
  assert.deepEqual(received, [{ conversation_id: CLAUDE_ID }]);
  assert.equal(toolResult.structuredContent.assistant_reply_complete, true);
  assert.equal(toolResult.structuredContent.expected_reply_match, 'not_observed');
});
