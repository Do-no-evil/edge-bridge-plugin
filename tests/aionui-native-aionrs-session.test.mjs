import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';
import { DEMO_WORKSPACE } from '../src/paths.mjs';
import {
  createAionUiNativeAionrsTestSession,
  sendAionUiNativeAionrsTestMessage,
} from '../src/aionui-native-aionrs-session.mjs';

const USER_ID = 'user_synthetic_aionrs_1';
const CSRF = '1234567890abcdef'.repeat(4);
const CONVERSATION_ID = 'aionrs_test_123';
const WORKSPACE = DEMO_WORKSPACE;
const CONTENT = 'Synthetic AionRS test message; no real model call is made.';
const AGENT = {
  id: '632f31d2', agent_type: 'aionrs', backend: null, enabled: true,
  installed: true, status: 'online', actual_availability: true,
};
const ASSISTANT = { id: 'bare:632f31d2', agent_id: '632f31d2', enabled: true };
const CONVERSATION = (overrides = {}) => ({
  id: CONVERSATION_ID,
  type: 'aionrs',
  assistant: { id: 'bare:632f31d2' },
  extra: { agent_id: '632f31d2', workspace: WORKSPACE, backend: null },
  ...overrides,
});

function response(status, body, setCookies = [], { combined = false, combinedValue } = {}) {
  const headers = combined
    ? { get: (name) => name.toLowerCase() === 'set-cookie' ? combinedValue ?? setCookies.join(', ') : null }
    : { getSetCookie: () => setCookies };
  return { status, headers, async json() { return body; } };
}

