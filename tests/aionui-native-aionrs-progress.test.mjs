import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';
import {
  readAionUiNativeAionrsProgress,
  AIONUI_NATIVE_AIONRS_PROGRESS_TARGET,
} from '../src/aionui-native-aionrs-progress.mjs';

const USER_ID = 'synthetic-aionrs-user';
const CONVERSATION_ID = 'aionrs_new_session_456';
const MSG_ID = 'msg_ack_789';
const WORKSPACE = AIONUI_NATIVE_AIONRS_PROGRESS_TARGET.workspace;
const USER_TEXT = 'Synthetic user request';

const userMessage = (overrides = {}) => ({
  id: 'synthetic-user-row',
  conversation_id: CONVERSATION_ID,
  msg_id: MSG_ID,
  type: 'text',
  position: 'right',
  status: 'finish',
  hidden: false,
  content: { content: USER_TEXT },
  ...overrides,
});

const assistantMessage = (content = 'AIONRS-BRIDGE-OK', overrides = {}) => ({
  id: 'synthetic-assistant-row',
  conversation_id: CONVERSATION_ID,
  msg_id: 'assistant_msg_synthetic',
  type: 'text',
  position: 'left',
  status: 'finish',
  hidden: false,
  content: { content },
  ...overrides,
});

function response(status, body) {
  return { status, async json() { return body; } };
}

async function fixture(t) {
  const root = await mkdtemp(path.join(process.cwd(), '.aionrs-progress-test-'));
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
  ownerId = USER_ID,
  detailOverrides = {},
  messages = [userMessage(), assistantMessage()],
  listItems = [{ id: CONVERSATION_ID }],
  listStatus = 200,
  detailStatus = 200,
  messagesStatus = 200,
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
      assert.equal(parsed.search, '');
      return response(200, { user: { id: userId } });
    }
    if (parsed.pathname === '/api/conversations' && parsed.search === '?limit=100') {
      return response(listStatus, { success: true, data: { items: listItems } });
    }
    if (parsed.pathname === `/api/conversations/${CONVERSATION_ID}` && parsed.search === '') {
      return response(detailStatus, {
        success: true,
        data: {
          id: CONVERSATION_ID,
          type: 'aionrs',
          user_id: ownerId,
          assistant: { id: AIONUI_NATIVE_AIONRS_PROGRESS_TARGET.assistant_id },
          extra: {
            agent_id: AIONUI_NATIVE_AIONRS_PROGRESS_TARGET.agent_id,
            workspace: WORKSPACE,
            backend: null,
          },
          runtime: { state: 'idle' },
          ...detailOverrides,
        },
      });
    }
    if (parsed.pathname === `/api/conversations/${CONVERSATION_ID}/messages` && parsed.search === '?limit=20') {
      return response(messagesStatus, {
        success: true,
        data: { items: messages, oldest_cursor: null, newest_cursor: null },
      });
    }
    assert.fail(`Unexpected synthetic request: ${init.method} ${parsed.pathname}${parsed.search}`);
  };
  return { fetchImpl, calls };
}

async function read(t, options = {}, inputOverrides = {}) {
  const { store } = await fixture(t);
  const { fetchImpl, calls } = makeFetch(options);
  const result = await readAionUiNativeAionrsProgress({
    conversation_id: CONVERSATION_ID,
    msg_id: MSG_ID,
    ...inputOverrides,
  }, { store, fetchImpl });
  return { result, calls };
}

test('registers and dispatches the AionRS progress tool as read-only', async () => {
  const definition = MCP_TOOLS.find((tool) => tool.name === 'aionui_native_aionrs_progress');
  assert.ok(definition);
  assert.deepEqual(definition.inputSchema.required, ['conversation_id']);
  assert.equal(definition.inputSchema.properties.msg_id.type, 'string');
  assert.equal(definition.inputSchema.properties.expected_reply.type, 'string');
  const calls = [];
  const ctx = {
    manager: {},
    aionuiNativeAionrsProgressApi: {
      readProgress: async (args) => { calls.push(args); return { ok: true, synthetic: true }; },
    },
  };
  const payload = await callTool('aionui_native_aionrs_progress', {
    conversation_id: CONVERSATION_ID, msg_id: MSG_ID,
  }, ctx);
  assert.equal(payload.structuredContent.synthetic, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { conversation_id: CONVERSATION_ID, msg_id: MSG_ID });
});

test('reads only the owned AionRS conversation and recognizes its finished exact reply', async (t) => {
  const { result, calls } = await read(t, {}, { expected_reply: 'AIONRS-BRIDGE-OK' });
  assert.equal(result.ok, true);
  assert.equal(result.conversation_runtime_state, 'idle');
  assert.equal(result.user_message_present, true);
  assert.equal(result.assistant_reply_present, true);
  assert.equal(result.assistant_reply_complete, true);
  assert.equal(result.expected_reply_match, true);
  assert.equal(result.reply_text_if_short, 'AIONRS-BRIDGE-OK');
  assert.deepEqual(calls.map(({ url }) => `${url.pathname}${url.search}`), [
    '/auth/status',
    '/api/conversations?limit=100',
    `/api/conversations/${CONVERSATION_ID}`,
    `/api/conversations/${CONVERSATION_ID}/messages?limit=20`,
  ]);
  assert.ok(calls.every(({ init }) => init.method === 'GET'));
});

