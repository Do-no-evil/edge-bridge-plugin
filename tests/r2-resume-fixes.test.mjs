import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isReturnMessage } from '../extensions/chatgpt-aion-return/return-template.mjs';
import { createHash } from 'node:crypto';
import { TaskManager } from '../src/tasks.mjs';
import { BrowserReturnBroker } from '../src/browser-return.mjs';
import { callTool } from '../src/mcp.mjs';

const CHAT = 'chatgpt_r2resume_1234';
const CONV = 'native_conv_r2resume_1234';
const TURN = 'turn_r2resume_1234';
const MSG = 'msg_r2resume_1234';
const PROJECT = 'r2_resume_project';

function makeManagerFixture({ timeoutSeconds = 60 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-resume-'));
  fs.mkdirSync(path.join(root, 'workspace'), { recursive: true });
  t_after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: path.join(root, 'workspace'),
    allowedWorkspaceRoots: [root],
    execution: { backend: 'aionui', timeoutSeconds, maxTimeoutSeconds: 7200, maxConcurrentPerWorkspace: 1 },
    aionui: { pollIntervalMs: 500 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  const manager = new TaskManager(cfg, {
    inspectNativeConversation: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, workspace: path.join(root, 'workspace'), agent: 'codex' }),
    submitNativeMessage: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, turn_id: TURN, msg_id: MSG }),
    readNativeTurnProgress: async () => ({ ok: false, code: 'PROGRESS_UNAVAILABLE' }),
  });
  manager._schedule = () => {};
  return { root, cfg, manager };
  function t_after(fn) { process.on('exit', () => { try { fn(); } catch {} }); }
}

function timedOutTaskFixture(manager, root, { artifacts = [] } = {}) {
  const { task } = manager.submit({
    backend: 'aionui',
    conversation_id: CONV,
    workspace: path.join(root, 'workspace'),
    prompt: 'produce late deliverables',
    project_key: PROJECT,
  });
  task.status = 'timeout';
  task.timed_out = true;
  task.accepted_native_conversation_id = CONV;
  task.accepted_native_turn_id = TURN;
  task.accepted_native_msg_id = MSG;
  task.started_at = new Date(Date.now() - 120_000).toISOString();
  task.finished_at = new Date(Date.now() - 60_000).toISOString();
  task.artifact_baseline = { status: 'complete', files: [] };
  task.artifact_baseline_status = 'complete';
  task.artifacts = [];
  task.aionui_status = {
    state: 'running',
    turn_id: TURN,
    msg_id: MSG,
    timeout_reason: 'execution_timeout',
    timeout_at: task.finished_at,
    late_completion: {
      status: 'ready',
      generation: [TURN, MSG, task.finished_at].join('\0'),
      turn_id: TURN,
      msg_id: MSG,
      message_anchor_verified: true,
      anchored_at: new Date(Date.now() - 30_000).toISOString(),
      summary: '迟到的最终答复',
      awaiting_approval: false,
      artifacts: [],
      preserved_timeout: { status: 'timeout', error: null, timeout_reason: 'execution_timeout', timeout_at: task.finished_at, finished_at: task.finished_at },
    },
  };
  manager.store.save(task);
  return task;
}

function mcpCtx(manager) {
  return { manager, cfg: manager.cfg };
}

