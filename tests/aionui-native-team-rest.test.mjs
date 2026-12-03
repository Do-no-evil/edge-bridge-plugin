import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  PairError,
  createPairedSessionStore,
  getPairedAionUiTeamDetail,
  getPairedAionUiTeamRunState,
  getPairedAionUiTeamTasks,
} from '../scripts/aionui-pair.mjs';
import {
  AionUiNativeTeamRestError,
  getAionUiNativeTeamDetail,
  getAionUiNativeTeamOverview,
  listAionUiNativeTeamTasks,
  listAionUiNativeTeams,
  preflightAionUiNativeTeamLeader,
  preflightAionUiNativeTeamMessage,
  watchAionUiNativeTeamProgress,
} from '../src/aionui-native-team-rest.mjs';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';

const COOKIE_SECRET = 'fake-cookie-secret-value';
const USER_ID = 'authenticated-current-user';

async function makeStore(t) {
  const root = await mkdtemp(path.join(process.cwd(), '.native-team-rest-test-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const store = createPairedSessionStore({ filePath: path.join(root, 'private', 'session.json') });
  await store.save({
    version: 1,
    cookies: [
      { name: 'aionui-webhost-session', value: COOKIE_SECRET, path: '/', secure: false, httpOnly: true, expiresAt: null },
      { name: 'aionui-session', value: 'another-fake-cookie', path: '/', secure: false, httpOnly: true, expiresAt: null },
    ],
  });
  return store;
}

function response(status, body, { jsonCalls } = {}) {
  return {
    status,
    headers: { getSetCookie() { return []; }, get() { return null; } },
    async json() {
      if (jsonCalls) jsonCalls.count += 1;
      return body;
    },
  };
}

test('paired REST lists only the authenticated user scope and returns a minimal Team summary', async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const result = await listAionUiNativeTeams({}, {
    store,
    fetchImpl: async (url, init) => {
      const parsed = new URL(url);
      calls.push(parsed);
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'manual');
      assert.equal(init.credentials, 'omit');
      assert.match(init.headers.Cookie, /fake-cookie-secret-value/u);
      assert.equal(parsed.pathname, calls.length === 1 ? '/auth/status' : '/api/teams');
      if (calls.length === 1) return response(200, { user: { id: USER_ID, name: 'Private User' } });
      assert.equal(parsed.searchParams.get('user_id'), USER_ID);
      return response(200, {
        success: true,
        data: [{
          id: 'team-private-id',
          name: 'Research Team',
          workspace: '/private/workspace',
          assistants: [{ name: 'Agent One' }, { name: 'Agent Two' }],
          leader_assistant_id: 'lead-assistant',
          created_at: 10,
          updated_at: 20,
          auth_token: COOKIE_SECRET,
        }],
      });
    },
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(result, {
    ok: true,
    native: true,
    source: 'desktopPairing_team_rest',
    scope: 'authenticated_current_user',
    aioncore_runtime_equivalent: false,
    teams: [{
      team_id: 'team-private-id',
      name: 'Research Team',
      assistant_count: 2,
      leader_assistant_id: 'lead-assistant',
      created_at: 10,
      updated_at: 20,
    }],
  });
  const serialized = JSON.stringify(result);
  for (const secret of [COOKIE_SECRET, USER_ID, '/private/workspace', 'Agent One', 'auth_token']) {
    assert.equal(serialized.includes(secret), false);
  }
});

test('Team detail GET is limited to an ID in the authenticated user list', async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const result = await getPairedAionUiTeamDetail('team-owned-1', {
    store,
    fetchImpl: async (url, init) => {
      const parsed = new URL(url);
      calls.push(parsed);
      assert.equal(init.method, 'GET');
      if (calls.length === 1) return response(200, { user: { id: USER_ID } });
      if (calls.length === 2) {
        assert.equal(parsed.pathname, '/api/teams');
        assert.equal(parsed.searchParams.get('user_id'), USER_ID);
        return response(200, { success: true, data: [{ id: 'team-owned-1' }] });
      }
      assert.equal(parsed.pathname, '/api/teams/team-owned-1');
      return response(200, {
        success: true,
        data: { id: 'team-owned-1', name: 'Private Team', workspace: '/private/path' },
      });
    },
  });

  assert.equal(calls.length, 3);
  assert.deepEqual(result, {
    id: 'team-owned-1', name: 'Private Team', workspace: '/private/path',
  });
});

test('Team detail refuses IDs outside the authenticated list and path injection before resource GET', async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  await assert.rejects(
    getPairedAionUiTeamDetail('team-other-user', {
      store,
      fetchImpl: async (url) => {
        calls += 1;
        return new URL(url).pathname === '/auth/status'
          ? response(200, { user: { id: USER_ID } })
          : response(200, { success: true, data: [{ id: 'team-owned-1' }] });
      },
    }),
    (error) => error.code === 'TEAM_REST_NOT_FOUND' && error.status === 404,
  );
  assert.equal(calls, 2);

  let injectionCalls = 0;
  await assert.rejects(
    getPairedAionUiTeamDetail('../team-owned-1?user_id=other', {
      store,
      fetchImpl: async () => { injectionCalls += 1; return response(200, {}); },
    }),
    (error) => error.code === 'TEAM_REST_INVALID_TEAM_ID',
  );
  assert.equal(injectionCalls, 0);
});

for (const status of [401, 403, 404]) {
  test(`Team detail safely handles authenticated REST HTTP ${status}`, async (t) => {
    const store = await makeStore(t);
    const reads = { count: 0 };
    let calls = 0;
    await assert.rejects(
      getPairedAionUiTeamDetail('team-owned-1', {
        store,
        fetchImpl: async (url) => {
          calls += 1;
          if (calls === 1) return response(200, { user: { id: USER_ID } });
          if (calls === 2) return response(200, { success: true, data: [{ id: 'team-owned-1' }] });
          return response(status, { detail: COOKIE_SECRET }, { jsonCalls: reads });
        },
      }),
      (error) => error.status === status
        && error.code === (status === 401 ? 'TEAM_REST_AUTH_REQUIRED'
          : status === 403 ? 'TEAM_REST_PERMISSION_DENIED' : 'TEAM_REST_ENDPOINT_UNAVAILABLE')
        && !error.message.includes(COOKIE_SECRET),
    );
    assert.equal(calls, 3);
    assert.equal(reads.count, 0);
  });
}

test('Team task board uses the confirmed read-only GET route and bounded limit', async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const result = await getPairedAionUiTeamTasks('team-owned-1', {
    store,
    limit: 25,
    fetchImpl: async (url, init) => {
      const parsed = new URL(url);
      calls.push(parsed);
      assert.equal(init.method, 'GET');
      if (calls.length === 1) return response(200, { user: { id: USER_ID } });
      if (calls.length === 2) return response(200, { success: true, data: [{ id: 'team-owned-1' }] });
      assert.equal(parsed.pathname, '/api/teams/team-owned-1/tasks');
      assert.equal(parsed.searchParams.get('limit'), '25');
      return response(200, { success: true, data: [{ id: 'task-1', subject: 'Review', status: 'pending' }] });
    },
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(result, [{ id: 'task-1', subject: 'Review', status: 'pending' }]);
});

test('missing Team task endpoint is reported without fallback or writes', async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  await assert.rejects(
    getPairedAionUiTeamTasks('team-owned-1', {
      store,
      fetchImpl: async (url, init) => {
        calls += 1;
        assert.equal(init.method, 'GET');
        if (calls === 1) return response(200, { user: { id: USER_ID } });
        if (calls === 2) return response(200, { success: true, data: [{ id: 'team-owned-1' }] });
        return response(404, { detail: 'unavailable' });
      },
    }),
    (error) => error.code === 'TEAM_REST_ENDPOINT_UNAVAILABLE' && error.status === 404,
  );
  assert.equal(calls, 3);
});

