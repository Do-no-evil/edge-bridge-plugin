import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { TaskManager } from '../src/tasks.mjs';
import { inferChatFromPresence, inferChatFromUserTurns, resolveRoute } from '../src/routing.mjs';

// 端到端守住 P0：绑定哪个 Agent，任务就必须进哪个 Agent。
// 现场故障是 ChatGPT 对话绑了 Claude 会话，submit_task 没带 agent，于是静默
// 进了 Codex，且全程无报错。这两条用例直接跑真实的 TaskManager.submit()。

const CHAT = '6afd065a-4c34-83ee-babe-ee8338e27e75';
const CLAUDE_CONV = '160edef8';
const CODEX_CONV = '64ac1509';
const PROJECT = 'chatgpt-aion-bridge';

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.routing-dispatch-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root],
    execution: {
      backend: 'aionui',
      timeoutSeconds: 10,
      maxTimeoutSeconds: 60,
      maxConcurrentPerWorkspace: 1,
    },
    aionui: { pollIntervalMs: 500 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  const manager = new TaskManager(cfg, {});
  // 只验证派发目标，不真的执行。
  manager._schedule = () => {};
  return { manager, workspace };
}

function submitWithoutScheduling(manager, options) {
  const { task } = manager.submit(options);
  const queue = manager.queues.get(task.workspace);
  const index = queue.indexOf(task.id);
  if (index >= 0) queue.splice(index, 1);
  return task;
}

function bindingsForClaude() {
  return {
    [CHAT]: {
      chatgpt_conversation_id: CHAT,
      binding_id: 'bind_000000000000000000000000',
      binding_revision: 2,
      identity: {
        backend_type: 'claude',
        agent_id: '2d23ff1c',
        native_conversation_id: CLAUDE_CONV,
        target_type: 'claude',
        workspace: null, // 下面用真实 workspace 覆盖
      },
      project_key: PROJECT,
      aionui_conversation_id: CLAUDE_CONV,
      status: 'active',
    },
  };
}

test('a task from a bound Claude conversation is dispatched to Claude, not Codex', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  manager.routeResolver = (input) => resolveRoute({
    bindings,
    sidebarEntries: [{ id: CLAUDE_CONV, backend: 'claude', agent_id: '2d23ff1c', workspace }],
    ...input,
  });

  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    prompt: 'Continue the bound conversation',
    chatgpt_conversation_id: CHAT,
  });

  assert.equal(task.agent, 'claude');
  assert.equal(task.conversation_id, CLAUDE_CONV);
  assert.equal(task.project_key, PROJECT);
  assert.equal(task.workspace, workspace);
  // 派发依据要能回答「这次是谁绑的哪一版」。
  assert.equal(task.chatgpt_conversation_id, CHAT);
  assert.equal(task.route_binding_id, 'bind_000000000000000000000000');
  assert.equal(task.route_binding_revision, 2);
  assert.notEqual(task.conversation_id, CODEX_CONV);
  assert.notEqual(task.agent, 'codex');
});

test('an unresolvable binding stops dispatch instead of falling back to Codex', (t) => {
  const { manager, workspace } = makeFixture(t);
  // 绑定存在但没有可核验的 Agent 身份：过去这里会静默变成 codex。
  const bindings = {
    [CHAT]: {
      chatgpt_conversation_id: CHAT,
      project_key: PROJECT,
      aionui_conversation_id: CLAUDE_CONV,
      status: 'active',
    },
  };
  manager.routeResolver = (input) => resolveRoute({ bindings, sidebarEntries: [], ...input });

  assert.throws(
    () => manager.submit({
      backend: 'aionui',
      prompt: 'Should not be dispatched anywhere',
      chatgpt_conversation_id: CHAT,
      workspace,
    }),
    (error) => error.code === 'bad_request' && /binding_target_unknown/u.test(error.message),
  );
  assert.equal(manager.store.all().length, 0, '拒绝派发时不得留下任务记录');
});

