import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TaskManager } from '../src/tasks.mjs';
import {
  createMulticaClient, classifyFailure, cleanChildEnv, resolveCliPath, defaultRunner, MulticaError,
} from '../src/multica.mjs';
import { resolveRoute, NATIVE_TARGET_TYPES, isMikaTarget, bindingIdFor } from '../src/routing.mjs';
import {
  BrowserReturnBroker, BROWSER_RETURN_ORIGIN, completionProof, mikaCompletionProof,
  createBrowserReturnPairingCode, createBrowserReturnServer,
} from '../src/browser-return.mjs';
import { buildMikaTaskPrompt } from '../src/prompts.mjs';
import { MikaInbox, stripMarker } from '../src/mika-inbox.mjs';
import { renderReturnMessage, isReturnMessage } from '../extensions/chatgpt-aion-return/return-template.mjs';

/**
 * mika 执行目标的离线用例。
 *
 * 全部走注入的假 CLI：没有一条请求落到真实的 Multica。这不是为了跑得快，而是
 * 因为 mika 路径的每一步都会改变真实工作区状态——发评论会**真的**触发一轮
 * agent 运行，cancel-task 会**真的**中断一次执行。凡是要证明「这条路径拒绝得
 * 对」的地方，用假 CLI 的返回值来证明，绝不用真跑一遍来验证。
 */

const ISSUE_ID = '01a231a9-5c2c-7483-839f-3bb6018a24a0';
const ISSUE_SHORT = 'CWH-3';
const WORKSPACE_ID = 'bfeb8276-4200-4429-92fa-358ddb83b2ea';
const PROJECT_ID = '01a231ab-4883-70ed-a1de-9944f26395ae';
const CHAT = 'chatgpt_conversation_mika_01';
const COMMENT_ID = '01a231d2-1b11-77e7-b29a-4e31a06ad04b';
const RUN_ID = '01a231d2-2c22-78f8-a3ab-5f42b17be15c';

function tmpRoot(t, label = 'multica-target-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), label));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeCfg(root, overrides = {}) {
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  return {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root],
    execution: {
      backend: 'aionui',
      timeoutSeconds: 10,
      maxTimeoutSeconds: 60,
      maxConcurrentPerWorkspace: 1,
    },
    aionui: { pollIntervalMs: 50 },
    multica: {
      profile: 'desktop-agent.jjput.com-3000',
      workspaceId: WORKSPACE_ID,
      pollIntervalMs: 2000,
      ...(overrides.multica || {}),
    },
    ...overrides,
  };
}

/** 记录每一次 CLI 调用的假客户端。行为由 handlers 决定，默认全部失败。 */
function fakeMultica(handlers = {}) {
  const calls = [];
  const notConfigured = handlers.notConfigured === true;
  const client = {
    calls,
    configured: !notConfigured,
    profile: 'desktop-agent.jjput.com-3000',
    workspaceId: WORKSPACE_ID,
    getIssue: async (id) => {
      calls.push(['getIssue', id]);
      if (handlers.getIssue) return handlers.getIssue(id);
      return {
        id: ISSUE_ID,
        identifier: ISSUE_SHORT,
        workspace_id: WORKSPACE_ID,
        project_id: PROJECT_ID,
        title: 'Stage 1 fixture',
      };
    },
    getProject: async (id) => {
      calls.push(['getProject', id]);
      if (handlers.getProject) return handlers.getProject(id);
      return { id, workspace_id: WORKSPACE_ID };
    },
    listIssues: async (opts = {}) => {
      calls.push(['listIssues', opts]);
      if (handlers.listIssues) return handlers.listIssues(opts);
      return {
        issues: [{
          id: ISSUE_ID, identifier: ISSUE_SHORT, title: 'Stage 1 fixture', status: 'backlog',
          status_category: 'backlog', project_id: PROJECT_ID, updated_at: '2026-12-02T00:00:00Z',
        }],
        has_more: false,
        total: 1,
        limit: opts.limit,
        offset: opts.offset,
      };
    },
    listProjects: async (opts = {}) => {
      calls.push(['listProjects', opts]);
      if (handlers.listProjects) return handlers.listProjects(opts);
      return [{ id: PROJECT_ID, title: 'ChatGPT Bridge' }];
    },
    createIssue: async (args) => {
      calls.push(['createIssue', args]);
      if (handlers.createIssue) return handlers.createIssue(args);
      return {
        id: ISSUE_ID, identifier: ISSUE_SHORT, title: args.title,
        status: args.status || 'backlog', project_id: args.projectId || null,
      };
    },
    listRuns: async (id, opts = {}) => {
      calls.push(['listRuns', id, Boolean(opts.active)]);
      if (handlers.listRuns) return handlers.listRuns(id, opts);
      return [];
    },
    listActiveRuns: async (id) => {
      calls.push(['listActiveRuns', id]);
      if (handlers.listActiveRuns) return handlers.listActiveRuns(id);
      if (handlers.listRuns) return handlers.listRuns(id, { active: true });
      return [];
    },
    getRun: async (runId) => ({ id: runId, status: 'completed' }),
    postComment: async (id, opts) => {
      calls.push(['postComment', id, opts.contentFile]);
      if (handlers.postComment) return handlers.postComment(id, opts);
      return { id: COMMENT_ID };
    },
    cancelTask: async (runId, opts = {}) => {
      calls.push(['cancelTask', runId, opts.issueRef || null]);
      if (handlers.cancelTask) return handlers.cancelTask(runId, opts);
      return { id: runId, status: 'cancelled' };
    },
    describe: () => ({ profile: 'fake' }),
  };
  return { client, calls };
}

function mikaBinding({ workspace, projectKey = 'mika-issue-cwh3', overrides = {} } = {}) {
  return {
    chatgpt_conversation_id: CHAT,
    binding_id: bindingIdFor(CHAT, ISSUE_ID),
    binding_revision: 1,
    identity: {
      backend_type: 'mika',
      agent_id: null,
      native_conversation_id: ISSUE_ID,
      target_type: 'mika',
      workspace,
      multica: {
        issue_id: ISSUE_ID,
        workspace_id: WORKSPACE_ID,
        project_id: PROJECT_ID,
        issue_identifier: ISSUE_SHORT,
      },
      verified_from: 'multica_cli',
      verified_at: new Date().toISOString(),
    },
    project_key: projectKey,
    aionui_conversation_id: ISSUE_ID,
    anchor_task_id: null,
    last_task_id: null,
    status: 'active',
    ...overrides,
  };
}

function managerWith(root, fake, cfgOverrides = {}) {
  const cfg = makeCfg(root, cfgOverrides);
  const manager = new TaskManager(cfg, { multica: fake.client });
  manager.routeResolver = (input = {}) => resolveRoute({
    bindings: manager.__bindings || {},
    sidebarEntries: [],
    detailEntries: [],
    ...input,
  });
  return manager;
}

/** 提交后把队列里的任务摘掉：用例自己调 `_run`，不让后台真的跑起来。 */
function submitDetached(manager, options) {
  const { task } = manager.submit(options);
  const queue = manager.queues.get(task.workspace);
  const index = queue ? queue.indexOf(task.id) : -1;
  if (index >= 0) queue.splice(index, 1);
  return task;
}

function runRecord(overrides = {}) {
  return {
    id: RUN_ID,
    status: 'completed',
    trigger_comment_id: COMMENT_ID,
    created_at: new Date().toISOString(),
    completed_at: new Date().toISOString(),
    result: { output: '已完成：写好了分析报告，产出 reports/analysis.md。' },
    ...overrides,
  };
}

/**
 * 绑定接口的联调用夹具：真的起一个回传服务，只把外部世界（AionUi 侧边栏、
 * Multica CLI、权限应用）换成注入的假实现。
 *
 * 绑定是 mika 路径上第一个会改动持久状态的动作，也是最容易被「看起来成功了」
 * 骗过的一步：扩展那边只会看到一行 JSON。所以这一组用例断言的是 Bridge 落进
 * 台账的那条绑定到底是什么，以及每种拒绝返回哪个错误码。
 */
