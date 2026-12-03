import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import {
  AionUiTeamError,
  getAionUiTeamCapabilities,
  getAionUiTeamRuntimeDiagnostics,
  getAionUiTeamStatus,
  listAionUiTeamAssistants,
  spawnAionUiTeamAgent,
} from '../src/aionui-team.mjs';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';
import { aionuiRuntimeReady } from '../src/aionui.mjs';

const HELPER = '/Applications/AionUi.app/Contents/Resources/bundled-aioncore/darwin-arm64/aioncore';

test('AionUi runtime readiness treats whitespace-only variables as missing', () => {
  const readiness = aionuiRuntimeReady({}, {
    AIONUI_BASE_URL: 'http://127.0.0.1',
    AIONUI_USER_ID: 'test-user',
    AIONUI_CONVERSATION_ID: 'test-conversation',
    AIONUI_RUNTIME_TOKEN: '   ',
  });

  assert.ok(readiness.missing.includes('AIONUI_RUNTIME_TOKEN'));
  assert.equal(readiness.ready, false);
});

test('native Team capability discovery uses the runtime-free AionCore contract', async () => {
  const calls = [];
  const result = await getAionUiTeamCapabilities({}, {
    async run(_cfg, command) {
      calls.push(command);
      return { contract: 'agent-facing-team-cli', schema_version: 1, tools: [{ name: 'team_members' }] };
    },
  });

  assert.deepEqual(calls, [['team', 'capabilities']]);
  assert.equal(result.native, true);
  assert.equal(result.contract, 'agent-facing-team-cli');
});

test('native Team status is scoped to current conversation and excludes mailbox reads', async () => {
  const calls = [];
  const payloads = [
    { role: 'lead', team_id: 'native-team' },
    [{ slot_id: 'lead', role: 'lead', status: 'idle' }],
    [{ task_id: 'task-1', status: 'pending' }],
  ];
  const result = await getAionUiTeamStatus({}, {
    readiness: () => ({ ready: true }),
    async run(_cfg, command, input) {
      calls.push({ command, input });
      return payloads[calls.length - 1];
    },
  });

  assert.equal(result.scope, 'current_aionui_conversation');
  assert.equal(result.context.role, 'lead');
  assert.equal(result.members[0].slot_id, 'lead');
  assert.equal(result.tasks[0].task_id, 'task-1');
  assert.deepEqual(calls, [
    { command: ['team', 'context'], input: undefined },
    { command: ['team', 'members'], input: undefined },
    { command: ['team', 'task', 'list'], input: {} },
  ]);
  assert.equal(calls.some(({ command }) => command.includes('read-messages')), false);
});

test('native Team status refuses to call AionCore without runtime context', async () => {
  let calls = 0;
  await assert.rejects(
    getAionUiTeamStatus({}, {
      readiness: () => ({ ready: false, missing: ['AIONUI_RUNTIME_TOKEN'] }),
      async run() { calls += 1; },
    }),
    (error) => error instanceof AionUiTeamError && error.code === 'runtime_context_unavailable'
  );
  assert.equal(calls, 0);
});

test('Team runtime diagnostics lists only missing variable names and never probes without runtime', async () => {
  let calls = 0;
  const result = await getAionUiTeamRuntimeDiagnostics({}, {
    readiness: () => ({
      ready: false,
      missing: ['AIONUI_RUNTIME_TOKEN', 'IGNORED_SECRET_NAME'],
      helper_exists: true,
    }),
    async run() { calls += 1; },
  });

  assert.deepEqual(result, {
    ok: true,
    native: true,
    runtime_context: {
      available: false,
      missing: ['AIONUI_RUNTIME_TOKEN'],
      helper_available: true,
    },
    desktop_pairing_supplies_runtime_context: false,
    team_context: {
      checked: false,
      linked: null,
      role: null,
      is_leader: null,
      reason: 'runtime_variables_missing',
    },
    next_step: 'use_aionui_native_team_tools',
  });
  assert.equal(calls, 0);
});

test('Team runtime diagnostics distinguishes a missing helper without exposing its path', async () => {
  let calls = 0;
  const result = await getAionUiTeamRuntimeDiagnostics({}, {
    readiness: () => ({ ready: false, missing: [], helper_exists: false }),
    async run() { calls += 1; },
  });

  assert.equal(result.runtime_context.available, false);
  assert.deepEqual(result.runtime_context.missing, []);
  assert.equal(result.runtime_context.helper_available, false);
  assert.equal(result.team_context.reason, 'aioncore_helper_missing');
  assert.equal(result.next_step, 'configure_aioncore_helper');
  assert.equal(JSON.stringify(result).includes('/Applications/'), false);
  assert.equal(calls, 0);
});

test('Team runtime diagnostics safely identifies a Lead without returning context identifiers', async () => {
  const calls = [];
  const result = await getAionUiTeamRuntimeDiagnostics({}, {
    readiness: () => ({ ready: true, missing: [], helper_exists: true }),
    async run(_cfg, command) {
      calls.push(command);
      return { role: 'lead', team_id: 'private-team-id', conversation_id: 'private-conversation-id' };
    },
  });

  assert.deepEqual(calls, [['team', 'context']]);
  assert.deepEqual(result.team_context, {
    checked: true,
    linked: true,
    role: 'lead',
    is_leader: true,
    reason: null,
  });
  assert.equal(result.next_step, 'lead_confirmed');
  assert.equal(JSON.stringify(result).includes('private-team-id'), false);
  assert.equal(JSON.stringify(result).includes('private-conversation-id'), false);
});