for (const status of [401, 403]) {
  test(`paired REST safely reports Team list HTTP ${status}`, async (t) => {
    const store = await makeStore(t);
    const bodyReads = { count: 0 };
    let calls = 0;
    await assert.rejects(
      listAionUiNativeTeams({}, {
        store,
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) return response(200, { user: { id: USER_ID } });
          return response(status, { detail: `private ${COOKIE_SECRET}` }, { jsonCalls: bodyReads });
        },
      }),
      (error) => error instanceof AionUiNativeTeamRestError
        && error.status === status
        && error.code === (status === 401 ? 'TEAM_REST_AUTH_REQUIRED' : 'TEAM_REST_PERMISSION_DENIED')
        && !error.message.includes(COOKIE_SECRET),
    );
    assert.equal(calls, 2);
    assert.equal(bodyReads.count, 0);
  });
}

test('paired REST rejects an invalid authenticated identity before requesting Teams', async (t) => {
  const store = await makeStore(t);
  let calls = 0;
  await assert.rejects(
    listAionUiNativeTeams({}, {
      store,
      fetchImpl: async () => {
        calls += 1;
        return response(200, { user: { id: `bad\n${COOKIE_SECRET}` } });
      },
    }),
    (error) => error instanceof AionUiNativeTeamRestError
      && error.code === 'TEAM_REST_IDENTITY_UNAVAILABLE'
      && !error.message.includes(COOKIE_SECRET),
  );
  assert.equal(calls, 1);
});

test('paired REST sanitizes network errors and malformed responses', async (t) => {
  const store = await makeStore(t);
  await assert.rejects(
    listAionUiNativeTeams({}, {
      store,
      fetchImpl: async () => { throw new Error(`request failed ${COOKIE_SECRET}`); },
    }),
    (error) => error.code === 'TEAM_REST_UNAVAILABLE' && !error.message.includes(COOKIE_SECRET),
  );

  const malformedStore = await makeStore(t);
  await assert.rejects(
    listAionUiNativeTeams({}, {
      store: malformedStore,
      fetchImpl: async (url) => new URL(url).pathname === '/auth/status'
        ? response(200, { user: { id: USER_ID } })
        : response(200, { success: true, data: { id: 'not-an-array' } }),
    }),
    (error) => error.code === 'invalid_response' && !error.message.includes(COOKIE_SECRET),
  );
});

test('Team detail returns safe metadata and read-only run-state session IDs only', async () => {
  let detailId;
  let runStateId;
  const result = await getAionUiNativeTeamDetail({}, {
    teamId: 'team-owned-1',
    getTeamDetail: async (teamId) => {
      detailId = teamId;
      return {
        id: teamId,
        name: 'Private Team',
        workspace: '/Users/private/workspace',
        workspace_mode: 'project',
        session_mode: 'persistent',
        lead_agent_id: 'slot_lead_1',
        assistants: [{ slot_id: 'slot_lead_1', assistant_id: 'assistant_lead', name: 'Leader', model: 'secret-model' }],
        auth_token: COOKIE_SECRET,
        messages: [{ content: 'PRIVATE_MESSAGE_BODY' }],
      };
    },
    getRunState: async (teamId) => {
      runStateId = teamId;
      return {
        active_run: {
          id: 'run_1234',
          conversation_id: 'conversation_1234',
          status: 'running',
          prompt: 'PRIVATE_RUN_PROMPT',
        },
        slot_work: {
          slot_lead_1: {
            session_id: 'session_1234',
            status: 'active',
            content: 'PRIVATE_SESSION_CONTENT',
          },
        },
      };
    },
  });

  assert.equal(detailId, 'team-owned-1');
  assert.equal(runStateId, 'team-owned-1');
  assert.deepEqual(result.team, {
    team_id: 'team-owned-1',
    name: 'Private Team',
    workspace_mode: 'project',
    session_mode: 'persistent',
    leader_slot_id: 'slot_lead_1',
    agent_count: 1,
    agents: [{ slot_id: 'slot_lead_1', assistant_id: 'assistant_lead', name: 'Leader' }],
  });
  assert.deepEqual(result.session_metadata, {
    available: true,
    active_run: true,
    sessions: [
      { run_id: 'run_1234', conversation_id: 'conversation_1234', status: 'running', active: true },
      { slot_id: 'slot_lead_1', session_id: 'session_1234', status: 'active' },
    ],
  });
  const serialized = JSON.stringify(result);
  for (const hidden of [
    COOKIE_SECRET, USER_ID, '/Users/private/workspace', 'secret-model', 'PRIVATE_MESSAGE_BODY',
    'PRIVATE_RUN_PROMPT', 'PRIVATE_SESSION_CONTENT', 'auth_token',
  ]) assert.equal(serialized.includes(hidden), false);
});

test('Team detail treats unavailable run-state as optional metadata and rejects mismatched IDs', async () => {
  const detail = { id: 'team-owned-1', name: 'Private Team', agents: [] };
  const result = await getAionUiNativeTeamDetail({}, {
    teamId: 'team-owned-1',
    getTeamDetail: async () => detail,
    getRunState: async () => { throw new PairError('TEAM_REST_ENDPOINT_UNAVAILABLE', 'missing', 404); },
  });
  assert.equal(result.team.team_id, 'team-owned-1');
  assert.deepEqual(result.session_metadata, { available: false, active_run: false, sessions: [] });

  let runStateCalls = 0;
  await assert.rejects(
    getAionUiNativeTeamDetail({}, {
      teamId: 'team-owned-1',
      getTeamDetail: async () => ({ id: 'team-other' }),
      getRunState: async () => { runStateCalls += 1; return {}; },
    }),
    (error) => error.code === 'TEAM_REST_INVALID_RESPONSE',
  );
  assert.equal(runStateCalls, 0);
});