async function bindFixture(t, {
  workspace, multica = fakeMultica(), dataDir: givenDataDir = null, targetDefaults = null, sidebar = null,
} = {}) {
  const root = givenDataDir ? path.dirname(givenDataDir) : tmpRoot(t, 'multica-bind-');
  const cfg = makeCfg(root, {
    allowedWorkspaceRoots: [root, workspace].filter(Boolean),
    ...(targetDefaults ? { multica: { targetDefaults } } : {}),
  });
  const manager = new (class extends EventEmitter {
    constructor() {
      super();
      this.store = {
        get: () => null,
        all: () => [],
      };
      this.multica = multica.client;
    }
  })();
  const server = createBrowserReturnServer({
    cfg,
    manager,
    extensionOrigin: BROWSER_RETURN_ORIGIN,
    port: 0,
    // 测试里绝不读本机真实 AionUi：侧边栏整体不可用，会话详情也不可用。
    sidebarDirectory: async () => (sidebar
      ? { available: true, projects: [], conversations: sidebar }
      : { available: false, projects: [], conversations: [] }),
    identityDirectory: async () => ({ available: false, conversations: [] }),
    applyPermission: async () => ({ ok: true, retained: false, mode: 'auto', backend: 'codex' }),
  });
  await new Promise((resolve, reject) => {
    server.server.once('error', reject);
    server.server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.broker.close();
    if (server.server.listening) server.server.close(resolve);
    else resolve();
  }));
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  const { code } = createBrowserReturnPairingCode(cfg);
  const paired = await fetch(`${baseUrl}/v1/pair`, {
    method: 'POST',
    headers: { origin: BROWSER_RETURN_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const { device_token: token } = await paired.json();
  const bind = async (body) => {
    const response = await fetch(`${baseUrl}/v1/bindings`, {
      method: 'POST',
      headers: {
        origin: BROWSER_RETURN_ORIGIN, authorization: `Bearer ${token}`, 'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const request = async (pathname, { method = 'GET', body = null, token: explicitToken = token } = {}) => {
    const response = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers: {
        origin: BROWSER_RETURN_ORIGIN,
        ...(explicitToken ? { authorization: `Bearer ${explicitToken}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  return { broker: server.broker, bind, request, token, baseUrl, cfg, multica, workspace };
}

// ---------------------------------------------------------------------------
// CLI 封装
// ---------------------------------------------------------------------------

test('classifyFailure separates retryable from definitive CLI failures', () => {
  assert.deepEqual(classifyFailure({ exitCode: 4 }), { code: 'not_found', temporary: false });
  assert.equal(classifyFailure({ exitCode: 0, stderr: 'No server configured. Run \'multica setup\' first.' }).code, 'not_configured');
  assert.equal(classifyFailure({ exitCode: 0, stderr: 'not logged in' }).code, 'not_configured');
  assert.deepEqual(classifyFailure({ exitCode: 1, stderr: 'dial tcp 127.0.0.1:3000: connect: connection refused' }),
    { code: 'temporarily_unavailable', temporary: true });
  assert.equal(classifyFailure({ exitCode: 1, stderr: 'context deadline exceeded: timeout' }).temporary, true);
  assert.deepEqual(classifyFailure({ exitCode: 1, stderr: 'unknown flag: --nope' }),
    { code: 'command_failed', temporary: false });
});

test('the child process environment never inherits MULTICA_* variables', () => {
  const env = cleanChildEnv({ PATH: '/usr/bin', MULTICA_TOKEN: 'secret', MULTICA_TASK_ID: 'x', HOME: '/Users/x' });
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/Users/x' });
});

test('exit code 0 with non-JSON stdout is a failure, not a success', async () => {
  // 生产 CLI 在「没有配置服务器」时正是这样退出：退出码 0，正文是一句提示。
  const client = createMulticaClient({
    cfg: { multica: { profile: 'p', workspaceId: 'w', retries: 0 } },
    run: async () => ({ exitCode: 0, stdout: 'No server configured. Run \'multica setup\' first.\n', stderr: '' }),
  });
  await assert.rejects(() => client.getIssue(ISSUE_ID), (err) => {
    assert.ok(err instanceof MulticaError);
    assert.equal(err.code, 'not_configured');
    assert.equal(err.temporary, false);
    return true;
  });
});

test('every CLI call carries the profile and workspace explicitly', async () => {
  const seen = [];
  const client = createMulticaClient({
    cfg: { multica: { profile: 'desktop-agent.jjput.com-3000', workspaceId: WORKSPACE_ID, retries: 0 } },
    run: async (args) => {
      seen.push(args);
      return { exitCode: 0, stdout: '{}', stderr: '' };
    },
  });
  await client.getIssue(ISSUE_ID);
  assert.deepEqual(seen[0], [
    '--profile', 'desktop-agent.jjput.com-3000',
    '--workspace-id', WORKSPACE_ID,
    'issue', 'get', ISSUE_ID, '--output', 'json',
  ]);
});

test('agent list preserves runtime_id but the unversioned production identity contract stays disabled', async () => {
  const client = createMulticaClient({
    cfg: { multica: { profile: 'test-profile', workspaceId: WORKSPACE_ID, retries: 0 } },
    run: async () => ({
      exitCode: 0,
      stdout: JSON.stringify([{ id: '00000000-0000-4000-8000-000000000012', name: 'Mika', runtime_id: 'runtime_local_01' }]),
      stderr: '',
    }),
  });
  assert.deepEqual(await client.listAgents(), [{
    id: '00000000-0000-4000-8000-000000000012',
    name: 'Mika',
    runtime_id: 'runtime_local_01',
    archived: false,
  }]);
  assert.deepEqual(client.verificationCapabilities, {
    issueAssigneeId: false,
    runAgentId: false,
    agentRuntimeId: false,
  });
});

test('a temporary failure is retried; a definitive rejection is not', async () => {
  let attempts = 0;
  const flaky = createMulticaClient({
    cfg: { multica: { profile: 'p', workspaceId: 'w', retries: 2, retryBaseMs: 1 } },
    run: async () => {
      attempts += 1;
      if (attempts === 1) {
        return { exitCode: 1, stdout: '', stderr: 'dial tcp: connection refused' };
      }
      return { exitCode: 0, stdout: JSON.stringify({ id: ISSUE_ID }), stderr: '' };
    },
  });
  assert.equal((await flaky.getIssue(ISSUE_ID)).id, ISSUE_ID);
  assert.equal(attempts, 2);

  let rejectedAttempts = 0;
  const rejected = createMulticaClient({
    cfg: { multica: { profile: 'p', workspaceId: 'w', retries: 3, retryBaseMs: 1 } },
    run: async () => {
      rejectedAttempts += 1;
      return { exitCode: 1, stdout: '', stderr: 'invalid argument' };
    },
  });
  await assert.rejects(() => rejected.getIssue(ISSUE_ID), (err) => err.code === 'command_failed');
  assert.equal(rejectedAttempts, 1, '明确拒绝重试多少次结果都一样，不该重试');
});

test('a missing issue is reported as not found, never as a transient failure', async () => {
  const client = createMulticaClient({
    cfg: { multica: { profile: 'p', workspaceId: 'w', retries: 0 } },
    run: async () => ({ exitCode: 4, stdout: '', stderr: 'issue not found' }),
  });
  await assert.rejects(() => client.getIssue(ISSUE_ID), (err) => {
    assert.equal(err.code, 'issue_not_found');
    assert.equal(err.temporary, false);
    return true;
  });
});

test('the CLI is resolved from a path launchd can actually reach', () => {
  // LaunchAgent 的 PATH 里没有 Multica.app 的内部目录。直接写 `multica` 在
  // 生产环境会 ENOENT，而那时 Bridge 一切看起来都正常。
  const installed = '/Applications/Multica.app/Contents/Resources/app.asar.unpacked/resources/bin/multica';
  assert.equal(resolveCliPath({ env: {}, exists: (p) => p === installed }), installed);
  // 显式配置与 MULTICA_CLI_PATH 是部署方的意愿，必须优先于自动发现。
  assert.equal(resolveCliPath({ configured: '/custom/multica', env: {}, exists: () => true }), '/custom/multica');
  assert.equal(
    resolveCliPath({ env: { MULTICA_CLI_PATH: '/env/multica' }, exists: () => true }),
    '/env/multica',
  );
  // 一个都找不到时退回 `multica`，让调用时以 cli_unavailable 如实失败，
  // 而不是在解析阶段静默换成别的错误。
  assert.equal(resolveCliPath({ env: {}, exists: () => false }), 'multica');
});

test('the CLI child process never inherits the caller work directory', async () => {
  // CLI 会从 cwd 往上找 `.multica/daemon_task_context.json`，看到就认为自己
  // 跑在某个 agent 任务里，要求 MULTICA_TOKEN 是 task-scoped 的 mat_ token。
  // Bridge 不是任务：Bridge 自己的仓库里恰好就有这个标记（实测），所以子进程
  // 必须换到一个中性目录。用 node 自己当「CLI」，让它把 cwd 打出来。
  const runner = defaultRunner({ cliPath: process.execPath, timeoutMs: 20_000 });
  const result = await runner(['-e', 'process.stdout.write(process.cwd())']);
  assert.equal(result.exitCode, 0);
  assert.notEqual(path.resolve(result.stdout), path.resolve(process.cwd()));
  assert.equal(path.resolve(result.stdout), fs.realpathSync(os.tmpdir()));
});

test('the dispatch comment is posted by absolute path with external-file access', async () => {
  // CLI 默认只读「当前工作目录内」的正文文件，而子进程的 cwd 固定在中性目录，
  // 正文文件在 Bridge 的 data/tasks/<id>/ 下。少了 --allow-external-file，
  // 每一条评论都会被 CLI 拒绝——而那只会在真派发时才暴露出来。
  const seen = [];
  const client = createMulticaClient({
    cfg: { multica: { profile: 'p', workspaceId: 'w', retries: 0 } },
    run: async (args) => {
      seen.push(args);
      return { exitCode: 0, stdout: JSON.stringify({ id: COMMENT_ID }), stderr: '' };
    },
  });
  const file = path.join(os.tmpdir(), 'bridge-dispatch.md');
  await client.postComment(ISSUE_ID, { contentFile: file });
  assert.ok(seen[0].includes('--allow-external-file'));
  assert.equal(seen[0][seen[0].indexOf('--content-file') + 1], path.resolve(file));
});

test('an invalid issue reference is rejected before any CLI call', async () => {
  let called = 0;
  const client = createMulticaClient({
    cfg: { multica: { profile: 'p', workspaceId: 'w' } },
    run: async () => { called += 1; return { exitCode: 0, stdout: '{}', stderr: '' }; },
  });
  await assert.rejects(() => client.getIssue('../../etc/passwd'), (err) => err.code === 'invalid_issue_ref');
  assert.equal(called, 0);
});

test('cancel-task is addressed by run ID, scoped to the issue', async () => {
  const seen = [];
  const client = createMulticaClient({
    cfg: { multica: { profile: 'p', workspaceId: 'w', retries: 0 } },
    run: async (args) => {
      seen.push(args);
      return { exitCode: 0, stdout: '{"id":"' + RUN_ID + '"}', stderr: '' };
    },
  });
  await client.cancelTask(RUN_ID, { issueRef: ISSUE_ID });
  // `issue` 是全局参数前缀（见 globalArgs），这里只核对它之后的命令形状。
  const args = seen[0];
  const issueIndex = args.lastIndexOf('issue');
  assert.deepEqual(args.slice(issueIndex), ['issue', 'cancel-task', RUN_ID, '--issue', ISSUE_ID, '--output', 'json']);
  assert.deepEqual(args.slice(0, issueIndex), ['--profile', 'p', '--workspace-id', 'w']);
});

// ---------------------------------------------------------------------------
// 路由与绑定校验
// ---------------------------------------------------------------------------

test('mika is a dispatchable target type, and only mika is', () => {
  assert.equal(NATIVE_TARGET_TYPES.has('mika'), true);
  assert.equal(isMikaTarget('mika'), true);
  assert.equal(isMikaTarget('codex'), false);
});

test('a mika binding resolves to its issue without consulting AionUi metadata', () => {
  const workspace = '/Users/sirius/chatgpt-aion-bridge';
  const route = resolveRoute({
    bindings: { [CHAT]: mikaBinding({ workspace }) },
    // 侧边栏里放一条 ID 恰好相同的 AionUi 会话：它不该改变任何结论。
    sidebarEntries: [{ id: ISSUE_ID, backend: 'codex', agent_id: '2d23ff1c', workspace }],
    detailEntries: [],
    chatgptConversationId: CHAT,
  });
  assert.equal(route.ok, true);
  assert.equal(route.agent, 'mika');
  assert.equal(route.target_type, 'mika');
  assert.equal(route.issue_id, ISSUE_ID);
  assert.equal(route.multica_workspace_id, WORKSPACE_ID);
  assert.equal(route.conversation_id, ISSUE_ID);
  assert.notEqual(route.agent_id, '2d23ff1c');
});

test('a mika binding without a verified issue refuses to dispatch', () => {
  const workspace = '/Users/sirius/chatgpt-aion-bridge';
  const binding = mikaBinding({ workspace });
  delete binding.identity.multica;
  const route = resolveRoute({ bindings: { [CHAT]: binding }, chatgptConversationId: CHAT });
  assert.equal(route.ok, false);
  assert.equal(route.code, 'binding_target_unknown');
  assert.equal(route.reason, 'multica_issue_unverified');
});

test('requesting another agent on a mika binding is refused, not silently retargeted', () => {
  const workspace = '/Users/sirius/chatgpt-aion-bridge';
  const route = resolveRoute({
    bindings: { [CHAT]: mikaBinding({ workspace }) },
    chatgptConversationId: CHAT,
    agent: 'codex',
  });
  assert.equal(route.ok, false);
  assert.equal(route.code, 'binding_agent_conflict');
});

test('a verifier that proves the issue left the workspace blocks dispatch; an offline verifier does not', () => {
  const workspace = '/Users/sirius/chatgpt-aion-bridge';
  const bindings = { [CHAT]: mikaBinding({ workspace }) };
  const blocked = resolveRoute({
    bindings,
    chatgptConversationId: CHAT,
    mikaVerifier: () => ({ ok: false, applicable: true, code: 'multica_issue_wrong_workspace' }),
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'multica_issue_wrong_workspace');

  const offline = resolveRoute({
    bindings,
    chatgptConversationId: CHAT,
    mikaVerifier: () => ({ ok: false, applicable: false }),
  });
  assert.equal(offline.ok, true, '读不到实时快照不能推翻绑定当时的核验结论');
});

test('mika completion proof needs a matching issue, an anchored run, and real output', () => {
  const binding = mikaBinding({ workspace: '/tmp/ws' });
  const base = {
    target_type: 'mika',
    backend: 'aionui',
    agent: 'mika',
    status: 'completed',
    conversation_id: ISSUE_ID,
    multica_issue_id: ISSUE_ID,
    multica_run_id: RUN_ID,
    summary: '做完了',
    aionui_status: { state: 'idle', turn_id: RUN_ID },
  };
  assert.equal(mikaCompletionProof(base, binding).eligible, true);
  assert.equal(mikaCompletionProof(base, binding).turn_id, RUN_ID);

  assert.equal(mikaCompletionProof({ ...base, multica_issue_id: 'other_issue' }, binding).reason, 'issue_mismatch');
  assert.equal(mikaCompletionProof({ ...base, multica_run_id: null }, binding).reason, 'anchor_missing_or_mismatch');
  assert.equal(mikaCompletionProof({ ...base, aionui_status: { turn_id: 'different' } }, binding).reason,
    'anchor_missing_or_mismatch');
  assert.equal(mikaCompletionProof({ ...base, summary: '' }, binding).reason, 'completion_unverified');
  assert.equal(mikaCompletionProof({ ...base, status: 'running' }, binding).eligible, false);
});

test('a timed-out mika task is returnable only when the run-anchored late completion is proven', () => {
  const binding = mikaBinding({ workspace: '/tmp/ws' });
  const late = {
    status: 'none',
    generation: 'g1',
    turn_id: RUN_ID,
    msg_id: null,
    message_anchor_verified: true,
    awaiting_approval: false,
    anchored_at: '2026-12-02T06:11:14.111Z',
    summary: '已完成：写好了分析报告。',
    artifacts: [],
  };
  const base = {
    target_type: 'mika',
    backend: 'aionui',
    agent: 'mika',
    status: 'timeout',
    conversation_id: ISSUE_ID,
    multica_issue_id: ISSUE_ID,
    multica_run_id: RUN_ID,
    summary: null,
    aionui_status: { state: 'timeout', turn_id: RUN_ID, late_completion: late },
  };
  const proof = mikaCompletionProof(base, binding);
  assert.equal(proof.eligible, true, `证明不通过：${proof.reason}`);
  assert.equal(proof.outcome, 'late_completed');
  assert.equal(proof.turn_id, RUN_ID);
  assert.equal(proof.msg_id, null);
  assert.equal(proof.late_completion.summary, '已完成：写好了分析报告。');

  // 超时但没有完成证据：仍然是超时，不能凭空变成完成。
  assert.equal(mikaCompletionProof({
    ...base, aionui_status: { state: 'timeout', turn_id: RUN_ID },
  }, binding).reason, 'wrapper_timeout');
  // 锚点不是这一轮的 run：可能是同一 issue 上别的 run 的结果。
  const wrongRun = { ...late, turn_id: '01a231d2-0000-7000-8000-000000000000' };
  assert.equal(mikaCompletionProof({
    ...base, aionui_status: { state: 'timeout', turn_id: RUN_ID, late_completion: wrongRun },
  }, binding).eligible, false);
  // 没核实的证据、没有摘要的完成、仍在审批：一律不发。
  assert.equal(mikaCompletionProof({
    ...base,
    aionui_status: {
      state: 'timeout', turn_id: RUN_ID, late_completion: { ...late, message_anchor_verified: false },
    },
  }, binding).eligible, false);
  assert.equal(mikaCompletionProof({
    ...base, aionui_status: { state: 'timeout', turn_id: RUN_ID, late_completion: { ...late, summary: '  ' } },
  }, binding).eligible, false);
  assert.equal(mikaCompletionProof({
    ...base, aionui_status: { state: 'timeout', turn_id: RUN_ID, late_completion: { ...late, awaiting_approval: true } },
  }, binding).eligible, false);
});

test('completionProof routes mika tasks to their own proof instead of refusing them as non-AionUi', () => {
  const binding = mikaBinding({ workspace: '/tmp/ws' });
  const task = {
    target_type: 'mika',
    backend: 'aionui',
    status: 'failed',
    conversation_id: ISSUE_ID,
    multica_run_id: RUN_ID,
    aionui_status: { turn_id: RUN_ID },
  };
  const proof = completionProof(task, binding);
  assert.equal(proof.eligible, true);
  assert.equal(proof.outcome, 'attention:multica_run_failed');
  assert.equal(proof.business_result.code, 'multica_run_failed');
});

// ---------------------------------------------------------------------------
// 派发
// ---------------------------------------------------------------------------

test('a mika task is refused without a resolvable binding', (t) => {
  const root = tmpRoot(t);
  const { client } = fakeMultica();
  const manager = managerWith(root, { client });
  assert.throws(() => manager.submit({
    backend: 'aionui', agent: 'mika', prompt: 'do it', workspace: path.join(root, 'workspace'),
  }), (err) => err.code === 'bad_request' && /mika/i.test(err.message));
});

test('a mika task is refused when the Multica CLI is not configured', (t) => {
  const root = tmpRoot(t);
  const { client } = fakeMultica({ notConfigured: true });
  const manager = managerWith(root, { client });
  const workspace = path.join(root, 'workspace');
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  assert.throws(() => manager.submit({
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'do it', workspace,
  }), (err) => err.code === 'bad_request' && /Multica CLI/.test(err.message));
});

test('a mika task never enters the AionUi desktopPairing path', (t) => {
  const root = tmpRoot(t);
  const { client } = fakeMultica();
  const manager = managerWith(root, { client });
  const workspace = path.join(root, 'workspace');
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'do it', workspace,
  });
  assert.equal(task.target_type, 'mika');
  assert.equal(task.agent, 'mika');
  assert.equal(task.conversation_id, ISSUE_ID);
  assert.equal(task.multica_issue_id, ISSUE_ID);
  assert.equal(task.multica_workspace_id, WORKSPACE_ID);
  assert.equal(task.accepted_native_conversation_id, null, 'mika 不经过 AionUi 原生会话接受');

  // 同一个 manager 上跑一次没有任何 mika 特征的任务：全局唯一的一条 mika 绑定
  // 会被 pickBinding 套上（这是既有优先级规则，mika 不改它），所以这里换成
  // 「调用方点名别的项目」来证明解析不会把它改派到 mika。
  assert.equal(task.target_type, 'mika');
  const conflict = resolveRoute({
    bindings: manager.__bindings,
    chatgptConversationId: CHAT,
    projectKey: 'some-other-project',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'binding_project_conflict');
});

test('dispatch posts exactly one comment and anchors the run it triggered', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  let polls = 0;
  const fake = fakeMultica({
    listActiveRuns: () => {
      polls += 1;
      if (polls < 2) return [{ ...runRecord(), status: 'running', result: null }];
      return [];
    },
    listRuns: () => [runRecord()],
  });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '写一份分析', workspace,
  });

  await manager._run(task);

  const posts = fake.calls.filter((call) => call[0] === 'postComment');
  assert.equal(posts.length, 1, '评论只能发一次：重复发会让 agent 把同一轮做两遍');
  assert.equal(posts[0][1], ISSUE_ID);
  const content = fs.readFileSync(posts[0][2], 'utf8');
  assert.match(content, new RegExp(`\\[BRIDGE TASK ${task.id} \\| ROUND 1\\]`), '正文必须带任务 ID 作为回读锚点');
  assert.match(content, /NEEDS_INPUT/);
  // 目标判定只看 target_type：绑定里装的 issue ID 恰好也能当会话号用，不能据此
  // 把这一轮当成「续上一轮原生会话」。
  assert.doesNotMatch(content, /CONTINUE/, '首轮不是续派');

  assert.equal(task.status, 'completed');
  assert.equal(task.multica_comment_id, COMMENT_ID);
  assert.equal(task.multica_run_id, RUN_ID);
  assert.equal(task.summary, '已完成：写好了分析报告，产出 reports/analysis.md。');
  assert.equal(task.aionui_status.state, 'idle');
  assert.equal(task.aionui_status.turn_id, RUN_ID, 'BridgeWatch 读的是 turn_id');
  assert.equal(task.aionui_status.is_processing, false);
  assert.equal(fake.calls.filter((call) => call[0] === 'listActiveRuns').length, 2);
  assert.equal(fake.calls.filter((call) => call[0] === 'listRuns' && call[2] === false).length, 1,
    '全量历史只在 active 查询看不到已锚定 run 时读取一次');
});

test('a fixed Mika route with an unverified execution identity never posts its dispatch comment', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica();
  fake.client.verificationCapabilities = { issueAssigneeId: false, runAgentId: false, agentRuntimeId: false };
  fake.client.listAgents = async () => [];
  const manager = managerWith(root, fake);
  manager.taskRouteRegistry = { assertTaskCurrent: async () => true };
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui',
    chatgpt_conversation_id: CHAT,
    prompt: '日报核实',
    workspace,
    _fixed_task_route: {
      task_key: 'report-daily',
      generation: 1,
      expected_agent_id: '00000000-0000-4000-8000-000000000012',
      expected_runtime_id: 'runtime_test_mika_01',
      expected_agent_name: 'Mika',
      expected_workspace_id: WORKSPACE_ID,
      expected_project_id: PROJECT_ID,
    },
  });

  await manager._run(task);

  assert.equal(fake.calls.filter((call) => call[0] === 'postComment').length, 0);
  assert.equal(task.status, 'failed');
  assert.equal(task.fixed_task_route.verification_state, 'pre_dispatch_rejected');
  assert.equal(task.fixed_task_route.rejection_code, 'execution_identity_contract_unavailable');
});

test('a fixed Mika run without returned agent_id is failed and its output is withheld', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const expectedAgentId = '00000000-0000-4000-8000-000000000012';
  const fake = fakeMultica({
    getIssue: async () => ({
      id: ISSUE_ID,
      identifier: ISSUE_SHORT,
      workspace_id: WORKSPACE_ID,
      project_id: PROJECT_ID,
      assignee_type: 'agent',
      assignee_id: expectedAgentId,
    }),
    listRuns: () => [runRecord()],
  });
  fake.client.verificationCapabilities = { issueAssigneeId: true, runAgentId: true, agentRuntimeId: true };
  fake.client.listAgents = async () => [{ id: expectedAgentId, name: 'Mika', runtime_id: 'runtime_test_mika_01', archived: false }];
  const manager = managerWith(root, fake);
  manager.taskRouteRegistry = { assertTaskCurrent: async () => true };
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui',
    chatgpt_conversation_id: CHAT,
    prompt: '日报核实',
    workspace,
    _fixed_task_route: {
      task_key: 'report-daily',
      generation: 1,
      expected_agent_id: expectedAgentId,
      expected_runtime_id: 'runtime_test_mika_01',
      expected_agent_name: 'Mika',
      expected_workspace_id: WORKSPACE_ID,
      expected_project_id: PROJECT_ID,
    },
  });

  await manager._run(task);

  assert.equal(fake.calls.filter((call) => call[0] === 'postComment').length, 1);
  assert.equal(task.status, 'failed');
  assert.equal(task.summary, null, '未证明 run agent 身份时不接受执行结果');
  assert.equal(task.fixed_task_route.verification_state, 'run_identity_rejected');
  assert.equal(task.multica_execution_identity.verified, false);
  assert.equal(task.aionui_status.native_error_code, 'EXECUTION_RUN_AGENT_ID_MISSING');
});

test('a re-run after a restart does not post a second dispatch comment', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica({ listRuns: () => [runRecord()] });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '写一份分析', workspace,
  });
  task.multica_comment_id = COMMENT_ID;

  await manager._run(task);

  assert.equal(fake.calls.filter((call) => call[0] === 'postComment').length, 0);
  assert.equal(task.status, 'completed');
});

test('runs triggered by other comments are never claimed as this round', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica({
    listRuns: () => [
      runRecord({ id: 'someone_elses_run', trigger_comment_id: 'another_comment' }),
    ],
  });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'x', workspace,
    timeout_seconds: 10,
  });
  task.timeout_seconds = 0.05;

  await manager._run(task);

  assert.equal(task.status, 'timeout');
  assert.equal(task.multica_run_id, null, '没锚定到自己的 run 就不能认领别人的');
});

test('NEEDS_INPUT in the run output becomes needs_input, not a silent completion', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica({
    listRuns: () => [runRecord({
      result: { output: 'NEEDS_INPUT\n1. 需要你确认目标读者是产品还是工程\n2. 需要选择报告语言\n' },
    })],
  });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'x', workspace,
  });

  await manager._run(task);

  assert.equal(task.status, 'needs_input');
  assert.deepEqual(task.questions, ['需要你确认目标读者是产品还是工程', '需要选择报告语言']);
  assert.equal(task.summary.startsWith('NEEDS_INPUT'), true);
});

test('a failed run becomes a failed task carrying the run error', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica({
    listRuns: () => [runRecord({ status: 'failed', result: { output: '' }, error: 'agent crashed' })],
  });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'x', workspace,
  });

  await manager._run(task);

  assert.equal(task.status, 'failed');
  assert.match(task.error, /agent crashed/);
});

test('a completed run with no output is not reported as a completed task', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica({ listRuns: () => [runRecord({ result: { output: '   ' } })] });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'x', workspace,
  });

  await manager._run(task);

  assert.equal(task.status, 'failed');
  assert.match(task.error, /result\.output/);
});

test('an unreadable run list is recorded as an observation failure, not as "not dispatched"', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica({
    listRuns: () => { throw new MulticaError('temporarily_unavailable', 'daemon down', { temporary: true }); },
  });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'x', workspace,
  });
  task.timeout_seconds = 0.05;

  await manager._run(task);

  assert.equal(task.status, 'timeout');
  assert.equal(task.multica_comment_id, COMMENT_ID, '评论确实发出去了，这一点不能因为读不到就改口');
  // 超时前最后一次观察写的是 observation_unavailable；收口必须换成明确的终态。
  assert.notEqual(task.aionui_status.state, 'running');
  assert.equal(task.aionui_status.state, 'timeout');
  assert.equal(task.aionui_status.timeout_reason, 'multica_runs_unavailable');
  // 没有 run 锚点：没有可跟的东西，如实记 unfollowable，不按「issue 上最新一条
  // run」猜着认领。
  assert.equal(task.aionui_status.reconciliation.status, 'unfollowable');
  assert.equal(task.aionui_status.reconciliation.run_id, null);

  // get_task 的兜底跟进走的是 AionUi 那条；它不能把 mika 的可跟进性覆盖成
  // 「无法核实」——那会让每次读任务都把「等 run 终态」擦掉一次。
  const before = manager.store.get(task.id).aionui_status.reconciliation;
  await manager.reconcileTimedOutAionUiTask(task.id);
  const after = manager.store.get(task.id).aionui_status.reconciliation;
  assert.equal(after.status, before.status, '不得被 AionUi 路径改写成 unverifiable');
  assert.equal(after.effective_status, 'timeout');
  assert.equal(after.run_id, null);
});

test('a mika task that times out records an explicit terminal state, not the last "running" observation', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  // run 永远停在 running：这一轮一定超时。
  const fake = fakeMultica({
    listRuns: () => [{ ...runRecord(), status: 'running', result: null }],
  });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '长任务', workspace,
  });
  task.timeout_seconds = 0.05;

  await manager._run(task);

  assert.equal(task.status, 'timeout');
  // 关键回归：`aionui_status.state` 过去会停在超时前那次观察的 `running`，
  // 监控端因此读到一个已经收口的任务仍在执行。
  assert.notEqual(task.aionui_status.state, 'running', `超时后不得残留 running：${task.aionui_status.state}`);
  assert.equal(task.aionui_status.state, 'timeout');
  assert.equal(task.aionui_status.is_processing, false);
  assert.equal(task.aionui_status.timeout_reason, 'multica_run_timeout');
  assert.equal(typeof task.aionui_status.timeout_at, 'string');
  // 有 run 锚点：之后可以只读跟进到终态。
  assert.equal(task.aionui_status.reconciliation.status, 'awaiting_run_terminal');
  assert.equal(task.aionui_status.reconciliation.run_id, RUN_ID);
  // 本地 status 仍是 timeout（台账不改），但对外要说清楚远端还在跑、别重派。
  const view = manager.view(task);
  assert.equal(view.status, 'timeout');
  assert.equal(view.effective_status, 'remote_running');
  assert.match(view.status_note, /仍在执行/);
});

test('failed and empty terminal Mika reconciliations are not rescanned', async (t) => {
  for (const { name, run, expected } of [
    {
      name: 'failed',
      run: runRecord({ status: 'failed', result: { output: '' } }),
      expected: 'run_ended_unsuccessfully',
    },
    {
      name: 'empty',
      run: runRecord({ result: { output: '  ' } }),
      expected: 'run_ended_without_output',
    },
  ]) {
    const root = tmpRoot(t, `mika-${name}-terminal-`);
    const workspace = path.join(root, 'workspace');
    let historyReads = 0;
    const fake = fakeMultica({
      listRuns: () => {
        historyReads += 1;
        return [run];
      },
    });
    const manager = managerWith(root, fake);
    manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
    const task = submitDetached(manager, {
      backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: name, workspace,
    });
    task.status = 'timeout';
    task.finished_at = new Date().toISOString();
    task.multica_issue_id = ISSUE_ID;
    task.multica_run_id = RUN_ID;
    task.aionui_status = { reconciliation: { status: 'awaiting_run_terminal' } };
    manager.store.save(task);

    await manager.reconcileTimedOutMikaTask(task.id);
    assert.equal(manager.store.get(task.id).aionui_status.reconciliation.status, expected);
    assert.equal(historyReads, 1, `${name}: first reconciliation reads the anchored run once`);

    await manager.reconcileTimedOutMikaTask(task.id);
    assert.equal(await manager.sweepLateCompletions(), 0);
    assert.equal(await manager.sweepLateCompletions(), 0);
    assert.equal(historyReads, 1, `${name}: settled task is excluded from later reconciliation and sweeps`);
  }
});

test('a run that reaches completed after the timeout is claimed as late_completed and queued once', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  let phase = 'running';
  const fake = fakeMultica({
    listRuns: () => [phase === 'running'
      ? { ...runRecord(), status: 'running', result: null }
      : runRecord()],
  });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '长任务', workspace,
  });
  task.timeout_seconds = 0.05;

  await manager._run(task);
  assert.equal(task.status, 'timeout');

  // 另起一个 broker 观察这条对话：它读的是同一份任务台账。
  const brokerCfg = makeCfg(root);
  const broker = new BrowserReturnBroker({
    cfg: brokerCfg,
    manager,
    sidebarDirectory: async () => ({ available: false, projects: [], conversations: [] }),
    identityDirectory: async () => ({ available: false, conversations: [] }),
  });
  t.after(() => broker.close());
  broker.state.bindings[CHAT] = mikaBinding({ workspace });
  broker._persist();
  // 超时那一刻只允许一条「超时」提醒，不是完成。
  broker._observeTask(task);
  const timeoutEvents = Object.values(broker.state.events).filter((event) => event.task_id === task.id);
  assert.equal(timeoutEvents.length, 1, '超时当晚只记一条提醒');
  assert.equal(timeoutEvents[0].status, 'needs_attention');

  // 远端 run 现在跑完了。迟到完成只读跟进 → 落证据 → 回传排队。
  phase = 'completed';
  const swept = await manager.sweepLateCompletions({ maxPerSweep: 10 });
  assert.equal(swept, 1);
  const stored = manager.store.get(task.id);
  assert.equal(stored.status, 'timeout', '任务终态仍是 timeout，不伪装成 completed');
  assert.equal(stored.summary, null, '任务上的 summary 保持超时那一刻的样子');
  const late = stored.aionui_status.late_completion;
  assert.equal(late.status, 'none', '没有基线时产物不明，但回合完成的事实成立');
  assert.equal(late.turn_id, RUN_ID);
  assert.equal(late.msg_id, null, 'mika 没有 msg 锚点，用 run ID 顶替 turn');
  assert.equal(late.message_anchor_verified, true);
  assert.equal(late.summary, '已完成：写好了分析报告，产出 reports/analysis.md。');
  assert.equal(late.preserved_timeout.status, 'timeout');
  assert.equal(late.preserved_timeout.timeout_reason, 'multica_run_timeout');
  assert.equal(manager.view(stored).effective_status, 'late_completed');

  // 回传：证明放宽之后，timeout 任务能升级成 late_completed。
  const proof = completionProof(stored, broker.state.bindings[CHAT]);
  assert.equal(proof.eligible, true, `证明不通过：${proof.reason}`);
  assert.equal(proof.outcome, 'late_completed');
  assert.equal(proof.late_completion.summary, '已完成：写好了分析报告，产出 reports/analysis.md。');

  broker._observeTask(stored);
  const after = Object.values(broker.state.events).filter((event) => event.task_id === task.id);
  const lateEvents = after.filter((event) => event.status === 'queued' && event.reason !== 'multica_run_timeout');
  assert.equal(lateEvents.length, 1, '迟到完成恰好排队一条回传');
  assert.match(lateEvents[0].message, /reports\/analysis\.md|没有登记交付物/u);
  // 重复观察与再扫一轮都不再叠加。
  broker._observeTask(stored);
  await manager.sweepLateCompletions({ maxPerSweep: 10 });
  assert.equal(Object.values(broker.state.events)
    .filter((event) => event.task_id === task.id && event.status === 'queued').length, 1);
});

test('a mika task left running by a restart is handed to reconcile, never resumed as an AionUi session', (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica();
  const first = managerWith(root, fake);
  first.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(first, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '长任务', workspace,
  });
  task.status = 'running';
  task.multica_comment_id = COMMENT_ID;
  task.multica_run_id = RUN_ID;
  task.aionui_status = { state: 'running', turn_id: RUN_ID, is_processing: true, has_task: true };
  first.store.save(task);

  // 新进程启动：_recoverStale 跑一遍。
  const second = managerWith(root, fake);

  const recovered = second.store.get(task.id);
  assert.equal(recovered.status, 'timeout', '本地不再等它，如实落成 timeout');
  assert.notEqual(recovered.resume_remote, true, 'mika 没有原生会话可重新挂接');
  assert.equal(recovered.history.some((item) => item.note === 'resume_aionui_monitor'), false,
    '绝不能按 AionUi 原生会话重新排队');
  assert.equal(recovered.history.some((item) => item.note === 'mika_restart_handoff_to_reconcile'), true);
  assert.equal(recovered.aionui_status.state, 'timeout');
  assert.equal(recovered.aionui_status.reconciliation.status, 'awaiting_run_terminal');
  // 没有重新派发：队列里不该出现这条任务。
  const queued = [...second.queues.values()].flat();
  assert.equal(queued.includes(task.id), false, '重启不重新派发 mika 任务');
  assert.equal(fake.calls.filter((call) => call[0] === 'postComment').length, 0, '不重发评论');
});

test('an answering mika task posts a new comment and never reuses the old run', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const secondComment = '01a231d2-3d33-89a9-b4bc-6a53c28cf26d';
  const secondRun = '01a231d2-4e44-9aba-c5cd-7b64d39d037e';
  let posted = 0;
  const fake = fakeMultica({
    postComment: () => {
      posted += 1;
      return { id: posted === 1 ? COMMENT_ID : secondComment };
    },
    listRuns: () => [
      // 上一轮那条 run 仍然留在历史里；它已经终态，不能被新一轮认领。
      runRecord({ result: { output: '旧的一轮结果' } }),
      {
        id: secondRun,
        status: 'completed',
        trigger_comment_id: secondComment,
        created_at: new Date(Date.now() + 1000).toISOString(),
        result: { output: '补充信息后给出的新结果' },
      },
    ],
  });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '写一份分析', workspace,
  });

  await manager._run(task);
  assert.equal(task.status, 'completed');
  assert.equal(task.summary, '旧的一轮结果');
  assert.equal(task.multica_run_id, RUN_ID);

  task.status = 'needs_input';
  task.questions = ['要中文还是英文'];
  manager.store.save(task);
  manager.answer(task.id, '中文');
  const queue = manager.queues.get(task.workspace);
  const index = queue ? queue.indexOf(task.id) : -1;
  if (index >= 0) queue.splice(index, 1);

  assert.equal(task.round, 2);
  assert.equal(task.multica_comment_id, null, '补充信息必须作为新评论发出去');

  await manager._run(task);

  assert.equal(posted, 2, '第二轮必须真的再发一条评论');
  assert.equal(task.multica_comment_id, secondComment);
  assert.equal(task.multica_run_id, secondRun);
  assert.equal(task.summary, '补充信息后给出的新结果', '不能把上一轮的结果当成这一轮的产出');
});

// ---------------------------------------------------------------------------
// 取消
// ---------------------------------------------------------------------------

test('cancelling a queued mika task never calls the remote CLI', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica();
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'x', workspace,
  });

  const result = await manager.cancel(task.id);

  assert.equal(result.status, 'cancelled');
  assert.equal(fake.calls.filter((call) => call[0] === 'cancelTask').length, 0);
  assert.equal(task.aionui_status.multica_cancel.remote, 'not_started');
});

test('cancelling before any run is observed says so instead of claiming a remote stop', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica();
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'x', workspace,
  });
  // 派发评论已经写出，但还没观察到任何 run：这正是「取消得快过轮询」的那一刻。
  task.status = 'running';
  task.multica_comment_id = COMMENT_ID;
  manager.store.save(task);

  const result = await manager.cancel(task.id);

  assert.equal(result.status, 'cancelled');
  // 没有 run ID 可打，就不能假装远端停了——多打一次 CLI 也只会报 not found。
  assert.equal(fake.calls.filter((call) => call[0] === 'cancelTask').length, 0);
  assert.equal(task.aionui_status.multica_cancel.remote, 'no_run_observed');
  assert.match(task.aionui_status.multica_cancel.note, /不会再认领/u);
});

test('cancelling a running mika task cancels the anchored run remotely', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica();
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'x', workspace,
  });
  task.status = 'running';
  task.multica_run_id = RUN_ID;
  task.multica_comment_id = COMMENT_ID;
  manager.store.save(task);

  const result = await manager.cancel(task.id);

  assert.equal(result.status, 'cancelled');
  const cancels = fake.calls.filter((call) => call[0] === 'cancelTask');
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0][1], RUN_ID, '取消打的是 run ID，不是 issue ID');
  assert.equal(cancels[0][2], ISSUE_ID);
  assert.equal(task.aionui_status.multica_cancel.remote, 'cancelled');
  assert.equal(task.aionui_status.state, 'cancelled');
});

test('a failed remote cancel leaves the task running and says so', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica({
    cancelTask: () => { throw new MulticaError('command_failed', 'run already finished', { temporary: false }); },
  });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'x', workspace,
  });
  task.status = 'running';
  task.multica_run_id = RUN_ID;
  manager.store.save(task);

  await assert.rejects(() => manager.cancel(task.id), (err) => {
    assert.equal(err.code, 'bad_request');
    assert.match(err.message, /远程取消失败/);
    return true;
  });
  const stored = manager.store.get(task.id);
  assert.equal(stored.status, 'running', '远端没停就不能把本地标成已取消');
  assert.equal(stored.aionui_status.cancel_error_code, 'command_failed');
});

// ---------------------------------------------------------------------------
// 幂等与视图
// ---------------------------------------------------------------------------

test('the same idempotency key returns one task, not two dispatches', (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica();
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };

  const first = manager.submit({
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'x', workspace, idempotency_key: 'k1',
  });
  const queue = manager.queues.get(first.task.workspace);
  queue.splice(queue.indexOf(first.task.id), 1);
  const second = manager.submit({
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'x', workspace, idempotency_key: 'k1',
  });

  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.task.id, first.task.id);
});

test('the task view exposes the mika target so monitors can tell it apart', (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica();
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'x', workspace,
  });
  const view = manager.view(task);
  assert.equal(view.target_type, 'mika');
  assert.equal(view.multica_issue_id, ISSUE_ID);
  assert.equal(view.multica_issue_identifier, ISSUE_SHORT);
});

test('the dispatch prompt names the task, the round, and the workspace', () => {
  const prompt = buildMikaTaskPrompt({
    task: { id: 'task_20261201000000_abcdef' },
    prompt: '分析一下这个仓库',
    round: 2,
    workspace: '/Users/sirius/chatgpt-aion-bridge',
    previousSummary: '上一轮读完了目录结构',
  });
  assert.match(prompt, /\[BRIDGE TASK task_20261201000000_abcdef \| ROUND 2\]/);
  assert.match(prompt, /工作目录：\/Users\/sirius\/chatgpt-aion-bridge/);
  assert.match(prompt, /上一轮的执行摘要/);
  assert.match(prompt, /本轮任务：\n分析一下这个仓库/);
});

test('the return message names Mika and its run, not an AionUi conversation', () => {
  // 实测踩到过：mika 回传被渲染成「未记录（Bridge 未取得可信的 Agent 身份）·
  // 原生会话 01a231f6-…」。执行者明明是 Mika，而把 issue ID 说成「原生会话」
  // 会让排查去 AionUi 里找一条根本不存在的会话。
  const message = renderReturnMessage('mika-issue-2e7e5943da', 'task_20261201141613_02e7b4', null, {
    agent: 'mika',
    targetType: 'mika',
    issueIdentifier: 'CWH-7',
    runId: '01a231f6-9834-772d-b3fa-60ded8db96d0',
    conversationId: '01a231f6-2713-7c52-bcbe-e02e7e5943da',
    goal: '只回一行 OK',
  });
  assert.match(message, /2 执行者：Mika（Multica issue CWH-7） · Multica run 01a231f6-9834-772d-b3fa-60ded8db96d0/);
  assert.doesNotMatch(message, /原生会话/);
  assert.doesNotMatch(message, /未取得可信的 Agent 身份/);
  // 结构契约由扩展侧逐行校验，改了措辞必须两边同时通过。
  assert.equal(isReturnMessage(message, 'mika-issue-2e7e5943da', 'task_20261201141613_02e7b4'), true);
  // AionUi 目标的正文一字不能变。
  const legacy = renderReturnMessage('aionui-project-alpha', 'task_20261201141613_02e7b4', null, {
    agent: 'claude', conversationId: '32bab512', goal: 'x',
  });
  assert.match(legacy, /2 执行者：Claude Code · 原生会话 32bab512/);
});

// ---------------------------------------------------------------------------
// 绑定接口：POST /v1/bindings 的 mika 分支
//
// 这一组要证明的是「绑定那一刻就已经定死目标」，而不是等派发时再猜。每一条
// 拒绝都必须落在绑定之前——写进去一条核验不过的绑定，之后每条任务都会照着
// 它往错误的地方派发。
// ---------------------------------------------------------------------------

test('binding a mika issue records the verified identity and never asks AionUi', async (t) => {
  const root = tmpRoot(t, 'multica-bind-ok-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const f = await bindFixture(t, { workspace });

  const result = await f.bind({
    chatgpt_conversation_id: CHAT,
    target_type: 'mika',
    aionui_conversation_id: ISSUE_ID,
    workspace,
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  const binding = result.body.binding;
  assert.equal(binding.identity.target_type, 'mika');
  assert.equal(binding.identity.native_conversation_id, ISSUE_ID);
  assert.equal(binding.identity.multica.issue_id, ISSUE_ID);
  assert.equal(binding.identity.multica.issue_identifier, ISSUE_SHORT);
  assert.equal(binding.identity.verified_from, 'multica_cli');
  assert.equal(binding.aionui_conversation_id, ISSUE_ID);
  assert.equal(binding.project_key, `mika-issue-${PROJECT_ID.replace(/[^A-Za-z0-9]/gu, '').slice(-10)}`);
  // mika 目标没有 AionUi 会话，权限档位对它没有意义。如实写 not_applicable，
  // 而不是去调一个必然失败的接口再把健康的绑定标成 not_applied。
  assert.equal(binding.permission_status.status, 'not_applicable');
  // 项目会话映射只服务于 AionUi 会话复用，mika 不该在这张表里占位。
  assert.deepEqual(result.body.project_session, { ok: false, reason: 'target_is_multica_issue' });
  assert.deepEqual(f.multica.calls.filter(([name]) => name === 'getIssue'), [['getIssue', ISSUE_ID]]);
});

test('binding an issue that Multica does not have is refused, not stored', async (t) => {
  const root = tmpRoot(t, 'multica-bind-404-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const multica = fakeMultica({
    getIssue: async (id) => { throw new MulticaError('issue_not_found', `不存在: ${id}`); },
  });
  const f = await bindFixture(t, { workspace, multica });

  const result = await f.bind({
    chatgpt_conversation_id: CHAT, target_type: 'mika', aionui_conversation_id: ISSUE_ID, workspace,
  });

  assert.equal(result.status, 404);
  assert.equal(result.body.error, 'multica_issue_not_found');
  assert.equal(f.broker.state.bindings[CHAT], undefined);
});

test('an issue from another workspace is refused even though the CLI returned it', async (t) => {
  const root = tmpRoot(t, 'multica-bind-ws-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const multica = fakeMultica({
    getIssue: async () => ({
      id: ISSUE_ID, identifier: ISSUE_SHORT, workspace_id: 'some-other-workspace', project_id: PROJECT_ID,
    }),
  });
  const f = await bindFixture(t, { workspace, multica });

  const result = await f.bind({
    chatgpt_conversation_id: CHAT, target_type: 'mika', aionui_conversation_id: ISSUE_ID, workspace,
  });

  assert.equal(result.status, 409);
  assert.equal(result.body.error, 'multica_issue_wrong_workspace');
  assert.equal(f.broker.state.bindings[CHAT], undefined);
});

test('a directory outside the allowlist is refused before the CLI is asked anything', async (t) => {
  const root = tmpRoot(t, 'multica-bind-dir-');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'multica-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const f = await bindFixture(t, { workspace });

  const result = await f.bind({
    chatgpt_conversation_id: CHAT, target_type: 'mika', aionui_conversation_id: ISSUE_ID, workspace: outside,
  });

  assert.equal(result.status, 409);
  assert.equal(result.body.error, 'workspace_not_allowed');
  assert.equal(f.broker.state.bindings[CHAT], undefined);
});

test('a deleted project refuses the binding; an unreadable one is recorded as unverified', async (t) => {
  const root = tmpRoot(t, 'multica-bind-proj-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  const gone = fakeMultica({
    getProject: async () => { throw new MulticaError('project_not_found', '项目已删除'); },
  });
  const f1 = await bindFixture(t, { workspace, multica: gone });
  const refused = await f1.bind({
    chatgpt_conversation_id: CHAT, target_type: 'mika', aionui_conversation_id: ISSUE_ID, workspace,
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'multica_project_not_found');
  assert.equal(f1.broker.state.bindings[CHAT], undefined);

  // 只是此刻读不到（daemon 抖、超时）：issue 归属已经证明过，项目只用于归类，
  // 不该让用户绑不上。结论如实记成 verified:false 并带上原因。
  const flaky = fakeMultica({
    getProject: async () => { throw new MulticaError('cli_timeout', '超时'); },
  });
  const f2 = await bindFixture(t, { workspace, multica: flaky });
  const accepted = await f2.bind({
    chatgpt_conversation_id: CHAT, target_type: 'mika', aionui_conversation_id: ISSUE_ID, workspace,
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.binding.identity.target_type, 'mika');
});

test('a binding request cannot smuggle an AionUi anchor onto a mika target', async (t) => {
  const root = tmpRoot(t, 'multica-bind-anchor-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const f = await bindFixture(t, { workspace });

  const result = await f.bind({
    chatgpt_conversation_id: CHAT,
    target_type: 'mika',
    aionui_conversation_id: ISSUE_ID,
    anchor_task_id: 'task_20261201000000_abcdef',
    workspace,
  });

  assert.equal(result.status, 400);
  assert.equal(result.body.error, 'invalid_binding');
});

test('rebinding the same chat from AionUi to mika is a conflict, not a silent retarget', async (t) => {
  const root = tmpRoot(t, 'multica-bind-switch-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const f = await bindFixture(t, { workspace });
  // 先放一条 AionUi 绑定，模拟这条对话此前绑的是原生会话。
  f.broker.state.bindings[CHAT] = {
    chatgpt_conversation_id: CHAT,
    binding_id: bindingIdFor(CHAT, ISSUE_ID),
    binding_revision: 3,
    identity: { backend_type: 'codex', native_conversation_id: ISSUE_ID, target_type: 'codex' },
    project_key: 'aionui-project-alpha',
    aionui_conversation_id: ISSUE_ID,
    anchor_task_id: null,
    status: 'active',
    auto_submit: true,
  };
  const result = await f.bind({
    chatgpt_conversation_id: CHAT, target_type: 'mika', aionui_conversation_id: ISSUE_ID, workspace,
  });

  assert.equal(result.status, 409);
  assert.equal(result.body.error, 'binding_conflict_unbind_first');
  assert.equal(f.broker.state.bindings[CHAT].identity.target_type, 'codex');
});

// ---------------------------------------------------------------------------
// /v1/mika-targets：弹窗选目标 / 新建目标
//
// 两条路由都落在既有的 Bearer 网关后面：扩展手里没有任何 Multica 凭据，能
// 读到的只有 Bridge 替它挑出来的摘要。这里证明的正是这层边界——分页真的生效、
// 读不到不等于空、建单参数一项都不靠 CLI 默认。
// ---------------------------------------------------------------------------

const MIKA_DEFAULTS = {
  assigneeId: '64684ed7-426b-475b-9593-f7b7a2fcced0',
  projectId: null,
  status: 'backlog',
  priority: null,
  describe: '由 ChatGPT 对话经本机 Bridge 绑定为 Mika 执行目标。',
};

test('the Mika target list is paged and carries the real landing directory', async (t) => {
  const root = tmpRoot(t, 'mika-targets-list-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const f = await bindFixture(t, { workspace });

  const result = await f.request('/v1/mika-targets?limit=5&offset=10');

  assert.equal(result.status, 200);
  assert.equal(result.body.available, true);
  assert.equal(result.body.limit, 5);
  assert.equal(result.body.offset, 10);
  assert.deepEqual(f.multica.calls[0], ['listIssues', { limit: 5, offset: 10 }]);
  const [target] = result.body.targets;
  assert.equal(target.id, ISSUE_ID);
  assert.equal(target.identifier, ISSUE_SHORT);
  // 项目 ID 要翻成人看得懂的名字；弹窗里显示一串 UUID 等于没显示。
  assert.equal(target.project_name, 'ChatGPT Bridge');
  // 不带 workspace 绑定时任务落在哪——mika 没有 AionUi 会话可参照。
  assert.equal(result.body.default_workspace, path.resolve(f.cfg.defaultWorkspace));
});

test('a page size is clamped so one popup open cannot dump the workspace', async (t) => {
  const root = tmpRoot(t, 'mika-targets-clamp-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const f = await bindFixture(t, { workspace });

  await f.request('/v1/mika-targets?limit=100000');
  assert.equal(f.multica.calls[0][1].limit, 50);
});

test('an unreadable Multica is unavailable, never an empty list of issues', async (t) => {
  const root = tmpRoot(t, 'mika-targets-down-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const down = fakeMultica({
    listIssues: async () => { throw new MulticaError('temporarily_unavailable', 'daemon down', { temporary: true }); },
  });
  const f = await bindFixture(t, { workspace, multica: down });

  const result = await f.request('/v1/mika-targets');

  assert.equal(result.status, 200);
  assert.equal(result.body.available, false);
  assert.equal(result.body.reason, 'temporarily_unavailable');
  assert.deepEqual(result.body.targets, []);
});

test('an issue already bound to another chat is listed, but marked as occupied', async (t) => {
  const root = tmpRoot(t, 'mika-targets-bound-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const f = await bindFixture(t, { workspace });
  f.broker.state.bindings[CHAT] = mikaBinding({ workspace });
  f.broker._persist();

  const result = await f.request('/v1/mika-targets');

  const [target] = result.body.targets;
  assert.equal(target.bound_to_conversation_id, CHAT);
});

test('creating a Mika target sends every default explicitly and does not fire a run', async (t) => {
  const root = tmpRoot(t, 'mika-targets-create-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const f = await bindFixture(t, { workspace, targetDefaults: MIKA_DEFAULTS });

  const result = await f.request('/v1/mika-targets', {
    method: 'POST',
    body: { title: '  写一份竞品分析  ', description: '重点看价格', idempotency_key: 'mika_route_key_1' },
  });

  assert.equal(result.status, 201);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.target.id, ISSUE_ID);
  assert.equal(result.body.target.identifier, ISSUE_SHORT);

  const [, args] = f.multica.calls.find(([name]) => name === 'createIssue');
  assert.equal(args.title, '写一份竞品分析');
  assert.equal(args.assigneeId, MIKA_DEFAULTS.assigneeId);
  // backlog：创建本身不触发 run，Bridge 之后那条派发评论才会。
  assert.equal(args.status, 'backlog');
  assert.match(args.description, /绑定为 Mika 执行目标/u);
  assert.match(args.description, /重点看价格/u);
});

test('the same idempotency key creates one issue, even across retries', async (t) => {
  const root = tmpRoot(t, 'mika-targets-idem-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const f = await bindFixture(t, { workspace, targetDefaults: MIKA_DEFAULTS });

  const body = { title: '同一条', idempotency_key: 'mika_route_key_retry' };
  const first = await f.request('/v1/mika-targets', { method: 'POST', body });
  const second = await f.request('/v1/mika-targets', { method: 'POST', body });

  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.deepEqual(second.body.target, first.body.target);
  assert.equal(f.multica.calls.filter(([name]) => name === 'createIssue').length, 1);
});

test('missing creation defaults fail loudly instead of creating an issue nobody runs', async (t) => {
  const root = tmpRoot(t, 'mika-targets-noconf-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const f = await bindFixture(t, { workspace });

  const result = await f.request('/v1/mika-targets', { method: 'POST', body: { title: 'x' } });

  // 没有 assignee 的 issue 不会因为评论触发 run：绑上去等于每条任务都静默失败。
  assert.equal(result.status, 500);
  assert.equal(result.body.error, 'multica_target_defaults_incomplete');
  assert.equal(result.body.reason, 'assignee_id_missing');
  assert.equal(f.multica.calls.filter(([name]) => name === 'createIssue').length, 0);
});

test('an empty title is rejected before the CLI is touched, as is an unconfigured Multica', async (t) => {
  const root = tmpRoot(t, 'mika-targets-title-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const f = await bindFixture(t, { workspace, targetDefaults: MIKA_DEFAULTS });

  const blank = await f.request('/v1/mika-targets', { method: 'POST', body: { title: '   ' } });
  assert.equal(blank.status, 400);
  assert.equal(blank.body.error, 'invalid_title');

  const unconfigured = await bindFixture(t, { workspace, multica: fakeMultica({ notConfigured: true }) });
  const refused = await unconfigured.request('/v1/mika-targets', { method: 'POST', body: { title: 'x' } });
  assert.equal(refused.status, 503);
  assert.equal(refused.body.error, 'multica_not_configured');
  assert.equal(f.multica.calls.filter(([name]) => name === 'createIssue').length, 0);
});

test('a deleted project refuses creation; a transient read failure is a 503, not a bad request', async (t) => {
  const root = tmpRoot(t, 'mika-targets-project-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const gone = fakeMultica({
    getProject: async () => { throw new MulticaError('project_not_found', '项目已删除'); },
  });
  const f1 = await bindFixture(t, { workspace, multica: gone, targetDefaults: MIKA_DEFAULTS });
  const refused = await f1.request('/v1/mika-targets', {
    method: 'POST', body: { title: 'x', project_id: PROJECT_ID },
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'multica_project_not_found');

  const flaky = fakeMultica({
    getProject: async () => { throw new MulticaError('cli_timeout', '超时', { temporary: true }); },
  });
  const f2 = await bindFixture(t, { workspace, multica: flaky, targetDefaults: MIKA_DEFAULTS });
  const down = await f2.request('/v1/mika-targets', { method: 'POST', body: { title: 'x', project_id: PROJECT_ID } });
  assert.equal(down.status, 503);
  assert.equal(down.body.error, 'multica_unavailable');
});

test('the mika-targets routes sit behind the device-token gate and reject other verbs', async (t) => {
  const root = tmpRoot(t, 'mika-targets-auth-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const f = await bindFixture(t, { workspace });

  const anonymous = await f.request('/v1/mika-targets', { token: null });
  assert.equal(anonymous.status, 401);
  const wrong = await f.request('/v1/mika-targets', { token: 'not_a_real_token' });
  assert.equal(wrong.status, 401);
  assert.deepEqual(f.multica.calls, [], '没通过认证就不该碰 Multica CLI');

  const put = await f.request('/v1/mika-targets', { method: 'PUT' });
  assert.equal(put.status, 405);
});

test('the binding list tells mika apart and never shows a fake AionUi conversation', async (t) => {
  const root = tmpRoot(t, 'mika-targets-view-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  // 这条 issue ID 恰好也是某条 AionUi 会话的 ID；侧边栏不可用（bindFixture 的
  // 默认）。mika 绑定的名字与 Agent 只能来自绑定自己。
  const f = await bindFixture(t, { workspace });
  f.broker.state.bindings[CHAT] = mikaBinding({ workspace });
  f.broker._persist();

  const result = await f.request('/v1/bindings');

  assert.equal(result.status, 200);
  const [binding] = result.body.bindings;
  assert.equal(binding.target_type, 'mika');
  assert.equal(binding.agent, 'mika', 'Agent 必须是 mika，不能是 null');
  assert.equal(binding.issue_identifier, ISSUE_SHORT);
  assert.equal(binding.conversation_name, ISSUE_SHORT, '不能拿撞号的 AionUi 会话名顶上');
  assert.equal(binding.workspace, workspace);
  // 侧边栏整体读不到时，台账里有 mika 绑定就不能把整块列表报成不可用。
  assert.equal(result.body.available, true);
});

test('unbinding a mika target leaves the issue alone and frees the chat for a new target', async (t) => {
  const root = tmpRoot(t, 'mika-targets-unbind-');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  // 解绑之后要能改绑一条 AionUi 会话，所以这一次侧边栏里得真的有一条会话。
  const f = await bindFixture(t, {
    workspace,
    sidebar: [{ id: 'conv_a_1234', name: '研究会话', backend: 'claude', workspace, modified_at: Date.now() }],
  });
  f.broker.state.bindings[CHAT] = mikaBinding({ workspace });
  f.broker._persist();

  const removed = await f.request(`/v1/bindings/${encodeURIComponent(CHAT)}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);

  const after = f.broker.state.bindings[CHAT];
  assert.equal(after.status, 'removed');
  // 解的是「这条对话 ↔ 这条 issue」。issue 本身、以及 Multica 上已跑完的 run
  // 都不受影响——所以这两个路由全程没有碰过 createIssue/delete 类调用。
  assert.equal(f.multica.calls.some(([name]) => /delete|archive/iu.test(name)), false);

  // 解除之后同一条对话可以改绑 AionUi 会话：mika 不是一条单向通道。
  const rebound = await f.bind({
    chatgpt_conversation_id: CHAT, aionui_conversation_id: 'conv_a_1234', workspace,
  });
  assert.equal(rebound.status, 200);
  assert.notEqual(rebound.body.binding.identity?.target_type, 'mika');
});

// ---------------------------------------------------------------------------
// 输入文件必须真的进到派发评论里
//
// 这条链路过去缺了一环：上传、校验、落盘全都正常，`input_files` 也记在任务上，
// 但 `_runMika` 构造正文时没把 `[BRIDGE INPUT FILES]` 声明拼进去。Mika 收到的
// 评论里没有任何「工作目录里多了文件」的信息，于是文件传了也不会被读。
//
// 断言点刻意选在「评论正文里有没有那段声明」和「首行锚点还在不在」：前者证明
// 文件真的交给了执行方，后者证明修复没有把回读锚点顶掉。
// ---------------------------------------------------------------------------
function uploadInputFile(manager, workspace, bytes, filename = 'source.txt') {
  // 传输台账的目标解析平时由 browser-return 按绑定注入；这里直接给出同一份绑定
  // 事实，让上传走真实的三重核对（对话 / 工作目录 / 绑定代际）。
  manager.transfers.resolveTarget = (chatId) => (chatId === CHAT
    ? {
      ok: true,
      conversation_id: ISSUE_ID,
      workspace: path.resolve(workspace),
      binding_id: bindingIdFor(CHAT, ISSUE_ID),
      binding_revision: 1,
    }
    : { ok: false, code: 'chatgpt_conversation_not_bound' });
  return manager.transfers.init({
    chatId: CHAT,
    filename,
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    chunkSize: 4096,
  }).then((init) => {
    const id = init.transfer.transfer_id;
    manager.transfers.writeChunk({ transferId: id, index: 0, dataBase64: bytes.toString('base64') });
    return manager.transfers.commit({ transferId: id });
  });
}

test('the mika dispatch comment carries the input file manifest', async (t) => {
  const root = tmpRoot(t, 'mika-input-file-');
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica({ listRuns: () => [runRecord()] });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };

  const bytes = Buffer.from('payload Mika must read');
  const committed = await uploadInputFile(manager, workspace, bytes);
  const task = submitDetached(manager, {
    backend: 'aionui',
    chatgpt_conversation_id: CHAT,
    prompt: '读一下附件再总结',
    workspace,
    input_files: [committed.transfer.transfer_id],
  });

  await manager._run(task);

  const posts = fake.calls.filter((call) => call[0] === 'postComment');
  assert.equal(posts.length, 1);
  const content = fs.readFileSync(posts[0][2], 'utf8');

  // 文件真的交给了 Mika：名称、大小、哈希都要在正文里。
  assert.match(content, /\[BRIDGE INPUT FILES\]/u);
  assert.match(content, /\.bridge\/inbox\/xfer_[A-Za-z0-9_]+\/source\.txt/u);
  assert.match(content, new RegExp(`${bytes.length} 字节`), '大小要写进去，执行方才能核对读的是不是同一份');
  // 首行锚点不能被文件块顶掉——顶掉了这一轮在评论流里就认不出来了。
  assert.ok(content.startsWith('[BRIDGE TASK '), `正文必须以任务锚点开头，实际：${content.slice(0, 40)}`);
  // 业务指令仍然原样落在「本轮任务：」下面。
  assert.match(content, /本轮任务：\n读一下附件再总结/u);
  assert.equal(task.prompt, '读一下附件再总结', '任务记录里的 prompt 保持原样，不被注入污染');
});

test('a mika dispatch is refused when a listed input file no longer matches its hash', async (t) => {
  const root = tmpRoot(t, 'mika-input-tamper-');
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica({ listRuns: () => [runRecord()] });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };

  const committed = await uploadInputFile(manager, workspace, Buffer.from('original bytes'));
  const task = submitDetached(manager, {
    backend: 'aionui',
    chatgpt_conversation_id: CHAT,
    prompt: '处理附件',
    workspace,
    input_files: [committed.transfer.transfer_id],
  });
  // 提交后被改过：内容对不上就不能发出去，否则 Mika 会在错误的前提上干活。
  fs.writeFileSync(task.input_files[0].path, 'tampered bytes');

  await manager._run(task);

  const posts = fake.calls.filter((call) => call[0] === 'postComment');
  assert.equal(posts.length, 0, '文件不核实时不能发出派发评论');
  assert.match(task.error, /内容与传输记录不一致/u);
  assert.equal(task.aionui_status.native_error_code, 'INPUT_FILE_UNVERIFIED');
});

// ---------------------------------------------------------------------------
// Mika 的产出要能回到 ChatGPT 手里
//
// 「任务完毕以后及时传给另一方」不等于「回传消息里写一句完成了」。产物必须
// 真的登记到任务上（否则 ChatGPT 侧没有可取的字节），且回传正文要如实说出
// 有几个交付物。这两条任何一条断了，上游都只能看到一句自报的「已完成」。
// ---------------------------------------------------------------------------
test('a mika task collects what it wrote in the workspace as artifacts', async (t) => {
  const root = tmpRoot(t, 'mika-artifacts-');
  const workspace = path.join(root, 'workspace');
  // 基线在 `_run` 一开始就拍了。产出必须出现在基线之后，所以挂在第一次轮询上
  // ——那是任务真正「在跑」的时刻，也正好对应 Mika 在回合里写出文件。
  let wrote = false;
  const fake = fakeMultica({
    listRuns: () => {
      if (!wrote) {
        wrote = true;
        fs.mkdirSync(path.join(workspace, 'reports'), { recursive: true });
        fs.writeFileSync(path.join(workspace, 'reports', 'analysis.md'), '# 分析\n\n结论。\n');
      }
      return [runRecord()];
    },
  });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };

  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '写一份报告', workspace,
  });

  await manager._run(task);

  assert.equal(task.status, 'completed');
  assert.equal(task.artifact_collection_status, 'ready', `收集状态：${task.artifact_collection_reason}`);
  const paths = task.artifacts.map((a) => a.path);
  assert.ok(paths.includes('reports/analysis.md'), `产出应被收集，实际：${JSON.stringify(paths)}`);
});

test('the mika return message reports the artifact count instead of only a self-report', async (t) => {
  const root = tmpRoot(t, 'mika-artifact-return-');
  const workspace = path.join(root, 'workspace');
  let wrote = false;
  const fake = fakeMultica({
    listRuns: () => {
      if (!wrote) {
        wrote = true;
        fs.mkdirSync(path.join(workspace, 'reports'), { recursive: true });
        fs.writeFileSync(path.join(workspace, 'reports', 'analysis.md'), '# 分析\n');
      }
      return [runRecord()];
    },
  });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };

  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '写一份报告', workspace,
  });

  await manager._run(task);

  assert.equal(task.artifacts.length, 1);
  // 回传正文由 broker 统一渲染；这里直接用同一份事实断言「交付物数量」进正文。
  const message = renderReturnMessage('mika-issue-cwh3', task.id, null, {
    agent: 'mika', targetType: 'mika', issueIdentifier: ISSUE_SHORT,
    runId: RUN_ID, conversationId: ISSUE_ID,
    goal: '写一份报告', artifacts: task.artifacts,
  });
  assert.match(message, /1 个：reports\/analysis\.md/u, '交付物必须点名，否则上游不知道该取哪个文件');
});


