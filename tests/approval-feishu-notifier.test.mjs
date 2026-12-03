import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { TaskManager } from '../src/tasks.mjs';
import { ApprovalFeishuNotifier } from '../src/approval-feishu-notifier.mjs';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';

const CONVERSATION_ID = 'native_conv_notify_123';
const TURN_ID = 'turn_notify_123';
const MSG_ID = 'msg_notify_123';
const SELF_OPEN_ID = 'ou_82a868e81a404451223dac691908cea3';

function approvalEvent(id, summary = 'Run lark-cli docs +create --title secret-title') {
  return {
    approval_event_id: `approval_${id}`,
    action_summary: summary,
    reason: 'private reason must not be sent',
    scope: 'private scope',
    risk: 'high-risk-write',
    available_grant_types: ['proceed_once'],
  };
}

function nativeProgress(state, eventId = 'a'.repeat(24), overrides = {}) {
  const waiting = state === 'waiting_confirmation';
  return {
    ok: true,
    conversation_id: CONVERSATION_ID,
    turn_id: TURN_ID,
    runtime_state: state,
    awaiting_approval: waiting,
    pending_confirmation_count: waiting ? 1 : 0,
    pending_confirmation_count_status: 'observed',
    turn_confirmed: state === 'idle',
    status: state === 'idle' ? 'finish' : null,
    last_assistant_text: state === 'idle' ? 'finished' : '',
    approval_details: {
      status: 'available',
      events: waiting ? [approvalEvent(eventId)] : [],
    },
    ...overrides,
  };
}

async function fixture(t, readProgress, { enabled = true, retryCount = 2, workspaceAllowlist = [] } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-feishu-approval-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'demo-workspace');
  await mkdir(workspace);
  const cfg = {
    root,
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [workspace],
    execution: { backend: 'aionui', timeoutSeconds: 1800, maxTimeoutSeconds: 7200, maxConcurrentPerWorkspace: 1 },
    aionui: { pollIntervalMs: 500, approvalTimeoutSeconds: 3600 },
    approvalFeishuNotifications: {
      enabled,
      cliPath: '/fake/lark-cli',
      pollIntervalMs: 10_000,
      maxWatchMs: 60_000,
      retryCount,
      retryBaseMs: 100,
      workspaceAllowlist,
    },
    artifacts: { ignoreDirs: ['.bridge'], maxFiles: 20, maxBytesPerFile: 100_000 },
  };
  let manager;
  let submitCount = 0;
  manager = new TaskManager(cfg, {
    async inspectNativeConversation({ conversationId }) {
      return { ok: true, conversation_id: conversationId, workspace, agent: 'codex' };
    },
    async submitNativeMessage({ conversationId }) {
      submitCount += 1;
      return {
        ok: true,
        conversation_id: conversationId,
        turn_id: TURN_ID,
        msg_id: MSG_ID,
        accepted_http_status: 202,
        runtime_state: 'running',
      };
    },
    readNativeTurnProgress: (...args) => readProgress(...args, manager),
  });
  t.after(async () => {
    for (const task of manager.store.all()) {
      if (task.status === 'running' || task.status === 'queued') {
        task.status = 'cancelled';
        task.finished_at = new Date().toISOString();
        manager.store.save(task);
      }
    }
  });
  return { cfg, workspace, manager, get submitCount() { return submitCount; } };
}

function submit(manager, workspace, idem = 'approval-notify') {
  return manager.submit({
    prompt: 'Notify test only',
    backend: 'aionui',
    conversation_id: CONVERSATION_ID,
    workspace,
    idempotency_key: idem,
    timeout_seconds: 60,
  });
}

async function waitUntil(predicate, timeoutMs = 5_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition timed out');
}