test('Leader preflight uses the Team detail role-bound conversation and never attests runtime readiness', async () => {
  const calls = [];
  const result = await preflightAionUiNativeTeamLeader({}, {
    teamId: 'team-owned-1',
    getTeamDetail: async (teamId) => {
      calls.push(['detail', teamId]);
      return {
        id: teamId,
        lead_agent_id: 'assistant-lead-id',
        workspace: '/private/workspace',
        assistants: [
          { slot_id: 'slot_lead', role: 'lead', assistant_id: 'assistant-lead-id', conversation_id: 'conversation_lead_1' },
          { slot_id: 'slot_member', role: 'teammate', assistant_id: 'assistant-member', conversation_id: 'conversation_member_1' },
        ],
        auth_token: COOKIE_SECRET,
        messages: [{ content: 'PRIVATE_MESSAGE' }],
      };
    },
    getRunState: async (teamId) => {
      calls.push(['run-state', teamId]);
      return { active_run: null, slot_work: {} };
    },
  });

  assert.deepEqual(calls, [['detail', 'team-owned-1'], ['run-state', 'team-owned-1']]);
  assert.equal(result.status, 'leader_identified_runtime_unverified');
  assert.equal(result.leader_slot_linked, true);
  assert.deepEqual(result.leader, {
    slot_id: 'slot_lead', conversation_id: 'conversation_lead_1',
  });
  assert.deepEqual(result.team_run, { available: true, active_run: false, slot_work_count: 0 });
  assert.deepEqual(result.team_runtime, {
    attested: false, ready: null, reason: 'runtime_attestation_unavailable',
  });
  assert.deepEqual(result.send_path, {
    supported: false, reason: 'native_team_messages_route_required',
  });
  const serialized = JSON.stringify(result);
  for (const hidden of [
    COOKIE_SECRET, USER_ID, '/private/workspace', 'assistant-lead-id', 'PRIVATE_MESSAGE', 'auth_token',
  ]) assert.equal(serialized.includes(hidden), false);
});

test('Leader preflight does not mistake active_run for an active Leader session', async () => {
  const result = await preflightAionUiNativeTeamLeader({}, {
    teamId: 'team-owned-1',
    getTeamDetail: async (teamId) => ({
      id: teamId,
      assistants: [{ slot_id: 'slot_lead', role: 'leader', conversation_id: '' }],
    }),
    getRunState: async () => ({
      active_run: { id: 'run_1234', conversation_id: 'unattributed_run_conversation' },
      slot_work: { slot_member: { active: true } },
    }),
  });

  assert.equal(result.status, 'blocked');
  assert.equal(result.leader_slot_linked, false);
  assert.equal(result.reason, 'leader_conversation_missing');
  assert.equal(Object.hasOwn(result, 'leader'), false);
  assert.deepEqual(result.team_run, { available: true, active_run: true, slot_work_count: 1 });
  assert.equal(result.team_runtime.ready, null);
  assert.equal(JSON.stringify(result).includes('unattributed_run_conversation'), false);
});

test('Leader preflight blocks non-Leader, duplicate, and unlinked slot records', async () => {
  const base = { id: 'team-owned-1', assistants: [] };
  const preflight = (assistants) => preflightAionUiNativeTeamLeader({}, {
    teamId: base.id,
    getTeamDetail: async () => ({ ...base, assistants }),
    getRunState: async () => ({ active_run: null, slot_work: {} }),
  });

  const nonLead = await preflight([
    { slot_id: 'slot_member', role: 'teammate', conversation_id: 'conversation_member_1' },
  ]);
  assert.equal(nonLead.reason, 'leader_slot_not_linked');
  assert.equal(nonLead.leader_slot_linked, false);

  const duplicate = await preflight([
    { slot_id: 'slot_lead_1', role: 'lead', conversation_id: 'conversation_lead_1' },
    { slot_id: 'slot_lead_2', role: 'leader', conversation_id: 'conversation_lead_2' },
  ]);
  assert.equal(duplicate.reason, 'leader_slot_ambiguous');

  const unlinked = await preflight([
    { role: 'lead', conversation_id: 'conversation_lead_1' },
  ]);
  assert.equal(unlinked.reason, 'leader_slot_not_linked');
});

test('Leader preflight blocks duplicate slot conversation links and handles unavailable run-state as read-only diagnostic', async () => {
  const duplicateConversation = await preflightAionUiNativeTeamLeader({}, {
    teamId: 'team-owned-1',
    getTeamDetail: async (teamId) => ({
      id: teamId,
      assistants: [
        { slot_id: 'slot_lead', role: 'lead', conversation_id: 'conversation_shared_1' },
        { slot_id: 'slot_member', role: 'teammate', conversation_id: 'conversation_shared_1' },
      ],
    }),
    getRunState: async () => { throw new PairError('TEAM_REST_ENDPOINT_UNAVAILABLE', 'missing', 404); },
  });
  assert.equal(duplicateConversation.reason, 'leader_conversation_ambiguous');
  assert.equal(duplicateConversation.team_run.available, false);
  assert.equal(duplicateConversation.leader_slot_linked, false);
});

test('Team message preflight stays blocked and exposes only safe ownership/runtime/CSRF facts', async () => {
  const calls = [];
  const result = await preflightAionUiNativeTeamMessage({}, {
    teamId: 'team-owned-1',
    getTeamDetail: async (teamId) => {
      calls.push(['detail', teamId]);
      return {
        id: teamId,
        workspace: '/private/workspace',
        assistants: [{
          slot_id: 'slot_lead', role: 'lead', conversation_id: 'conversation_lead_1',
        }],
        auth_token: COOKIE_SECRET,
        messages: [{ content: 'PRIVATE_TEAM_MESSAGE' }],
      };
    },
    getRunState: async (teamId) => {
      calls.push(['run-state', teamId]);
      return { active_run: null, slot_work: {} };
    },
    readiness: () => ({
      ready: false,
      missing: ['AIONUI_RUNTIME_TOKEN', 'UNEXPECTED_SECRET_NAME'],
    }),
  });

  assert.deepEqual(calls, [
    ['detail', 'team-owned-1'],
    ['run-state', 'team-owned-1'],
  ]);
  assert.equal(result.status, 'blocked');
  assert.equal(result.can_send, false);
  assert.equal(result.request_sent, false);
  assert.deepEqual(result.target, {
    team_id: 'team-owned-1',
    ownership: 'verified_authenticated_current_user',
  });
  assert.deepEqual(result.leader_binding, {
    linked: true,
    slot_id: 'slot_lead',
    conversation_id: 'conversation_lead_1',
    reason: null,
  });
  assert.deepEqual(result.team_run, { available: true, active_run: false, slot_work_count: 0 });
  assert.deepEqual(result.team_session, {
    readiness: 'not_exposed_by_read_only_run_state',
    active_run_is_not_session_readiness: true,
  });
  assert.deepEqual(result.aioncore_runtime, {
    context_available: false,
    missing_variables: ['AIONUI_RUNTIME_TOKEN'],
    team_identity_attested: false,
    reason: 'runtime_context_missing',
  });
  assert.deepEqual(result.csrf, {
    paired_session_retains_token: false,
    token_read: false,
    server_requirement_verified: false,
    bootstrap_pattern: 'pair_flow_reads_optional_cookie_from_auth_status_in_memory',
    team_route_compatibility: 'unverified_backend_contract',
    reason: 'paired_session_excludes_csrf',
  });
  assert.deepEqual(result.message_route, {
    method: 'POST',
    path: '/api/teams/{team_id}/messages',
    client_body_fields: ['content', 'files'],
    payload_included: false,
    request_sent: false,
    active_session_requirement: 'unverified_backend_contract',
    response_and_pending_contract: 'unverified_backend_contract',
    may_start_team_work: true,
  });
  const serialized = JSON.stringify(result);
  for (const hidden of [
    COOKIE_SECRET, USER_ID, '/private/workspace', 'PRIVATE_TEAM_MESSAGE',
    'UNEXPECTED_SECRET_NAME', 'auth_token',
  ]) assert.equal(serialized.includes(hidden), false);
});