// ---------------------------------------------------------------------------
// 1. 真实 MCP 迟到文件读取：callTool get_artifact / get_artifact_binary 拿原始字节
// ---------------------------------------------------------------------------
test('late artifact bytes are readable through real callTool get_artifact and get_artifact_binary', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-mcp-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root],
    execution: { backend: 'aionui', timeoutSeconds: 60 },
    aionui: { pollIntervalMs: 500 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  const manager = new TaskManager(cfg, {
    inspectNativeConversation: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, workspace, agent: 'codex' }),
    submitNativeMessage: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, turn_id: TURN, msg_id: MSG }),
    readNativeTurnProgress: async () => ({ ok: false, code: 'PROGRESS_UNAVAILABLE' }),
  });
  manager._schedule = () => {};
  const { task } = manager.submit({
    backend: 'aionui', conversation_id: CONV, workspace,
    prompt: 'draw it', project_key: PROJECT,
  });
  task.status = 'timeout';
  task.timed_out = true;
  task.accepted_native_conversation_id = CONV;
  task.accepted_native_turn_id = TURN;
  task.accepted_native_msg_id = MSG;
  task.started_at = new Date(Date.now() - 120_000).toISOString();
  task.finished_at = new Date(Date.now() - 60_000).toISOString();
  task.artifact_baseline = { status: 'complete', files: [] };
  task.artifact_baseline_status = 'complete';
  task.artifacts = [];
  // 真实磁盘字节：写文件、取真实 mtime、算真实哈希，再写进 late_completion。
  const artifactRel = 'late-report.md';
  const artifactAbs = path.join(workspace, artifactRel);
  const bytes = Buffer.from('# 迟到交付\n真实字节：ë tú 中文 0123\n'.repeat(40), 'utf8');
  fs.writeFileSync(artifactAbs, bytes);
  const mtime = fs.statSync(artifactAbs).mtime.toISOString();
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  task.aionui_status = {
    state: 'running',
    turn_id: TURN,
    msg_id: MSG,
    timeout_reason: 'execution_timeout',
    timeout_at: task.finished_at,
    late_completion: {
      status: 'ready',
      generation: [TURN, MSG, task.finished_at].join('\0'),
      turn_id: TURN,
      msg_id: MSG,
      message_anchor_verified: true,
      awaiting_approval: false,
      anchored_at: new Date(Date.now() - 30_000).toISOString(),
      summary: '迟到的最终答复',
      artifacts: [{
        task_id: task.id, path: artifactRel, size: bytes.length,
        mtime, sha256, format: 'md', source: 'new_since_task_start', declared: false,
      }],
    },
  };
  manager.store.save(task);

  const ctx = { manager, cfg };

  // get_artifact：真实 callTool，不是 nested 清单也不是 mock 读取。
  const text = await callTool('get_artifact', { task_id: task.id, path: artifactRel }, { manager, cfg });
  assert.equal(text.structuredContent.ok, true);
  assert.equal(text.structuredContent.sha256, sha256);
  assert.equal(Buffer.byteLength(text.structuredContent.content, 'utf8'), bytes.length);

  // get_artifact_binary：分块拼回原始字节，逐块核对 chunk 哈希，整份核对声明哈希。
  const chunks = [];
  let offset = 0;
  for (;;) {
    const result = await callTool('get_artifact_binary', {
      task_id: task.id, path: artifactRel, offset_bytes: offset, max_bytes: 49_152,
    }, { manager, cfg });
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.chunk_sha256,
      createHash('sha256').update(Buffer.from(result.structuredContent.data_base64, 'base64')).digest('hex'));
    chunks.push(Buffer.from(result.structuredContent.data_base64, 'base64'));
    if (result.structuredContent.eof) break;
    offset = result.structuredContent.next_offset_bytes;
  }
  const reassembled = Buffer.concat(chunks);
  assert.ok(reassembled.equals(bytes), '分块拼回的原始字节与磁盘一致');
  assert.equal(createHash('sha256').update(reassembled).digest('hex'), sha256);

  // 收集之后被篡改的文件不能读：size/mtime 对不上就拒绝。callTool 把工具错误
  // 作为 isError 结果返回，而不是 reject。
  fs.writeFileSync(artifactAbs, Buffer.from('tampered after collection', 'utf8'));
  const tamperedText = await callTool('get_artifact', { task_id: task.id, path: artifactRel }, { manager, cfg });
  assert.equal(tamperedText.isError, true);
  assert.match(tamperedText.structuredContent.error, /late artifact changed after collection/u);
  const tamperedBin = await callTool('get_artifact_binary', { task_id: task.id, path: artifactRel }, { manager, cfg });
  assert.equal(tamperedBin.isError, true);
  assert.match(tamperedBin.structuredContent.error, /late artifact changed after collection/u);

  // 内容换成同尺寸但哈希不同的字节：整份哈希核对拒绝，不交出去。
  const sameSize = Buffer.alloc(bytes.length, 0x41);
  fs.writeFileSync(artifactAbs, sameSize);
  fs.utimesSync(artifactAbs, new Date(Date.parse(mtime)), new Date(Date.parse(mtime)));
  // mtime 对上了（±1500ms 内），但字节内容不同：整份 sha256 核对仍然拒绝。
  const hashMismatch = await callTool('get_artifact_binary', { task_id: task.id, path: artifactRel }, { manager, cfg });
  assert.equal(hashMismatch.isError, true);
  assert.match(hashMismatch.structuredContent.error, /artifact content does not match its recorded hash/u);
});

