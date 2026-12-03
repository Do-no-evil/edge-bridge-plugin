import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';
import { readAionUiNativeClaudeProgress, AIONUI_NATIVE_CLAUDE_PROGRESS_TARGET } from '../src/aionui-native-claude-progress.mjs';

const USER_ID = 'synthetic-user-1';
const CONVERSATION_ID = AIONUI_NATIVE_CLAUDE_PROGRESS_TARGET.conversation_id;
const WORKSPACE = AIONUI_NATIVE_CLAUDE_PROGRESS_TARGET.workspace;
const USER_TEXT = 'Reply with exactly CLAUDE-BRIDGE-OK.';
const userMessage = (overrides = {}) => ({
  id: 'message-user',
  conversation_id: CONVERSATION_ID,
  msg_id: '06e5ba80',
  type: 'text',
  position: 'right',
  status: 'finish',
  hidden: false,
  content: { content: USER_TEXT },
  created_at: '2026-11-16T00:00:00Z',
  backend_turn_id: 'turn_bb01fa39',
  ...overrides,
});
const assistantMessage = (text = 'CLAUDE-BRIDGE-OK', overrides = {}) => ({
  id: 'message-assistant',
  conversation_id: CONVERSATION_ID,
  msg_id: 'assistant-msg-1',
  type: 'text',
  position: 'left',
  status: 'finish',
  hidden: false,
  content: { content: text },
  created_at: '2026-11-16T00:00:01Z',
  backend_turn_id: 'turn_bb01fa39',
  ...overrides,
});

async function fixture(t) {
  const root = await mkdtemp(path.join(process.cwd(), '.claude-progress-test-'));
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

function response(status, body) {
  return { status, async json() { return body; } };
}

function fakeFetch({
  userId = USER_ID,
  ownerId = USER_ID,
  messages = [userMessage(), assistantMessage()],
  messagesStatus = 200,
  detailId = CONVERSATION_ID,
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
      return response(200, { user: { id: userId } });
    }
    if (parsed.pathname === `/api/conversations/${CONVERSATION_ID}`) {
      return response(200, {
        success: true,
        data: {
          id: detailId,
          type: 'acp',
          user_id: ownerId,
          assistant: { id: AIONUI_NATIVE_CLAUDE_PROGRESS_TARGET.assistant_id },
          extra: {
            backend: 'claude',
            agent_id: AIONUI_NATIVE_CLAUDE_PROGRESS_TARGET.agent_id,
            workspace: WORKSPACE,
          },
          runtime: { state: 'idle' },
        },
      });
    }
    if (parsed.pathname === `/api/conversations/${CONVERSATION_ID}/messages` && parsed.search === '?limit=20') {
      return response(messagesStatus, {
        success: true,
        data: { items: messages, oldest_cursor: null, newest_cursor: null, has_more_before: false, has_more_after: false },
      });
    }
    assert.fail(`Unexpected synthetic GET: ${parsed.pathname}${parsed.search}`);
  };
  return { fetchImpl, calls };
}

async function read(t, options) {
  const { store } = await fixture(t);
  const { fetchImpl, calls } = fakeFetch(options);
  const result = await readAionUiNativeClaudeProgress({ conversation_id: CONVERSATION_ID }, { store, fetchImpl });
  return { result, calls };
}

test('reads the target user message and its finished assistant reply using authenticated GETs only', async (t) => {
  const { result, calls } = await read(t);

  assert.equal(result.ok, true);
  assert.equal(result.conversation_runtime_state, 'idle');
  assert.equal(result.user_message_present, true);
  assert.equal(result.assistant_reply_present, true);
  assert.equal(result.reply_exact_match, true);
  assert.equal(result.reply_text_if_short, 'CLAUDE-BRIDGE-OK');
  assert.ok(result.reply_text_if_short.length < 180);
  assert.deepEqual(calls.map(({ url }) => `${url.pathname}${url.search}`), [
    '/auth/status',
    `/api/conversations/${CONVERSATION_ID}`,
    `/api/conversations/${CONVERSATION_ID}/messages?limit=20`,
  ]);
  assert.ok(calls.every(({ init }) => init.method === 'GET'));
});