// ---------------------------------------------------------------------------
// 跨机器协同：执行方（Multica agent）不在 Bridge 本机
//
// 1. ChatGPT → Mika 的输入文件随派发评论作为附件上传；
// 2. Mika 挂在结果评论上的附件被下载回工作目录，按本轮产物登记；
// 3. Mika 发的 [→ChatGPT] 评论被登记成一条已完成的 mika 任务，走既有回传链路。
// ---------------------------------------------------------------------------

const AGENT_REPLY_ID = '01a231d3-0000-7000-8000-000000000001';
const ATTACHMENT_ID = '01a231d3-0000-7000-8000-0000000000a1';
const AGENT_MSG_ID = '01a231d4-0000-7000-8000-000000000002';

test('postComment uploads each attachment with its own --attachment flag', async () => {
  const seen = [];
  const client = createMulticaClient({
    cfg: { multica: { profile: 'p', workspaceId: 'w', retries: 0 } },
    run: async (args) => {
      seen.push(args);
      return { exitCode: 0, stdout: JSON.stringify({ id: COMMENT_ID }), stderr: '' };
    },
  });
  const file = path.join(os.tmpdir(), 'bridge-dispatch.md');
  await client.postComment(ISSUE_ID, { contentFile: file, attachments: ['/abs/a.txt', '/abs/b.pdf'] });
  const args = seen[0];
  const flags = args.map((v, i) => (v === '--attachment' ? args[i + 1] : null)).filter(Boolean);
  assert.deepEqual(flags, ['/abs/a.txt', '/abs/b.pdf']);
  assert.ok(args.includes('--allow-external-file'));
});