function fakeLarkCli(calls, mode = 'success') {
  return async (args, options) => {
    calls.push({ args, input: options.input });
    if (mode === 'failure') return { exitCode: 1, stdout: '', stderr: 'mock failure', timedOut: false };
    if (mode === 'unknown') return { exitCode: null, stdout: '', stderr: '', timedOut: true };
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        message_id: `om_mock_${calls.length}`,
        message_app_link: 'https://applink.feishu.cn/client/chat/ch_mock',
      }),
      stderr: '',
      timedOut: false,
    };
  };
}

test('background monitor notifies once without get_task, deduplicates restart, and alerts a later approval', async (t) => {
  let current = nativeProgress('waiting_confirmation', 'a'.repeat(24));
  let reads = 0;
  const f = await fixture(t, async () => { reads += 1; return current; });
  const calls = [];
  let notifier = new ApprovalFeishuNotifier({ cfg: f.cfg, manager: f.manager, runCli: fakeLarkCli(calls) });
  const { task } = submit(f.manager, f.workspace, 'background-approval');

  await waitUntil(() => notifier.getDiagnostics(task.id).notifications.some((item) => item.status === 'sent'));
  await waitUntil(() => reads >= 3);
  assert.equal(calls.length, 1, 'repeated native polling must not repeat the send');
  assert.ok(calls[0].args.includes('--user-id'));
  assert.ok(calls[0].args.includes(SELF_OPEN_ID), 'destination is fixed to the current user');
  assert.ok(calls[0].args.includes('--msg-type'), 'approvals are sent as an interactive card');
  assert.equal(calls[0].args[calls[0].args.indexOf('--msg-type') + 1], 'interactive');
  const card = JSON.parse(calls[0].input);
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.template, 'red');
  const rendered = JSON.stringify(card);
  // 旧版纯文本通知刻意只说「命令执行」而不带动作内容，用户必须回 AionUi 才知道要批什么。
  // 既然现在允许在飞书里直接批，卡片必须给出足以判断的动作摘要，否则一键同意就是盲批。
  // 仍然不外发 reason / scope，也不外发 tool_call.raw_input 原文。
  assert.match(rendered, /Run lark-cli docs \+create/u, 'the action summary is the card focus');
  assert.match(rendered, /高风险/u);
  assert.match(rendered, /demo-workspace/u);
  assert.doesNotMatch(rendered, /private reason|private scope|raw_input/u);
  // 回调通道没开（测试里没有真实飞书回调），卡片必须如实说明去哪儿处理，不摆按钮。
  assert.doesNotMatch(rendered, /"tag":"button"/u);
  assert.match(rendered, /请到 AionUi 对应会话里点/u);
  assert.equal(f.manager.store.get(task.id).aionui_status.approval_events.length, 1);

  notifier.close();
  notifier = new ApprovalFeishuNotifier({ cfg: f.cfg, manager: f.manager, runCli: fakeLarkCli(calls) });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls.length, 1, 'restart must restore the sent fingerprint');

  current = nativeProgress('running', 'a'.repeat(24));
  await waitUntil(() => reads >= 5);
  assert.equal(calls.length, 1, 'clearing the approval does not send another notification');
  current = nativeProgress('waiting_confirmation', 'b'.repeat(24), {
    approval_details: { status: 'available', events: [approvalEvent('b'.repeat(24), 'Create another document')] },
  });
  await waitUntil(() => calls.length === 2);
  assert.equal(notifier.getDiagnostics(task.id).notifications.filter((item) => item.status === 'sent').length, 2);

  notifier.close();
  current = nativeProgress('idle');
  await waitUntil(() => f.manager.store.get(task.id)?.status === 'completed');
});