test('Team message preflight keeps an unlinked Lead blocked and does not infer session from run-state', async () => {
  const result = await preflightAionUiNativeTeamMessage({}, {
    teamId: 'team-owned-1',
    getTeamDetail: async (teamId) => ({
      id: teamId,
      leader_assistant_id: 'assistant_lead',
      assistants: [{ slot_id: 'slot_member', role: 'teammate', conversation_id: 'ordinary_conversation' }],
    }),
    getRunState: async () => ({ active_run: { id: 'run_1' }, slot_work: { slot_member: { active: true } } }),
    readiness: () => ({ ready: true, missing: [] }),
  });

  assert.equal(result.status, 'blocked');
  assert.equal(result.leader_binding.linked, false);
  assert.equal(result.leader_binding.reason, 'leader_slot_not_linked');
  assert.equal(Object.hasOwn(result.leader_binding, 'conversation_id'), false);
  assert.deepEqual(result.team_run, { available: true, active_run: true, slot_work_count: 1 });
  assert.deepEqual(result.team_session, {
    readiness: 'not_exposed_by_read_only_run_state',
    active_run_is_not_session_readiness: true,
  });
  assert.equal(result.aioncore_runtime.team_identity_attested, false);
  assert.ok(result.blocked_reasons.includes('runtime_lead_identity_unattested'));
});

test('Team message preflight preserves safe auth errors and rejects invalid IDs before reads', async () => {
  let details = 0;
  await assert.rejects(
    preflightAionUiNativeTeamMessage({}, {
      teamId: '../other?x=1',
      getTeamDetail: async () => { details += 1; return null; },
      getRunState: async () => { throw new Error('must not run'); },
    }),
    (error) => error instanceof AionUiNativeTeamRestError && error.code === 'TEAM_REST_INVALID_TEAM_ID',
  );
  assert.equal(details, 0);

  await assert.rejects(
    preflightAionUiNativeTeamMessage({}, {
      teamId: 'team-owned-1',
      getTeamDetail: async () => { throw new PairError('TEAM_REST_PERMISSION_DENIED', 'private details', 403); },
      getRunState: async () => { throw new Error('must not run'); },
    }),
    (error) => error instanceof AionUiNativeTeamRestError
      && error.code === 'TEAM_REST_PERMISSION_DENIED'
      && error.status === 403
      && !error.message.includes('private details'),
  );
});

test('concurrent Team message preflights remain read-only and independent', async () => {
  const methods = [];
  const makeOptions = () => ({
    teamId: 'team-owned-1',
    getTeamDetail: async (teamId) => {
      methods.push(['GET', 'detail', teamId]);
      return { id: teamId, assistants: [{ slot_id: 'slot_lead', role: 'lead', conversation_id: 'conversation_lead' }] };
    },
    getRunState: async (teamId) => {
      methods.push(['GET', 'run-state', teamId]);
      return { active_run: null, slot_work: {} };
    },
    readiness: () => ({ ready: false, missing: [] }),
  });
  const [first, second] = await Promise.all([
    preflightAionUiNativeTeamMessage({}, makeOptions()),
    preflightAionUiNativeTeamMessage({}, makeOptions()),
  ]);
  assert.equal(first.request_sent, false);
  assert.equal(second.request_sent, false);
  assert.equal(methods.length, 4);
  assert.ok(methods.every(([method]) => method === 'GET'));
});

test('Leader preflight preserves authenticated REST 403 and 404 boundaries and rejects path injection', async () => {
  await assert.rejects(
    preflightAionUiNativeTeamLeader({}, {
      teamId: 'team-owned-1',
      getTeamDetail: async () => { throw new PairError('TEAM_REST_PERMISSION_DENIED', 'private', 403); },
    }),
    (error) => error.code === 'TEAM_REST_PERMISSION_DENIED' && error.status === 403,
  );
  await assert.rejects(
    preflightAionUiNativeTeamLeader({}, {
      teamId: 'team-owned-1',
      getTeamDetail: async () => { throw new PairError('TEAM_REST_NOT_FOUND', 'private', 404); },
    }),
    (error) => error.code === 'TEAM_REST_NOT_FOUND' && error.status === 404,
  );
  await assert.rejects(
    preflightAionUiNativeTeamLeader({}, {
      teamId: 'team-owned-1',
      getTeamDetail: async (teamId) => ({ id: teamId, assistants: [] }),
      getRunState: async () => {
        throw new PairError('TEAM_REST_PERMISSION_DENIED', `private ${COOKIE_SECRET}`, 403);
      },
    }),
    (error) => error.code === 'TEAM_REST_PERMISSION_DENIED'
      && error.status === 403 && !error.message.includes(COOKIE_SECRET),
  );
  let calls = 0;
  await assert.rejects(
    preflightAionUiNativeTeamLeader({}, {
      teamId: '../team-owned-1',
      getTeamDetail: async () => { calls += 1; return {}; },
    }),
    (error) => error.code === 'TEAM_REST_INVALID_TEAM_ID',
  );
  assert.equal(calls, 0);
});

test('parallel Leader preflights keep Team and slot bindings isolated', async () => {
  const result = await Promise.all(['team_one', 'team_two'].map((teamId) => (
    preflightAionUiNativeTeamLeader({}, {
      teamId,
      getTeamDetail: async (id) => {
        await new Promise((resolve) => setTimeout(resolve, id === 'team_one' ? 2 : 0));
        return {
          id,
          assistants: [{
            slot_id: `slot_${id}`, role: 'lead', conversation_id: `conversation_${id}`,
          }],
        };
      },
      getRunState: async (id) => ({ active_run: null, slot_work: { [`slot_${id}`]: {} } }),
    })
  )));
  assert.deepEqual(result.map((item) => [item.team_id, item.leader.slot_id, item.leader.conversation_id]), [
    ['team_one', 'slot_team_one', 'conversation_team_one'],
    ['team_two', 'slot_team_two', 'conversation_team_two'],
  ]);
});

