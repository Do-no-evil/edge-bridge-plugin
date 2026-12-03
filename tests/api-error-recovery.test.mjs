import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { TaskManager } from '../src/tasks.mjs';
import { BrowserReturnBroker, completionProof } from '../src/browser-return.mjs';
import { readNativeTurnProgress } from '../src/aionui-native-messages.mjs';

const CONV = 'native_conv_apierr_1234';
const TURN = 'turn_apierr_1234';
const MSG = 'msg_apierr_1234';
const CHAT = 'chatgpt_apierr_1234';
const PROJECT = 'api_err_recovery_project';

// ---------------------------------------------------------------------------
// 1. 协议层：真实 readNativeTurnProgress 对锚点后 status=error 终态消息的识别
// ---------------------------------------------------------------------------
const CSRF_TOKEN = '0123456789abcdef'.repeat(4);
const NATIVE_CONV = { id: CONV, name: 't', type: 'acp', extra: { backend: 'codex' } };
const SESSION = {
  version: 1,
  cookies: [
    { name: 'aionui-webhost-session', value: 'v', path: '/', secure: false, expiresAt: null },
    { name: 'aionui-session', value: 'v', path: '/api', secure: false, expiresAt: null },
  ],
};

function response(status, body) {
  return { status, headers: { getSetCookie() { return []; } }, async json() { return body; } };
}