test('timeout wrapper still observes its anchored native turn and notifies while approval is pending', async (t) => {
  let managerRef;
  let reads = 0;
  const f = await fixture(t, async () => {
    reads += 1;
    return nativeProgress('waiting_confirmation', 'c'.repeat(24));
  });
  managerRef = f.manager;
  f.cfg.aionui.approvalTimeoutSeconds = 1;
  const calls = [];
  const notifier = new ApprovalFeishuNotifier({ cfg: f.cfg, manager: f.manager, runCli: fakeLarkCli(calls) });
  const { task } = submit(f.manager, f.workspace, 'timeout-native-still-waiting');
  const stored = f.manager.store.get(task.id);
  // 审批等待是独立的硬超时：回合被接受、锚点齐备，但一直停在等待人工确认。
  // 执行超时早就改成软超时，这条路径仍是真正的 timeout，也是审批通知要盯住
  // 的那类历史任务。
  stored.approval_timeout_seconds = 1;
  f.manager.store.save(stored);

  const timedOut = await waitUntil(() => {
    const value = f.manager.store.get(task.id);
    return value?.status === 'timeout' ? value : null;
  }, 5_000);
  assert.equal(timedOut.aionui_status.timeout_reason, 'approval_wait_timeout');
  await waitUntil(() => calls.length === 1);
  const diagnostic = notifier.getDiagnostics(task.id).notifications[0];
  assert.equal(diagnostic.status, 'sent');
  assert.equal(f.manager.store.get(task.id).aionui_status.reconciliation.status, 'awaiting_approval');
  assert.ok(reads >= 2, 'timeout watch performed a read-only anchored native progress probe');
  notifier.close();
  const readsBeforeRestart = reads;
  const restored = new ApprovalFeishuNotifier({ cfg: f.cfg, manager: f.manager, runCli: fakeLarkCli(calls) });
  await waitUntil(() => reads > readsBeforeRestart);
  assert.equal(calls.length, 1, 'restored timeout watch must reuse the persisted approval fingerprint');
  assert.equal(restored.getDiagnostics().watched_timeout_tasks.length, 1);
  restored.close();
});

test('first enable suppresses historical timeout approvals but sends a new approval once', async (t) => {
  const f = await fixture(t, async () => nativeProgress('running'));
  const tasks = Array.from({ length: 7 }, (_, index) => ({
    id: `task_legacy_${index}`,
    backend: 'aionui',
    status: 'timeout',
    workspace: f.workspace,
    conversation_id: `native_conv_legacy_${index}`,
    accepted_native_turn_id: `turn_legacy_${index}`,
    accepted_native_msg_id: `msg_legacy_${index}`,
    aionui_status: {
      awaiting_approval: true,
      pending_confirmation_count: 1,
      pending_confirmation_count_status: 'observed',
      approval_events: [approvalEvent(`${index}`.padStart(24, 'a'))],
    },
  }));
  const priorEvent = tasks[0].aionui_status.approval_events[0];
  const priorFingerprint = crypto.createHash('sha256')
    .update([
      tasks[0].conversation_id,
      priorEvent.approval_event_id,
      tasks[0].accepted_native_turn_id,
      tasks[0].accepted_native_msg_id,
      'waiting',
    ].join('\0'))
    .digest('hex');
  await writeFile(path.join(f.cfg.dataDir, 'approval-feishu-notifications.json'), JSON.stringify({
    version: 1,
    activation_baseline_at: null,
    notifications: {
      [priorFingerprint]: {
        fingerprint: priorFingerprint,
        task_id: tasks[0].id,
        conversation_id: tasks[0].conversation_id,
        workspace: 'demo-workspace',
        approval_event_id: priorEvent.approval_event_id,
        status: 'failed',
        attempts: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        last_attempt_at: new Date().toISOString(),
        last_failure: 'cli_error',
      },
    },
    watches: {},
  }));
  const manager = new EventEmitter();
  manager.store = {
    all: () => tasks,
    get: (id) => tasks.find((task) => task.id === id) || null,
  };
  manager.view = (task) => ({ task_id: task.id });
  manager.reconcileTimedOutAionUiTask = async (id) => ({
    ...manager.store.get(id),
    aionui_status: {
      ...manager.store.get(id).aionui_status,
      reconciliation: { status: 'late_completed', runtime_state: 'idle' },
    },
  });
  const calls = [];
  const sendCard = async (input) => {
    calls.push(input);
    return { ok: true, send_status: 'sent' };
  };
  let notifier = new ApprovalFeishuNotifier({ cfg: f.cfg, manager, sendCard });

  await waitUntil(() => notifier.getDiagnostics().notifications.filter((item) => item.status === 'suppressed').length === 7);
  assert.equal(calls.length, 0, 'existing timeout approvals are never replayed at first enable');
  assert.equal(
    notifier.getDiagnostics('task_legacy_0').notifications[0].last_failure,
    'pre_enable_timeout_snapshot',
    'a previously failed historical timeout approval cannot retry during activation',
  );

  const fresh = {
    ...tasks[0],
    id: 'task_future_approval',
    status: 'running',
    conversation_id: 'native_conv_future_approval',
    accepted_native_turn_id: 'turn_future_approval',
    accepted_native_msg_id: 'msg_future_approval',
    aionui_status: {
      ...tasks[0].aionui_status,
      approval_events: [approvalEvent('f'.repeat(24), 'Create a new file')],
    },
  };
  tasks.push(fresh);
  manager.emit('task', manager.view(fresh));
  await waitUntil(() => calls.length === 1);
  // 卡片里的标识用 plain_text 原样展示，不做 Markdown 转义。
  assert.match(JSON.stringify(calls[0].card), /task_future_approval/u);
  assert.equal(notifier.getDiagnostics().notifications.filter((item) => item.status === 'sent').length, 1);

  notifier.close();
  notifier = new ApprovalFeishuNotifier({ cfg: f.cfg, manager, sendCard });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls.length, 1, 'restart restores suppression and does not duplicate the fresh event');
  assert.equal(notifier.getDiagnostics().notifications.filter((item) => item.status === 'suppressed').length, 7);
  notifier.close();
});

