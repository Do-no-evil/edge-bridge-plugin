import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';
import { main } from '../scripts/team-e2e-once.mjs';
import { callTool, MCP_TOOLS } from '../src/mcp.mjs';
import {
  AIONUI_NATIVE_TEAM_E2E_APPROVAL_TARGET as TARGET,
} from '../src/aionui-native-team-e2e-approval.mjs';
import {
  AIONUI_NATIVE_TEAM_SEND_TARGET,
  runAionUiNativeTeamE2EOnce,
  sendAionUiNativeTeamMessage,
} from '../src/aionui-native-team-send.mjs';

let tokenIndex = 1;
function approvedInput(overrides = {}) {
  return {
    team_id: TARGET.team_id,
    leader_slot_id: TARGET.leader_slot_id,
    content: TARGET.content,
    exact_message_approved: true,
    model_costs_approved: true,
    one_post_only_approved: true,
    approval_token: `team-e2e_${(tokenIndex++).toString(16).padStart(32, '0')}`,
    ...overrides,
  };
}

async function makeAttemptDirectory(t) {
  const root = await mkdtemp(path.join(process.cwd(), '.team-e2e-once-test-'));
  const parent = path.join(root, '.bridge');
  const directory = path.join(parent, 'attempt');
  await mkdir(parent, { mode: 0o700 });
  await chmod(parent, 0o700);
  t.after(async () => rm(root, { recursive: true, force: true }));
  return directory;
}

function readyResult(overrides = {}) {
  return {
    ok: true,
    status: 'read_ready',
    team_id: TARGET.team_id,
    team_verified: true,
    leader_verified: true,
    csrf_available: true,
    bridge_http_prerequisites_verified: true,
    team_runtime_ready: 'not_observed',
    request_sent: false,
    ...overrides,
  };
}

test('default CLI is a local dry-run preview and the ordinary writer/MCP stay blocked', async () => {
  const preview = await main([]);
  assert.equal(preview.status, 'dry_run_preview');
  assert.equal(preview.request_sent, false);
  assert.equal(preview.writer_enabled, false);

  assert.equal(AIONUI_NATIVE_TEAM_SEND_TARGET.enabled_by_default, false);
  assert.equal(AIONUI_NATIVE_TEAM_SEND_TARGET.contract_verified, false);
  assert.deepEqual(await sendAionUiNativeTeamMessage({}, null), {
    ok: false, status: 'blocked', code: 'SERVER_WRITE_CONTRACT_UNVERIFIED',
  });
  const tool = MCP_TOOLS.find(({ name }) => name === 'aionui_native_team_send_test_message');
  assert.ok(tool);
  let injectedCalls = 0;
  const mcpResult = await callTool('aionui_native_team_send_test_message', {
    team_id: AIONUI_NATIVE_TEAM_SEND_TARGET.team_id,
    content: TARGET.content,
    approval_confirmed: true,
    team_ui_session_confirmed: true,
  }, { aionuiNativeTeamSendApi: { async sendMessage() { injectedCalls += 1; return { ok: true }; } } });
  assert.equal(mcpResult.structuredContent.code, 'SERVER_WRITE_CONTRACT_UNVERIFIED');
  assert.equal(injectedCalls, 0);
});

test('wrong Team, Leader, text, or any missing approval stops before readiness and sender', async (t) => {
  const stateDirectory = await makeAttemptDirectory(t);
  let readinessCalls = 0;
  let sendCalls = 0;
  for (const input of [
    approvedInput({ team_id: 'other-team' }),
    approvedInput({ leader_slot_id: 'other-leader' }),
    approvedInput({ content: `${TARGET.content} ` }),
    approvedInput({ exact_message_approved: false }),
    approvedInput({ model_costs_approved: false }),
    approvedInput({ one_post_only_approved: false }),
  ]) {
    const result = await runAionUiNativeTeamE2EOnce(input, {
      mode: 'execute', stateDirectory,
      usedApprovalTokens: new Set(),
      store: {},
      preflightImpl: async () => { readinessCalls += 1; return readyResult(); },
      sendImpl: async () => { sendCalls += 1; return { ok: true }; },
    });
    assert.equal(result.ok, false);
    assert.equal(result.request_sent, false);
  }
  assert.equal(readinessCalls, 0);
  assert.equal(sendCalls, 0);
});