async function fixture(t) {
  const root = await mkdtemp(path.join(process.cwd(), '.aionrs-native-session-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createPairedSessionStore({ filePath: path.join(root, 'private', 'session.json') });
  await store.save({
    version: 1,
    cookies: [
      { name: 'aionui-webhost-session', value: 'synthetic-host-cookie', path: '/', secure: false, expiresAt: null },
      { name: 'aionui-session', value: 'synthetic-session-cookie', path: '/', secure: false, expiresAt: null },
    ],
  });
  return {
    root, store,
    cfg: { allowedWorkspaceRoots: [path.join(process.cwd(), 'workspaces')] },
  };
}

function csrfCookie() {
  return `aionui-csrf-token=${CSRF}; Path=/api/conversations; SameSite=Lax`;
}

function catalog(assistant = ASSISTANT, agent = AGENT) {
  return {
    ok: true, registry_complete: true, scope: 'authenticated_current_user',
    agents: [agent], assistants: [
      assistant,
      { id: 'aionui-assistant', agent_id: '632f31d2', enabled: true },
      { id: 'work-manager', agent_id: '632f31d2', enabled: true },
    ],
  };
}

function makeFetch(options = {}) {
  const {
    team = false, noCsrf = false, notOwned = false, backend = null,
    throwOnPost = false, onPost = () => {}, authStatus = 200,
    authBody = { user: { id: USER_ID } }, listStatus = 200,
    listPayload = { success: true, data: { items: [] } },
    combinedListSetCookies = false, listCombinedValue,
  } = options;
  const authSetCookies = options.authSetCookies ?? (noCsrf ? [] : [csrfCookie()]);
  const listSetCookies = options.listSetCookies ?? (noCsrf ? [] : [csrfCookie()]);
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    calls.push({ url: parsed, init });
    assert.equal(parsed.origin, 'http://127.0.0.1:25808');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    if (parsed.pathname === '/auth/status') {
      assert.equal(init.method, 'GET');
      return response(authStatus, authBody, authSetCookies);
    }
    if (parsed.pathname === '/api/conversations' && init.method === 'GET') {
      if (parsed.searchParams.has('user_id')) {
        assert.equal(parsed.searchParams.get('user_id'), USER_ID);
        return response(200, { success: true, data: { items: notOwned ? [] : [{ id: CONVERSATION_ID }] } });
      }
      return response(listStatus, listPayload, listSetCookies, {
        combined: combinedListSetCookies, combinedValue: listCombinedValue,
      });
    }
    if (parsed.pathname === `/api/conversations/${CONVERSATION_ID}` && init.method === 'GET') {
      const detail = CONVERSATION({ extra: { agent_id: '632f31d2', workspace: WORKSPACE, backend } });
      return response(200, { success: true, data: team
        ? { ...detail, type: 'team', team_id: 'synthetic_team' } : detail });
    }
    if (parsed.pathname === '/api/conversations' && init.method === 'POST') {
      onPost(JSON.parse(init.body), init);
      if (throwOnPost) throw new Error('synthetic network timeout');
      return response(201, { success: true, data: { id: CONVERSATION_ID } });
    }
    if (parsed.pathname === `/api/conversations/${CONVERSATION_ID}/messages` && init.method === 'POST') {
      onPost(JSON.parse(init.body), init);
      if (throwOnPost) throw new Error('synthetic network timeout');
      return response(202, { success: true, data: {
        msg_id: 'msg_synthetic_aionrs_1', turn_id: 'turn_synthetic_aionrs_1', runtime: { state: 'running' },
      } });
    }
    assert.fail(`Unexpected fake request: ${init.method} ${parsed.pathname}`);
  };
  return { fetchImpl, calls };
}

const createInput = (overrides = {}) => ({ workspace: WORKSPACE, approval_confirmed: true, ...overrides });
const sendInput = (content = CONTENT, overrides = {}) => ({
  conversation_id: CONVERSATION_ID,
  workspace: WORKSPACE,
  content,
  approved_content: content,
  approval_confirmed: true,
  model_cost_acknowledged: true,
  ...overrides,
});

test('MCP registers separate AionRS create and send tools and injects cfg plus live catalog', async () => {
  const names = new Set(MCP_TOOLS.map((tool) => tool.name));
  assert.equal(names.has('aionui_native_aionrs_create_test_session'), true);
  assert.equal(names.has('aionui_native_aionrs_send_test_message'), true);
  const createDefinition = MCP_TOOLS.find((tool) => tool.name === 'aionui_native_aionrs_create_test_session');
  assert.equal(createDefinition.inputSchema.properties.workspace.const, WORKSPACE);
  assert.equal(Object.hasOwn(createDefinition.inputSchema.properties, 'assistant_id'), false);
  const cfg = { allowedWorkspaceRoots: [path.join(process.cwd(), 'workspaces')] };
  const calls = [];
  const ctx = {
    manager: {}, cfg,
    getAionUiNativeAgentCatalog: async () => catalog(),
    aionuiNativeAionrsSessionApi: {
      createSession: async (args, options) => {
        calls.push({ operation: 'create', args, options });
        return { ok: true, operation: 'create' };
      },
      sendMessage: async (args, options) => {
        calls.push({ operation: 'send', args, options });
        return { ok: true, operation: 'send' };
      },
    },
  };
  const createArgs = { workspace: WORKSPACE, approval_confirmed: true };
  const sendArgs = sendInput('mcp-dispatch-synthetic-content');
  const createResult = await callTool('aionui_native_aionrs_create_test_session', createArgs, ctx);
  const sendResult = await callTool('aionui_native_aionrs_send_test_message', sendArgs, ctx);
  assert.equal(createResult.structuredContent.operation, 'create');
  assert.equal(sendResult.structuredContent.operation, 'send');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.cfg, cfg);
  assert.equal(calls[0].options.getCatalog, ctx.getAionUiNativeAgentCatalog);
  assert.equal(calls[1].options.cfg, cfg);
  assert.equal(calls[1].options.getCatalog, ctx.getAionUiNativeAgentCatalog);
});

test('create gets CSRF from authorized conversations GET, splits combined cookies and verifies the session', async (t) => {
  const f = await fixture(t);
  const posts = [];
  const { fetchImpl, calls } = makeFetch({
    authSetCookies: [],
    listSetCookies: [
      'aionui-preference=dark; Path=/; Expires=Wed, 21 Oct 2030 07:28:00 GMT',
      csrfCookie(),
    ],
    combinedListSetCookies: true,
    onPost: (body, init) => posts.push({ body, init }),
  });
  const result = await createAionUiNativeAionrsTestSession(createInput(), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'created');
  assert.equal(result.sent, false);
  assert.equal(result.agent_id, '632f31d2');
  assert.equal(result.assistant_id, 'bare:632f31d2');
  assert.equal(result.backend, null);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, {
    name: 'ChatGPT Bridge Aion CLI direct test',
    assistant: { id: 'bare:632f31d2' },
    extra: { workspace: WORKSPACE },
  });
  assert.equal(posts[0].init.headers['x-csrf-token'], CSRF);
  assert.match(posts[0].init.headers.Cookie, new RegExp(`aionui-csrf-token=${CSRF}`));
  assert.equal(calls.filter(({ url, init }) => url.pathname === '/api/conversations'
    && !url.search && init.method === 'GET').length, 1);
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 1);
  assert.equal(calls.some(({ url }) => url.pathname === `/api/conversations/${CONVERSATION_ID}` && url.search === ''), true);
  assert.equal(JSON.stringify(result).includes('synthetic-session-cookie'), false);
});