// ---------------------------------------------------------------------------
// 2. 连续失联计时：单次抖动不终止；成功且锚点可信才清除；重启接着算
// ---------------------------------------------------------------------------
test('a transient progress failure does not finalize a long-running soft-timeout task', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-transient-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  let failReads = true;
  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root],
    execution: { backend: 'aionui', timeoutSeconds: 60 },
    aionui: { pollIntervalMs: 500 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  const manager = new TaskManager(cfg, {
    inspectNativeConversation: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, workspace, agent: 'codex' }),
    submitNativeMessage: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, turn_id: TURN, msg_id: MSG }),
    readNativeTurnProgress: async () => (failReads
      ? { ok: false, code: 'PROGRESS_UNAVAILABLE' }
      : {
        ok: true, conversation_id: CONV, turn_id: TURN, msg_id: MSG,
        runtime_state: 'running', turn_confirmed: false,
      }),
  });
  manager._schedule = () => {};
  const { task } = manager.submit({
    backend: 'aionui', conversation_id: CONV, workspace,
    prompt: 'long job', project_key: PROJECT,
  });
  task.status = 'running';
  task.accepted_native_conversation_id = CONV;
  task.accepted_native_turn_id = TURN;
  task.accepted_native_msg_id = MSG;
  task.started_at = new Date(Date.now() - 120_000).toISOString();
  task.timeout_seconds = 0.05; // 业务超时早已过：软超时路径接管
  task.aionui_status = {
    state: 'running', turn_id: TURN, msg_id: MSG,
    soft_timeout: { since: new Date(Date.now() - 3_600_000).toISOString(), polls: 10, status: 'extended' },
  };
  manager.store.save(task);

  // 连续失联一次：进入 unreachable 计时，不终止。
  failReads = true;
  const poll = manager._pollPairedNativeTurn(task, CONV, TURN);
  // 给一次 poll 迭代的时间。
  await new Promise((resolve) => setTimeout(resolve, 50));
  let stored = manager.store.get(task.id);
  const firstFailure = stored.aionui_status.consecutive_progress_failures;
  assert.equal(firstFailure, 1, '第一次失联记一次失败');
  assert.equal(typeof stored.aionui_status.unreachable_since, 'string');
  assert.equal(stored.status, 'running', '单次失联不把任务收口');

  // 终止 poll，模拟恢复。
  manager.closeLateCompletionWatch?.();
  // poll 循环内部还在 sleep；直接同步终止：TERMINAL 状态退出是唯一出口，
  // 这里用“把任务标记为 completed”绕开循环等待不可行，改为直接丢弃 promise。
  // 什么都不做：poll 会在下一轮成功读取后继续，测试进程结束时 await 被丢弃。
  failReads = false;
  // 等到第二次成功读取清除 unreachable_since。
  let cleared = false;
  for (let i = 0; i < 40 && !cleared; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    stored = manager.store.get(task.id);
    cleared = stored.aionui_status.unreachable_since === null
      && stored.aionui_status.consecutive_progress_failures === 0;
  }
  assert.equal(cleared, true, '成功且锚点可信的读取清除连续失联计时');
  assert.equal(stored.status, 'running', '恢复后任务继续，不因一次抖动被收口');

  // 重启恢复：持久化的 unreachable_since 接着算，不重置。
  const restarted = manager.store.get(task.id);
  restarted.aionui_status.consecutive_progress_failures = 3;
  restarted.aionui_status.unreachable_since = new Date(Date.now() - 3_600_000).toISOString();
  manager.store.save(restarted);
  const manager2 = new TaskManager(cfg, {
    inspectNativeConversation: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, workspace, agent: 'codex' }),
    submitNativeMessage: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, turn_id: TURN, msg_id: MSG }),
    readNativeTurnProgress: async () => ({ ok: false, code: 'PROGRESS_UNAVAILABLE' }),
  });
  manager2._schedule = () => {};
  const task2 = manager2.store.get(task.id);
  task2.timeout_seconds = 0.05;
  manager2.store.save(task2);
  const poll2 = manager2._pollPairedNativeTurn(task2, CONV, TURN);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const stored2 = manager2.store.get(task.id);
  assert.equal(stored2.status, 'timeout', '连续失联时长跨重启接着算，超过上限后如实收口');
  assert.match(stored2.error || '', /超时|收口/u);
  poll2.catch(() => {});
  poll.catch(() => {});
  try { manager2.closeLateCompletionWatch?.(); } catch {}
  try { manager.closeLateCompletionWatch?.(); } catch {}
});