test('downloadAttachment parses the CLI result even with a leading status line', async () => {
  const client = createMulticaClient({
    cfg: { multica: { profile: 'p', workspaceId: 'w', retries: 0 } },
    run: async (args) => {
      assert.deepEqual(args.slice(-4), ['download', ATTACHMENT_ID, '-o', path.resolve('/tmp/x')]);
      return {
        exitCode: 0,
        stdout: `Downloaded: /tmp/x/r.md\n${JSON.stringify({ id: ATTACHMENT_ID, filename: 'r.md', path: '/tmp/x/r.md', size: '3' })}`,
        stderr: '',
      };
    },
  });
  const got = await client.downloadAttachment(ATTACHMENT_ID, { dir: '/tmp/x' });
  assert.equal(got.path, '/tmp/x/r.md');
});

test('mika dispatch uploads the input files as comment attachments', async (t) => {
  const root = tmpRoot(t, 'mika-input-attach-');
  const workspace = path.join(root, 'workspace');
  let posted = null;
  const fake = fakeMultica({
    listRuns: () => [runRecord()],
    postComment: (id, opts) => { posted = opts; return { id: COMMENT_ID }; },
  });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const committed = await uploadInputFile(manager, workspace, Buffer.from('remote agent must get this'));
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '读附件', workspace,
    input_files: [committed.transfer.transfer_id],
  });

  await manager._run(task);

  assert.equal(posted.attachments.length, 1);
  assert.ok(path.isAbsolute(posted.attachments[0]));
  assert.equal(fs.readFileSync(posted.attachments[0], 'utf8'), 'remote agent must get this');
  const content = fs.readFileSync(posted.contentFile, 'utf8');
  assert.match(content, /multica attachment download/u, '要告诉远端执行方怎么取附件');
});