async function makeStore(t) {
  const os = await import('node:os');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const { createPairedSessionStore } = await import('../scripts/aionui-pair.mjs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apierr-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createPairedSessionStore({ filePath: path.join(root, 'private', 'session.json') });
  await store.save(SESSION);
  return store;
}

function nativeFetch({ runtimeState, items }) {
  return async (url) => {
    const requestUrl = new URL(url);
    if (requestUrl.pathname === `/api/conversations/${CONV}`) {
      return response(200, { success: true, data: { ...NATIVE_CONV, runtime: { state: runtimeState } } });
    }
    return response(200, { success: true, data: { items } });
  };
}

test('protocol: an anchored left text message with status=error is reported as a terminal error', async (t) => {
  const store = await makeStore(t);
  // 真实失败案例形态：runtime idle、最后一条左侧文本 status=error、文本含 API Error。
  const result = await readNativeTurnProgress({
    store,
    conversationId: CONV,
    turnId: TURN,
    msgId: MSG,
    fetchImpl: nativeFetch({
      runtimeState: 'idle',
      items: [
        { id: MSG, type: 'text', position: 'right', content: { content: 'accepted prompt' } },
        { id: 'a1', type: 'text', position: 'left', content: { content: 'partial thought' }, status: 'finish' },
        { id: 'a2', type: 'text', position: 'left', content: { content: 'API Error 400: bad request' }, status: 'error' },
      ],
    }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.turn_confirmed, false, '错误终态不是正常完成');
  assert.equal(result.status, 'error');
  assert.equal(result.last_assistant_text, 'API Error 400: bad request');
  assert.equal(result.intervening_user_message, false);
  assert.equal(result.awaiting_approval, false);
});

test('protocol: finish still wins over an older error message (normal completion unchanged)', async (t) => {
  const store = await makeStore(t);
  const result = await readNativeTurnProgress({
    store,
    conversationId: CONV,
    turnId: TURN,
    msgId: MSG,
    fetchImpl: nativeFetch({
      runtimeState: 'idle',
      items: [
        { id: MSG, type: 'text', position: 'right', content: { content: 'accepted prompt' } },
        { id: 'a1', type: 'text', position: 'left', content: { content: 'API Error 400' }, status: 'error' },
        { id: 'a2', type: 'text', position: 'left', content: { content: 'recovered and done' }, status: 'finish' },
      ],
    }),
  });
  assert.equal(result.turn_confirmed, true);
  assert.equal(result.status, 'finish');
  assert.equal(result.last_assistant_text, 'recovered and done');
});

test('protocol: unanchored idle and pending messages produce no error claim', async (t) => {
  const store = await makeStore(t);
  // 锚点之后只有 pending/work 的流式消息：不能当失败。
  const streaming = await readNativeTurnProgress({
    store,
    conversationId: CONV,
    turnId: TURN,
    msgId: MSG,
    fetchImpl: nativeFetch({
      runtimeState: 'running',
      items: [
        { id: MSG, type: 'text', position: 'right', content: { content: 'accepted prompt' } },
        { id: 'a1', type: 'text', position: 'left', content: { content: 'streaming…' }, status: 'work' },
      ],
    }),
  });
  assert.equal(streaming.turn_confirmed, false);
  assert.equal(streaming.status, null, '未终态的消息不产生 error 判定');
  assert.equal(streaming.last_assistant_text, '');

  // 锚点不在窗口里（未锚定）：也没有 error。
  const unanchored = await readNativeTurnProgress({
    store,
    conversationId: CONV,
    turnId: TURN,
    msgId: MSG,
    fetchImpl: nativeFetch({
      runtimeState: 'idle',
      items: [
        { id: 'other_user', type: 'text', position: 'right', content: { content: 'different turn' } },
        { id: 'a1', type: 'text', position: 'left', content: { content: 'API Error 400' }, status: 'error' },
      ],
    }),
  });
  assert.equal(unanchored.turn_confirmed, false);
  assert.equal(unanchored.status, null);
});

// ---------------------------------------------------------------------------
// 2. 轮询层：真实锚点 + idle/error 收束为 failed，锁释放，单次失败回传
// ---------------------------------------------------------------------------
function makeFixture(t, { readProgress }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apierr-task-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root],
    execution: { backend: 'aionui', timeoutSeconds: 60, maxTimeoutSeconds: 7200, maxConcurrentPerWorkspace: 1 },
    aionui: { pollIntervalMs: 500 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  const manager = new TaskManager(cfg, {
    inspectNativeConversation: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, workspace, agent: 'codex' }),
    submitNativeMessage: async ({ conversationId }) => ({ ok: true, conversation_id: conversationId, turn_id: TURN, msg_id: MSG }),
    readNativeTurnProgress: readProgress,
  });
  manager._schedule = () => {};
  return { root, workspace, cfg, manager };
}

function acceptedRunningTask(fixture) {
  const { task } = fixture.manager.submit({
    backend: 'aionui', conversation_id: CONV, workspace: fixture.workspace,
    prompt: 'run until API error', project_key: PROJECT,
  });
  task.status = 'running';
  task.accepted_native_conversation_id = CONV;
  task.accepted_native_turn_id = TURN;
  task.accepted_native_msg_id = MSG;
  task.started_at = new Date(Date.now() - 120_000).toISOString();
  task.timeout_seconds = 0.05; // 立即进入软超时路径，保持只读观察
  task.aionui_status = { state: 'running', turn_id: TURN, msg_id: MSG };
  fixture.manager.store.save(task);
  return task;
}

test('poll: anchored idle + message status=error finalizes failed once, releases the lock, returns failure to ChatGPT', async (t) => {
    const errorProgress = {
    ok: true,
    conversation_id: CONV,
    turn_id: TURN,
    msg_id: MSG,
    runtime_state: 'idle',
    awaiting_approval: false,
    pending_confirmation_count: 0,
    turn_confirmed: false,
    intervening_user_message: false,
    status: 'error',
    last_assistant_text: 'API Error 400: upstream rejected the request',
    turn_tool_calls: [],
  };
  const fixture = makeFixture(t, { readProgress: async () => ({ ...errorProgress }) });
  const task = acceptedRunningTask(fixture);
  fixture.manager.running.set(task.id, task);

  await fixture.manager._pollPairedNativeTurn(task, CONV, TURN);

  const done = fixture.manager.store.get(task.id);
  assert.equal(done.status, 'failed', '锚点可证明的错误终态按失败收束');
  assert.equal(done.error.includes('原生回合以错误终止'), true);
  assert.match(done.error, /API Error 400/u, '错误摘要是执行端原文');
  assert.equal(done.aionui_status.native_error_code, 'NATIVE_TURN_MESSAGE_ERROR');
  assert.equal(done.aionui_status.state, 'failed');
  assert.equal(fixture.manager.running.has(task.id), false, '调度锁已释放');
  assert.equal(done.summary, null, '错误不伪装成正常 summary');
  assert.equal(done.timed_out, undefined || false, '不是超时');
  assert.equal(done.aionui_status.late_completion, undefined, '失败不是迟到完成');

  // 重复观察同一任务：终态后轮询直接退出，不重复收束（history 只有一条 failed）。
  await fixture.manager._pollPairedNativeTurn(done, CONV, TURN);
  assert.equal(fixture.manager.store.get(task.id).history.filter((h) => h.status === 'failed').length, 1);
});

test('poll: running / approval / network / unknown-idle states never claim failure', async (t) => {
  const base = { ok: true, conversation_id: CONV, turn_id: TURN, msg_id: MSG, pending_confirmation_count: 0, intervening_user_message: false, turn_tool_calls: [] };
  // 每个分支：先观察非终态（不收束），再把读数切到锚定错误终态让轮询循环
  // 自己退出——不留游离的 poll promise 把测试进程挂住。
  const terminalError = {
    ...base, runtime_state: 'idle', awaiting_approval: false, turn_confirmed: false,
    status: 'error', last_assistant_text: 'terminal', intervening_user_message: false,
  };

  // 正在执行（status=work → Bridge 侧 status=null）不收束。
  let current = { ...base, runtime_state: 'running', turn_confirmed: false, status: null, last_assistant_text: '', awaiting_approval: false };
  const runningFixture = makeFixture(t, { readProgress: async () => current });
  const runningTask = acceptedRunningTask(runningFixture);
  runningTask.timeout_seconds = 7200;
  runningFixture.manager.store.save(runningTask);
  const runningPoll = runningFixture.manager._pollPairedNativeTurn(runningTask, CONV, TURN);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(runningFixture.manager.store.get(runningTask.id).status, 'running', '执行中不收束');
  current = terminalError;
  await runningPoll;

  // 等待确认不收束。
  current = { ...base, runtime_state: 'waiting_confirmation', awaiting_approval: true, turn_confirmed: false, status: null, last_assistant_text: '' };
  const approvalFixture = makeFixture(t, { readProgress: async () => current });
  const approvalTask = acceptedRunningTask(approvalFixture);
  approvalTask.timeout_seconds = 7200;
  approvalFixture.manager.store.save(approvalTask);
  const approvalPoll = approvalFixture.manager._pollPairedNativeTurn(approvalTask, CONV, TURN);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(approvalFixture.manager.store.get(approvalTask.id).status, 'running', '等待确认不收束为失败');
  current = terminalError;
  await approvalPoll;

  // 网络短暂异常（ok:false）不收束：只记连续失联。
  let failing = true;
  const netFixture = makeFixture(t, {
    readProgress: async () => (failing ? { ok: false, code: 'PROGRESS_UNAVAILABLE' } : terminalError),
  });
  const netTask = acceptedRunningTask(netFixture);
  netTask.timeout_seconds = 7200;
  netFixture.manager.store.save(netTask);
  const netPoll = netFixture.manager._pollPairedNativeTurn(netTask, CONV, TURN);
  await new Promise((r) => setTimeout(r, 120));
  const storedNet = netFixture.manager.store.get(netTask.id);
  assert.equal(storedNet.status, 'running', '网络异常不收束');
  assert.equal(storedNet.aionui_status.consecutive_progress_failures >= 1, true);
  failing = false;
  await netPoll;

  // 未锚定/无终态 idle（锚点在、无 error、无 finish）：R2 收口为有界观察。
  // 连续计数（持久化在 aionui_status），达到上限才按 uncertain 收束；中途
  // 拿到可信终态就正常走对应分支，计数清零。
  current = { ...base, runtime_state: 'idle', turn_confirmed: false, status: null, last_assistant_text: '', awaiting_approval: false };
  const idleFixture = makeFixture(t, { readProgress: async () => current });
  const idleTask = acceptedRunningTask(idleFixture);
  idleTask.timeout_seconds = 7200;
  idleFixture.manager.store.save(idleTask);
  const idlePoll = idleFixture.manager._pollPairedNativeTurn(idleTask, CONV, TURN);
  await new Promise((r) => setTimeout(r, 650));
  const storedIdle = idleFixture.manager.store.get(idleTask.id);
  assert.equal(storedIdle.status, 'running', '未达上限的 idle 不收束');
  assert.equal(storedIdle.aionui_status.idle_unverified_polls >= 2, true, 'idle 观察计数已积累并落盘');
  current = terminalError;
  await idlePoll;
});

test('poll: runtime running with a status=error message does NOT claim failure (old error while still executing)', async (t) => {
  // R2 守卫：runtime 还在 running 时，status=error 可能只是中途错误消息或
  // 即将自动恢复——绝不能收束失败并释放锁（会造成同会话并发派发）。
  const base = { ok: true, conversation_id: CONV, turn_id: TURN, msg_id: MSG, pending_confirmation_count: 0, intervening_user_message: false, turn_tool_calls: [] };
  const terminalError = { ...base, runtime_state: 'idle', awaiting_approval: false, turn_confirmed: false, status: 'error', last_assistant_text: 'terminal', turn_tool_calls: [] };
  let current = { ...base, runtime_state: 'running', awaiting_approval: false, turn_confirmed: false, status: 'error', last_assistant_text: 'API Error 400 mid-run', turn_tool_calls: [] };
  const fixture = makeFixture(t, { readProgress: async () => current });
  const task = acceptedRunningTask(fixture);
  task.timeout_seconds = 7200;
  fixture.manager.store.save(task);
  const poll = fixture.manager._pollPairedNativeTurn(task, CONV, TURN);
  await new Promise((r) => setTimeout(r, 120));
  const stored = fixture.manager.store.get(task.id);
  assert.equal(stored.status, 'running', 'running + status=error 不收束');
  assert.equal(stored.aionui_status.native_error_code, undefined, '没有错误码被记下');
  current = terminalError;
  await poll;
});

test('poll: error message then latest message turns work/pending — old error is not claimed as terminal', async (t) => {
  // R2 守卫：error 之后原生端又写出了 work/pending 消息（自动恢复或继续执行），
  // 旧 error 不能当终态。
  const base = { ok: true, conversation_id: CONV, turn_id: TURN, msg_id: MSG, pending_confirmation_count: 0, intervening_user_message: false, turn_tool_calls: [] };
  const terminalError = { ...base, runtime_state: 'idle', awaiting_approval: false, turn_confirmed: false, status: 'error', last_assistant_text: 'terminal', turn_tool_calls: [] };
  let current = { ...base, runtime_state: 'idle', awaiting_approval: false, turn_confirmed: false, status: 'work', last_assistant_text: 'still going', turn_tool_calls: [] };
  const fixture = makeFixture(t, { readProgress: async () => current });
  const task = acceptedRunningTask(fixture);
  task.timeout_seconds = 7200;
  fixture.manager.store.save(task);
  const poll = fixture.manager._pollPairedNativeTurn(task, CONV, TURN);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(fixture.manager.store.get(task.id).status, 'running', '最新消息 work 时不收束');
  current = terminalError;
  await poll;
});

test('poll: error message then finish message — normal completion wins', async (t) => {
  // error 后原生自行恢复并以 finish 收尾：走正常完成路径，不误报失败。
  const progress = {
    ok: true, conversation_id: CONV, turn_id: TURN, msg_id: MSG,
    runtime_state: 'idle', awaiting_approval: false, pending_confirmation_count: 0,
    turn_confirmed: true, intervening_user_message: false,
    status: 'finish', last_assistant_text: 'recovered and completed the work',
    turn_tool_calls: [],
  };
  const fixture = makeFixture(t, { readProgress: async () => ({ ...progress }) });
  const task = acceptedRunningTask(fixture);
  fixture.manager.running.set(task.id, task);
  await fixture.manager._pollPairedNativeTurn(task, CONV, TURN);
  const done = fixture.manager.store.get(task.id);
  assert.equal(done.status, 'completed', 'finish 终态按完成收束');
  assert.equal(done.summary, 'recovered and completed the work');
  assert.equal(done.error, null);
});

test('poll: cross-turn error never claimed (scope mismatch regardless of runtime)', async (t) => {
  const base = { ok: true, conversation_id: CONV, pending_confirmation_count: 0, intervening_user_message: false, turn_tool_calls: [] };
  const terminalError = { ...base, turn_id: TURN, msg_id: MSG, runtime_state: 'idle', turn_confirmed: false, status: 'error', last_assistant_text: 'API Error', awaiting_approval: false, turn_tool_calls: [] };
  let current = { ...terminalError, turn_id: 'turn_other_999', runtime_state: 'idle' };
  const fixture = makeFixture(t, { readProgress: async () => current });
  const task = acceptedRunningTask(fixture);
  task.timeout_seconds = 7200;
  fixture.manager.store.save(task);
  const poll = fixture.manager._pollPairedNativeTurn(task, CONV, TURN);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(fixture.manager.store.get(task.id).status, 'running', 'scope 不匹配不收束');
  current = terminalError;
  await poll;
});

test('poll: bounded idle observation converges to uncertain after the limit, counter survives restart', async (t) => {
  const idleUnverified = {
    ok: true, conversation_id: CONV, turn_id: TURN, msg_id: MSG,
    runtime_state: 'idle', awaiting_approval: false, pending_confirmation_count: 0,
    turn_confirmed: false, intervening_user_message: false,
    status: null, last_assistant_text: '', turn_tool_calls: [],
  };
  const fixture = makeFixture(t, { readProgress: async () => ({ ...idleUnverified }) });
  const task = acceptedRunningTask(fixture);
  task.timeout_seconds = 7200;
  // 预置计数=上限-1，模拟重启前已积累的观察（计数随任务记录持久化）。
  task.aionui_status = {
    ...task.aionui_status,
    idle_unverified_polls: 2,
    idle_unverified_since: new Date(Date.now() - 60_000).toISOString(),
  };
  fixture.manager.store.save(task);
  fixture.manager.running.set(task.id, task);

  await fixture.manager._pollPairedNativeTurn(task, CONV, TURN);

  const done = fixture.manager.store.get(task.id);
  assert.equal(done.status, 'failed', '计数达上限按既有 uncertain 路径收束（failed + uncertain 语义）');
  assert.match(done.error, /FAILED_UNCERTAIN_NEEDS_MANUAL_RECONCILIATION/u, '人工核验出口是明确的 uncertain 陈述');
  assert.equal(done.aionui_status.native_error_code, 'IDLE_UNVERIFIED_NEEDS_MANUAL_RECONCILIATION');
  assert.equal(done.aionui_status.state, 'uncertain');
  assert.equal(fixture.manager.running.has(task.id), false, '锁已释放');
  assert.equal(done.summary, null, '不伪装完成');
});

// RUIJIE-170：用户在 AionUi 里手动停止长回合后，读数是「idle + 已确认 +
// finish + 空文本」。旧条件不计数，任务无限软超时、调度锁不释放，同会话后面
// 的任务全部排队不动。这两条在旧代码上会挂住直到测试超时。
for (const [label, reading, code] of [
  ['confirmed finish without reply text', { turn_confirmed: true, status: 'finish', last_assistant_text: '' }, 'IDLE_FINISHED_WITHOUT_REPLY'],
  ['unconfirmed finish', { turn_confirmed: false, status: 'finish', last_assistant_text: 'old text from another turn' }, 'IDLE_UNVERIFIED_NEEDS_MANUAL_RECONCILIATION'],
]) {
  test(`poll: idle + ${label} converges to uncertain and releases the lock`, { timeout: 10_000 }, async (t) => {
    const progress = {
      ok: true, conversation_id: CONV, turn_id: TURN, msg_id: MSG,
      runtime_state: 'idle', awaiting_approval: false, pending_confirmation_count: 0,
      intervening_user_message: false, turn_tool_calls: [], ...reading,
    };
    const fixture = makeFixture(t, { readProgress: async () => ({ ...progress }) });
    const task = acceptedRunningTask(fixture);
    task.timeout_seconds = 7200;
    task.aionui_status = {
      ...task.aionui_status,
      idle_unverified_polls: 2,
      idle_unverified_since: new Date(Date.now() - 60_000).toISOString(),
    };
    fixture.manager.store.save(task);
    fixture.manager.running.set(task.id, task);

    await fixture.manager._pollPairedNativeTurn(task, CONV, TURN);

    const done = fixture.manager.store.get(task.id);
    assert.equal(done.status, 'failed');
    assert.match(done.error, /FAILED_UNCERTAIN_NEEDS_MANUAL_RECONCILIATION/u);
    assert.equal(done.aionui_status.native_error_code, code);
    assert.equal(fixture.manager.running.has(task.id), false, '锁已释放，后续排队任务可以派发');
    assert.equal(done.summary, null, '空回复不伪装成完成');
  });
}

// RUIJIE-170：task_20261203080843_6cc24d 的真实形态——runtime 一直 running、
// 已确认 finish、回合指纹一个多小时不变，软超时无限延长、占着会话锁。
test('poll: running turn whose activity marker never changes past stallTimeoutSeconds converges to uncertain', { timeout: 10_000 }, async (t) => {
  const stalled = {
    ok: true, conversation_id: CONV, turn_id: TURN, msg_id: MSG,
    runtime_state: 'running', awaiting_approval: false, pending_confirmation_count: 0,
    turn_confirmed: true, intervening_user_message: false,
    status: 'finish', last_assistant_text: '现在开始写 findings.md', turn_tool_calls: [],
    activity_marker: '12:item_12:finish:20',
  };
  const fixture = makeFixture(t, { readProgress: async () => ({ ...stalled }) });
  const task = acceptedRunningTask(fixture);
  // 停滞起点在 2 小时前（随任务记录持久化，模拟重启前已经不动了）。
  task.aionui_status = {
    ...task.aionui_status,
    activity_marker: stalled.activity_marker,
    activity_changed_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
  };
  fixture.manager.store.save(task);
  fixture.manager.running.set(task.id, task);

  await fixture.manager._pollPairedNativeTurn(task, CONV, TURN);

  const done = fixture.manager.store.get(task.id);
  assert.equal(done.status, 'failed');
  assert.match(done.error, /FAILED_UNCERTAIN_NEEDS_MANUAL_RECONCILIATION/u);
  assert.equal(done.aionui_status.native_error_code, 'NATIVE_TURN_STALLED');
  assert.equal(fixture.manager.running.has(task.id), false, '锁已释放');
  assert.equal(done.summary, null, '停滞不伪装成完成');
});

test('poll: a long running turn that keeps changing its activity marker is never treated as stalled', { timeout: 10_000 }, async (t) => {
  let n = 0;
  let finished = false;
  const base = {
    ok: true, conversation_id: CONV, turn_id: TURN, msg_id: MSG,
    awaiting_approval: false, pending_confirmation_count: 0, intervening_user_message: false, turn_tool_calls: [],
  };
  const fixture = makeFixture(t, {
    readProgress: async () => (finished
      ? { ...base, runtime_state: 'idle', turn_confirmed: false, status: 'error', last_assistant_text: 'terminal' }
      : { ...base, runtime_state: 'running', turn_confirmed: true, status: 'finish', last_assistant_text: 'step', activity_marker: `${++n}:item_${n}:finish:4` }),
  });
  const task = acceptedRunningTask(fixture);
  // 旧指纹停在 2 小时前，但新读数的指纹已经不同：说明回合在推进，计时重置。
  task.aionui_status = {
    ...task.aionui_status,
    activity_marker: 'stale',
    activity_changed_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
  };
  fixture.manager.store.save(task);
  fixture.manager.running.set(task.id, task);

  const poll = fixture.manager._pollPairedNativeTurn(task, CONV, TURN);
  await new Promise((r) => setTimeout(r, 1500));
  const stored = fixture.manager.store.get(task.id);
  assert.equal(stored.status, 'running', '在推进的长回合不收口');
  assert.notEqual(stored.aionui_status.native_error_code, 'NATIVE_TURN_STALLED');
  // 旧代码不写 activity_changed_at；字段存在时（新代码）才核对计时已重置。
  if (stored.aionui_status.activity_changed_at !== undefined) {
    assert.ok(Date.now() - Date.parse(stored.aionui_status.activity_changed_at) < 60_000, '指纹变化后计时重置');
  }
  finished = true;
  await poll;
});

test('poll: approval interrupts idle-unverified counting (waiting_confirmation resets, never converges while waiting)', async (t) => {
  const base = { ok: true, conversation_id: CONV, turn_id: TURN, msg_id: MSG, pending_confirmation_count: 0, intervening_user_message: false, turn_tool_calls: [] };
  const approval = { ...base, runtime_state: 'waiting_confirmation', awaiting_approval: true, turn_confirmed: false, status: null, last_assistant_text: '', turn_tool_calls: [] };
  const idleUnverified = { ...base, runtime_state: 'idle', awaiting_approval: false, turn_confirmed: false, status: null, last_assistant_text: '', turn_tool_calls: [] };
  let current = { ...idleUnverified };
  const fixture = makeFixture(t, { readProgress: async () => current });
  const task = acceptedRunningTask(fixture);
  task.timeout_seconds = 7200;
  // 预置计数=1：模拟重启前已积累的观察。第一次 poll（启动即消费 idle 读数）
  // 把它带到 2，未达上限；随后立刻切审批读数，清零。
  task.aionui_status = { ...task.aionui_status, idle_unverified_polls: 1 };
  fixture.manager.store.save(task);
  const poll = fixture.manager._pollPairedNativeTurn(task, CONV, TURN);
  current = approval;
  await new Promise((r) => setTimeout(r, 700));
  const during = fixture.manager.store.get(task.id);
  assert.equal(during.status, 'running', '等待确认期间不收束');
  assert.equal(during.aionui_status.idle_unverified_polls, 0, '审批重置计数');
  current = idleUnverified;
  await new Promise((r) => setTimeout(r, 650));
  const after = fixture.manager.store.get(task.id);
  // 计数从 0 重新积累（≤2），未达上限不收束。
  assert.equal(after.status, 'running', '重置后计数重新积累，不会立即收束');
  assert.equal(after.aionui_status.idle_unverified_polls >= 1, true);
  current = { ...idleUnverified, status: 'error', last_assistant_text: 'finally errored', turn_confirmed: false };
  await poll;
});

test('poll: an error message from a different turn or after a new user message is not claimed', async (t) => {
  const base = { ok: true, conversation_id: CONV, pending_confirmation_count: 0, turn_tool_calls: [] };
  const terminalError = { ...base, turn_id: TURN, msg_id: MSG, runtime_state: 'idle', turn_confirmed: false, status: 'error', last_assistant_text: 'API Error', awaiting_approval: false, intervening_user_message: false };
  // 其他 turn 的锚点不匹配：scope mismatch，不收束。
  let current = { ...terminalError, turn_id: 'turn_other_999' };
  const scopeFixture = makeFixture(t, { readProgress: async () => current });
  const scopeTask = acceptedRunningTask(scopeFixture);
  scopeTask.timeout_seconds = 7200;
  scopeFixture.manager.store.save(scopeTask);
  const scopePoll = scopeFixture.manager._pollPairedNativeTurn(scopeTask, CONV, TURN);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(scopeFixture.manager.store.get(scopeTask.id).status, 'running', 'scope 不匹配不收束');
  current = terminalError;
  await scopePoll;

  // 中间插入了用户消息：intervening_user_message → 原有 uncertain 收束路径（保持不变）。
  const interveningFixture = makeFixture(t, {
    readProgress: async () => ({ ...terminalError, intervening_user_message: true }),
  });
  const interveningTask = acceptedRunningTask(interveningFixture);
  interveningFixture.manager.running.set(interveningTask.id, interveningTask);
  await interveningFixture.manager._pollPairedNativeTurn(interveningTask, CONV, TURN);
  const stored = interveningFixture.manager.store.get(interveningTask.id);
  assert.equal(stored.status, 'failed');
  assert.equal(stored.aionui_status.native_error_code, 'INTERVENING_USER_MESSAGE', '既有 intervening 路径未被改动');
});

// ---------------------------------------------------------------------------
// 3. 回传层：失败证据触发一次 needs_attention 回传，正常软超时完成仍走 queued
// ---------------------------------------------------------------------------
function brokerFixture(t, task) {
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apierr-broker-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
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
    binding_id: 'bind_apierr_0001',
    binding_revision: 1,
    status: 'active',
    anchor_task_id: task.id,
    created_at: new Date(Date.now() - 60_000).toISOString(),
    updated_at: new Date(Date.now() - 60_000).toISOString(),
  };
  broker._persist();
  // communication-compact-r2：presence 带 client_version = 新版扩展，投精简格式。
  broker.state.presence[CHAT] = {
    chatgpt_conversation_id: CHAT, visible: true, client_version: '0.0.0-test',
    first_seen_at: new Date(Date.now() - 60_000).toISOString(),
    updated_at: new Date().toISOString(),
  };
  manager.put(task);
  return { broker, manager };
}