test('dry-run validates approvals without creating a claim, reading paired state, or networking', async () => {
  let fetchCalls = 0;
  let storeFactoryCalls = 0;
  const result = await runAionUiNativeTeamE2EOnce(approvedInput(), {
    mode: 'dry-run',
    fetchImpl: async () => { fetchCalls += 1; throw new Error('must not fetch'); },
    storeFactory: () => { storeFactoryCalls += 1; throw new Error('must not create store'); },
    usedApprovalTokens: new Set(),
  });
  assert.equal(result.status, 'dry_run_validated');
  assert.equal(result.request_sent, false);
  assert.equal(fetchCalls, 0);
  assert.equal(storeFactoryCalls, 0);
});

test('readiness Team, Leader, CSRF, and runtime mismatches stop before sender', async (t) => {
  let sendCalls = 0;
  for (const mismatch of [
    { team_id: 'other-team' },
    { leader_verified: false },
    { csrf_available: false },
    { team_runtime_ready: 'mismatch' },
  ]) {
    const stateDirectory = await makeAttemptDirectory(t);
    const result = await runAionUiNativeTeamE2EOnce(approvedInput(), {
      mode: 'execute', stateDirectory, usedApprovalTokens: new Set(), store: {},
      preflightImpl: async () => readyResult(mismatch),
      sendImpl: async () => { sendCalls += 1; return { ok: true }; },
    });
    assert.equal(result.ok, false);
    assert.equal(sendCalls, 0);
    assert.equal(result.code, mismatch.team_runtime_ready ? 'RUNTIME_STATE_MISMATCH' : 'READINESS_FAILED');
  }
});

test('claims one persistent attempt, calls sender once, and treats ACK as accepted rather than done', async (t) => {
  const stateDirectory = await makeAttemptDirectory(t);
  let readinessCalls = 0;
  let sendCalls = 0;
  let postCalls = 0;
  const options = {
    mode: 'execute', stateDirectory, usedApprovalTokens: new Set(), store: {},
    preflightImpl: async () => { readinessCalls += 1; return readyResult(); },
    sendImpl: async (args) => {
      sendCalls += 1;
      assert.deepEqual(args, {
        team_id: TARGET.team_id,
        leader_slot_id: TARGET.leader_slot_id,
        content: TARGET.content,
        approval_confirmed: true,
        idempotency_key: args.idempotency_key,
      });
      assert.equal('team_ui_session_confirmed' in args, false);
      assert.match(args.idempotency_key, /^team-e2e:[a-f0-9]{64}$/u);
      postCalls += 1;
      return { ok: true, enqueue_status: 'accepted', message_id: 'msg_synthetic_1', team_run_id: 'run_synthetic_1' };
    },
  };
  const first = await runAionUiNativeTeamE2EOnce(approvedInput(), options);
  assert.deepEqual(first, {
    ok: true, status: 'accepted', enqueue_status: 'accepted',
    message_id: 'msg_synthetic_1', team_run_id: 'run_synthetic_1',
    request_sent: true, done: false, completion_observed: false, auto_retry: false,
  });
  const attempt = JSON.parse(await readFile(path.join(stateDirectory, 'attempt.lock'), 'utf8'));
  assert.equal(attempt.attempt_id, 'Bridge-E2E-Test:single-attempt-v1');
  assert.equal(attempt.status, 'claimed_before_network');
  assert.equal('content' in attempt, false);
  assert.equal('approval_token' in attempt, false);

  const second = await runAionUiNativeTeamE2EOnce(approvedInput(), options);
  assert.equal(second.code, 'E2E_ATTEMPT_ALREADY_CLAIMED');
  assert.equal(readinessCalls, 1);
  assert.equal(sendCalls, 1);
  assert.equal(postCalls, 1);
});