test('input files are not uploaded when uploadInputFiles is off', async (t) => {
  const root = tmpRoot(t, 'mika-input-noattach-');
  const workspace = path.join(root, 'workspace');
  let posted = null;
  const fake = fakeMultica({
    listRuns: () => [runRecord()],
    postComment: (id, opts) => { posted = opts; return { id: COMMENT_ID }; },
  });
  const manager = managerWith(root, fake, { multica: { uploadInputFiles: false } });
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const committed = await uploadInputFile(manager, workspace, Buffer.from('x'));
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '读附件', workspace,
    input_files: [committed.transfer.transfer_id],
  });
  await manager._run(task);
  assert.deepEqual(posted.attachments, []);
});

test('attachments on the agent reply come back as artifacts of the round', async (t) => {
  const root = tmpRoot(t, 'mika-result-files-');
  const workspace = path.join(root, 'workspace');
  const downloads = [];
  const fake = fakeMultica({ listRuns: () => [runRecord()] });
  fake.client.listIssueComments = async () => [
    { id: COMMENT_ID, author_type: 'member', parent_id: null, attachments: [] },
    {
      id: AGENT_REPLY_ID, author_type: 'agent', parent_id: COMMENT_ID, created_at: new Date().toISOString(),
      attachments: [{ id: ATTACHMENT_ID, filename: 'report.md', size_bytes: 5 }],
    },
    // 人写在同一线程下的附件不算本轮产出。
    {
      id: '01a231d3-0000-7000-8000-000000000009', author_type: 'member', parent_id: COMMENT_ID,
      attachments: [{ id: '01a231d3-0000-7000-8000-0000000000b9', filename: 'human.png', size_bytes: 5 }],
    },
  ];
  fake.client.downloadAttachment = async (id, { dir }) => {
    downloads.push(id);
    const file = path.join(dir, 'report.md');
    fs.writeFileSync(file, 'hello');
    return { id, filename: 'report.md', path: file, size: '5' };
  };
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '写报告', workspace,
  });

  await manager._run(task);

  assert.deepEqual(downloads, [ATTACHMENT_ID]);
  assert.equal(task.status, 'completed');
  const rel = path.join('mika-results', task.id, 'report.md');
  assert.equal(task.mika_result_files[0].path, rel);
  assert.ok(task.artifacts.some((a) => a.path === rel), `产物里要有下载回来的文件：${JSON.stringify(task.artifacts)}`);
});