test('Team runtime diagnostics sanitizes context errors and identifies an unlinked conversation', async () => {
  const result = await getAionUiTeamRuntimeDiagnostics({}, {
    readiness: () => ({ ready: true, missing: [], helper_exists: true }),
    async run() {
      throw Object.assign(new Error('token=private-value'), { code: 'team_not_found' });
    },
  });

  assert.deepEqual(result.team_context, {
    checked: true,
    linked: false,
    role: null,
    is_leader: null,
    reason: 'team_not_found',
  });
  assert.equal(result.next_step, 'open_or_create_team_in_aionui');
  assert.equal(JSON.stringify(result).includes('private-value'), false);
});

test('native Team assistant catalog is read through AionCore', async () => {
  const calls = [];
  const result = await listAionUiTeamAssistants({}, {
    readiness: () => ({ ready: true }),
    async run(_cfg, command) {
      calls.push(command);
      return [{ assistant_id: 'reviewer', name: 'Reviewer' }];
    },
  });

  assert.deepEqual(calls, [['team', 'list-assistants']]);
  assert.equal(result.native, true);
  assert.equal(result.assistants[0].assistant_id, 'reviewer');
});

test('native Team spawn requires explicit approval and delegates to lead-enforced CLI', async () => {
  const calls = [];
  const options = {
    readiness: () => ({ ready: true }),
    async run(_cfg, command, input) {
      calls.push({ command, input });
      return { slot_id: 'slot-2', assistant_id: input.assistant_id };
    },
  };

  await assert.rejects(
    spawnAionUiTeamAgent({}, { name: 'Reviewer', assistant_id: 'reviewer' }, options),
    (error) => error.code === 'explicit_approval_required'
  );
  assert.equal(calls.length, 0);

  const result = await spawnAionUiTeamAgent({}, {
    name: ' Reviewer ',
    assistant_id: ' reviewer ',
    approval_confirmed: true,
  }, options);
  assert.deepEqual(calls, [{
    command: ['team', 'spawn-agent'],
    input: { name: 'Reviewer', assistant_id: 'reviewer' },
  }]);
  assert.equal(result.native, true);
  assert.equal(result.operation, 'spawn-agent');
});

test('native Team errors do not relay subprocess details or secrets', async () => {
  await assert.rejects(
    getAionUiTeamCapabilities({}, {
      async run() { throw Object.assign(new Error('token=private-value'), { code: 'team_not_found' }); },
    }),
    (error) => error.code === 'team_not_found'
      && error.message === '当前 AionUi 对话没有关联原生 Team。'
      && !error.message.includes('private-value')
  );
});

test('MCP exposes native Team discovery, monitoring and approval-gated spawn', async () => {
  const toolNames = MCP_TOOLS.map(({ name }) => name);
  for (const name of [
    'aionui_team_capabilities',
    'aionui_team_status',
    'aionui_team_runtime_diagnostics',
    'aionui_team_list_assistants',
    'aionui_team_spawn_agent',
  ]) assert.ok(toolNames.includes(name), `${name} should be registered`);

  const spawn = MCP_TOOLS.find(({ name }) => name === 'aionui_team_spawn_agent');
  assert.deepEqual(spawn.inputSchema.required, ['name', 'assistant_id', 'approval_confirmed']);
  assert.equal(spawn.inputSchema.properties.approval_confirmed.const, true);
  assert.match(spawn.description, /用户已明确批准/u);

  let called = false;
  const result = await callTool('aionui_team_spawn_agent', {
    name: 'Reviewer', assistant_id: 'reviewer', approval_confirmed: true,
  }, {
    manager: {},
    cfg: {},
    aionuiTeamApi: {
      async spawnAgent(_cfg, args) {
        called = true;
        return { ok: true, native: true, operation: 'spawn-agent', result: args };
      },
    },
  });
  assert.equal(called, true);
  assert.equal(result.structuredContent.native, true);
});

test('MCP dispatches Team runtime diagnostics through the read-only adapter', async () => {
  let calls = 0;
  const result = await callTool('aionui_team_runtime_diagnostics', {}, {
    manager: {},
    cfg: {},
    aionuiTeamApi: {
      async getRuntimeDiagnostics(cfg) {
        calls += 1;
        assert.deepEqual(cfg, {});
        return { ok: true, team_context: { checked: false, is_leader: null } };
      },
    },
  });

  assert.equal(calls, 1);
  assert.match(result.content[0].text, /"is_leader":\s*null/u);
});

test('installed AionCore advertises native Team commands when available', {
  skip: !existsSync(HELPER),
}, async () => {
  const data = await getAionUiTeamCapabilities({ aionui: { helperCommand: HELPER } });
  assert.equal(data.contract, 'agent-facing-team-cli');
  assert.ok(data.tools.some(({ name, lead_only }) => name === 'team_spawn_agent' && lead_only === true));
  assert.ok(data.tools.some(({ name }) => name === 'team_task_list'));
  assert.equal(data.native, true);
});