test('CLI hard failure has bounded retries and is visible as failed', async (t) => {
  const f = await fixture(t, async () => nativeProgress('waiting_confirmation'), { retryCount: 2 });
  const calls = [];
  const notifier = new ApprovalFeishuNotifier({ cfg: f.cfg, manager: f.manager, runCli: fakeLarkCli(calls, 'failure') });
  const { task } = submit(f.manager, f.workspace, 'notify-cli-failure');
  const item = await waitUntil(() => {
    const found = notifier.getDiagnostics(task.id).notifications[0];
    return found?.status === 'failed' && found.attempts === 3 ? found : null;
  });
  assert.equal(calls.length, 3);
  assert.equal(item.attempts, 3);
  assert.equal(item.last_failure, 'cli_error');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls.length, 3, 'exhausted failure is not retried on every poll');
  notifier.close();
});

test('unknown CLI result is uncertain and never blindly resent', async (t) => {
  const f = await fixture(t, async () => nativeProgress('waiting_confirmation'), { retryCount: 2 });
  const calls = [];
  const notifier = new ApprovalFeishuNotifier({ cfg: f.cfg, manager: f.manager, runCli: fakeLarkCli(calls, 'unknown') });
  const { task } = submit(f.manager, f.workspace, 'notify-cli-unknown');
  const item = await waitUntil(() => {
    const found = notifier.getDiagnostics(task.id).notifications[0];
    return found?.status === 'uncertain' ? found : null;
  });
  assert.equal(calls.length, 1);
  assert.equal(item.last_failure, 'send_result_unknown');
  notifier.close();
});

