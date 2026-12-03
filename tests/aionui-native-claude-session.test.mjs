import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';
import {
  createAionUiNativeClaudeTestSession,
  sendAionUiNativeClaudeTestMessage,
} from '../src/aionui-native-claude-session.mjs';

const USER_ID = 'user_synthetic_1';
const CSRF = '0123456789abcdef'.repeat(4);
const CONVERSATION_ID = 'claude_test_123';
const CONTENT = 'Please summarize this synthetic test prompt.';
const AGENT = {
  id: '2d23ff1c', agent_type: 'acp', backend: 'claude', enabled: true,
  installed: true, status: 'online', actual_availability: true,
};
const ASSISTANT = { id: 'bare:2d23ff1c', agent_id: '2d23ff1c', enabled: true };
const CONVERSATION = (workspace) => ({
  id: CONVERSATION_ID,
  type: 'acp',
  assistant: { id: 'bare:2d23ff1c' },
  extra: { backend: 'claude', agent_id: '2d23ff1c', workspace },
});

function response(status, body, setCookies = []) {
  return {
    status,
    headers: { getSetCookie: () => setCookies },
    async json() { return body; },
  };
}

async function fixture(t) {
  const root = await mkdtemp(path.join(process.cwd(), '.claude-native-session-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const store = createPairedSessionStore({ filePath: path.join(root, 'private', 'session.json') });
  await store.save({
    version: 1,
    cookies: [
      { name: 'aionui-webhost-session', value: 'synthetic-host-cookie', path: '/', secure: false, expiresAt: null },
      { name: 'aionui-session', value: 'synthetic-session-cookie', path: '/', secure: false, expiresAt: null },
    ],
  });
  return { root, workspace, store, cfg: { allowedWorkspaceRoots: [root] } };
}

function csrfCookie() {
  return `aionui-csrf-token=${CSRF}; Path=/api/conversations; SameSite=Lax`;
}

function catalog(assistant = ASSISTANT) {
  return {
    ok: true, registry_complete: true, scope: 'authenticated_current_user',
    agents: [AGENT], assistants: [assistant],
  };
}

function makeFetch({ workspace, team = false, noCsrf = false, throwOnPost = false, onPost = () => {} }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    calls.push({ url: parsed, init });
    assert.equal(parsed.origin, 'http://127.0.0.1:25808');
    if (parsed.pathname === '/auth/status') {
      assert.equal(init.method, 'GET');
      return response(200, { user: { id: USER_ID } }, noCsrf ? [] : [csrfCookie()]);
    }
    if (parsed.pathname === '/api/conversations' && init.method === 'GET') {
      return response(200, { success: true, data: { items: [CONVERSATION(workspace)] } },
        noCsrf ? [] : [csrfCookie()]);
    }
    if (parsed.pathname === `/api/conversations/${CONVERSATION_ID}` && init.method === 'GET') {
      return response(200, { success: true, data: team
        ? { ...CONVERSATION(workspace), type: 'team', team_id: 'synthetic_team' }
        : CONVERSATION(workspace) });
    }
    if (parsed.pathname === '/api/conversations' && init.method === 'POST') {
      onPost(JSON.parse(init.body), init);
      if (throwOnPost) throw new Error('synthetic network timeout');
      return response(201, { success: true, data: { id: CONVERSATION_ID } });
    }
    if (parsed.pathname === `/api/conversations/${CONVERSATION_ID}/messages` && init.method === 'POST') {
      onPost(JSON.parse(init.body), init);
      if (throwOnPost) throw new Error('synthetic network timeout');
      return response(202, { success: true, data: { msg_id: 'msg_synthetic_1', turn_id: 'turn_synthetic_1', runtime: { state: 'running' } } });
    }
    assert.fail(`Unexpected fake request: ${init.method} ${parsed.pathname}`);
  };
  return { fetchImpl, calls };
}

const createInput = (workspace, overrides = {}) => ({ workspace, approval_confirmed: true, ...overrides });
const sendInput = (workspace, overrides = {}) => ({
  conversation_id: CONVERSATION_ID,
  workspace,
  content: CONTENT,
  approved_content: CONTENT,
  approval_confirmed: true,
  model_cost_acknowledged: true,
  ...overrides,
});

test('create authorization refusal performs zero POSTs', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch({ workspace: f.workspace });
  const result = await createAionUiNativeClaudeTestSession(createInput(f.workspace, { approval_confirmed: false }), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.code, 'APPROVAL_REQUIRED');
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
});

test('create rejects a non-pinned assistant before POST', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch({ workspace: f.workspace });
  const wrongAssistant = { ...ASSISTANT, id: 'bare:other' };
  const result = await createAionUiNativeClaudeTestSession(createInput(f.workspace), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(wrongAssistant),
  });
  assert.equal(result.code, 'CLAUDE_BINDING_NOT_UNIQUE');
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
});

test('create sends one fixed Claude assistant request and returns a verified ACK', async (t) => {
  const f = await fixture(t);
  const posts = [];
  const { fetchImpl, calls } = makeFetch({ workspace: f.workspace, onPost: (body, init) => posts.push({ body, init }) });
  const result = await createAionUiNativeClaudeTestSession(createInput(f.workspace), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'created');
  assert.equal(result.sent, false);
  assert.equal(result.assistant_id, 'bare:2d23ff1c');
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body.assistant, { id: 'bare:2d23ff1c' });
  assert.deepEqual(posts[0].body.extra, { workspace: f.workspace });
  assert.equal(Object.hasOwn(posts[0].body, 'user_id'), false);
  assert.equal(posts[0].init.headers['x-csrf-token'], CSRF);
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 1);
});

test('create refuses when CSRF is missing and performs zero POSTs', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch({ workspace: f.workspace, noCsrf: true });
  const result = await createAionUiNativeClaudeTestSession(createInput(f.workspace), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.code, 'CSRF_UNAVAILABLE');
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
});

test('send verifies current-user list and returns accepted ACK without claiming completion', async (t) => {
  const f = await fixture(t);
  const posts = [];
  const { fetchImpl, calls } = makeFetch({ workspace: f.workspace, onPost: (body, init) => posts.push({ body, init }) });
  const result = await sendAionUiNativeClaudeTestMessage(sendInput(f.workspace), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'accepted');
  assert.equal(result.runtime_state, 'running');
  assert.notEqual(result.status, 'completed');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.content, CONTENT);
  assert.equal(posts[0].init.headers['x-csrf-token'], CSRF);
  const ownerList = calls.find(({ url }) => url.pathname === '/api/conversations' && url.searchParams.has('user_id'));
  assert.equal(ownerList.url.searchParams.get('user_id'), USER_ID);
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 1);
});

test('send rejects a Team session before POST', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch({ workspace: f.workspace, team: true });
  const result = await sendAionUiNativeClaudeTestMessage(sendInput(f.workspace), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.code, 'TEAM_CONVERSATION_FORBIDDEN');
  assert.equal(result.sent, false);
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
});

test('send timeout is outcome unknown and never retries its POST', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch({ workspace: f.workspace, throwOnPost: true });
  const content = `${CONTENT} [timeout-simulation]`;
  const result = await sendAionUiNativeClaudeTestMessage(sendInput(f.workspace, {
    content,
    approved_content: content,
  }), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.status, 'outcome_unknown');
  assert.equal(result.sent, false);
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 1);
});