// ---------------------------------------------------------------------------
// 3. 公平扫描：轮转不饿死排在后面的任务
// ---------------------------------------------------------------------------
test('late sweep rotates instead of always picking the first N tasks', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-rotation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const readTargets = [];
  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root],
    execution: { backend: 'aionui', timeoutSeconds: 60 },
    aionui: { pollIntervalMs: 500 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  const manager = new TaskManager(cfg, {
    inspectNativeConversation: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, workspace, agent: 'codex' }),
    submitNativeMessage: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, turn_id: TURN, msg_id: MSG }),
    readNativeTurnProgress: async ({ turnId }) => {
      readTargets.push(turnId);
      return { ok: false, code: 'PROGRESS_UNAVAILABLE' };
    },
  });
  manager._schedule = () => {};
  manager._lateWatchClosed = false;

  // 8 条过期 timeout 任务，轮询都失败（每次 read 都失败，reconcile 仍算处理完一次读取）。
  const ids = [];
  for (let i = 0; i < 8; i += 1) {
    const { task } = manager.submit({
      backend: 'aionui', conversation_id: `${CONV}_${i}`, workspace: path.join(root, 'workspace'),
      prompt: `stale ${i}`, project_key: PROJECT,
    });
    task.status = 'timeout';
    task.accepted_native_conversation_id = task.conversation_id;
    task.accepted_native_turn_id = `${TURN}_${i}`;
    task.accepted_native_msg_id = `${MSG}_${i}`;
    // created_at 同毫秒时排序不稳定，显式给递增的 created_at 保证确定性轮转
    //（ids[0] 最早，轮转从它开始）。
    task.created_at = new Date(Date.now() - 900_000 + i * 1000).toISOString();
    task.started_at = new Date(Date.now() - 600_000 - i * 1000).toISOString();
    task.finished_at = new Date(Date.now() - 300_000 - i * 1000).toISOString();
    manager.store.save(task);
    ids.push(task.id);
  }

  // 失败隔离：让第一条任务的 reconcile 抛错，进退避。
  const origReconcile = manager.reconcileTimedOutAionUiTask.bind(manager);
  manager.reconcileTimedOutAionUiTask = async (id) => {
    if (id === ids[0]) throw new Error('transient read failure');
    return origReconcile(id);
  };

  // 第一轮：预算 3。ids[0] 抛错进退避（占 1 个名额），ids[1]、ids[2] 成功。
  const first = await manager.sweepLateCompletions({ maxAgeMs: 24 * 60 * 60 * 1000, maxPerSweep: 3 });
  assert.equal(first, 2);
  assert.equal(manager._lateSweepCursor, ids[2], '第一轮处理到创建顺序第 3 条');
  assert.equal(manager._lateSweepFailures.get(ids[0])?.count, 1, '抛错的任务记了退避');

  // 第二轮：ids[0] 在退避中跳过，预算 3 给 ids[3..5]，不重复第一轮。
  const before = readTargets.slice();
  const second = await manager.sweepLateCompletions({ maxAgeMs: 24 * 60 * 60 * 1000, maxPerSweep: 3 });
  assert.equal(second, 3);
  assert.equal(manager._lateSweepCursor, ids[5], '第二轮从游标之后继续，失败的不占名额');
  const newTargets = readTargets.slice(before.length);
  assert.equal(newTargets.includes(`${TURN}_0`), false, '失败退避中的任务这一轮不重试');
  assert.equal(newTargets.includes(`${TURN}_1`), false, '第一轮处理过的任务第二轮不重复');
  assert.deepEqual(newTargets, [`${TURN}_3`, `${TURN}_4`, `${TURN}_5`], '轮转严格按创建顺序推进');

  // 失败隔离：退避记录只针对抛错的任务。
  const failures = manager._lateSweepFailures;
  assert.ok(failures instanceof Map);
  assert.equal(failures.size, 1, '只有抛错的任务记录退避');
  for (const [, entry] of failures) {
    assert.ok(entry.nextAt > Date.now() - 1000, '退避时间在未来');
    assert.ok(entry.count >= 1);
  }
  // 失败的任务不占预算：这一轮预算 3，仍能处理 3 条新任务。
  const third = await manager.sweepLateCompletions({ maxAgeMs: 24 * 60 * 60 * 1000, maxPerSweep: 3 });
  assert.equal(third, 3, '失败退避不占本轮预算，别的任务照常轮转');
});