test('post timeout is unknown, never retried, and the retained claim blocks re-execution', async (t) => {
  const stateDirectory = await makeAttemptDirectory(t);
  let sendCalls = 0;
  const options = {
    mode: 'execute', stateDirectory, usedApprovalTokens: new Set(), store: {},
    preflightImpl: async () => readyResult(),
    sendImpl: async () => {
      sendCalls += 1;
      throw new Error('synthetic timeout after request start');
    },
  };
  const first = await runAionUiNativeTeamE2EOnce(approvedInput(), options);
  assert.equal(first.status, 'outcome_unknown');
  assert.equal(first.request_sent, true);
  assert.equal(first.auto_retry, false);
  const second = await runAionUiNativeTeamE2EOnce(approvedInput(), options);
  assert.equal(second.code, 'E2E_ATTEMPT_ALREADY_CLAIMED');
  assert.equal(sendCalls, 1);
});

test('private E2E capability reuses the native sender against synthetic fetch only and emits one POST', async (t) => {
  const root = await mkdtemp(path.join(process.cwd(), '.team-e2e-native-mock-test-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const stateParent = path.join(root, '.bridge');
  await mkdir(stateParent, { mode: 0o700 });
  await chmod(stateParent, 0o700);
  const stateDirectory = path.join(stateParent, 'attempt');
  const store = createPairedSessionStore({ filePath: path.join(root, 'private', 'session.json') });
  await store.save({
    version: 1,
    cookies: [
      { name: 'aionui-webhost-session', value: 'synthetic-session-one', path: '/', secure: false, httpOnly: true, expiresAt: null },
      { name: 'aionui-session', value: 'synthetic-session-two', path: '/', secure: false, httpOnly: true, expiresAt: null },
    ],
  });

  const csrf = 'a'.repeat(64);
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    calls.push({ pathname: parsed.pathname, method: init.method, init });
    const response = (status, body, setCookies = []) => ({
      status,
      url: parsed.href,
      headers: { getSetCookie: () => setCookies },
      async json() { return body; },
    });
    const csrfCookie = [`aionui-csrf-token=${csrf}; Path=/; SameSite=Strict`];
    if (parsed.pathname === '/auth/status') return response(200, { user: { id: 'synthetic_user_1' } }, csrfCookie);
    if (parsed.pathname === '/api/teams') {
      return response(200, { success: true, data: [{ id: TARGET.team_id, name: 'Bridge-E2E-Test' }] }, csrfCookie);
    }
    if (parsed.pathname === `/api/teams/${TARGET.team_id}`) {
      return response(200, { success: true, data: {
        id: TARGET.team_id,
        name: 'Bridge-E2E-Test',
        assistants: [{ role: 'lead', slot_id: TARGET.leader_slot_id, conversation_id: 'synthetic_leader_conversation' }],
      } }, csrfCookie);
    }
    if (parsed.pathname === `/api/teams/${TARGET.team_id}/messages` && init.method === 'POST') {
      assert.deepEqual(JSON.parse(init.body), { content: TARGET.content, files: [] });
      assert.equal(init.headers['x-csrf-token'], csrf);
      return response(202, { success: true, data: {
        enqueue_status: 'accepted',
        message_id: 'msg_synthetic_e2e_1',
        run: {
          team_id: TARGET.team_id,
          team_run_id: 'run_synthetic_e2e_1',
          target_slot_id: TARGET.leader_slot_id,
          target_role: 'lead',
          status: 'running',
        },
      } });
    }
    throw new Error(`unexpected synthetic request: ${init.method} ${parsed.pathname}`);
  };

  const result = await runAionUiNativeTeamE2EOnce(approvedInput(), {
    mode: 'execute', stateDirectory, store, fetchImpl, usedApprovalTokens: new Set(),
  });
  assert.equal(result.status, 'accepted');
  assert.equal(result.done, false);
  assert.equal(result.completion_observed, false);
  assert.equal(calls.filter(({ method }) => method === 'POST').length, 1);
  assert.equal(calls.filter(({ method }) => method === 'GET').length, 6);
  assert.equal(JSON.stringify(result).includes(csrf), false);
  assert.equal(JSON.stringify(result).includes('synthetic-session-one'), false);
});