test('no agent, no conversation and no applicable binding is an explicit error, never a default agent', (t) => {
  const { manager } = makeFixture(t);
  manager.routeResolver = (input) => resolveRoute({ bindings: {}, sidebarEntries: [], ...input });

  assert.throws(
    () => manager.submit({ backend: 'aionui', prompt: 'No identity at all' }),
    (error) => error.code === 'bad_request' && /不会默认使用 Codex/u.test(error.message),
  );
});

test('a removed binding blocks dispatch even though the conversation was bound before', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  bindings[CHAT].status = 'removed';
  manager.routeResolver = (input) => resolveRoute({
    bindings,
    sidebarEntries: [{ id: CLAUDE_CONV, backend: 'claude', agent_id: '2d23ff1c', workspace }],
    ...input,
  });

  assert.throws(
    () => manager.submit({
      backend: 'aionui',
      prompt: 'Removed binding must not dispatch',
      chatgpt_conversation_id: CHAT,
    }),
    (error) => error.code === 'bad_request' && /chatgpt_conversation_not_bound/u.test(error.message),
  );
});

// ---- 模型不填对话 ID 时，靠扩展心跳自动确定来源 -----------------------------
// 这是常规路径：ChatGPT 侧的工具调用不带会话标识，要求模型填 ID 不可靠。

function wirePresence(manager, bindings, presence, now) {
  manager.routeResolver = (input) => resolveRoute({
    bindings, sidebarEntries: [], detailEntries: [], ...input,
  });
  manager.chatContextResolver = () => inferChatFromPresence({ bindings, presence, now });
}

test('without any chat id, a single heartbeating bound conversation still routes to Claude', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  wirePresence(manager, bindings, {
    [CHAT]: { chatgpt_conversation_id: CHAT, tab_id: 7, updated_at: new Date().toISOString() },
  }, Date.now());

  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    prompt: 'Continue the bound conversation, no chat id passed',
  });

  assert.equal(task.agent, 'claude');
  assert.equal(task.conversation_id, CLAUDE_CONV);
  assert.equal(task.chatgpt_conversation_id, CHAT);
  // 审计要能分清身份是模型给的还是心跳推断的。
  assert.equal(task.chatgpt_conversation_source, 'presence_heartbeat');
  assert.notEqual(task.agent, 'codex');
});

test('an explicit chat id wins over the inferred one and is recorded as caller-provided', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  wirePresence(manager, bindings, {
    [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: new Date().toISOString() },
  }, Date.now());

  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    prompt: 'Explicit identity',
    chatgpt_conversation_id: CHAT,
  });
  assert.equal(task.chatgpt_conversation_source, 'caller');
  assert.equal(task.agent, 'claude');
});

test('two live bound conversations stop dispatch instead of picking one', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  const other = 'chatgpt_conversation_B1234567';
  bindings[other] = {
    ...bindings[CHAT],
    chatgpt_conversation_id: other,
    binding_id: 'bind_111111111111111111111111',
  };
  wirePresence(manager, bindings, {
    [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: new Date().toISOString() },
    [other]: { chatgpt_conversation_id: other, updated_at: new Date().toISOString() },
  }, Date.now());

  assert.throws(
    () => manager.submit({ backend: 'aionui', prompt: 'Ambiguous source' }),
    (error) => error.code === 'bad_request' && /多条可见的 ChatGPT 对话/u.test(error.message),
  );
  assert.equal(manager.store.all().length, 0);
});

test('a stale heartbeat is never treated as the source of the call', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  wirePresence(manager, bindings, {
    [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T02:00:00.000Z' },
  }, Date.parse('2026-11-20T03:40:00.000Z'));

  // 只剩一条 active 时既有规则是直接套用它，这条规则保留；但来源必须记为
  // 不是心跳推断，审计上不能把一条十小时前的心跳当成「本次调用来自那里」。
  const task = submitWithoutScheduling(manager, { backend: 'aionui', prompt: 'Stale presence' });
  assert.equal(task.agent, 'claude');
  assert.equal(task.chatgpt_conversation_source, 'single_active_binding');
  assert.notEqual(task.agent, 'codex');
});