function failedTaskFixture() {
  return {
    id: 'task_apierr0001', backend: 'aionui', status: 'failed', prompt: 'run until API error',
    project_key: PROJECT,
    conversation_id: CONV,
    accepted_native_conversation_id: CONV,
    accepted_native_turn_id: TURN,
    accepted_native_msg_id: MSG,
    chatgpt_conversation_id: CHAT,
    agent: 'codex',
    aionui_user_action_required: false,
    error: '原生回合以错误终止（消息 status=error）：API Error 400: upstream rejected the request。',
    created_at: new Date(Date.now() - 300_000).toISOString(),
    updated_at: new Date(Date.now() - 30_000).toISOString(),
    finished_at: new Date(Date.now() - 30_000).toISOString(),
    aionui_status: {
      state: 'failed', turn_id: TURN, msg_id: MSG, awaiting_approval: false,
      native_error_code: 'NATIVE_TURN_MESSAGE_ERROR',
      assistant_status: null, turn_confirmed: false,
    },
  };
}

test('broker: a precisely-verified native-error failure queues ONE deliverable return (not success)', (t) => {
  const task = failedTaskFixture();
  const { broker } = brokerFixture(t, task);
  const events = Object.values(broker.state.events).filter((event) => event.task_id === task.id);
  assert.equal(events.length, 1, '恰好一条失败回传');
  // R2 收口（缺陷 2）：精确核实（锚点三元组 + NATIVE_TURN_MESSAGE_ERROR +
  // failed + 无审批）的新失败走 queued deliverable 通道——既有投递安全
  // （绑定代际/claim/ack/uncertain/幂等）全部复用，ChatGPT 能真正收到。
  assert.equal(events[0].status, 'queued');
  assert.equal(events[0].reason, 'native_turn_message_error');
  // 正文是 attention 形态（【Bridge 执行提醒】头）：明确非成功，不冒充完成。
  assert.match(events[0].message, /【Bridge 执行提醒】/u);
  assert.match(events[0].message, /native_turn_message_error/u, '正文带固定错误类别码');
  // 固定安全摘要：原始错误正文（可能含敏感内容）不进回传。
  assert.equal(events[0].message.includes('upstream rejected'), false, '原始错误文本不自动发送');
  assert.equal(events[0].business_result?.status, 'attention_required');
  assert.equal(events[0].business_result?.code, 'native_turn_message_error');
  // 真实失败陈述仍在任务上，get_task 可读。
  const storedTask = broker.manager.store.get(task.id);
  assert.match(storedTask.error, /原生回合以错误终止/u);
  assert.match(storedTask.error, /API Error 400/u);
  // /v1/events 投递侧能看到这条 queued 事件。
  const listed = broker._eventsFor(CHAT).filter((event) => event.task_id === task.id);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].status, 'queued');
  // 重复观察不叠加（seen/事件守卫）。
  broker._observeTask(task);
  broker._observeTask(task);
  assert.equal(Object.values(broker.state.events).filter((event) => event.task_id === task.id).length, 1);
});

