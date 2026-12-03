import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';
import {
  AIONUI_NATIVE_AIONRS_DIAGNOSTICS_TARGET,
  readAionUiNativeAionrsDiagnostics,
} from '../src/aionui-native-aionrs-diagnostics.mjs';

const { conversation_id: CONVERSATION_ID, msg_id: TARGET_MSG_ID, turn_id: TURN_ID } = AIONUI_NATIVE_AIONRS_DIAGNOSTICS_TARGET;
const USER_ID = 'synthetic-aionrs-user';
const TARGET_USER_MESSAGE = {
  id: 'do-not-return-user-row-id',
  conversation_id: CONVERSATION_ID,
  msg_id: TARGET_MSG_ID,
  backend_turn_id: TURN_ID,
  type: 'text',
  position: 'right',
  status: 'finish',
  hidden: false,
  content: { content: 'Reply with exactly AIONRS-BRIDGE-OK.' },
};

function assistantMessage(overrides = {}) {
  return {
    id: 'do-not-return-assistant-row-id',
    conversation_id: CONVERSATION_ID,
    msg_id: 'do-not-return-assistant-msg-id',
    backend_turn_id: TURN_ID,
    type: 'text',
    position: 'left',
    status: 'finish',
    hidden: false,
    content: { content: 'private assistant reply must not be returned' },
    ...overrides,
  };
}

function response(status, body) {
  return { status, async json() { return body; } };
}

async function fixture(t) {
  const root = await mkdtemp(path.join(process.cwd(), '.aionrs-diagnostics-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createPairedSessionStore({ filePath: path.join(root, 'private', 'session.json') });
  await store.save({
    version: 1,
    cookies: [
      { name: 'aionui-webhost-session', value: 'synthetic-host-cookie', path: '/', secure: false, expiresAt: null },
      { name: 'aionui-session', value: 'synthetic-session-cookie', path: '/', secure: false, expiresAt: null },
    ],
  });
  return { store };
}

function makeFetch({
  userId = USER_ID,
  listItems = [{ id: CONVERSATION_ID }],
  detailOverrides = {},
  messages = [TARGET_USER_MESSAGE, assistantMessage()],
  responseOverrides = {},
} = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    calls.push({ url: parsed, init });
    assert.equal(parsed.origin, 'http://127.0.0.1:25808');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.headers.Cookie,
      'aionui-webhost-session=synthetic-host-cookie; aionui-session=synthetic-session-cookie');
    if (parsed.pathname === '/auth/status') {
      return response(responseOverrides.authStatus ?? 200, { user: { id: userId } });
    }
    if (parsed.pathname === '/api/conversations' && parsed.search === '?limit=100') {
      return response(responseOverrides.listStatus ?? 200, { success: true, data: { items: listItems } });
    }
    if (parsed.pathname === `/api/conversations/${CONVERSATION_ID}` && parsed.search === '') {
      return response(responseOverrides.detailStatus ?? 200, {
        success: true,
        data: {
          id: CONVERSATION_ID,
          type: 'aionrs',
          user_id: USER_ID,
          status: 'finished',
          model: { provider: { id: 'vendor-1' }, model: { id: 'model-aionrs-1' } },
          runtime: {
            state: 'idle', task_status: 'finished', has_task: true,
            is_processing: false, turn_id: TURN_ID,
          },
          assistant: { id: AIONUI_NATIVE_AIONRS_DIAGNOSTICS_TARGET.assistant_id },
          extra: {
            agent_id: AIONUI_NATIVE_AIONRS_DIAGNOSTICS_TARGET.agent_id,
            workspace: AIONUI_NATIVE_AIONRS_DIAGNOSTICS_TARGET.workspace,
            backend: 'aionrs',
          },
          ...detailOverrides,
        },
      });
    }
    if (parsed.pathname === `/api/conversations/${CONVERSATION_ID}/messages` && parsed.search === '?limit=20') {
      return response(responseOverrides.messagesStatus ?? 200, {
        success: true, data: { items: messages },
      });
    }
    assert.fail(`Unexpected synthetic request: ${init.method} ${parsed.pathname}${parsed.search}`);
  };
  return { fetchImpl, calls };
}