test('disabled setting sends nothing and MCP diagnostic tool is read-only', async (t) => {
  const f = await fixture(t, async () => nativeProgress('waiting_confirmation'), { enabled: false });
  const calls = [];
  const notifier = new ApprovalFeishuNotifier({ cfg: f.cfg, manager: f.manager, runCli: fakeLarkCli(calls) });
  const { task } = submit(f.manager, f.workspace, 'notify-disabled');
  await waitUntil(() => f.manager.store.get(task.id)?.aionui_status?.awaiting_approval);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls.length, 0);
  assert.equal(notifier.getDiagnostics().enabled, false);
  assert.ok(MCP_TOOLS.some((item) => item.name === 'get_approval_feishu_notifications'));
  const result = await callTool('get_approval_feishu_notifications', { task_id: task.id }, {
    manager: f.manager,
    cfg: f.cfg,
    approvalFeishuNotifier: notifier,
  });
  assert.equal(result.structuredContent.enabled, false);
  assert.equal(result.structuredContent.notifications.length, 0);
  notifier.close();
});

test('omitted notification setting defaults to off', async (t) => {
  const f = await fixture(t, async () => nativeProgress('waiting_confirmation'));
  delete f.cfg.approvalFeishuNotifications;
  const calls = [];
  const notifier = new ApprovalFeishuNotifier({ cfg: f.cfg, manager: f.manager, runCli: fakeLarkCli(calls) });
  const { task } = submit(f.manager, f.workspace, 'notify-default-off');
  await waitUntil(() => f.manager.store.get(task.id)?.aionui_status?.awaiting_approval);
  assert.equal(notifier.getDiagnostics().enabled, false);
  assert.equal(calls.length, 0);
  notifier.close();
});

test('workspace outside the notification allowlist is never sent', async (t) => {
  const f = await fixture(t, async () => nativeProgress('waiting_confirmation'), {
    workspaceAllowlist: ['/explicitly/other/workspace'],
  });
  const calls = [];
  const notifier = new ApprovalFeishuNotifier({ cfg: f.cfg, manager: f.manager, runCli: fakeLarkCli(calls) });
  const { task } = submit(f.manager, f.workspace, 'notify-workspace-blocked');
  await waitUntil(() => f.manager.store.get(task.id)?.aionui_status?.awaiting_approval);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls.length, 0);
  assert.equal(notifier.getDiagnostics(task.id).notifications.length, 0);
  notifier.close();
});

test('unreadable dedupe ledger fails closed without interrupting task monitoring', async (t) => {
  const f = await fixture(t, async () => nativeProgress('waiting_confirmation'));
  await writeFile(path.join(f.cfg.dataDir, 'approval-feishu-notifications.json'), '{bad json', { mode: 0o600 });
  const calls = [];
  const notifier = new ApprovalFeishuNotifier({ cfg: f.cfg, manager: f.manager, runCli: fakeLarkCli(calls) });
  const { task } = submit(f.manager, f.workspace, 'notify-corrupt-ledger');
  await waitUntil(() => f.manager.store.get(task.id)?.aionui_status?.awaiting_approval);
  assert.equal(notifier.getDiagnostics().ledger_status, 'unavailable');
  assert.equal(notifier.getDiagnostics().enabled, false);
  assert.equal(calls.length, 0);
  notifier.close();
});

test('restart converts an interrupted pending send to uncertain without replaying it', async (t) => {
  let current = nativeProgress('waiting_confirmation');
  const f = await fixture(t, async () => current);
  const sendCard = () => new Promise(() => {});
  const notifier = new ApprovalFeishuNotifier({ cfg: f.cfg, manager: f.manager, sendCard });
  const { task } = submit(f.manager, f.workspace, 'notify-crash-window');
  await waitUntil(() => notifier.getDiagnostics(task.id).notifications.length === 1);
  notifier.close();
  const restored = new ApprovalFeishuNotifier({ cfg: f.cfg, manager: f.manager, sendCard: async () => {
    assert.fail('pending send must not be blindly replayed after restart');
  } });
  assert.equal(restored.getDiagnostics(task.id).notifications[0].status, 'uncertain');
  restored.close();
  current = nativeProgress('idle');
  await waitUntil(() => f.manager.store.get(task.id)?.status === 'completed');
});