test('a failed result-file download keeps the round completed and records why', async (t) => {
  const root = tmpRoot(t, 'mika-result-files-fail-');
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica({ listRuns: () => [runRecord()] });
  fake.client.listIssueComments = async () => { throw new MulticaError('timeout', 'slow', { temporary: true }); };
  fake.client.downloadAttachment = async () => assert.fail('不该下载');
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '写报告', workspace,
  });
  await manager._run(task);
  assert.equal(task.status, 'completed');
  assert.match(task.mika_result_files_error, /timeout/u);
});

test('stripMarker only accepts messages that start with the marker', () => {
  assert.equal(stripMarker('[→ChatGPT] 请复核'), '请复核');
  assert.equal(stripMarker('  [->ChatGPT]\n问题'), '问题');
  assert.equal(stripMarker('结果里提到 [→ChatGPT]'), null);
  assert.equal(stripMarker('[BRIDGE TASK x | ROUND 1]'), null);
});

function inboxFixture(t, comments, { cfgMultica = {} } = {}) {
  const root = tmpRoot(t, 'mika-inbox-');
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica();
  fake.client.listIssueComments = async () => comments;
  fake.client.downloadAttachment = async (id, { dir }) => {
    const file = path.join(dir, 'from-mika.txt');
    fs.writeFileSync(file, 'data');
    return { id, filename: 'from-mika.txt', path: file, size: '4' };
  };
  const manager = managerWith(root, fake, { multica: cfgMultica });
  const binding = mikaBinding({ workspace, overrides: { created_at: '2026-12-03T00:00:00Z' } });
  const broker = { state: { bindings: { [binding.binding_id]: binding } } };
  const inbox = new MikaInbox({ cfg: manager.cfg, manager, broker });
  return { inbox, manager, binding, workspace };
}

