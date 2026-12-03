// communication-compact-r2 三个机制的确定性测试：
// ① 能力检测（presence client_version → 精简/旧格式门控）
// ② 项目规范版本化（project-notes.json 一次建立、按版本继承）
// ③ 续派增量（同会话不重复父 prompt；无会话安全回退）
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BrowserReturnBroker, BROWSER_RETURN_ORIGIN, createBrowserReturnPairingCode } from '../src/browser-return.mjs';
import { AgentLoop, createMockReviewer } from '../src/agent-loop.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { renderReturnMessage, renderCompactReturnMessage } from '../extensions/chatgpt-aion-return/return-template.mjs';
import { isReturnMessage } from '../extensions/chatgpt-aion-return/shared/protocol.js';

const CHAT = 'chatgpt_conversation_r2mech0001';
const CONV = 'aionui_conv_r2mech01';
const PROJECT = 'r2_mech_project';

// ---------- ① 能力检测 ----------

function presenceBroker(t) {
  const task = {
    id: 'task_r2mech000001', backend: 'aionui', status: 'completed',
    project_key: PROJECT, conversation_id: CONV,
    accepted_native_conversation_id: CONV,
    accepted_native_turn_id: 'turn_r2mech0001', accepted_native_msg_id: 'msg_r2mech0001',
    prompt: 'g', summary: 's', artifacts: [],
    aionui_user_action_required: false,
    aionui_status: { state: 'idle', turn_id: 'turn_r2mech0001', msg_id: 'msg_r2mech0001', turn_confirmed: true, assistant_status: 'finish', awaiting_approval: false },
  };
  class FakeManager extends EventEmitter {
    constructor() {
      super();
      const tasks = new Map([[task.id, task]]);
      this._tasks = tasks;
      this.store = {
        get: (id) => tasks.get(id) || null,
        all: () => [...tasks.values()],
        tasks,
        bindExplicitProjectSession: () => ({ ok: true, created: true }),
      };
    }
    put(next, emit = true) {
      this._tasks.set(next.id, next);
      if (emit) this.emit('task', { task_id: next.id, status: next.status });
    }
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-mech-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const manager = new FakeManager();
  const broker = new BrowserReturnBroker({
    cfg: { dataDir, allowedWorkspaceRoots: [fs.realpathSync(os.tmpdir())] },
    manager,
    sidebarDirectory: async () => ({ available: false, projects: [], conversations: [] }),
    identityDirectory: async () => ({ available: false, conversations: [] }),
  });
  t.after(() => broker.close());
  broker.state.bindings[CHAT] = {
    chatgpt_conversation_id: CHAT, project_key: PROJECT, aionui_conversation_id: CONV,
    binding_id: 'bind_r2mech_0001', binding_revision: 1, status: 'active',
    anchor_task_id: task.id,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  broker._persist();
  return { broker, manager, task };
}

function queuedMessage(broker, taskId) {
  return Object.values(broker.state.events)
    .filter((event) => event.task_id === taskId)
    .map((event) => event.message)[0] || null;
}

test('capability: no presence client_version → conservative old eight-item format', (t) => {
  const { broker, manager } = presenceBroker(t);
  manager.put({ ...manager.store.get('task_r2mech000001') });
  const msg = queuedMessage(broker, 'task_r2mech000001');
  // 旧扩展（心跳不带版本）收到旧八项格式：不会出现新服务旧扩展卡投递。
  assert.match(msg, /^8 下一步：/mu);
  assert.equal(msg.split('\n').length, 9);
  assert.equal(isReturnMessage(msg, PROJECT, 'task_r2mech000001'), true);
});

test('capability: presence with client_version → compact format without fixed final line', (t) => {
  const { broker, manager } = presenceBroker(t);
  broker.state.presence[CHAT] = {
    chatgpt_conversation_id: CHAT, visible: true, client_version: '1.2.3',
    first_seen_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  manager.put({ ...manager.store.get('task_r2mech000001') });
  const msg = queuedMessage(broker, 'task_r2mech000001');
  assert.match(msg, /^目的：/mu);
  assert.equal(msg.split('\n').some((l) => l.startsWith('8 下一步：')), false);
  assert.equal(isReturnMessage(msg, PROJECT, 'task_r2mech000001'), true);
});

test('capability: presence heartbeat stores client_version and version change bypasses dedupe', async (t) => {
  const { broker } = presenceBroker(t);
  // 走真实 HTTP 路径（与扩展一致）：POST /v1/presence。
  const { createBrowserReturnServer } = await import('../src/browser-return.mjs');
  const server = createBrowserReturnServer({
    cfg: { dataDir: broker.cfg.dataDir, allowedWorkspaceRoots: [fs.realpathSync(os.tmpdir())] },
    manager: broker.manager,
    sidebarDirectory: async () => ({ available: false, projects: [], conversations: [] }),
    identityDirectory: async () => ({ available: false, conversations: [] }),
    port: 0,
  });
  await new Promise((resolve, reject) => {
    server.server.once('error', reject);
    server.server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.broker.close();
    if (server.server.listening) server.server.close(resolve); else resolve();
  }));
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  // presence 需要 paired device token：先走真实配对。
  const { code } = createBrowserReturnPairingCode({ dataDir: broker.cfg.dataDir });
  const pairResponse = await fetch(`${baseUrl}/v1/pair`, {
    method: 'POST',
    headers: { origin: BROWSER_RETURN_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(pairResponse.status, 200);
  const deviceToken = (await pairResponse.json()).device_token;
  const heartbeat = async (body) => {
    const response = await fetch(`${baseUrl}/v1/presence`, {
      method: 'POST',
      headers: {
        origin: BROWSER_RETURN_ORIGIN, 'content-type': 'application/json',
        authorization: `Bearer ${deviceToken}`,
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await heartbeat({ chatgpt_conversation_id: CHAT, visible: true, client_version: '1.0.0' });
  assert.equal(first.unchanged, undefined, '首次心跳必须落盘');
  assert.equal(server.broker.state.presence[CHAT].client_version, '1.0.0');
  const dup = await heartbeat({ chatgpt_conversation_id: CHAT, visible: true, client_version: '1.0.0' });
  assert.equal(dup.unchanged, true, '同版本重复心跳去重');
  const upgraded = await heartbeat({ chatgpt_conversation_id: CHAT, visible: true, client_version: '2.0.0' });
  assert.equal(upgraded.unchanged, undefined, '版本变化必须落盘（不被一分钟去重吞掉）');
  assert.equal(server.broker.state.presence[CHAT].client_version, '2.0.0');
  const downgraded = await heartbeat({ chatgpt_conversation_id: CHAT, visible: true });
  assert.equal(downgraded.unchanged, undefined, '版本字段消失也必须落盘');
  assert.equal(server.broker.state.presence[CHAT].client_version, undefined);
});

// ---------- ② 项目规范版本化 ----------

function notesManager(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-notes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(workspace);
  const cfg = {
    dataDir: path.join(root, 'data'), defaultWorkspace: workspace,
    allowedWorkspaceRoots: [workspace],
    execution: { backend: 'aionui', timeoutSeconds: 60, maxTimeoutSeconds: 60 },
    artifacts: { ignoreDirs: ['.bridge'], maxFiles: 20, maxBytesPerFile: 100_000 },
  };
  return { manager: new TaskManager(cfg), cfg, workspace };
}

test('project notes: explicit notes establish version 1; re-set increments version', (t) => {
  const { manager, workspace } = notesManager(t);
  const a = manager.submit({ prompt: 'first', project_key: PROJECT, workspace, notes: '规范全文 A' }).task;
  assert.equal(a.project_notes_version, 1);
  assert.equal(a.project_notes_established_here, true);
  const stored = manager.store.getProjectNotes(PROJECT, workspace);
  assert.equal(stored.version, 1);
  assert.equal(stored.notes, '规范全文 A');
  const b = manager.submit({ prompt: 'second', project_key: PROJECT, workspace, notes: '规范全文 B' }).task;
  assert.equal(b.project_notes_version, 2, '再次写入 = 新版本');
  assert.equal(manager.store.getProjectNotes(PROJECT, workspace).version, 2);
});

test('project notes: continuation without notes inherits parent version, not full text', (t) => {
  const { manager, workspace } = notesManager(t);
  const parent = manager.submit({ prompt: 'root', project_key: PROJECT, workspace, notes: '规范全文' }).task;
  const child = manager.submit({ prompt: '增量目标', project_key: PROJECT, workspace, parent_id: parent.id }).task;
  assert.equal(child.project_notes_version, parent.project_notes_version);
  assert.equal(child.project_notes, undefined, '子任务不复制规范全文');
  assert.equal(child.project_notes_established_here, undefined);
  // 续派继承的是「父任务当时用的版本号」：父登记在 v1，其续派就引用 v1，
  // 即使规范后来升到 v2（v2 属于新提交的任务，不追溯改写父任务的续派链）。
  manager.submit({ prompt: 'update', project_key: PROJECT, workspace, notes: '规范 v2' });
  const fresh = manager.submit({ prompt: 'new chain', project_key: PROJECT, workspace }).task;
  assert.equal(fresh.project_notes_version, 2, '新提交的任务用最新版本');
  const child2 = manager.submit({ prompt: '增量目标2', project_key: PROJECT, workspace, parent_id: parent.id }).task;
  assert.equal(child2.project_notes_version, 1, '父的续派仍引用父当时的版本');
});

test('project notes: pre-versioning parent with full-text notes gets registered as version 1 on continuation', (t) => {
  const { manager, workspace } = notesManager(t);
  const parent = manager.submit({ prompt: 'root', project_key: PROJECT, workspace }).task;
  assert.equal(parent.project_notes_version, undefined);
  // 模拟旧机制任务：直接带全文 project_notes、无版本号。
  parent.project_notes = '旧机制全文规范';
  manager.store.save(parent);
  const child = manager.submit({ prompt: '增量', project_key: PROJECT, workspace, parent_id: parent.id }).task;
  assert.equal(child.project_notes_version, 1);
  const stored = manager.store.getProjectNotes(PROJECT, workspace);
  assert.equal(stored.notes, '旧机制全文规范');
  assert.equal(stored.established_by_task_id, parent.id);
  // 登记后子任务本身不复制全文。
  assert.equal(child.project_notes, undefined);
});

test('project notes: task without notes and without parent carries no notes reference', (t) => {
  const { manager, workspace } = notesManager(t);
  const task = manager.submit({ prompt: 'plain', project_key: PROJECT, workspace }).task;
  assert.equal(task.project_notes_version, undefined);
  assert.equal(manager.store.getProjectNotes(PROJECT, workspace), null);
});

test('project notes: registration failure never blocks dispatch', (t) => {
  const { manager, workspace } = notesManager(t);
  manager.store.setProjectNotes = () => { throw new Error('disk full'); };
  const task = manager.submit({ prompt: 'still dispatches', project_key: PROJECT, workspace, notes: '规范' }).task;
  assert.equal(task.status, 'queued', '登记失败不阻塞派发');
  assert.equal(task.project_notes_version, undefined);
});

// ---------- ③ 续派增量 ----------

function loopFixture(t, { conversationId } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-loop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  const cfg = {
    dataDir: path.join(root, 'data'), defaultWorkspace: workspace,
    allowedWorkspaceRoots: [workspace],
    agentLoop: {
      mode: 'mock', realReviewEnabled: false, autoContinueEnabled: true,
      maxRounds: 3, maxConcurrent: 1, maxReviews: 10, workspaceAllowlist: [workspace],
    },
  };
  const parentPrompt = '完整父任务说明：实现某功能并遵守全部约束（这段不应在续派 prompt 里重复）。';
  const task = {
    id: 'task_r2loop000001', parent_id: null, backend: 'aionui', agent: 'codex',
    status: 'completed', prompt: parentPrompt, summary: 'Mock output is complete.',
    workspace, project_key: 'r2-loop-fixture',
    ...(conversationId ? {
      conversation_id: conversationId,
      accepted_native_conversation_id: conversationId,
    } : {}),
    accepted_native_turn_id: 'turn_r2loop0001', accepted_native_msg_id: 'msg_r2loop0001',
    aionui_status: { turn_confirmed: true, awaiting_approval: false, state: 'idle' },
    artifacts: [], finished_at: new Date().toISOString(), timeout_seconds: 60, round: 1,
  };
  const manager = new MockLoopManager([task]);
  const dispatcher = mockDispatcher();
  const loop = new AgentLoop({ cfg, manager, reviewer: createMockReviewer(['revise']), dispatcher });
  t.after(() => loop.close());
  return { cfg, workspace, manager, loop, task, parentPrompt, dispatcher };
}

class MockLoopManager extends EventEmitter {
  constructor(tasks) {
    super();
    this.items = new Map(tasks.map((task) => [task.id, task]));
    this.store = { get: (id) => this.items.get(id) || null };
  }
  view(task) { return { ...task, task_id: task.id }; }
  put(task, notify = true) {
    this.items.set(task.id, task);
    if (notify) this.emit('task', this.view(task));
    return task;
  }
}

function mockDispatcher() {
  const calls = [];
  return {
    calls,
    async dispatch(input) {
      const taskId = `mock_child_${calls.length + 1}`;
      calls.push({ ...input, task_id: taskId });
      return { task_id: taskId, duplicate: false, mock: true };
    },
  };
}

async function waitUntil(predicate, timeoutMs = 2500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition timed out');
}

test('continuation: same conversation → incremental prompt, parent prompt not repeated', async (t) => {
  const f = loopFixture(t, { conversationId: 'conversation_r2mech_1234' });
  f.loop.registerTask(f.task.id);
  await waitUntil(() => f.loop.get(f.task.id).events[0]?.status === 'continued');
  assert.equal(f.dispatcher.calls.length, 1);
  const prompt = f.dispatcher.calls[0].prompt;
  assert.match(prompt, /^\[第 1 轮续派，父任务 task_r2loop000001；上下文见本会话历史\]/u);
  assert.match(prompt, /\[Agent Loop review: revise, round 1\]/u);
  assert.equal(prompt.includes(f.parentPrompt), false, '父 prompt 不整体重复');
  // 审查意见与 next_prompt（增量）保留。
  assert.match(prompt, /Reviewer feedback:/u);
});

test('continuation: no conversation_id → safe fallback keeps parent prompt in full', async (t) => {
  const f = loopFixture(t, { conversationId: null });
  // 无会话的任务过不了证据校验（source_verified 需要 conversation_id），正常
  // 流程到不了派发；这条回退分支是防御代码，直接对 _dispatch 做单元级验证。
  const registration = f.loop.state.registrations[f.task.id] || {
    task_id: f.task.id, root_task_id: f.task.id, state: 'active',
  };
  f.loop.state.registrations[f.task.id] = registration;
  const record = {
    event: { event_id: 'evt_fallback_0001', task_id: f.task.id, timestamp: new Date().toISOString() },
    status: 'revising', review_status: 'done',
    decision: { decision: 'revise', reason: 'mock reviewer: revise', next_prompt: '' },
  };
  await f.loop._dispatch(record, f.task, registration);
  assert.equal(f.dispatcher.calls.length, 1);
  const prompt = f.dispatcher.calls[0].prompt;
  assert.ok(prompt.includes(f.parentPrompt), '无可靠上下文时回退保留父 prompt 全文');
  assert.match(prompt, /\[Agent Loop review: revise, round 1\]/u);
  assert.equal(prompt.includes('上下文见本会话历史'), false, '回退分支不声称会话内有上下文');
});

test('continuation: review decision reason and next_prompt land in the incremental prompt', async (t) => {
  const f = loopFixture(t, { conversationId: 'conversation_r2mech_5678' });
  // 自定义审查者给出 reason + next_prompt，验证增量都进 prompt。
  // （本地模型审查契约要求 evidence 至少一条非空字符串。）
  f.loop.reviewer = { async review() { return { decision: 'revise', reason: '缺少空数组用例', next_prompt: '补一个 values=[] 的用例', evidence: ['回传缺少空数组用例的验证结果'] }; } };
  f.loop.registerTask(f.task.id);
  await waitUntil(() => f.loop.get(f.task.id).events[0]?.status === 'continued');
  assert.equal(f.dispatcher.calls.length, 1);
  const prompt = f.dispatcher.calls[0].prompt;
  assert.match(prompt, /Reviewer feedback: 缺少空数组用例/u);
  assert.match(prompt, /补一个 values=\[\] 的用例/u);
  assert.equal(prompt.includes(f.parentPrompt), false, '父 prompt 不整体重复');
});
