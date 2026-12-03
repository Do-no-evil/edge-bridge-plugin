// communication-compact-r3 三个实证缺口的确定性测试：
// ① 真实渲染：目的行默认一句（约 60 字）、成果行一句（约 100 字）、
//    带任务名前缀的空话首句被跳过、台账真实任务渲染实测
// ② 存储隔离：project-notes 独立锁/存储、A/B 隔离、历史版本可读、
//    同绑定实际获取规范（get_project_notes）、未确认上下文安全回退
// ③ 派发字节：续派下传短 goal；能力门控新鲜度（过期 presence 回退旧格式）
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { renderCompactReturnMessage, isReturnMessage } from '../extensions/chatgpt-aion-return/return-template.mjs';
import { TaskStore as Store } from '../src/store.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { BrowserReturnBroker } from '../src/browser-return.mjs';
import { BridgeWorkerDispatcherAdapter } from '../src/agent-loop-dispatcher-adapter.mjs';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';

const PROJECT = 'r3_compact_project';
const TASK = 'task_r3compact0001';

// ---------- ① 真实渲染 ----------

test('render: goal line defaults to one sentence (~60 chars), not the whole prompt', () => {
  const longPrompt = '检查已启动的子代理本轮 raw 文件及对应 transcript，优先用已有完整原稿，核验实际 Read 路径及调用与 prompt 一致性；直接回收，不重新启动子代理、不等待、不重试任何失败分支。' + '补充约束。'.repeat(200);
  const msg = renderCompactReturnMessage(PROJECT, TASK, null, { prompt: longPrompt, summary: '完成了。' });
  const goalLine = msg.split('\n').find((l) => l.startsWith('目的：'));
  assert.ok(goalLine.length <= 80, `目的行 ${goalLine.length}，应约 60 字（上限 80 含标签）`);
  assert.ok(goalLine.includes('……（其余见 get_task）'), '超长有明确指向');
  assert.equal(isReturnMessage(msg, PROJECT, TASK), true);
});

test('render: explicit short goal is used verbatim, no truncation marker', () => {
  const msg = renderCompactReturnMessage(PROJECT, TASK, null, {
    goal: '回收 curated-visual-skill-v1 候选包。', prompt: '很长的 prompt。'.repeat(100), summary: '完成了。',
  });
  const goalLine = msg.split('\n').find((l) => l.startsWith('目的：'));
  assert.equal(goalLine, '目的：回收 curated-visual-skill-v1 候选包。');
  assert.equal(goalLine.includes('……'), false);
});

test('render: result line is one sentence (~100 chars), first substantive sentence wins', () => {
  const summary = [
    'communication-compact-r2 完成。三项收口全部落码并通过全量回归。',
    '详细过程：先改了渲染器，再改了 store，然后跑回归，输出见附件，还有若干上下文补充内容。',
  ].join('\n\n');
  const msg = renderCompactReturnMessage(PROJECT, TASK, null, {
    goal: 'g。', summary, artifacts: [{ path: 'a.md' }, { path: 'b.md' }],
  });
  const resultLine = msg.split('\n').find((l) => l.startsWith('成果'));
  assert.ok(resultLine.length <= 130, `成果行 ${resultLine.length}，应约 100 字`);
  assert.match(resultLine, /三项收口全部落码并通过全量回归/u, '取的是第一句实质结论');
  assert.equal(resultLine.includes('详细过程'), false, '不复制整段 summary');
});

test('render: task-name-prefixed empty-talk first sentence is skipped (ledger case)', () => {
  // R2 实测漏洞：首句「api-error-recovery-r2 完成。」带任务名前缀，整段匹配滤不掉。
  const summary = 'api-error-recovery-r2 完成。三个缺陷收口，全部落盘 late-completion-recovery-20261127/。\n\n## 结论\n\n324/324 定向回归通过。';
  const msg = renderCompactReturnMessage(PROJECT, TASK, null, { goal: 'g。', summary });
  const resultLine = msg.split('\n').find((l) => l.startsWith('成果'));
  assert.match(resultLine, /三个缺陷收口/u, '跳过带前缀的裸完成句，取下一句实质结论');
  assert.equal(resultLine.includes('r2 完成。'), false);
});

test('render: all-empty-talk summary still degrades honestly', () => {
  const msg = renderCompactReturnMessage(PROJECT, TASK, null, {
    goal: 'g。', summary: '完成。本回合结束。done.',
  });
  assert.match(msg, /成果：Agent 自报完成，但没有实质结果陈述/u);
});