test('a stale heartbeat with several active bindings refuses instead of guessing', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  const other = 'chatgpt_conversation_B1234567';
  bindings[other] = {
    ...bindings[CHAT],
    chatgpt_conversation_id: other,
    binding_id: 'bind_111111111111111111111111',
  };
  wirePresence(manager, bindings, {
    [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T02:00:00.000Z' },
    [other]: { chatgpt_conversation_id: other, updated_at: '2026-11-20T02:05:00.000Z' },
  }, Date.parse('2026-11-20T03:40:00.000Z'));

  assert.throws(
    () => manager.submit({ backend: 'aionui', prompt: 'Stale presence, two bindings' }),
    (error) => error.code === 'bad_request' && /binding_ambiguous|不会默认使用 Codex/u.test(error.message),
  );
  assert.equal(manager.store.all().length, 0);
});

test('a task from an unbound visible conversation is refused, never sent to the project\'s bound Claude', (t) => {
  // 需求原文：不能因为当前项目中存在一个活跃 Claude 绑定，就把其他对话的任务也
  // 送入 Claude；身份不明确时应拒绝。这里连 project_key 都不给，模拟模型不知道
  // 该填什么、只是照常调用工具的情形。
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  const stranger = 'chatgpt_conversation_STRANGER';
  wirePresence(manager, bindings, {
    [stranger]: { chatgpt_conversation_id: stranger, updated_at: new Date().toISOString(), visible: true },
    [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: new Date().toISOString(), visible: false },
  }, Date.now());

  assert.throws(
    () => manager.submit({ backend: 'aionui', prompt: 'Ask from an unbound conversation' }),
    (error) => error.code === 'bad_request' && /尚未绑定/u.test(error.message),
  );
  assert.equal(manager.store.all().length, 0, 'no task may be created for another conversation\'s binding');
});

test('the same refusal holds even when a project key conveniently matches a bound project', (t) => {
  // 更隐蔽的一种：模型知道项目名，于是带上 project_key。项目里恰好有一条活跃
  // Claude 绑定。这时也不能顺手派给它——用户正在另一条对话里干活。
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  const stranger = 'chatgpt_conversation_STRANGER';
  wirePresence(manager, bindings, {
    [stranger]: { chatgpt_conversation_id: stranger, updated_at: new Date().toISOString(), visible: true },
    [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: new Date().toISOString(), visible: false },
  }, Date.now());
  manager.store.getProjectSession = () => null;
  manager.store.listProjectSessions = () => [];

  assert.throws(
    () => manager.submit({ backend: 'aionui', prompt: 'Same project, wrong conversation', project_key: PROJECT }),
    (error) => error.code === 'bad_request' && /尚未绑定/u.test(error.message),
  );
  assert.equal(manager.store.all().length, 0);
});

// ---- 项目映射不得覆盖浏览器绑定 ---------------------------------------------
// 生产里两份权威各管一段：project-sessions.json 按 (项目, 目录, Agent) 复用会话，
// browser-return 的绑定按 ChatGPT 对话决定 Agent 与会话。后者是用户明确点的，
// 前者只是复用优化，不能改写它。

test('a project-session mapping that points elsewhere cannot reroute an explicit binding', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  manager.routeResolver = (input) => resolveRoute({ bindings, sidebarEntries: [], ...input });

  // 项目默认位指向另一条会话（解绑后留下的历史记录也长这样）。
  manager.store.bindExplicitProjectSession = () => ({ ok: true, created: true });
  const originalGet = manager.store.getProjectSession?.bind(manager.store);
  manager.store.getProjectSession = () => ({
    project_key: 'bridge-p0-routing', workspace, agent: 'claude',
    state: 'ready', conversation_id: 'ffffffff',
  });

  // 绑定指定了会话，任务就必须进那个会话；项目默认位的存在不是拒绝理由，
  // 也不能把它改写。过去这里直接抛错，等于同项目的第二个会话无法派发。
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    prompt: 'Project map must not win',
    chatgpt_conversation_id: CHAT,
    workspace,
  });
  assert.equal(task.conversation_id, CLAUDE_CONV);
  assert.equal(task.agent, 'claude');
  if (originalGet) manager.store.getProjectSession = originalGet;
});