async function read(t, options = {}) {
  const { store } = await fixture(t);
  const { fetchImpl, calls } = makeFetch(options);
  const result = await readAionUiNativeAionrsDiagnostics({ conversation_id: CONVERSATION_ID }, { store, fetchImpl });
  return { result, calls };
}

test('registers a fixed-session diagnostics tool and dispatches only its read API', async () => {
  const definition = MCP_TOOLS.find(({ name }) => name === 'aionui_native_aionrs_diagnostics');
  assert.ok(definition);
  assert.deepEqual(definition.inputSchema.required, ['conversation_id']);
  assert.equal(definition.inputSchema.properties.conversation_id.const, CONVERSATION_ID);
  assert.equal(definition.inputSchema.additionalProperties, false);
  const received = [];
  const payload = await callTool('aionui_native_aionrs_diagnostics', { conversation_id: CONVERSATION_ID }, {
    manager: {},
    aionuiNativeAionrsDiagnosticsApi: {
      readDiagnostics: async (args) => { received.push(args); return { ok: true, synthetic: true }; },
    },
  });
  assert.equal(payload.structuredContent.synthetic, true);
  assert.deepEqual(received, [{ conversation_id: CONVERSATION_ID }]);
});

test('verifies the bound session and returns safe metadata through GET requests only', async (t) => {
  const { result, calls } = await read(t);
  assert.equal(result.ok, true);
  assert.equal(result.assistant_binding_verified, true);
  assert.equal(result.conversation_status, 'finished');
  assert.equal(result.runtime_state, 'idle');
  assert.equal(result.runtime_task_status, 'finished');
  assert.equal(result.runtime_has_task, true);
  assert.equal(result.runtime_is_processing, false);
  assert.equal(result.runtime_turn_matches_sent, true);
  assert.equal(result.model_configured, true);
  assert.equal(result.provider_id, 'vendor-1');
  assert.equal(result.model_id, 'model-aionrs-1');
  assert.equal(result.target_user_message_present, true);
  assert.equal(result.target_user_message_status, 'finish');
  assert.equal(result.unfinished_assistant_text_count, 0);
  assert.deepEqual(calls.map(({ url }) => `${url.pathname}${url.search}`), [
    '/auth/status',
    '/api/conversations?limit=100',
    `/api/conversations/${CONVERSATION_ID}`,
    `/api/conversations/${CONVERSATION_ID}/messages?limit=20`,
  ]);
  assert.ok(calls.every(({ init }) => init.method === 'GET'));
  const serialized = JSON.stringify(result);
  for (const forbidden of [
    'private assistant reply', 'Reply with exactly', 'do-not-return-user-row-id',
    'do-not-return-assistant-row-id', 'do-not-return-assistant-msg-id', 'synthetic-host-cookie',
    'synthetic-session-cookie', AIONUI_NATIVE_AIONRS_DIAGNOSTICS_TARGET.workspace,
  ]) assert.equal(serialized.includes(forbidden), false);
  assert.deepEqual(result.recent_message_metadata.at(-1), {
    type: 'text', position: 'left', status: 'finish', hidden: false, belongs_to_target_turn: true,
  });
});