test('reports an idle runtime separately from a missing assistant reply', async (t) => {
  const { result } = await read(t, { messages: [userMessage()] });
  assert.equal(result.ok, false);
  assert.equal(result.conversation_runtime_state, 'idle');
  assert.equal(result.user_message_present, true);
  assert.equal(result.assistant_reply_present, false);
  assert.equal(result.assistant_reply_complete, false);
  assert.equal(result.error_code, 'ASSISTANT_REPLY_PENDING');
});

test('does not count thinking, tool, tips, hidden, or unfinished messages as complete replies', async (t) => {
  const messages = [
    userMessage(),
    assistantMessage('private thought', { type: 'thinking' }),
    assistantMessage('private tool data', { type: 'tool' }),
    assistantMessage('private tip', { type: 'tips' }),
    assistantMessage('hidden text', { hidden: true }),
    assistantMessage('still streaming', { status: 'generating' }),
  ];
  const { result } = await read(t, { messages });
  assert.equal(result.assistant_reply_present, true);
  assert.equal(result.assistant_reply_complete, false);
  assert.equal(result.reply_text_if_short, null);
  assert.equal(result.error_code, 'ASSISTANT_REPLY_PENDING');
  const serialized = JSON.stringify(result);
  for (const text of ['private thought', 'private tool data', 'private tip', 'hidden text', 'still streaming']) {
    assert.equal(serialized.includes(text), false);
  }
});

test('rejects wrong assistant bindings and Team conversations before reading messages', async (t) => {
  const wrongAssistant = await read(t, {
    detailOverrides: { assistant: { id: 'bare:aionui-assistant' } },
  });
  assert.equal(wrongAssistant.result.error_code, 'AIONRS_CONVERSATION_MISMATCH');
  assert.equal(wrongAssistant.calls.some(({ url }) => url.pathname.endsWith('/messages')), false);

  const wrongBackend = await read(t, {
    detailOverrides: { extra: { agent_id: '632f31d2', workspace: WORKSPACE, backend: 'codex' } },
  });
  assert.equal(wrongBackend.result.error_code, 'AIONRS_CONVERSATION_MISMATCH');
  assert.equal(wrongBackend.calls.some(({ url }) => url.pathname.endsWith('/messages')), false);

  const team = await read(t, {
    detailOverrides: { type: 'team', team_id: 'synthetic-team' },
  });
  assert.equal(team.result.error_code, 'TEAM_CONVERSATION_FORBIDDEN');
  assert.equal(team.calls.some(({ url }) => url.pathname.endsWith('/messages')), false);
});

test('rejects conversations absent from the authenticated list and detail ownership mismatches', async (t) => {
  const absent = await read(t, { listItems: [{ id: 'another-session' }] });
  assert.equal(absent.result.error_code, 'CONVERSATION_NOT_OWNED_BY_CURRENT_USER');
  assert.equal(absent.calls.some(({ url }) => url.pathname === `/api/conversations/${CONVERSATION_ID}`), false);

  const mismatch = await read(t, { ownerId: 'synthetic-other-user' });
  assert.equal(mismatch.result.error_code, 'CONVERSATION_NOT_OWNED_BY_CURRENT_USER');
  assert.equal(mismatch.calls.some(({ url }) => url.pathname.endsWith('/messages')), false);
});

test('reports permission failures with the HTTP status', async (t) => {
  const { result } = await read(t, { messagesStatus: 403 });
  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'PERMISSION_DENIED');
  assert.equal(result.response_status, 403);
  assert.equal(result.assistant_reply_complete, false);
});

test('requires the exact target user msg_id and rejects cross-conversation messages', async (t) => {
  const wrongMsg = await read(t, { messages: [userMessage(), assistantMessage()] }, { msg_id: 'not-the-ack' });
  assert.equal(wrongMsg.result.error_code, 'TARGET_USER_MESSAGE_NOT_FOUND');
  assert.equal(wrongMsg.result.user_message_present, false);

  const crossConversation = await read(t, {
    messages: [userMessage({ conversation_id: 'another-session' }), assistantMessage()],
  });
  assert.equal(crossConversation.result.error_code, 'CROSS_CONVERSATION_MESSAGE');
  assert.equal(crossConversation.result.reply_text_if_short, null);
});

test('does not confirm a user message whose msg_id is missing when selecting the newest user text', async (t) => {
  const { result } = await read(t, { messages: [userMessage({ msg_id: undefined })] }, { msg_id: undefined });
  assert.equal(result.error_code, 'USER_MESSAGE_ID_UNCONFIRMED');
  assert.equal(result.user_message_present, true);
  assert.equal(result.assistant_reply_complete, false);
});

test('supports omitted msg_id by selecting the newest user text and correlating its exact ID', async (t) => {
  const { result } = await read(t, {}, { msg_id: undefined });
  assert.equal(result.ok, true);
  assert.equal(result.user_message_present, true);
  assert.equal(result.assistant_reply_complete, true);
});

test('filters long or credential-like reply text while retaining completion and match status', async (t) => {
  for (const unsafeText of ['x'.repeat(180), 'Bearer synthetic-secret-value']) {
    const { result } = await read(t, { messages: [userMessage(), assistantMessage(unsafeText)] }, {
      expected_reply: unsafeText,
    });
    assert.equal(result.assistant_reply_complete, true);
    assert.equal(result.expected_reply_match, true);
    assert.equal(result.reply_text_if_short, null);
    assert.equal(JSON.stringify(result).includes(unsafeText), false);
  }
});