test('with an explicit agent the project map still supplies the reusable conversation', (t) => {
  // 没有可用绑定时，项目映射这条「复用既有会话」的路径要照旧可用——只是它
  // 必须建立在调用方已经把 Agent 说清楚的前提上。
  const { manager, workspace } = makeFixture(t);
  manager.routeResolver = (input) => resolveRoute({ bindings: {}, sidebarEntries: [], ...input });
  manager.store.getProjectSession = () => null;
  manager.store.listProjectSessions = () => (
    [{ project_key: 'p', workspace, agent: 'codex', state: 'ready', conversation_id: 'abc12345' }]
  );

  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    prompt: 'Explicit agent path',
    agent: 'codex',
    project_key: 'p',
    workspace,
  });
  assert.equal(task.conversation_id, 'abc12345');
  assert.equal(task.agent, 'codex');
});

test('without an agent, a project mapping alone never picks one for the caller', (t) => {
  // 关键的一条：项目映射里有会话，也不能替调用方「顺带」决定 Agent。
  const { manager, workspace } = makeFixture(t);
  manager.routeResolver = (input) => resolveRoute({ bindings: {}, sidebarEntries: [], ...input });
  manager.store.listProjectSessions = () => (
    [{ project_key: 'p', workspace, agent: 'codex', state: 'ready', conversation_id: 'abc12345' }]
  );
  assert.throws(
    () => manager.submit({ backend: 'aionui', prompt: 'No agent anywhere', project_key: 'p', workspace }),
    (error) => error.code === 'bad_request' && /不会默认使用 Codex/u.test(error.message),
  );
  assert.equal(manager.store.all().length, 0);
});

// ---- get_task 必须自己说清「这次派给谁、凭什么」 --------------------------
// 现场问题：用户在浏览器里绑了 Claude，凭什么信这次真派给了 Claude？路由台账
// 记了来源，但只写在任务文件里，get_task 的 view() 把它丢掉了，等于要求调用方
// 相信一个它看不见的结论。下面两条用例守的是「结论和依据一起出现」。

test('the task view exposes where the route came from, not just where it went', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  wirePresence(manager, bindings, {
    [CHAT]: { chatgpt_conversation_id: CHAT, tab_id: 7, visible: true, updated_at: new Date().toISOString() },
  }, Date.now());

  const task = submitWithoutScheduling(manager, { backend: 'aionui', prompt: 'Auditable route' });
  const view = manager.view(manager.store.get(task.id));

  assert.equal(view.agent, 'claude');
  assert.equal(view.conversation_id, CLAUDE_CONV);
  // 依据必须透出：来源对话 + 来源 + 置信度 + 命中的绑定版本。
  assert.equal(view.chatgpt_conversation_id, CHAT, 'which conversation it came from must be visible');
  assert.equal(view.chatgpt_conversation_source, 'presence_heartbeat');
  assert.equal(view.chatgpt_conversation_confidence, 'single_visible');
  assert.ok(view.route_binding_id, 'the matched binding id must be visible');
  assert.equal(view.route_binding_revision, bindings[CHAT].binding_revision);

  // 磁盘上的任务与视图必须一致，不能一个说一个。
  const stored = manager.store.get(task.id);
  assert.equal(stored.chatgpt_conversation_source, view.chatgpt_conversation_source);
});

test('a task that never recorded an agent backend is not reported as Codex', (t) => {
  // 16 条早期任务没有 backend 字段。view() 过去用 `task.backend || 'codex_cli'`
  // 兜底，把它们一律报成 Codex 执行——正是「静默换成 Codex」在展示层的翻版。
  const { manager } = makeFixture(t);
  const view = manager.view({ id: 'task_legacy_000001', status: 'completed', prompt: 'legacy' });
  assert.equal(view.backend, null);
  assert.notEqual(view.backend, 'codex_cli');
  // 没有任何路由记录时也不许补造一个来源。
  assert.equal(view.chatgpt_conversation_id, null);
  assert.equal(view.chatgpt_conversation_source, null);
  assert.equal(view.route_binding_id, null);
});