// ---------------------------------------------------------------------------
// 4. 旧空成果事件的安全补充：只补一条、独立代际，fail closed 路径全保持
// ---------------------------------------------------------------------------
function supplementBroker(t, task, { priorEventId = 'br_evt_old_empty_0001' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-supplement-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  class FakeManager extends EventEmitter {
    constructor() {
      super();
      const tasks = new Map([[task.id, task]]);
      this.store = {
        get: (id) => tasks.get(id) || null,
        all: () => [...tasks.values()],
        tasks,
      };
    }
    put(next, emit = true) {
      this.store.tasks.set(next.id, next);
      if (emit) this.emit('task', { task_id: next.id, status: next.status });
    }
  }
  const cfg = { dataDir, allowedWorkspaceRoots: [fs.realpathSync(os.tmpdir())] };
  const manager = new FakeManager();
  manager.store.bindExplicitProjectSession = () => ({ ok: true, created: true });
  const broker = new BrowserReturnBroker({
    cfg,
    manager,
    sidebarDirectory: async () => ({ available: false, projects: [], conversations: [] }),
    identityDirectory: async () => ({ available: false, conversations: [] }),
  });
  t.after(() => broker.close());
  broker.state.bindings[CHAT] = {
    chatgpt_conversation_id: CHAT,
    project_key: PROJECT,
    aionui_conversation_id: CONV,
    binding_id: 'bind_r2_supplement_0001',
    binding_revision: 1,
    status: 'active',
    anchor_task_id: task.id,
    created_at: new Date(Date.now() - 120_000).toISOString(),
    updated_at: new Date(Date.now() - 120_000).toISOString(),
  };
  // 真实台账里出现过的旧事件形态：status=sent、正文写着「没有登记交付物」。
  broker.state.events[priorEventId] = {
    event_id: priorEventId,
    chatgpt_conversation_id: CHAT,
    project_key: PROJECT,
    task_id: task.id,
    status: 'sent',
    message: [
      '【Bridge 自动回传】项目：' + PROJECT + '，任务：' + task.id + '。',
      '1 目标：draw it',
      '2 执行者：Codex CLI · 原生会话 ' + CONV,
      '3 结果：回合已结束；业务目标尚未由 Bridge 独立核实',
      '4 交付物：没有登记交付物；是否真的产出了文件要看 get_task 的 artifacts 与 summary',
      '5 失败信息：未观察到工具或业务失败（不等于逐项核实过）',
      '6 未完成项：Bridge 没有结构化证据，需要读取 get_task 的 summary 判断',
      '7 上一轮：无（本对话此前没有可追溯的上一轮）',
      '8 下一步：调用 get_task 读取 summary 与 artifacts 后再向用户报告；基于本轮续派时，将本任务 ID 作为 parent_task_id。',
    ].join('\n'),
    created_at: new Date(Date.now() - 90_000).toISOString(),
    updated_at: new Date(Date.now() - 60_000).toISOString(),
    attempts: 1,
  };
  broker.state.seen[priorEventId] = Date.now() - 60_000;
  // communication-compact-r2：presence 带 client_version = 新版扩展，投精简格式。
  broker.state.presence[CHAT] = {
    chatgpt_conversation_id: CHAT, visible: true, client_version: '0.0.0-test',
    first_seen_at: new Date(Date.now() - 60_000).toISOString(),
    updated_at: new Date().toISOString(),
  };
  broker._persist();
  return { broker, manager };
}

function supplementedTask({ artifacts }) {
  return {
    id: 'task_r2supp00001', backend: 'aionui', status: 'timeout', prompt: 'draw it',
    project_key: PROJECT,
    conversation_id: CONV,
    accepted_native_conversation_id: CONV,
    accepted_native_turn_id: TURN,
    accepted_native_msg_id: MSG,
    chatgpt_conversation_id: CHAT,
    agent: 'codex',
    aionui_user_action_required: false,
    created_at: new Date(Date.now() - 300_000).toISOString(),
    updated_at: new Date(Date.now() - 30_000).toISOString(),
    finished_at: new Date(Date.now() - 200_000).toISOString(),
    aionui_status: {
      state: 'running', turn_id: TURN, msg_id: MSG, awaiting_approval: false,
      late_completion: {
        status: 'ready',
        generation: `${TURN}\0${MSG}\0late`,
        turn_id: TURN, msg_id: MSG, message_anchor_verified: true,
        anchored_at: new Date(Date.now() - 30_000).toISOString(),
        summary: '迟到的最终答复',
        awaiting_approval: false,
        artifacts,
      },
    },
  };
}

test('a ready late completion supplements one previously-sent empty-artifact return', (t) => {
  const task = supplementedTask({
    artifacts: [{ path: 'drawing.svg', size: 21, sha256: 'a'.repeat(64), format: 'svg' }],
  });
  const { broker } = supplementBroker(t, task);
  manager_put(broker, task);
  const events = Object.values(broker.state.events).filter((event) => event.task_id === task.id);
  const supplements = events.filter((event) => event.reason === 'late_supplement_with_artifacts');
  assert.equal(supplements.length, 1, '补充回传恰好一条');
  assert.equal(supplements[0].status, 'queued');
  assert.equal(supplements[0].supplements_event_id, 'br_evt_old_empty_0001', '补充指向被补的旧事件');
  // 精简正文：补充回传说明「几份文件已可读」，清单进 get_task。
  assert.match(supplements[0].message, /交付物补充回传：1 个文件已收集/u, '补充正文说明补充事实');
  assert.equal(isReturnMessage(supplements[0].message, PROJECT, task.id), true);
  assert.doesNotMatch(supplements[0].message, /没有登记交付物/u);
  // 旧事件原样保留：不改状态、不改正文。
  assert.equal(broker.state.events['br_evt_old_empty_0001'].status, 'sent');
  // 重复观察不叠加。
  manager_put(broker, task);
  manager_put(broker, task);
  assert.equal(Object.values(broker.state.events)
    .filter((event) => event.reason === 'late_supplement_with_artifacts').length, 1, '同一代际只补一次');
});

function manager_put(broker, task) {
  broker.manager.put(structuredClone(task));
}

test('supplement fails closed when the prior event is uncertain or already supplemented', (t) => {
  // 旧事件 uncertain：不能证明已送达，保持 fail closed，不补。
  const task = supplementedTask({
    artifacts: [{ path: 'drawing.svg', size: 21, sha256: 'a'.repeat(64), format: 'svg' }],
  });
  const { broker } = supplementBroker(t, task);
  broker.state.events['br_evt_old_empty_0001'].status = 'uncertain';
  manager_put(broker, task);
  assert.equal(Object.values(broker.state.events)
    .filter((event) => event.reason === 'late_supplement_with_artifacts').length, 0,
  'uncertain 的旧发送不自动补发');

  // 证据没有可读文件（scan_incomplete / 空 artifacts）：不补。
  const noArtifacts = supplementedTask({ artifacts: [] });
  noArtifacts.id = 'task_r2supp00002';
  noArtifacts.aionui_status.late_completion.status = 'scan_incomplete';
  const second = supplementBroker(t, noArtifacts);
  manager_put(second.broker, noArtifacts);
  assert.equal(Object.values(second.broker.state.events)
    .filter((event) => event.reason === 'late_supplement_with_artifacts').length, 0,
  '证据没有可读文件时不补充');

  // 已经补过：第三次观察不产生第二条。
  const thirdTask = supplementedTask({
    artifacts: [{ path: 'drawing.svg', size: 21, sha256: 'a'.repeat(64), format: 'svg' }],
  });
  thirdTask.id = 'task_r2supp00003';
  const third = supplementBroker(t, thirdTask, { priorEventId: 'br_evt_old_empty_0003' });
  manager_put(third.broker, thirdTask);
  assert.equal(Object.values(third.broker.state.events)
    .filter((event) => event.reason === 'late_supplement_with_artifacts').length, 1);
  // 清掉 seen 守卫也拦不住：events[supplementId] 存在就拒绝。
  const supplement = Object.values(third.broker.state.events)
    .find((event) => event.reason === 'late_supplement_with_artifacts');
  delete third.broker.state.seen[supplement.event_id];
  manager_put(third.broker, thirdTask);
  assert.equal(Object.values(third.broker.state.events)
    .filter((event) => event.reason === 'late_supplement_with_artifacts').length, 1,
  '已存在的补充事件不会被重建');
});

test('a confirmedLate proof without persisted evidence still queues safely and startup replay does not duplicate', (t) => {
  // confirmedLate（实时核实）但 late_completion 尚未落盘：completionProof 走
  // confirmedLate 分支，正文取不到 artifacts 时如实写没有登记交付物——不编造。
  const task = supplementedTask({ artifacts: [] });
  task.id = 'task_r2supp00004';
  delete task.aionui_status.late_completion; // 未落盘
  task.aionui_status.reconciliation = {
    status: 'late_completed', effective_status: 'late_completed', matched: true,
    message_anchor_verified: true, runtime_state: 'idle', assistant_status: 'finish',
    awaiting_approval: false,
  };
  task.aionui_status.state = 'idle';
  task.aionui_status.assistant_status = 'finish';
  task.aionui_status.turn_confirmed = true;
  const { broker } = supplementBroker(t, task, { priorEventId: 'br_evt_old_empty_0004' });
  // 旧 sent 事件写着没有交付物 —— confirmedLate 实时证据也没有 artifacts 列表：
  // 不补（补充只在 persisted ready 证据下发生），但正常回传路径按既定守卫处理。
  const { completionProof } = brokerModule;
  const binding = broker.state.bindings[CHAT];
  const proof = completionProof(task, binding);
  assert.equal(proof.eligible, true);
  assert.equal(proof.outcome, 'late_completed');
  assert.equal(proof.late_completion, undefined, '未落盘的实时证据没有 late_completion 细节');
  manager_put(broker, task);
  const supplements = Object.values(broker.state.events)
    .filter((event) => event.reason === 'late_supplement_with_artifacts');
  assert.equal(supplements.length, 0, '没有持久化可读产物就不触发补充');
  // 启动重放不会把 sent 的旧事件重发：startup replay 跳过已有 sent 的任务。
  broker._observeTask(task, { startupReplay: true });
  assert.equal(broker.state.events['br_evt_old_empty_0004'].status, 'sent', '旧 sent 事件不被重放改写');
});

import { EventEmitter } from 'node:events';
import * as brokerModule from '../src/browser-return.mjs';