test('Team overview combines allowlisted run-state, member work, task dependencies, and timestamps', async () => {
  const calls = [];
  const result = await getAionUiNativeTeamOverview({}, {
    teamId: 'team-owned-1',
    limit: 5,
    getTeamDetail: async (teamId) => {
      calls.push(['detail', teamId]);
      return {
        id: teamId,
        name: 'Allowed Team Name',
        workspace: '/private/workspace',
        assistants: [
          { slot_id: 'slot_lead', role: 'lead', conversation_id: 'private_conversation' },
          { slot_id: 'slot_worker', role: 'teammate', conversation_id: 'private_conversation_2' },
          { slot_id: 'slot_duplicate', role: 'teammate' },
          { slot_id: 'slot_duplicate', role: 'teammate' },
        ],
        user: { email: 'private@example.com' },
        arbitrary: { api_key: COOKIE_SECRET },
      };
    },
    getRunState: async (teamId) => {
      calls.push(['run-state', teamId]);
      return {
        active_run: null,
        slot_work: {
          slot_lead: { active: false, status: 'idle', prompt: 'PRIVATE_PROMPT' },
          slot_worker: { active: true, status: 'running', message: 'PRIVATE_MESSAGE' },
          slot_duplicate: { active: true, status: 'CUSTOM_SECRET_STATE' },
        },
        workspace: '/other/private/path',
      };
    },
    getTasks: async (teamId, { limit }) => {
      calls.push(['tasks', teamId, limit]);
      return [
        {
          id: 'task_1', subject: 'PRIVATE_TASK_TITLE', status: 'blocked', owner: 'slot_worker',
          blocked_by: ['task_0', 'invalid/id'], blocks: ['task_2'], created_at: 100, updated_at: 101,
          description: 'PRIVATE_DESCRIPTION', file_name: 'private.txt', metadata: { token: COOKIE_SECRET },
        },
        { id: 'task_2', status: 'completed', owner: 'slot_lead', updated_at: 102 },
        { id: 'task_3', status: 'CUSTOM_SECRET_STATUS' },
      ];
    },
  });

  assert.deepEqual(calls, [
    ['detail', 'team-owned-1'],
    ['run-state', 'team-owned-1'],
    ['tasks', 'team-owned-1', 5],
  ]);
  assert.equal(result.team_id, 'team-owned-1');
  assert.equal(result.leader.slot_id, 'slot_lead');
  assert.equal(result.leader.slot_identified, true);
  assert.equal(result.leader.conversation_linked, true);
  assert.equal(result.leader.linked, true);
  assert.equal(result.member_count, 4);
  assert.deepEqual(result.members, [
    { slot_id: 'slot_lead', role: 'leader', work_status: 'idle', active: false },
    { slot_id: 'slot_worker', role: 'teammate', work_status: 'running', active: true },
    { slot_id: 'slot_duplicate', role: 'teammate', slot_ambiguous: true, work_status: 'unknown', active: null },
    { slot_id: 'slot_duplicate', role: 'teammate', slot_ambiguous: true, work_status: 'unknown', active: null },
  ]);
  assert.deepEqual(result.run_state, {
    available: true,
    active_run: false,
    slot_work_count: 3,
  });
  assert.deepEqual(result.task_board.status_counts, {
    pending: 0,
    in_progress: 0,
    blocked: 1,
    completed: 1,
    cancelled: 0,
    unknown: 1,
  });
  assert.deepEqual(result.task_board.tasks, [
    {
      task_id: 'task_1', status: 'blocked', owner_slot_id: 'slot_worker',
      blocked_by: ['task_0'], blocks: ['task_2'], created_at: 100, updated_at: 101,
    },
    { task_id: 'task_2', status: 'completed', owner_slot_id: 'slot_lead', blocked_by: [], blocks: [], updated_at: 102 },
    { task_id: 'task_3', status: 'unknown', blocked_by: [], blocks: [] },
  ]);
  assert.deepEqual(result.privacy, {
    team_name_included: false,
    message_content_included: false,
    task_subjects_included: false,
    file_names_included: false,
    workspace_paths_included: false,
    arbitrary_payload_included: false,
    user_identity_included: false,
  });
  assert.match(result.observed_at, /^\d{4}-\d\d-\d\dT/u);
  const serialized = JSON.stringify(result);
  for (const hidden of [
    COOKIE_SECRET, USER_ID, 'Allowed Team Name', 'PRIVATE_PROMPT', 'PRIVATE_MESSAGE', 'PRIVATE_TASK_TITLE',
    'PRIVATE_DESCRIPTION', 'private.txt', '/private/workspace', 'private@example.com',
    'CUSTOM_SECRET_STATE', 'CUSTOM_SECRET_STATUS', 'api_key',
  ]) assert.equal(serialized.includes(hidden), false);
});

test('Team overview uses only authenticated own-Team GET routes through desktopPairing', async (t) => {
  const store = await makeStore(t);
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    calls.push({ path: parsed.pathname, method: init.method, userId: parsed.searchParams.get('user_id') });
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    if (parsed.pathname === '/auth/status') return response(200, { user: { id: USER_ID } });
    if (parsed.pathname === '/api/teams') {
      assert.equal(parsed.searchParams.get('user_id'), USER_ID);
      return response(200, { success: true, data: [{ id: 'team-owned-1', assistants: [] }] });
    }
    if (parsed.pathname === '/api/teams/team-owned-1') {
      return response(200, {
        success: true,
        data: {
          id: 'team-owned-1',
          assistants: [{ slot_id: 'slot_lead', role: 'lead', conversation_id: 'conversation_lead' }],
          workspace: '/private/workspace',
        },
      });
    }
    if (parsed.pathname === '/api/teams/team-owned-1/run-state') {
      return response(200, { success: true, data: { active_run: null, slot_work: {} } });
    }
    if (parsed.pathname === '/api/teams/team-owned-1/tasks') {
      assert.equal(parsed.searchParams.get('limit'), '2');
      return response(200, { success: true, data: [{ id: 'task_1', status: 'completed' }] });
    }
    assert.fail(`unexpected route: ${parsed.pathname}`);
  };
  const result = await getAionUiNativeTeamOverview({}, {
    teamId: 'team-owned-1',
    limit: 2,
    getTeamDetail: (teamId) => getPairedAionUiTeamDetail(teamId, { store, fetchImpl }),
    getRunState: (teamId) => getPairedAionUiTeamRunState(teamId, { store, fetchImpl }),
    getTasks: (teamId, options) => getPairedAionUiTeamTasks(teamId, { ...options, store, fetchImpl }),
  });
  assert.equal(result.scope, 'authenticated_current_user');
  assert.equal(result.team_id, 'team-owned-1');
  assert.equal(result.leader.linked, true);
  assert.deepEqual(result.task_board.status_counts.completed, 1);
  assert.equal(calls.length, 9);
  assert.deepEqual(calls.filter(({ path }) => path === '/auth/status').length, 3);
  assert.deepEqual(calls.filter(({ path }) => path === '/api/teams').length, 3);
  assert.deepEqual(calls.filter(({ path }) => path.endsWith('/run-state')).length, 1);
  assert.deepEqual(calls.filter(({ path }) => path.endsWith('/tasks')).length, 1);
  assert.ok(calls.every(({ method }) => method === 'GET'));
  assert.ok(calls.every(({ userId }) => userId === null || userId === USER_ID));
  assert.equal(calls.some(({ path }) => /activity|messages|session/u.test(path)), false);
  assert.equal(JSON.stringify(result).includes('/private/workspace'), false);
});

test('Team overview handles empty run-state and unavailable optional GETs without inventing activity', async () => {
  const result = await getAionUiNativeTeamOverview({}, {
    teamId: 'team-owned-1',
    getTeamDetail: async (teamId) => ({
      id: teamId,
      assistants: [{ slot_id: 'slot_lead', role: 'lead' }],
    }),
    getRunState: async () => { throw new PairError('TEAM_REST_ENDPOINT_UNAVAILABLE', 'private', 404); },
    getTasks: async () => { throw new PairError('TEAM_REST_ENDPOINT_UNAVAILABLE', 'private', 404); },
  });
  assert.equal(result.run_state.available, false);
  assert.equal(result.run_state.active_run, false);
  assert.equal(result.leader.slot_identified, true);
  assert.equal(result.leader.conversation_linked, false);
  assert.equal(result.leader.reason, 'leader_conversation_missing');
  assert.equal(result.task_board.available, false);
  assert.equal(result.task_board.returned_count, 0);
  assert.equal(result.privacy.message_content_included, false);
});