// ---- parent_task_id 必须参与身份解析 --------------------------------------
// 现场故障（2026-11-23 实测）：只传 parent_task_id 续派时，身份退到最弱的
// presence 推断，任务被派进了另一条对话绑定的会话——父任务在 6afe5581 /
// e970a894 / demo-aionui-e2e，子任务却落到 6afd065a / 160edef8 /
// chatgpt-aion-bridge，Agent 恰好都是 claude，所以没有任何报错。
// 父任务记录里有 Bridge 亲自核验过的对话/会话/Agent/项目，比「哪个标签开着」强。

const OTHER_CHAT = '6afe5581-0910-83e8-b075-d1daee3a4953';
const OTHER_CONV = 'e970a894';
const OTHER_PROJECT = 'demo-aionui-e2e';

function twoBoundChats(workspace) {
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  bindings[OTHER_CHAT] = {
    chatgpt_conversation_id: OTHER_CHAT,
    binding_id: 'bind_111111111111111111111111',
    binding_revision: 5,
    identity: {
      backend_type: 'claude',
      agent_id: '2d23ff1c',
      native_conversation_id: OTHER_CONV,
      target_type: 'claude',
      workspace,
    },
    project_key: OTHER_PROJECT,
    aionui_conversation_id: OTHER_CONV,
    status: 'active',
  };
  return bindings;
}

test('a continuation that only passes parent_task_id inherits the parent conversation, not whichever tab is open', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = twoBoundChats(workspace);
  // 只有 CHAT 开着（另一条已绑定对话的标签已关）：presence 会推断出 CHAT。
  wirePresence(manager, bindings, {
    [CHAT]: { chatgpt_conversation_id: CHAT, tab_id: 7, visible: true, updated_at: new Date().toISOString() },
  }, Date.now());

  // 父任务跑在 OTHER_CHAT / OTHER_CONV 上。
  const parent = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'Round 1', chatgpt_conversation_id: OTHER_CHAT,
  });
  assert.equal(parent.conversation_id, OTHER_CONV);

  // 续派只声明父任务，不传 chat id —— 这正是 ChatGPT 的常规做法。
  const child = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'Round 2', parent_id: parent.id,
  });

  assert.equal(child.chatgpt_conversation_id, OTHER_CHAT, 'must inherit the parent conversation');
  assert.equal(child.conversation_id, OTHER_CONV, 'must stay in the same native session');
  assert.equal(child.project_key, OTHER_PROJECT);
  assert.equal(child.chatgpt_conversation_source, 'parent_task');
  assert.notEqual(child.conversation_id, CLAUDE_CONV, 'must not be pulled into the open tab\'s binding');
});

test('an explicit chat id still wins over the parent record, and a contradiction is refused', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = twoBoundChats(workspace);
  wirePresence(manager, bindings, {}, Date.now());

  const parent = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'Round 1', chatgpt_conversation_id: OTHER_CHAT,
  });

  // 调用方显式说要派到 CHAT，却宣称这是 OTHER_CHAT 上那一轮的续派：自相矛盾。
  assert.throws(
    () => manager.submit({
      backend: 'aionui', prompt: 'Round 2', chatgpt_conversation_id: CHAT, parent_id: parent.id,
    }),
    (error) => error.code === 'bad_request' && /parent_task_id 指向的任务跑在另一个/u.test(error.message),
  );
  assert.equal(manager.store.all().length, 1, '拒绝时不得留下半条任务记录');
});