test('render: real ledger tasks — 8 sent R2 returns re-rendered within limits', (t) => {
  // 台账真实任务重渲染：目的行 ≤80、成果行 ≤140（含标签与「Agent 自报」前缀）。
  //
  // 这条用例读的是运行期台账 data/browser-return/state.json，它被 .gitignore
  // 排除，只存在于跑过任务的机器上。干净 checkout（云端 agent、CI）里没有这个
  // 文件，以前会直接 ENOENT 失败，看起来像渲染坏了。没有台账就没有可对照的
  // 真实样本：跳过并说明原因，而不是把「没有数据」报成「断言失败」。
  const statePath = new URL('../data/browser-return/state.json', import.meta.url);
  if (!fs.existsSync(statePath)) {
    t.skip('无运行期台账 data/browser-return/state.json（干净 checkout），跳过真实样本重渲染');
    return;
  }
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const sent = Object.values(state.events)
    .filter((e) => e.status === 'sent' && typeof e.message === 'string' && e.message.startsWith('【Bridge 自动回传】'))
    .slice(-8);
  assert.ok(sent.length >= 5, `台账 sent 回传不足：${sent.length}`);
  for (const event of sent) {
    const taskPath = new URL(`../data/tasks/${event.task_id}.json`, import.meta.url);
    if (!fs.existsSync(taskPath)) continue;
    const task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
    const msg = renderCompactReturnMessage(event.project_key, event.task_id, event.business_result || null, {
      goal: (typeof task.goal === 'string' && task.goal.trim()) || (typeof task.prompt === 'string' ? task.prompt : null),
      summary: typeof task.summary === 'string' ? task.summary : '',
      artifacts: Array.isArray(task.artifacts) ? task.artifacts : [],
      review: false,
    });
    const goalLine = msg.split('\n').find((l) => l.startsWith('目的：'));
    const resultLine = msg.split('\n').find((l) => l.startsWith('成果'));
    assert.ok(goalLine.length <= 80, `${event.task_id} 目的行 ${goalLine.length}`);
    assert.ok(resultLine.length <= 140, `${event.task_id} 成果行 ${resultLine.length}`);
    assert.equal(isReturnMessage(msg, event.project_key, event.task_id), true);
  }
});

// ---------- ② 存储隔离 ----------

function notesStore(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-notes-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return new Store({ dataDir });
}

test('storage: notes file contains only version+notes, never sessions data', (t) => {
  const store = notesStore(t);
  store.setProjectNotes({ projectKey: 'p1', workspace: '/tmp/ws1', notes: '规范 A', taskId: 'task_x0000001' });
  const raw = JSON.parse(fs.readFileSync(path.join(store.projectNotesFile), 'utf8'));
  assert.deepEqual(Object.keys(raw).sort(), ['notes', 'version']);
  for (const entry of Object.values(raw.notes)) {
    assert.equal(typeof entry.notes, 'string');
    assert.equal(entry.sessions, undefined, 'sessions 数据不得串入规范文件');
  }
  assert.equal(fs.existsSync(store.projectSessionsFile), false, '规范操作不得触碰 sessions 文件');
});

test('storage: A/B projects isolated — B write never clobbers A', (t) => {
  const store = notesStore(t);
  store.setProjectNotes({ projectKey: 'proj_a', workspace: '/tmp/ws_a', notes: 'A 规范', taskId: 'task_a0000001' });
  store.setProjectNotes({ projectKey: 'proj_b', workspace: '/tmp/ws_b', notes: 'B 规范', taskId: 'task_b0000001' });
  const a = store.getProjectNotes('proj_a', '/tmp/ws_a');
  assert.equal(a.notes, 'A 规范', 'B 写入后 A 完整');
  assert.equal(a.version, 1);
  store.setProjectNotes({ projectKey: 'proj_a', workspace: '/tmp/ws_a', notes: 'A v2', taskId: 'task_a0000002' });
  const a2 = store.getProjectNotes('proj_a', '/tmp/ws_a');
  const b = store.getProjectNotes('proj_b', '/tmp/ws_b');
  assert.equal(a2.version, 2);
  assert.equal(b.notes, 'B 规范', 'A 升版不覆盖 B');
  assert.equal(b.version, 1);
});