test('reports pending when the target user message exists without an assistant reply', async (t) => {
  const { result } = await read(t, { messages: [userMessage()] });

  assert.equal(result.ok, false);
  assert.equal(result.user_message_present, true);
  assert.equal(result.assistant_reply_present, false);
  assert.equal(result.reply_exact_match, false);
  assert.equal(result.error_code, 'ASSISTANT_REPLY_PENDING');
  assert.equal(result.response_status, 200);
});

test('does not treat thinking or tips messages as assistant replies', async (t) => {
  const thinking = assistantMessage('private-thought', { type: 'thinking' });
  const tips = assistantMessage('private-tip', { type: 'tips', msg_id: 'tip-msg' });
  const { result } = await read(t, { messages: [userMessage(), thinking, tips] });

  assert.equal(result.ok, false);
  assert.equal(result.user_message_present, true);
  assert.equal(result.assistant_reply_present, false);
  assert.equal(result.reply_text_if_short, null);
  assert.equal(result.error_code, 'ASSISTANT_REPLY_PENDING');
  assert.equal(JSON.stringify(result).includes('private-thought'), false);
  assert.equal(JSON.stringify(result).includes('private-tip'), false);
});

test('does not treat a right-position text message as an assistant reply', async (t) => {
  const rightPosition = assistantMessage('not-an-assistant', { position: 'right', msg_id: 'unrelated-user-msg' });
  const { result } = await read(t, { messages: [userMessage(), rightPosition] });

  assert.equal(result.ok, false);
  assert.equal(result.user_message_present, true);
  assert.equal(result.assistant_reply_present, false);
  assert.equal(result.error_code, 'ASSISTANT_REPLY_PENDING');
});

test('rejects a conversation ID other than the fixed target before fetching', async (t) => {
  const { store } = await fixture(t);
  const { fetchImpl, calls } = fakeFetch();
  const result = await readAionUiNativeClaudeProgress({ conversation_id: 'another-conversation' }, { store, fetchImpl });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'FIXED_CONVERSATION_REQUIRED');
  assert.equal(calls.length, 0);
});

test('rejects an incorrectly identified conversation and a cross-conversation message', async (t) => {
  const badDetail = await read(t, { detailId: 'another-conversation' });
  assert.equal(badDetail.result.ok, false);
  assert.equal(badDetail.result.error_code, 'CONVERSATION_RESPONSE_INVALID');
  assert.equal(badDetail.result.response_status, 200);

  const crossMessage = await read(t, { messages: [userMessage({ conversation_id: 'another-conversation' })] });
  assert.equal(crossMessage.result.ok, false);
  assert.equal(crossMessage.result.error_code, 'CROSS_CONVERSATION_MESSAGE');
  assert.equal(crossMessage.result.response_status, 200);
});

test('rejects a conversation owned by a different authenticated identity', async (t) => {
  const { result, calls } = await read(t, { ownerId: 'synthetic-other-user' });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'CONVERSATION_NOT_OWNED_BY_CURRENT_USER');
  assert.equal(result.response_status, 200);
  assert.equal(calls.length, 2);
});

test('reports a failed messages GET with its HTTP status', async (t) => {
  const { result } = await read(t, { messagesStatus: 503 });

  assert.equal(result.ok, false);
  assert.equal(result.user_message_present, false);
  assert.equal(result.assistant_reply_present, false);
  assert.equal(result.error_code, 'HTTP_REJECTED');
  assert.equal(result.response_status, 503);
});

test('matches a missing msg_id only by exact user text and filters unsafe reply text', async (t) => {
  const fallbackUser = userMessage({ msg_id: undefined });
  const exact = await read(t, { messages: [fallbackUser, assistantMessage('CLAUDE-BRIDGE-OK ')] });
  assert.equal(exact.result.user_message_present, true);
  assert.equal(exact.result.assistant_reply_present, true);
  assert.equal(exact.result.reply_exact_match, false);
  assert.equal(exact.result.reply_text_if_short, 'CLAUDE-BRIDGE-OK ');

  for (const unsafeText of ['x'.repeat(180), 'Bearer synthetic-secret']) {
    const unsafe = await read(t, { messages: [userMessage(), assistantMessage(unsafeText)] });
    assert.equal(unsafe.result.assistant_reply_present, true);
    assert.equal(unsafe.result.reply_text_if_short, null);
  }
});