test('a parent task with no recorded conversation falls back to presence instead of inventing one', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  wirePresence(manager, bindings, {
    [CHAT]: { chatgpt_conversation_id: CHAT, tab_id: 7, visible: true, updated_at: new Date().toISOString() },
  }, Date.now());

  const parent = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'Legacy round', chatgpt_conversation_id: CHAT,
  });
  // 模拟升级前的老任务：没有 chatgpt_conversation_id 字段。
  const stored = manager.store.get(parent.id);
  delete stored.chatgpt_conversation_id;
  manager.store.save(stored);

  const child = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'Next round', parent_id: parent.id,
  });
  assert.equal(child.chatgpt_conversation_id, CHAT);
  assert.equal(child.chatgpt_conversation_source, 'presence_heartbeat', 'must not claim parent_task evidence it lacks');
});

// ---- 点名原生会话的派发：来源要如实记，且不能退回心跳推断 ----------------
// 现场（2026-11-23）：调用方传 conversation_id=e970a894 + project_key=demo-aionui-e2e，
// 没有 chat id，被另一条绑定判成 binding_conversation_conflict。修好匹配后，
// 这条路径的身份来源必须是「调用方明确给的会话」，不能冒充心跳推断。

test('a caller-named conversation is recorded as caller evidence, not as a heartbeat guess', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  // 另有一条开着且已绑定的对话：过去会在这里被心跳抢走。
  const other = '6afe5581-0910-83e8-b075-d1daee3a4953';
  bindings[other] = {
    ...bindings[CHAT],
    chatgpt_conversation_id: other,
    binding_id: 'bind_111111111111111111111111',
    aionui_conversation_id: 'e970a894',
    identity: { ...bindings[CHAT].identity, native_conversation_id: 'e970a894', workspace },
    project_key: 'demo-aionui-e2e',
  };
  wirePresence(manager, bindings, {
    [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: new Date().toISOString(), visible: true },
  }, Date.now());

  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    prompt: 'Dispatch to the conversation the caller named',
    conversation_id: 'e970a894',
    project_key: 'demo-aionui-e2e',
    agent: 'claude',
  });
  assert.equal(task.conversation_id, 'e970a894');
  assert.equal(task.chatgpt_conversation_id, other);
  assert.equal(task.chatgpt_conversation_source, 'caller_conversation');
  assert.equal(task.chatgpt_conversation_confidence, 'explicit_conversation');
});

// ---- 用户输入窗口优先于心跳 ------------------------------------------------

function wireUserTurns(manager, bindings, { userTurns, presence }, now) {
  manager.routeResolver = (input) => resolveRoute({
    bindings, sidebarEntries: [], detailEntries: [], ...input,
  });
  manager.userTurnResolver = () => inferChatFromUserTurns({ bindings, userTurns, now });
  if (presence) manager.chatContextResolver = () => inferChatFromPresence({ bindings, presence, now });
}

function twoBoundConversations(workspace) {
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  const other = 'chatgpt_conversation_B1234567';
  bindings[other] = {
    ...bindings[CHAT],
    chatgpt_conversation_id: other,
    binding_id: 'bind_111111111111111111111111',
  };
  return { bindings, other };
}

test('a user turn in A wins over a visible tab in B and is recorded as such', (t) => {
  // 真实形态：用户在 A 里下达目标，执行期间切到 B 看东西。若按可见性派发，
  // 任务会进 B 的绑定——那是跨对话串线。
  const { manager, workspace } = makeFixture(t);
  const { bindings, other } = twoBoundConversations(workspace);
  wireUserTurns(manager, bindings, {
    userTurns: { [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: new Date().toISOString() } },
    presence: { [other]: { chatgpt_conversation_id: other, updated_at: new Date().toISOString(), visible: true } },
  }, Date.now());

  const task = submitWithoutScheduling(manager, { backend: 'aionui', prompt: 'First round, no ids' });
  assert.equal(task.chatgpt_conversation_id, CHAT);
  assert.equal(task.chatgpt_conversation_source, 'user_turn_window');
  assert.equal(task.chatgpt_conversation_confidence, 'user_message_observed');
  assert.equal(task.agent, 'claude');
  assert.equal(task.conversation_id, CLAUDE_CONV);
});