test('Team overview reports an active run and bounded task pagination without exposing unknown states', async () => {
  let requestedLimit;
  const result = await getAionUiNativeTeamOverview({}, {
    teamId: 'team-owned-1',
    limit: 1,
    getTeamDetail: async (teamId) => ({
      id: teamId,
      assistants: [{ slot_id: 'slot_lead', role: 'leader', conversation_id: 'conversation_lead' }],
    }),
    getRunState: async () => ({
      active_run: { status: 'running', updated_at: 123456 },
      slot_work: { slot_lead: { status: 'waiting_confirmation', active: true, content: 'private' } },
    }),
    getTasks: async (_teamId, { limit }) => {
      requestedLimit = limit;
      return [
        { id: 'task_1', status: 'pending', created_at: 10 },
        { id: 'task_2', status: 'PRIVATE_UNKNOWN_STATE', description: 'private' },
      ];
    },
  });
  assert.equal(requestedLimit, 1);
  assert.equal(result.run_state.active_run, true);
  assert.equal(result.run_state.status, 'running');
  assert.equal(result.run_state.updated_at, 123456);
  assert.equal(result.members[0].work_status, 'waiting_confirmation');
  assert.equal(result.members[0].active, true);
  assert.equal(result.task_board.returned_count, 1);
  assert.equal(result.task_board.truncated, true);
  assert.deepEqual(result.task_board.status_counts, {
    pending: 1, in_progress: 0, blocked: 0, completed: 0, cancelled: 0, unknown: 0,
  });
  assert.equal(JSON.stringify(result).includes('PRIVATE_UNKNOWN_STATE'), false);
});