test('create without explicit approval performs zero POSTs', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch();
  const result = await createAionUiNativeAionrsTestSession(createInput({ approval_confirmed: false }), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.code, 'APPROVAL_REQUIRED');
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
});

test('create rejects a stale or incorrect assistant binding before POST', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch();
  const wrong = { ...ASSISTANT, id: 'aionui-assistant' };
  const result = await createAionUiNativeAionrsTestSession(createInput(), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(wrong),
  });
  assert.equal(result.code, 'AIONRS_BINDING_NOT_UNIQUE');
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
});

test('create refuses when the auth response has no CSRF token', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch({ noCsrf: true });
  const result = await createAionUiNativeAionrsTestSession(createInput(), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.code, 'CSRF_UNAVAILABLE');
  assert.equal(calls.filter(({ url, init }) => url.pathname === '/api/conversations'
    && !url.search && init.method === 'GET').length, 1);
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
});

test('create rejects invalid conversations-list schema after auth has no CSRF', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch({
    authSetCookies: [], listSetCookies: [csrfCookie()],
    listPayload: { success: true, data: { items: 'not-an-array' } },
  });
  const result = await createAionUiNativeAionrsTestSession(createInput(), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.code, 'CONVERSATION_LIST_RESPONSE_INVALID');
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
});

test('create rejects invalid, duplicate or path-mismatched auth CSRF without fallback', async (t) => {
  const badCookie = `aionui-csrf-token=${'0'.repeat(64)}; Path=/api/conversations; SameSite=Lax`;
  const cases = [
    ['invalid hash', [`aionui-csrf-token=${'g'.repeat(64)}; Path=/api/conversations; SameSite=Lax`]],
    ['conflicting duplicates', [csrfCookie(), `aionui-csrf-token=${'f'.repeat(64)}; Path=/api/conversations`]],
    ['path mismatch', [`aionui-csrf-token=${CSRF}; Path=/api/other`]],
    ['HTTP only token', [`aionui-csrf-token=${CSRF}; Path=/api/conversations; HttpOnly`]],
  ];
  for (const [label, authSetCookies] of cases) {
    await t.test(label, async (subtest) => {
      const f = await fixture(subtest);
      const { fetchImpl, calls } = makeFetch({ authSetCookies });
      const result = await createAionUiNativeAionrsTestSession(createInput(), {
        cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
      });
      assert.equal(result.code, 'CSRF_UNAVAILABLE');
      assert.equal(calls.some(({ url, init }) => url.pathname === '/api/conversations'
        && !url.search && init.method === 'GET'), false);
      assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
    });
  }
});

test('create refuses when auth is not authorized', async (t) => {
  for (const status of [401, 403, 302]) {
    await t.test(`auth status ${status}`, async (subtest) => {
      const f = await fixture(subtest);
      const { fetchImpl, calls } = makeFetch({ authStatus: status, authSetCookies: [] });
      const result = await createAionUiNativeAionrsTestSession(createInput(), {
        cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
      });
      assert.equal(result.ok, false);
      assert.equal(calls.some(({ url, init }) => url.pathname === '/api/conversations'
        && !url.search && init.method === 'GET'), false);
      assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
    });
  }
});

test('create refuses unauthorized, redirected and failed CSRF fallback GETs without POST', async (t) => {
  for (const status of [401, 403, 302]) {
    await t.test(`list status ${status}`, async (subtest) => {
      const f = await fixture(subtest);
      const { fetchImpl, calls } = makeFetch({ authSetCookies: [], listStatus: status });
      const result = await createAionUiNativeAionrsTestSession(createInput(), {
        cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
      });
      assert.equal(result.ok, false);
      assert.equal(calls.filter(({ url, init }) => url.pathname === '/api/conversations'
        && !url.search && init.method === 'GET').length, 1);
      assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
    });
  }
});

test('send without both approvals performs zero POSTs', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch();
  const result = await sendAionUiNativeAionrsTestMessage(sendInput('unapproved unique content', {
    approval_confirmed: false,
  }), { cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog() });
  assert.equal(result.code, 'APPROVAL_REQUIRED');
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
});

