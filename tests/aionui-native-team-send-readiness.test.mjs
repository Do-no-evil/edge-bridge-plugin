import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';
import { AIONUI_NATIVE_TEAM_SEND_TARGET, preflightAionUiNativeTeamSender } from '../src/aionui-native-team-send.mjs';
import { callTool, MCP_TOOLS } from '../src/mcp.mjs';

const TEAM_ID = AIONUI_NATIVE_TEAM_SEND_TARGET.team_id;
const TEAM_NAME = AIONUI_NATIVE_TEAM_SEND_TARGET.team_name;
const LEADER_SLOT_ID = AIONUI_NATIVE_TEAM_SEND_TARGET.leader_slot_id;
const USER_ID = 'synthetic_paired_user_1';
const CSRF = 'a'.repeat(64);
const SESSION_SECRET = 'synthetic-paired-cookie-secret';

async function makeStore(t) {
  const root = await mkdtemp(path.join(process.cwd(), '.native-team-send-readiness-test-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const store = createPairedSessionStore({ filePath: path.join(root, 'private', 'session.json') });
  await store.save({
    version: 1,
    cookies: [
      { name: 'aionui-webhost-session', value: SESSION_SECRET, path: '/', secure: false, httpOnly: true, expiresAt: null },
      { name: 'aionui-session', value: 'synthetic-second-cookie', path: '/', secure: false, httpOnly: true, expiresAt: null },
    ],
  });
  return store;
}

function response(status, body, { setCookies = [], url = null, jsonThrows = false } = {}) {
  return {
    status,
    ...(url ? { url } : {}),
    headers: { getSetCookie: () => setCookies },
    async json() {
      if (jsonThrows) throw new Error('synthetic malformed JSON');
      return body;
    },
  };
}

function leaderDetail(overrides = {}) {
  return {
    id: TEAM_ID,
    name: TEAM_NAME,
    assistants: [
      { role: 'lead', slot_id: LEADER_SLOT_ID, conversation_id: 'synthetic_leader_conversation' },
      { role: 'teammate', slot_id: 'synthetic_teammate_slot', conversation_id: 'synthetic_teammate_conversation' },
    ],
    ...overrides,
  };
}

function makeFetch({
  authStatus = 200,
  authBody = { user: { id: USER_ID } },
  csrfCookies = [`aionui-csrf-token=${CSRF}; Path=/; SameSite=Strict`],
  teamStatus = 200,
  teams = [{ id: TEAM_ID, name: TEAM_NAME }],
  detailStatus = 200,
  detail = leaderDetail(),
  redirectPath = null,
  redirectResponseUrl = null,
  jsonThrowsPath = null,
} = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    calls.push({ url: parsed, init });
    if (parsed.pathname === '/auth/status') {
      return response(redirectPath === parsed.pathname ? 302 : authStatus, authBody, {
        setCookies: csrfCookies,
        ...(redirectResponseUrl && redirectPath === parsed.pathname ? { url: redirectResponseUrl } : {}),
        jsonThrows: jsonThrowsPath === parsed.pathname,
      });
    }
    if (parsed.pathname === '/api/teams') {
      return response(teamStatus, { success: true, data: teams }, {
        setCookies: csrfCookies,
        ...(redirectResponseUrl && redirectPath === parsed.pathname ? { url: redirectResponseUrl } : {}),
        jsonThrows: jsonThrowsPath === parsed.pathname,
      });
    }
    if (parsed.pathname === `/api/teams/${TEAM_ID}`) {
      return response(detailStatus, { success: true, data: detail }, {
        setCookies: csrfCookies,
        ...(redirectResponseUrl && redirectPath === parsed.pathname ? { url: redirectResponseUrl } : {}),
        jsonThrows: jsonThrowsPath === parsed.pathname,
      });
    }
    // Any unexpected route (including POST) is recorded and rejected.
    throw new Error(`unexpected synthetic route ${init.method} ${parsed.pathname}`);
  };
  return { fetchImpl, calls };
}

function postCalls(calls) {
  return calls.filter(({ init }) => init.method === 'POST');
}

test('returns read_ready after authenticated Team, unique Leader, and valid message-path CSRF GET checks', async (t) => {
  const store = await makeStore(t);
  const { fetchImpl, calls } = makeFetch();
  const result = await preflightAionUiNativeTeamSender({ team_id: TEAM_ID }, { store, fetchImpl });

  assert.deepEqual(result, {
    ok: true,
    status: 'read_ready',
    team_id: TEAM_ID,
    team_verified: true,
    leader_verified: true,
    csrf_available: true,
    bridge_http_prerequisites_verified: true,
    team_runtime_ready: 'not_observed',
    request_sent: false,
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(({ init }) => init.method), ['GET', 'GET', 'GET']);
  assert.ok(calls.every(({ init }) => init.redirect === 'manual' && init.credentials === 'omit'));
  assert.equal(calls[1].url.searchParams.get('user_id'), USER_ID);
  assert.equal(postCalls(calls).length, 0);
  assert.equal(JSON.stringify(result).includes(USER_ID), false);
  assert.equal(JSON.stringify(result).includes(CSRF), false);
  assert.equal(JSON.stringify(result).includes(SESSION_SECRET), false);
  assert.equal(Object.hasOwn(result, 'can_send'), false);
});

test('rejects any other Team ID before reading paired state or issuing a GET', async () => {
  let loads = 0;
  const store = {
    filePath: '/synthetic/unread/session.json',
    async load() { loads += 1; throw new Error('must not load'); },
  };
  const { fetchImpl, calls } = makeFetch();
  const result = await preflightAionUiNativeTeamSender({ team_id: 'another-team' }, { store, fetchImpl });
  assert.deepEqual(result, { ok: false, status: 'blocked', code: 'APPROVED_TEST_TEAM_REQUIRED' });
  assert.equal(loads, 0);
  assert.equal(calls.length, 0);
});

test('rejects ambiguous, missing, or mismatched Team list entries without POST', async (t) => {
  const store = await makeStore(t);
  for (const teams of [
    [{ id: 'another-id', name: TEAM_NAME }],
    [{ id: TEAM_ID, name: TEAM_NAME }, { id: TEAM_ID, name: 'Duplicate ID' }],
    [{ id: TEAM_ID, name: TEAM_NAME }, { id: 'other-id', name: TEAM_NAME }],
  ]) {
    const { fetchImpl, calls } = makeFetch({ teams });
    const result = await preflightAionUiNativeTeamSender({ team_id: TEAM_ID }, { store, fetchImpl });
    assert.equal(result.ok, false);
    assert.ok(['TARGET_TEAM_NOT_FOUND', 'TARGET_NAME_AMBIGUOUS'].includes(result.code));
    assert.equal(calls.length, 2);
    assert.equal(postCalls(calls).length, 0);
  }
});

test('rejects missing and duplicate CSRF cookies without POST or secret leakage', async (t) => {
  const store = await makeStore(t);
  const cases = [
    { csrfCookies: [] },
    { csrfCookies: [
      `aionui-csrf-token=${CSRF}; Path=/`,
      `aionui-csrf-token=${'b'.repeat(64)}; Path=/`,
    ] },
    { csrfCookies: [`aionui-csrf-token=${CSRF}; Path=/api/teams/${TEAM_ID}/messages/nested`] },
    { csrfCookies: [`aionui-csrf-token=${CSRF}; Path=/; HttpOnly`] },
    { csrfCookies: [`aionui-csrf-token=${CSRF}; Path=/; Secure`] },
    { csrfCookies: [`aionui-csrf-token=${CSRF}; Path=/; Max-Age=0`] },
  ];
  for (const options of cases) {
    const { fetchImpl, calls } = makeFetch(options);
    const result = await preflightAionUiNativeTeamSender({ team_id: TEAM_ID }, { store, fetchImpl });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'CSRF_UNAVAILABLE');
    assert.equal(postCalls(calls).length, 0);
    assert.equal(JSON.stringify(result).includes(USER_ID), false);
    assert.equal(JSON.stringify(result).includes(CSRF), false);
    assert.equal(JSON.stringify(result).includes(SESSION_SECRET), false);
  }
});

test('requires a unique Leader bound to the fixed slot', async (t) => {
  const store = await makeStore(t);
  const { fetchImpl, calls } = makeFetch({
    detail: leaderDetail({ assistants: [
      { role: 'lead', slot_id: 'wrong_leader_slot', conversation_id: 'synthetic_leader_conversation' },
    ] }),
  });
  const result = await preflightAionUiNativeTeamSender({ team_id: TEAM_ID }, { store, fetchImpl });
  assert.equal(result.code, 'LEADER_BINDING_UNVERIFIED');
  assert.equal(calls.length, 3);
  assert.equal(postCalls(calls).length, 0);
});

test('blocks redirects and failed GETs, with no POST', async (t) => {
  const store = await makeStore(t);
  const cases = [
    { redirectPath: '/auth/status' },
    { redirectPath: '/api/teams', redirectResponseUrl: 'http://example.invalid/api/teams' },
    { teamStatus: 503 },
    { authStatus: 401 },
  ];
  for (const options of cases) {
    const { fetchImpl, calls } = makeFetch(options);
    const result = await preflightAionUiNativeTeamSender({ team_id: TEAM_ID }, { store, fetchImpl });
    assert.equal(result.ok, false);
    assert.equal(typeof result.code, 'string');
    assert.equal(postCalls(calls).length, 0);
    assert.ok(calls.every(({ init }) => init.method === 'GET'));
  }
});

test('registers and dispatches the read-only MCP readiness tool through the injectable preflight', async () => {
  const tool = MCP_TOOLS.find(({ name }) => name === 'aionui_native_team_send_readiness');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ['team_id']);
  assert.equal(tool.inputSchema.properties.team_id.const, TEAM_ID);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.match(tool.description, /只读/u);
  assert.match(tool.description, /不证明 Team runtime ready/u);

  let calls = 0;
  const payload = {
    ok: true, status: 'read_ready', team_id: TEAM_ID,
    team_verified: true, leader_verified: true, csrf_available: true,
    bridge_http_prerequisites_verified: true, team_runtime_ready: 'not_observed', request_sent: false,
  };
  const result = await callTool('aionui_native_team_send_readiness', { team_id: TEAM_ID }, {
    manager: {},
    cfg: {},
    aionuiNativeTeamSendApi: {
      async preflightSend(args) {
        calls += 1;
        assert.deepEqual(args, { team_id: TEAM_ID });
        return payload;
      },
    },
  });
  assert.deepEqual(result.structuredContent, payload);
  assert.equal(calls, 1);
  assert.equal(result.isError, false);
});