test('broker: a native-error failure after uncertain/other failure codes does NOT queue a deliverable', (t) => {
  // 不批量补发：只有精确核实的 NATIVE_TURN_MESSAGE_ERROR 新失败才走 queued。
  // uncertain（INTERVENING_USER_MESSAGE）等既有失败语义保持 needs_attention。
  const uncertainTask = {
    ...failedTaskFixture(),
    id: 'task_apierr0003',
    error: 'FAILED_UNCERTAIN_NEEDS_MANUAL_RECONCILIATION (INTERVENING_USER_MESSAGE)',
    aionui_status: {
      state: 'uncertain', turn_id: TURN, msg_id: MSG, awaiting_approval: false,
      native_error_code: 'INTERVENING_USER_MESSAGE',
    },
  };
  const { broker } = brokerFixture(t, uncertainTask);
  const events = Object.values(broker.state.events).filter((event) => event.task_id === uncertainTask.id);
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'needs_attention', '既有失败语义不变');
  assert.equal(events[0].message, undefined, '无正文、不自动投递');

  // 历史失败（R1 之前的 timeout 任务）也不触发 queued。
  const oldTimeout = {
    ...failedTaskFixture(),
    id: 'task_apierr0004',
    status: 'timeout',
    error: 'AionUi 回合超过 3600 秒。',
    aionui_status: {
      state: 'unknown', turn_id: TURN, msg_id: MSG, awaiting_approval: false,
    },
  };
  const { broker: broker2 } = brokerFixture(t, oldTimeout);
  const events2 = Object.values(broker2.state.events).filter((event) => event.task_id === oldTimeout.id);
  assert.equal(events2.length, 1);
  assert.equal(events2[0].status, 'needs_attention', '历史 timeout 失败不补发');
  assert.equal(events2[0].message, undefined);
});