test('send verifies current-user ownership, exact binding and returns accepted ACK', async (t) => {
  const f = await fixture(t);
  const posts = [];
  const { fetchImpl, calls } = makeFetch({ backend: 'aionrs', onPost: (body, init) => posts.push({ body, init }) });
  const result = await sendAionUiNativeAionrsTestMessage(sendInput('positive-send-unique-content'), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'accepted');
  assert.equal(result.runtime_state, 'running');
  assert.equal(result.sent, true);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, {
    content: 'positive-send-unique-content', files: [], sessions: [], inject_skills: [], hidden: false,
  });
  assert.equal(posts[0].init.headers['x-csrf-token'], CSRF);
  assert.equal(calls.some(({ url }) => url.pathname === '/api/conversations' && url.searchParams.has('user_id')), true);
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 1);
});

test('send gets CSRF from authorized conversations GET and sends the double-submit cookie once', async (t) => {
  const f = await fixture(t);
  const posts = [];
  const { fetchImpl, calls } = makeFetch({
    authSetCookies: [], listSetCookies: [csrfCookie()], backend: 'aionrs',
    onPost: (body, init) => posts.push({ body, init }),
  });
  const content = 'fallback-csrf-send-unique-content';
  const result = await sendAionUiNativeAionrsTestMessage(sendInput(content), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'accepted');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].init.headers['x-csrf-token'], CSRF);
  assert.match(posts[0].init.headers.Cookie, new RegExp(`aionui-csrf-token=${CSRF}`));
  assert.equal(calls.filter(({ url, init }) => url.pathname === '/api/conversations'
    && !url.search && init.method === 'GET').length, 1);
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 1);
});

test('create rejects invalid or path-mismatched fallback CSRF cookies', async (t) => {
  const cases = [
    ['conflicting fallback tokens', [csrfCookie(), `aionui-csrf-token=${'f'.repeat(64)}; Path=/api/conversations`]],
    ['fallback Path does not cover write routes', [`aionui-csrf-token=${CSRF}; Path=/api/other`]],
    ['fallback token has invalid hash format', [`aionui-csrf-token=${'g'.repeat(64)}; Path=/api/conversations`]],
  ];
  for (const [label, listSetCookies] of cases) {
    await t.test(label, async (subtest) => {
      const f = await fixture(subtest);
      const { fetchImpl, calls } = makeFetch({ authSetCookies: [], listSetCookies });
      const result = await createAionUiNativeAionrsTestSession(createInput(), {
        cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
      });
      assert.equal(result.code, 'CSRF_UNAVAILABLE');
      assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
    });
  }
});

test('send rejects a Team conversation before POST', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch({ team: true });
  const result = await sendAionUiNativeAionrsTestMessage(sendInput('team-reject-unique-content'), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.code, 'TEAM_CONVERSATION_FORBIDDEN');
  assert.equal(result.sent, false);
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
});

test('send rejects a conversation absent from the current-user list before POST', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch({ notOwned: true });
  const result = await sendAionUiNativeAionrsTestMessage(sendInput('ownership-reject-unique-content'), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.code, 'CONVERSATION_NOT_OWNED_BY_CURRENT_USER');
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
});

test('send refuses without CSRF before POST', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch({ noCsrf: true });
  const result = await sendAionUiNativeAionrsTestMessage(sendInput('csrf-reject-unique-content'), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.code, 'CSRF_UNAVAILABLE');
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 0);
});

test('send timeout reports unknown outcome and never retries its single POST', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch({ throwOnPost: true });
  const result = await sendAionUiNativeAionrsTestMessage(sendInput('timeout-unique-content'), {
    cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog(),
  });
  assert.equal(result.status, 'outcome_unknown');
  assert.equal(result.sent, false);
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 1);
});

test('send replay guard blocks an identical second message', async (t) => {
  const f = await fixture(t);
  const { fetchImpl, calls } = makeFetch();
  const input = sendInput('duplicate-guard-unique-content');
  const options = { cfg: f.cfg, store: f.store, fetchImpl, getCatalog: async () => catalog() };
  const first = await sendAionUiNativeAionrsTestMessage(input, options);
  assert.equal(first.ok, true);
  const second = await sendAionUiNativeAionrsTestMessage(input, options);
  assert.equal(second.code, 'DUPLICATE_ACTION_BLOCKED');
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 1);
});