test('storage: historical versions readable (last 10 kept)', (t) => {
  const store = notesStore(t);
  for (let v = 1; v <= 12; v += 1) {
    store.setProjectNotes({ projectKey: 'hist', workspace: '/tmp/ws_h', notes: `规范 v${v}`, taskId: 'task_h0000001' });
  }
  const current = store.getProjectNotes('hist', '/tmp/ws_h');
  assert.equal(current.version, 12);
  // 最近 10 版（v2–v11）可读；v1 超出窗口如实返回 null。
  assert.equal(store.getProjectNotesVersion('hist', '/tmp/ws_h', 11).notes, '规范 v11');
  assert.equal(store.getProjectNotesVersion('hist', '/tmp/ws_h', 5).notes, '规范 v5');
  assert.equal(store.getProjectNotesVersion('hist', '/tmp/ws_h', 1), null, '超出保留窗口如实说没有');
  assert.equal(store.getProjectNotesVersion('hist', '/tmp/ws_h', 12).notes, '规范 v12', '当前版本可直接读');
  assert.equal(store.getProjectNotesVersion('nope', '/tmp/ws_h', 1), null, '无规范项目返回 null');
});

test('storage: same-binding retrieval via TaskManager + safe fallback without context', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-mgr-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(workspace);
  const manager = new TaskManager({
    dataDir: path.join(root, 'data'), defaultWorkspace: workspace,
    allowedWorkspaceRoots: [workspace],
    execution: { backend: 'aionui', timeoutSeconds: 60, maxTimeoutSeconds: 60 },
    artifacts: { ignoreDirs: ['.bridge'], maxFiles: 20, maxBytesPerFile: 100_000 },
  });
  const task = manager.submit({
    prompt: 'p', project_key: 'same_bind', workspace, notes: '同绑定规范全文',
  }).task;
  assert.equal(task.project_notes_version, 1);
  // 同绑定（同项目+同工作区）实际获取规范。
  assert.equal(manager.store.getProjectNotes('same_bind', workspace).notes, '同绑定规范全文');
  // 未确认上下文（错误的 workspace）→ null，安全回退，不跨项目猜。
  assert.equal(manager.store.getProjectNotes('same_bind', '/somewhere/else'), null);
  // get_task 视图暴露版本引用与 goal（可访问性的读侧）。
  const view = manager.view(task);
  assert.equal(view.project_notes_version, 1);
  assert.equal(view.goal, null);
});

// ---------- ④ get_project_notes（MCP 读侧） ----------

test('mcp get_project_notes: registered, reads by task binding, history, and safe fallbacks', async (t) => {
  assert.ok(MCP_TOOLS.find((item) => item.name === 'get_project_notes'), '工具已注册');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(workspace);
  const manager = new TaskManager({
    dataDir: path.join(root, 'data'), defaultWorkspace: workspace,
    allowedWorkspaceRoots: [workspace],
    execution: { backend: 'aionui', timeoutSeconds: 60, maxTimeoutSeconds: 60 },
    artifacts: { ignoreDirs: ['.bridge'], maxFiles: 20, maxBytesPerFile: 100_000 },
  });
  const ctx = { manager, cfg: {} };
  const first = manager.submit({ prompt: 'p1', project_key: 'mcp_notes_p', workspace, notes: '规范 v1 全文' }).task;
  manager.submit({ prompt: 'p2', project_key: 'mcp_notes_p', workspace, notes: '规范 v2 全文' });
  // 按任务绑定读：返回该任务绑定时的版本（v1），不是当前最新版。
  const byTask = await callTool('get_project_notes', { task_id: first.id }, ctx);
  assert.equal(byTask.structuredContent.found, true);
  assert.equal(byTask.structuredContent.version, 1, '按任务绑定返回它引用的版本');
  assert.equal(byTask.structuredContent.notes, '规范 v1 全文');
  assert.equal(byTask.structuredContent.bound_version, 1);
  // 显式读历史版本。
  const history = await callTool('get_project_notes', { project_key: 'mcp_notes_p', workspace, version: 1 }, ctx);
  assert.equal(history.structuredContent.version, 1);
  assert.equal(history.structuredContent.notes, '规范 v1 全文');
  // 超出保留窗口 → found=false，如实说明。
  const missing = await callTool('get_project_notes', { project_key: 'mcp_notes_p', workspace, version: 99 }, ctx);
  assert.equal(missing.structuredContent.found, false);
  assert.equal(missing.structuredContent.reason, 'version_out_of_retention');
  // 未确认上下文（无 task_id、无 key/workspace）→ 安全回退 null，不猜。
  const noContext = await callTool('get_project_notes', {}, ctx);
  assert.equal(noContext.structuredContent.found, false);
  assert.equal(noContext.structuredContent.notes, null);
  // 不存在的任务 → found=false。
  const noTask = await callTool('get_project_notes', { task_id: 'task_nope000001' }, ctx);
  assert.equal(noTask.structuredContent.found, false);
  assert.equal(noTask.structuredContent.reason, 'task_not_found');
});