test('Team progress watch detects only allowlisted run/task changes and keeps runtime readiness unknown', async () => {
  const snapshots = [
    {
      team_id: 'team-owned-1',
      leader: { linked: false, conversation_id: 'PRIVATE_WRONG_LEAD_BINDING', reason: 'leader_conversation_ambiguous' },
      member_count: 1,
      members: [{ slot_id: 'slot_lead', role: 'leader', work_status: 'idle', active: false, prompt: 'PRIVATE_PROMPT' }],
      run_state: { available: true, active_run: false, status: 'unknown', slot_work_count: 0, secret: COOKIE_SECRET },
      task_board: {
        available: true, returned_count: 1, truncated: false,
        status_counts: { pending: 1, in_progress: 0, blocked: 0, completed: 0, cancelled: 0, unknown: 0 },
        tasks: [{ task_id: 'task_1', status: 'pending', description: 'PRIVATE_TASK' }],
        arbitrary: 'PRIVATE_METADATA',
      },
      message: 'PRIVATE_MESSAGE',
    },
    {
      team_id: 'team-owned-1',
      leader: { linked: false, conversation_id: 'PRIVATE_WRONG_LEAD_BINDING' },
      member_count: 1,
      members: [{ slot_id: 'slot_lead', role: 'leader', work_status: 'running', active: true, content: 'PRIVATE_CONTENT' }],
      run_state: { available: true, active_run: true, status: 'running', slot_work_count: 1 },
      task_board: {
        available: true, returned_count: 1, truncated: false,
        status_counts: { pending: 0, in_progress: 1, blocked: 0, completed: 0, cancelled: 0, unknown: 0 },
        tasks: [{ task_id: 'task_1', status: 'in_progress', subject: 'PRIVATE_SUBJECT' }],
      },
    },
  ];
  const calls = [];
  const result = await watchAionUiNativeTeamProgress({}, {
    teamId: 'team-owned-1',
    maxWaitSeconds: 10,
    pollIntervalSeconds: 5,
    getOverview: async (_cfg, options) => {
      calls.push(options);
      return snapshots.shift();
    },
    waitImpl: async (milliseconds) => assert.equal(milliseconds, 5000),
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls, [
    { teamId: 'team-owned-1', limit: 100 },
    { teamId: 'team-owned-1', limit: 100 },
  ]);
  assert.equal(result.status, 'progress_observed');
  assert.equal(result.polls, 2);
  assert.equal(result.progress_observed, true);
  assert.equal(result.team_run_observed, true);
  assert.equal(result.team_run_started_during_watch, true);
  assert.equal(result.leader_linked, false);
  assert.equal(result.team_runtime.ready, null);
  assert.equal(result.task_board.status_counts.in_progress, 1);
  assert.deepEqual(result.member_status_counts.running, 1);
  const serialized = JSON.stringify(result);
  for (const hidden of [
    COOKIE_SECRET, 'PRIVATE_WRONG_LEAD_BINDING', 'PRIVATE_PROMPT', 'PRIVATE_TASK',
    'PRIVATE_METADATA', 'PRIVATE_MESSAGE', 'PRIVATE_CONTENT', 'PRIVATE_SUBJECT',
  ]) assert.equal(serialized.includes(hidden), false);
});

test('Team progress watch treats an already-active run as run evidence, never runtime-ready evidence', async () => {
  let calls = 0;
  const result = await watchAionUiNativeTeamProgress({}, {
    teamId: 'team-owned-1',
    maxWaitSeconds: 0,
    getOverview: async () => {
      calls += 1;
      return {
        team_id: 'team-owned-1',
        leader: { linked: true },
        member_count: 1,
        members: [{ slot_id: 'slot_lead', role: 'leader', work_status: 'active', active: true }],
        run_state: { available: true, active_run: true, status: 'running', slot_work_count: 1 },
        task_board: {
          available: true, returned_count: 0, truncated: false,
          status_counts: { pending: 0, in_progress: 0, blocked: 0, completed: 0, cancelled: 0, unknown: 0 },
          tasks: [],
        },
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.status, 'run_observed');
  assert.equal(result.team_run_observed, true);
  assert.equal(result.team_runtime.ready, null);
  assert.equal(result.team_run_started_during_watch, false);
});

test('Team progress watch fails closed on invalid windows, wrong Team snapshots, and ownership errors', async () => {
  let calls = 0;
  await assert.rejects(
    watchAionUiNativeTeamProgress({}, {
      teamId: 'team-owned-1', maxWaitSeconds: 4, pollIntervalSeconds: 5,
      getOverview: async () => { calls += 1; return {}; },
    }),
    (error) => error.code === 'TEAM_REST_INVALID_MONITOR_WINDOW',
  );
  await assert.rejects(
    watchAionUiNativeTeamProgress({}, {
      teamId: 'team-owned-1', maxWaitSeconds: 0,
      getOverview: async () => { calls += 1; return { team_id: 'team-other-user' }; },
    }),
    (error) => error.code === 'TEAM_REST_INVALID_RESPONSE',
  );
  await assert.rejects(
    watchAionUiNativeTeamProgress({}, {
      teamId: 'team-owned-1', maxWaitSeconds: 15,
      getOverview: async () => {
        calls += 1;
        throw new PairError('TEAM_REST_NOT_FOUND', `private ${COOKIE_SECRET}`, 404);
      },
      waitImpl: async () => assert.fail('must not poll/retry after ownership failure'),
    }),
    (error) => error.code === 'TEAM_REST_NOT_FOUND' && error.status === 404
      && !error.message.includes(COOKIE_SECRET),
  );
  assert.equal(calls, 2);
});

test('Team overview represents an empty but available task board accurately', async () => {
  const result = await getAionUiNativeTeamOverview({}, {
    teamId: 'team-owned-1',
    getTeamDetail: async (teamId) => ({ id: teamId, assistants: [] }),
    getRunState: async () => ({ active_run: null, slot_work: {} }),
    getTasks: async () => [],
  });
  assert.equal(result.run_state.available, true);
  assert.equal(result.run_state.active_run, false);
  assert.equal(result.leader.slot_identified, false);
  assert.equal(result.task_board.available, true);
  assert.equal(result.task_board.truncated, false);
  assert.equal(result.task_board.returned_count, 0);
  assert.deepEqual(result.task_board.status_counts, {
    pending: 0, in_progress: 0, blocked: 0, completed: 0, cancelled: 0, unknown: 0,
  });
});

test('Team overview rejects non-owned Teams, auth errors, invalid IDs, and limits before exposing data', async () => {
  let resourceReads = 0;
  for (const [code, status] of [
    ['TEAM_REST_NOT_FOUND', 404],
    ['TEAM_REST_AUTH_REQUIRED', 401],
    ['TEAM_REST_PERMISSION_DENIED', 403],
  ]) {
    await assert.rejects(
      getAionUiNativeTeamOverview({}, {
        teamId: 'team-owned-1',
        getTeamDetail: async () => { throw new PairError(code, `secret ${COOKIE_SECRET}`, status); },
        getRunState: async () => { resourceReads += 1; return {}; },
        getTasks: async () => { resourceReads += 1; return []; },
      }),
      (error) => error instanceof AionUiNativeTeamRestError
        && error.code === code
        && error.status === status
        && !error.message.includes(COOKIE_SECRET),
    );
  }
  await assert.rejects(
    getAionUiNativeTeamOverview({}, {
      teamId: '../not-owned',
      getTeamDetail: async () => { resourceReads += 1; return {}; },
    }),
    (error) => error.code === 'TEAM_REST_INVALID_TEAM_ID',
  );
  await assert.rejects(
    getAionUiNativeTeamOverview({}, {
      teamId: 'team-owned-1', limit: 101,
      getTeamDetail: async () => { resourceReads += 1; return {}; },
    }),
    (error) => error.code === 'TEAM_REST_INVALID_LIMIT',
  );
  assert.equal(resourceReads, 0);
});

test('Team tasks expose only bounded board fields, excluding descriptions and metadata', async () => {
  let requested;
  const result = await listAionUiNativeTeamTasks({}, {
    teamId: 'team-owned-1',
    limit: 10,
    getTasks: async (teamId, options) => {
      requested = { teamId, limit: options.limit };
      return [{
        id: 'task_1', subject: 'Review report', status: 'in_progress', owner: 'slot_1',
        blocked_by: ['task_0', 'bad/id'], blocks: ['task_2'],
        created_at: 11, updated_at: 12,
        description: 'PRIVATE_TASK_DESCRIPTION',
        metadata: { secret: 'PRIVATE_TASK_METADATA' },
      }];
    },
  });
  assert.deepEqual(requested, { teamId: 'team-owned-1', limit: 10 });
  assert.deepEqual(result.tasks, [{
    task_id: 'task_1', subject: 'Review report', status: 'in_progress', owner_slot_id: 'slot_1',
    blocked_by: ['task_0'], blocks: ['task_2'], created_at: 11, updated_at: 12,
  }]);
  assert.equal(JSON.stringify(result).includes('PRIVATE_TASK_DESCRIPTION'), false);
  assert.equal(JSON.stringify(result).includes('PRIVATE_TASK_METADATA'), false);
});

test('Team detail and task readers reject invalid IDs, limits, and unsupported schemas', async () => {
  let calls = 0;
  await assert.rejects(
    getAionUiNativeTeamDetail({}, {
      teamId: '../team-owned-1',
      getTeamDetail: async () => { calls += 1; return {}; },
    }),
    (error) => error.code === 'TEAM_REST_INVALID_TEAM_ID',
  );
  await assert.rejects(
    listAionUiNativeTeamTasks({}, {
      teamId: 'team-owned-1', limit: 101,
      getTasks: async () => { calls += 1; return []; },
    }),
    (error) => error.code === 'TEAM_REST_INVALID_LIMIT',
  );
  await assert.rejects(
    listAionUiNativeTeamTasks({}, {
      teamId: 'team-owned-1', getTasks: async () => ({ items: [] }),
    }),
    (error) => error.code === 'TEAM_REST_INVALID_RESPONSE',
  );
  assert.equal(calls, 0);
});

test('MCP exposes the paired Team reader as a no-argument read-only tool', async () => {
  const tool = MCP_TOOLS.find(({ name }) => name === 'aionui_native_team_list');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
  assert.match(tool.description, /desktopPairing/u);
  assert.match(tool.description, /不创建/u);

  let calls = 0;
  const result = await callTool('aionui_native_team_list', {}, {
    manager: {},
    deliverableStore: {},
    cfg: {},
    aionuiNativeTeamRestApi: {
      async listTeams() {
        calls += 1;
        return { ok: true, source: 'desktopPairing_team_rest', teams: [] };
      },
    },
  });
  assert.equal(calls, 1);
  assert.match(result.content[0].text, /desktopPairing_team_rest/u);

  const denied = await callTool('aionui_native_team_list', {}, {
    manager: {},
    deliverableStore: {},
    cfg: {},
    aionuiNativeTeamRestApi: {
      async listTeams() {
        throw new AionUiNativeTeamRestError('TEAM_REST_PERMISSION_DENIED', 403);
      },
    },
  });
  assert.deepEqual(denied.structuredContent, {
    ok: false,
    native: true,
    source: 'desktopPairing_team_rest',
    code: 'TEAM_REST_PERMISSION_DENIED',
    http_status: 403,
    diagnostic: '当前配对用户无权读取 AionUi Team 列表。',
    aioncore_runtime_equivalent: false,
    next_step: 'check_current_user_team_access',
  });
});

test('MCP exposes only read-only Team detail and task-board schemas', async () => {
  const detailTool = MCP_TOOLS.find(({ name }) => name === 'aionui_native_team_detail');
  const tasksTool = MCP_TOOLS.find(({ name }) => name === 'aionui_native_team_tasks');
  assert.ok(detailTool);
  assert.ok(tasksTool);
  assert.deepEqual(detailTool.inputSchema.required, ['team_id']);
  assert.equal(detailTool.inputSchema.properties.team_id.pattern, '^[A-Za-z0-9_-]+$');
  assert.deepEqual(tasksTool.inputSchema.required, ['team_id']);
  assert.equal(tasksTool.inputSchema.properties.limit.maximum, 100);
  assert.match(detailTool.description, /只读/u);
  assert.match(detailTool.description, /不创建/u);
  assert.match(tasksTool.description, /GET \/api\/teams/u);
  assert.match(tasksTool.description, /不返回描述/u);

  const calls = [];
  const ctx = {
    manager: {},
    deliverableStore: {},
    cfg: {},
    aionuiNativeTeamRestApi: {
      async getTeamDetail(config, args) {
        calls.push({ method: 'detail', config, args });
        return { ok: true, team: { team_id: args.teamId } };
      },
      async listTeamTasks(config, args) {
        calls.push({ method: 'tasks', config, args });
        return { ok: true, team_id: args.teamId, tasks: [] };
      },
    },
  };
  const detail = await callTool('aionui_native_team_detail', { team_id: 'team_owned_1' }, ctx);
  const tasks = await callTool('aionui_native_team_tasks', { team_id: 'team_owned_1', limit: 7 }, ctx);
  assert.deepEqual(detail.structuredContent, { ok: true, team: { team_id: 'team_owned_1' } });
  assert.deepEqual(tasks.structuredContent, { ok: true, team_id: 'team_owned_1', tasks: [] });
  assert.deepEqual(calls.map(({ method, args }) => [method, args]), [
    ['detail', { teamId: 'team_owned_1' }],
    ['tasks', { teamId: 'team_owned_1', limit: 7 }],
  ]);
});

test('MCP exposes a bounded, read-only Team overview and does not forward extra input', async () => {
  const tool = MCP_TOOLS.find(({ name }) => name === 'aionui_native_team_overview');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ['team_id']);
  assert.equal(tool.inputSchema.properties.limit.maximum, 100);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.match(tool.description, /不返回任务标题/u);
  assert.match(tool.description, /Team Activity 未接入/u);

  const calls = [];
  const result = await callTool('aionui_native_team_overview', {
    team_id: 'team_owned_1',
    limit: 9,
    content: 'MUST_NOT_BE_FORWARDED',
  }, {
    manager: {},
    deliverableStore: {},
    cfg: {},
    aionuiNativeTeamRestApi: {
      async getTeamOverview(config, args) {
        calls.push({ config, args });
        return { ok: true, operation: 'team_overview', team_id: args.teamId };
      },
    },
  });
  assert.deepEqual(result.structuredContent, {
    ok: true, operation: 'team_overview', team_id: 'team_owned_1',
  });
  assert.deepEqual(calls.map(({ args }) => args), [{ teamId: 'team_owned_1', limit: 9 }]);
});

test('MCP exposes bounded native Team progress watching without a write or approval field', async () => {
  const tool = MCP_TOOLS.find(({ name }) => name === 'aionui_native_team_progress_watch');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ['team_id']);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), [
    'team_id', 'max_wait_seconds', 'poll_interval_seconds',
  ]);
  assert.equal(tool.inputSchema.properties.max_wait_seconds.maximum, 30);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.match(tool.description, /runtime ready 始终为 unknown\/null/u);
  assert.match(tool.description, /不访问 Activity\/消息/u);

  const calls = [];
  const result = await callTool('aionui_native_team_progress_watch', {
    team_id: 'team_owned_1', max_wait_seconds: 10, poll_interval_seconds: 5,
  }, {
    manager: {},
    deliverableStore: {},
    cfg: {},
    aionuiNativeTeamRestApi: {
      async watchTeamProgress(config, args) {
        calls.push({ config, args });
        return {
          ok: true,
          operation: 'team_progress_watch',
          team_runtime: { ready: null },
          team_run_observed: true,
        };
      },
    },
  });
  assert.deepEqual(result.structuredContent, {
    ok: true,
    operation: 'team_progress_watch',
    team_runtime: { ready: null },
    team_run_observed: true,
  });
  assert.deepEqual(calls.map(({ args }) => args), [{
    teamId: 'team_owned_1', maxWaitSeconds: 10, pollIntervalSeconds: 5,
  }]);
});