function agentComment(id, content, extra = {}) {
  return {
    id, author_type: 'agent', content, parent_id: null,
    created_at: '2026-12-03T08:00:00Z', attachments: [], ...extra,
  };
}

test('an agent [→ChatGPT] comment becomes one returnable mika task', async (t) => {
  const comments = [
    agentComment(AGENT_MSG_ID, '[→ChatGPT] 请帮我复核附件里的方案', {
      attachments: [{ id: ATTACHMENT_ID, filename: 'from-mika.txt', size_bytes: 4 }],
    }),
    // 成员写的、没有标记的、绑定之前的：都不算。
    { ...agentComment('01a231d4-0000-7000-8000-000000000003', '[→ChatGPT] 人写的'), author_type: 'member' },
    agentComment('01a231d4-0000-7000-8000-000000000004', '普通结果评论'),
    agentComment('01a231d4-0000-7000-8000-000000000005', '[→ChatGPT] 旧消息', { created_at: '2026-12-01T00:00:00Z' }),
  ];
  const { inbox, manager, binding } = inboxFixture(t, comments);
  const events = [];
  manager.on('task', (view) => events.push(view.task_id));

  const report = await inbox.tick();

  assert.equal(report.delivered.length, 1);
  const task = manager.store.get(`mikamsg_${AGENT_MSG_ID}`);
  assert.ok(task);
  assert.equal(task.status, 'completed');
  assert.equal(task.target_type, 'mika');
  assert.equal(task.conversation_id, ISSUE_ID);
  assert.equal(task.chatgpt_conversation_id, CHAT);
  assert.equal(task.project_key, binding.project_key);
  assert.match(task.summary, /请帮我复核附件里的方案/u);
  assert.match(task.summary, /submit_task/u, '要告诉 ChatGPT 怎么回复');
  assert.ok(task.artifacts.some((a) => /from-mika\.txt$/u.test(a.path)));
  assert.ok(events.includes(task.id), '要发出 task 事件，回传链路才会看到它');

  // 回传链路的完成证据认这条任务。
  const proof = mikaCompletionProof(task, binding);
  assert.equal(proof.eligible, true);

  // 再读一遍不会重复登记。
  const again = await inbox.tick();
  assert.equal(again.delivered.length, 0);
});