// ---------- ③ 派发字节 / 能力门控 ----------

test('dispatch: continuation submits carry the parent short goal', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-disp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(workspace);
  const submitted = [];
  const adapter = new BridgeWorkerDispatcherAdapter({
    cfg: {
      allowedWorkspaceRoots: [workspace],
      agentLoop: {
        autoContinueEnabled: true, chatgptReviewAutoContinue: true,
        maxRounds: 3, allowedProjectKeys: ['r3_disp'],
        workspaceAllowlist: [workspace],
      },
    },
    manager: {
      submit(options) {
        submitted.push(options);
        return {
          task: { id: 'task_child00001', conversation_id: 'conv_parent_01', workspace, project_key: 'r3_disp', chatgpt_conversation_id: 'chat_r3disp0001', status: 'queued' },
          duplicate: false,
        };
      },
    },
  });
  const parentTask = {
    id: 'task_r3parent001', task_id: 'task_r3parent001', backend: 'aionui',
    status: 'completed',
    conversation_id: 'conv_parent_01', chatgpt_conversation_id: 'chat_r3disp0001',
    project_key: 'r3_disp', workspace, goal: '验证三层技能调度实际生效。',
    agent: 'codex', summary: 'parent summary',
    accepted_native_turn_id: 'turn_r3d000001', accepted_native_msg_id: 'msg_r3d000001',
    aionui_status: { turn_confirmed: true, awaiting_approval: false },
  };
  await adapter.dispatch({
    task: parentTask,
    event: {
      event_id: 'evt_r3disp00001', task_id: 'task_r3parent001', outcome: 'completed',
      conversation_id: 'conv_parent_01', turn_id: 'turn_r3d000001', message_id: 'msg_r3d000001',
      workspace, project_key: 'r3_disp', evidence: { source_verified: true },
    },
    decision: { decision: 'revise', reason: 'r', next_prompt: '补一个用例', review_source: 'local' },
    prompt: '[第 1 轮续派，父任务 task_r3parent001；上下文见本会话历史]\n[Agent Loop review: revise, round 1]\nReviewer feedback: r\n补一个用例',
    round: 1,
    idempotency_key: `agent-loop:${createHash('sha256').update('task_r3parent001|1|evt_r3disp00001').digest('hex').slice(0, 48)}`,
  });
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].goal, '验证三层技能调度实际生效。', '父任务短 goal 随续派下传');
  assert.equal(submitted[0].prompt.includes('验证三层技能调度实际生效'), false, 'prompt 是增量，不重复 goal 全文');
});

test('capability: stale presence (closed tab) falls back to old eight-item format', (t) => {  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-cap-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const harness = new BrokerHarness(dataDir);
  const broker = harness.broker;
  // 心跳 10 分钟前（标签早关了）：版本字段还在，但已不新鲜。
  broker.state.presence.chat_stale0001 = {
    chatgpt_conversation_id: 'chat_stale0001', visible: true, client_version: '1.2.3',
    updated_at: new Date(Date.now() - 10 * 60_000).toISOString(),
  };
  assert.equal(broker._extensionSupportsCompact('chat_stale0001'), false, '过期 presence 保守回退');
  // 新鲜心跳 → 精简。
  broker.state.presence.chat_stale0001.updated_at = new Date(Date.now() - 10_000).toISOString();
  assert.equal(broker._extensionSupportsCompact('chat_stale0001'), true);
  // 缺版本字段 → 回退（既有 R2 行为不回归）。
  broker.state.presence.chat_stale0001.client_version = undefined;
  assert.equal(broker._extensionSupportsCompact('chat_stale0001'), false);
  broker.close();
});

// 最小 broker 壳：_extensionSupportsCompact 只读 state.presence 与 now()。
class BrokerHarness {
  constructor(dataDir) {
    this.broker = new BrowserReturnBroker({
      cfg: { dataDir, allowedWorkspaceRoots: [fs.realpathSync(os.tmpdir())] },
      manager: { on() {}, off() {}, store: { get: () => null, all: () => [], bindExplicitProjectSession: () => ({ ok: true }) } },
      sidebarDirectory: async () => ({ available: false, projects: [], conversations: [] }),
      identityDirectory: async () => ({ available: false, conversations: [] }),
    });
  }
}