test('two conversations with recent user turns refuse instead of picking one', (t) => {
  const { manager, workspace } = makeFixture(t);
  const { bindings, other } = twoBoundConversations(workspace);
  wireUserTurns(manager, bindings, {
    userTurns: {
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: new Date().toISOString() },
      [other]: { chatgpt_conversation_id: other, updated_at: new Date().toISOString() },
    },
  }, Date.now());

  assert.throws(
    () => manager.submit({ backend: 'aionui', prompt: 'Ambiguous user turns' }),
    (error) => error.code === 'bad_request' && /多条已绑定的 ChatGPT 对话被用户输入过/u.test(error.message),
  );
  assert.equal(manager.store.all().length, 0);
});

test('a consumed user turn falls back to presence rather than replaying the old window', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  wireUserTurns(manager, bindings, {
    userTurns: {
      [CHAT]: {
        chatgpt_conversation_id: CHAT,
        updated_at: new Date().toISOString(),
        consumed_by_task_id: 'task_A123456789',
      },
    },
    presence: { [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: new Date().toISOString(), visible: true } },
  }, Date.now());

  const task = submitWithoutScheduling(manager, { backend: 'aionui', prompt: 'After the window was used' });
  assert.equal(task.chatgpt_conversation_source, 'presence_heartbeat');
  assert.equal(task.agent, 'claude');
});

test('a caller-pinned conversation bypasses the user-turn window entirely', (t) => {
  // 调用方点名会话号时不再看窗口：它给的是更强的身份，窗口不该覆盖它。
  const { manager, workspace } = makeFixture(t);
  const { bindings, other } = twoBoundConversations(workspace);
  bindings[other].aionui_conversation_id = 'e970a894';
  bindings[other].identity = { ...bindings[other].identity, native_conversation_id: 'e970a894' };
  wireUserTurns(manager, bindings, {
    userTurns: { [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: new Date().toISOString() } },
  }, Date.now());

  const task = submitWithoutScheduling(manager, {
    backend: 'aionui', prompt: 'Pinned by caller', conversation_id: 'e970a894', agent: 'claude',
  });
  assert.equal(task.chatgpt_conversation_id, other);
  assert.equal(task.chatgpt_conversation_source, 'caller_conversation');
});

test('an unbound conversation with a user turn still refuses and creates nothing', (t) => {
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  const stranger = 'chatgpt_conversation_STRANGER';
  wireUserTurns(manager, bindings, {
    userTurns: { [stranger]: { chatgpt_conversation_id: stranger, updated_at: new Date().toISOString() } },
  }, Date.now());

  assert.throws(
    () => manager.submit({ backend: 'aionui', prompt: 'Unbound user turn' }),
    (error) => error.code === 'bad_request'
      && /尚未绑定 AionUi 会话/u.test(error.message)
      && /不会改派给其他绑定/u.test(error.message),
  );
  assert.equal(manager.store.all().length, 0);
});

test('a bound and an unbound conversation both recently typed in stay ambiguous', (t) => {
  // 一边已绑定、一边未绑定，两边都被用户输入过：无法证明这次调用由哪条引出。
  // 不能因为「未绑定的没有可派发目标」就把它滤掉，那等于把未绑定那边的任务
  // 静默送进已绑定的那条。
  const { manager, workspace } = makeFixture(t);
  const bindings = bindingsForClaude();
  bindings[CHAT].identity.workspace = workspace;
  const stranger = 'chatgpt_conversation_STRANGER';
  wireUserTurns(manager, bindings, {
    userTurns: {
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: new Date().toISOString() },
      [stranger]: { chatgpt_conversation_id: stranger, updated_at: new Date().toISOString() },
    },
  }, Date.now());

  assert.throws(
    () => manager.submit({ backend: 'aionui', prompt: 'Bound and unbound both typed' }),
    (error) => error.code === 'bad_request' && /无法确定这次调用来自哪一条/u.test(error.message),
  );
  assert.equal(manager.store.all().length, 0);
});