test('rejects owner, agent, workspace, and Team mismatches before reading messages', async (t) => {
  const mismatches = [
    { detailOverrides: { user_id: 'different-user' }, expected: 'CONVERSATION_NOT_OWNED_BY_CURRENT_USER' },
    { detailOverrides: { extra: { agent_id: 'wrong-agent', workspace: AIONUI_NATIVE_AIONRS_DIAGNOSTICS_TARGET.workspace } }, expected: 'AIONRS_CONVERSATION_MISMATCH' },
    { detailOverrides: { extra: { agent_id: AIONUI_NATIVE_AIONRS_DIAGNOSTICS_TARGET.agent_id, workspace: '/wrong/workspace' } }, expected: 'AIONRS_CONVERSATION_MISMATCH' },
    { detailOverrides: { type: 'team' }, expected: 'TEAM_CONVERSATION_FORBIDDEN' },
  ];
  for (const mismatch of mismatches) {
    const { result, calls } = await read(t, mismatch);
    assert.equal(result.ok, false);
    assert.equal(result.error_code, mismatch.expected);
    assert.equal(calls.some(({ url }) => url.pathname.endsWith('/messages')), false);
  }
});

test('reports a null model without inferring a no-model error', async (t) => {
  const { result } = await read(t, { detailOverrides: { model: null } });
  assert.equal(result.model_configured, false);
  assert.equal(result.provider_id, null);
  assert.equal(result.model_id, null);
  assert.equal(result.error_message_record_present, false);
  assert.equal(result.error_category, null);
});

test('reports the target user message error state without exposing its content', async (t) => {
  const privateError = 'Unauthorized; Bearer super-secret-token-abcdef123456';
  const { result } = await read(t, {
    messages: [{ ...TARGET_USER_MESSAGE, status: 'error', content: { content: privateError } }],
  });
  assert.equal(result.target_user_message_present, true);
  assert.equal(result.target_user_message_status, 'error');
  assert.equal(result.error_message_record_present, false);
  assert.equal(result.error_category, null);
  assert.equal(JSON.stringify(result).includes(privateError), false);
  assert.equal(JSON.stringify(result).includes('super-secret-token'), false);
});

test('detects tips and error records by category while dropping the raw error text', async (t) => {
  const secretError = 'Rate limit exceeded: token=synthetic-super-secret-value';
  const { result } = await read(t, {
    messages: [
      TARGET_USER_MESSAGE,
      { conversation_id: CONVERSATION_ID, type: 'tips', position: 'center', status: 'finish', content: { content: 'private tip text' } },
      { conversation_id: CONVERSATION_ID, type: 'text', position: 'left', status: 'error', content: { content: secretError } },
    ],
  });
  assert.equal(result.tips_present, true);
  assert.equal(result.error_message_record_present, true);
  assert.equal(result.error_category, 'quota_or_rate_limit');
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(secretError), false);
  assert.equal(serialized.includes('synthetic-super-secret-value'), false);
  assert.equal(serialized.includes('private tip text'), false);
});

test('counts assistant text still in a non-finished state', async (t) => {
  const { result } = await read(t, {
    messages: [TARGET_USER_MESSAGE, assistantMessage({ status: 'work' }), assistantMessage({ status: 'pending' })],
  });
  assert.equal(result.unfinished_assistant_text_count, 2);
  assert.deepEqual(result.unfinished_assistant_text_statuses, ['pending', 'work']);
});

test('returns unknown when the fixed target message is outside the recent message page', async (t) => {
  const { result } = await read(t, {
    messages: [{ ...TARGET_USER_MESSAGE, msg_id: 'another-message' }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.diagnostic_status, 'unknown');
  assert.equal(result.target_user_message_present, null);
  assert.equal(result.target_user_message_status, null);
  assert.equal(result.error_code, 'TARGET_USER_MESSAGE_UNKNOWN');
});

test('rejects arbitrary conversation IDs and extra input fields without making a request', async () => {
  let requests = 0;
  const result = await readAionUiNativeAionrsDiagnostics({ conversation_id: 'other-session' }, {
    fetchImpl: async () => { requests += 1; throw new Error('must not be called'); },
    store: {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'INVALID_INPUT');
  assert.equal(requests, 0);
  const extra = await readAionUiNativeAionrsDiagnostics({ conversation_id: CONVERSATION_ID, msg_id: 'arbitrary' });
  assert.equal(extra.error_code, 'INVALID_INPUT');
});