test('MCP exposes unsupported read-only Team task routes as a version diagnostic', async () => {
  const result = await callTool('aionui_native_team_tasks', { team_id: 'team_owned_1' }, {
    manager: {},
    deliverableStore: {},
    cfg: {},
    aionuiNativeTeamRestApi: {
      async listTeamTasks() {
        throw new AionUiNativeTeamRestError('TEAM_REST_ENDPOINT_UNAVAILABLE', 404);
      },
    },
  });
  assert.equal(result.structuredContent.code, 'TEAM_REST_ENDPOINT_UNAVAILABLE');
  assert.equal(result.structuredContent.http_status, 404);
  assert.equal(result.structuredContent.next_step, 'check_aionui_team_rest_version_or_use_team_cli');
});

test('MCP exposes Leader preflight as a read-only Team detail diagnostic', async () => {
  const tool = MCP_TOOLS.find(({ name }) => name === 'aionui_native_team_leader_preflight');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ['team_id']);
  assert.equal(tool.inputSchema.properties.team_id.pattern, '^[A-Za-z0-9_-]+$');
  assert.match(tool.description, /runtime 已启动\/ready/u);
  assert.match(tool.description, /不能把该 ID/u);
  assert.match(tool.description, /不调用 session ensure\/stop/u);

  const calls = [];
  const result = await callTool('aionui_native_team_leader_preflight', { team_id: 'team_owned_1' }, {
    manager: {},
    deliverableStore: {},
    cfg: {},
    aionuiNativeTeamRestApi: {
      async preflightLeader(config, args) {
        calls.push({ config, args });
        return {
          ok: true,
          operation: 'leader_preflight',
          leader_slot_linked: true,
          team_runtime: { attested: false, ready: null },
        };
      },
    },
  });
  assert.deepEqual(result.structuredContent, {
    ok: true,
    operation: 'leader_preflight',
    leader_slot_linked: true,
    team_runtime: { attested: false, ready: null },
  });
  assert.deepEqual(calls.map(({ args }) => args), [{ teamId: 'team_owned_1' }]);
});

test('MCP message preflight accepts only team_id and dispatches no message content', async () => {
  const tool = MCP_TOOLS.find(({ name }) => name === 'aionui_native_team_message_preflight');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ['team_id']);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['team_id']);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.match(tool.description, /固定返回 blocked/u);
  assert.match(tool.description, /不调用 POST/u);

  const calls = [];
  const result = await callTool('aionui_native_team_message_preflight', {
    team_id: 'team_owned_1',
    content: 'MUST_NOT_BE_FORWARDED',
  }, {
    manager: {},
    deliverableStore: {},
    cfg: {},
    aionuiNativeTeamRestApi: {
      async preflightTeamMessage(config, args) {
        calls.push({ config, args });
        return {
          ok: true,
          operation: 'team_message_preflight',
          status: 'blocked',
          can_send: false,
          request_sent: false,
        };
      },
    },
  });
  assert.deepEqual(result.structuredContent, {
    ok: true,
    operation: 'team_message_preflight',
    status: 'blocked',
    can_send: false,
    request_sent: false,
  });
  assert.deepEqual(calls.map(({ args }) => args), [{ teamId: 'team_owned_1' }]);
});