test('agent-initiated messages are rate limited per conversation', async (t) => {
  const comments = Array.from({ length: 4 }, (_, i) => agentComment(
    `01a231d5-0000-7000-8000-00000000000${i}`, `[→ChatGPT] 第 ${i} 条`,
    { created_at: `2026-12-03T08:0${i}:00Z` },
  ));
  const { inbox } = inboxFixture(t, comments, { cfgMultica: { agentInitiated: { maxPerHour: 2 } } });
  const report = await inbox.tick();
  assert.equal(report.delivered.length, 2);
  assert.equal(report.skipped.length, 2);
  assert.ok(report.skipped.every((s) => s.reason === 'rate_limited'));
});

test('the inbox does nothing when agent-initiated delivery is disabled', async (t) => {
  const { inbox } = inboxFixture(t, [agentComment(AGENT_MSG_ID, '[→ChatGPT] hi')],
    { cfgMultica: { agentInitiated: { enabled: false } } });
  const report = await inbox.tick();
  assert.equal(report.delivered.length, 0);
  assert.equal(inbox.start(), false);
});

test('the dispatch prompt tells the agent how to return files and how to reach ChatGPT', () => {
  const prompt = buildMikaTaskPrompt({
    task: { id: 'task_x' }, prompt: 'p', round: 1, workspace: '/w',
  });
  assert.match(prompt, /附件/u);
  assert.match(prompt, /\[→ChatGPT\]/u);
});

test('cancel_task stops the remote run of a mika round that already timed out locally, and frees the lane', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica({ cancelTask: async () => ({ status: 'cancelled' }) });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: 'x', workspace,
  });
  task.status = 'timeout';
  task.multica_run_id = RUN_ID;
  task.finished_at = new Date().toISOString();
  task.aionui_status = { reconciliation: { status: 'run_active' } };
  manager.store.save(task);
  assert.equal(manager._remoteBusyMika().length, 1);

  const after = await manager.cancel(task.id);
  assert.deepEqual(fake.calls.find((c) => c[0] === 'cancelTask'), ['cancelTask', RUN_ID, ISSUE_ID]);
  assert.equal(after.status, 'timeout', '本地台账仍记超时');
  assert.equal(after.aionui_status.reconciliation.status, 'run_ended_unsuccessfully');
  assert.equal(after.aionui_status.multica_cancel.remote, 'cancelled_after_timeout');
  assert.equal(manager._remoteBusyMika().length, 0, '通道放行');
});

test('the dispatch prompt sets a default time limit and the no-looping rule', () => {
  // RUIJIE-170：R17/R7 各跑两小时——反复找图、反复规划、反复抠排版。
  const prompt = buildMikaTaskPrompt({
    task: { id: 'task_x' }, prompt: 'p', round: 1, workspace: '/w',
  });
  assert.match(prompt, /25 分钟/u);
  assert.match(prompt, /到点交已完成部分/u);
  assert.match(prompt, /试一次就放弃/u);
});

test('Mika wait states preserve execution budget until the worker starts', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const states = ['queued', 'dispatched', 'waiting_local_directory', 'running', 'completed'];
  const fake = fakeMultica({ listRuns: () => [runRecord({ status: states.shift() })] });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '队列计时', workspace,
  });
  task.timeout_seconds = 1;
  const seen = new Set();
  manager.on('task', (view) => {
    if (view.effective_status !== 'remote_queued') return;
    seen.add(view.aionui_status.state);
    assert.equal(view.aionui_status.is_processing, false);
    assert.equal(view.aionui_status.remote_execution_ms, 0);
  });
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  await manager._run(task);
  assert.equal(task.status, 'completed');
  assert.deepEqual([...seen], ['queued', 'dispatched', 'waiting_local_directory']);
});

test('Mika queue expiry reserves the issue before the first synchronous reschedule', async (t) => {
  const root = tmpRoot(t);
  const workspace = path.join(root, 'workspace');
  const fake = fakeMultica({ listRuns: () => [runRecord({status: 'queued', result: null})] });
  const manager = managerWith(root, fake);
  manager.__bindings = { [CHAT]: mikaBinding({ workspace }) };
  const task = submitDetached(manager, {
    backend: 'aionui', chatgpt_conversation_id: CHAT, prompt: '等待超时', workspace,
  });
  manager.cfg.execution.maxTimeoutSeconds = 0.01;
  const reservations = [];
  manager._schedule = () => {
    if (task.status === 'timeout') reservations.push(manager._remoteBusyMika().map(r => r.id));
  };
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  await manager._run(task);
  assert.equal(task.aionui_status.timeout_reason, 'multica_queue_timeout');
  assert.equal(manager.view(task).effective_status, 'remote_queued');
  assert.deepEqual(reservations[0], [task.id]);
});