test('broker: anchored failure with mismatched anchors does not queue a deliverable', (t) => {
  // completionProof 的锚点守卫：native.turn_id/msg_id 必须与接受锚点一致。
  const mismatched = {
    ...failedTaskFixture(),
    id: 'task_apierr0005',
    aionui_status: {
      state: 'failed', turn_id: 'turn_other_999', msg_id: 'msg_other_000', awaiting_approval: false,
      native_error_code: 'NATIVE_TURN_MESSAGE_ERROR',
    },
  };
  const { broker } = brokerFixture(t, mismatched);
  const events = Object.values(broker.state.events).filter((event) => event.task_id === mismatched.id);
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'needs_attention', '锚点不一致退回 needs_attention');
  assert.equal(events[0].message, undefined);
});

test('broker: normal soft-timeout completion still returns queued with artifacts (regression guard)', (t) => {
  const task = {
    ...failedTaskFixture(),
    id: 'task_apierr0002',
    status: 'timeout',
    error: null,
    aionui_status: {
      state: 'running', turn_id: TURN, msg_id: MSG, awaiting_approval: false,
      late_completion: {
        status: 'ready', generation: `${TURN}\0${MSG}\0late`,
        turn_id: TURN, msg_id: MSG, message_anchor_verified: true,
        anchored_at: new Date(Date.now() - 30_000).toISOString(),
        summary: '迟到的最终答复',
        awaiting_approval: false,
        artifacts: [{ path: 'drawing.svg', size: 21, sha256: 'a'.repeat(64), format: 'svg' }],
      },
    },
  };
  const { broker } = brokerFixture(t, task);
  const events = Object.values(broker.state.events).filter((event) => event.task_id === task.id);
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'queued');
  assert.equal(events[0].reason, undefined);
  // 精简正文（R2）：有交付物 → 事实证据优先，自报摘录附后；清单收进 get_task。
  assert.match(events[0].message, /成果：1 个交付物已登记；Agent 自报：迟到的最终答复/u);
  assert.equal(events[0].message.includes('drawing.svg'), false, '路径清单不进精简正文');
  assert.equal(completionProof(task, broker.state.bindings[CHAT]).outcome, 'late_completed');
});
