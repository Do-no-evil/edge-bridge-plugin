import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { ApprovalFeishuNotifier } from '../src/approval-feishu-notifier.mjs';
import { approvalEventIdFor } from '../src/approval-feishu-card.mjs';

const CID = 'ff1b64aa';
const CALL_ID = 'call_roundtrip_1';
const MSG_ID = 'msg_roundtrip_1';
const SUMMARY = 'Write demo-research/report.md';
// 卡片只投递给固定本人账号，点击也必须来自它。测试里就是同一个固定标识。
const OPERATOR = 'ou_82a868e81a404451223dac691908cea3';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-feishu-card-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'demo-research');
  await mkdir(workspace);
  const cfg = {
    root,
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [workspace],
    execution: { backend: 'aionui' },
    approvalFeishuNotifications: {
      enabled: true,
      cardActions: true,
      cliPath: '/fake/lark-cli',
      pollIntervalMs: 10_000,
      maxWatchMs: 60_000,
      retryCount: 0,
      workspaceAllowlist: [],
    },
  };
  await mkdir(cfg.dataDir, { recursive: true });

  const task = {
    id: 'task_card_1',
    backend: 'aionui',
    status: 'running',
    workspace,
    conversation_id: CID,
    accepted_native_turn_id: 'turn_card_1',
    accepted_native_msg_id: MSG_ID,
    aionui_status: {
      awaiting_approval: true,
      pending_confirmation_count: 1,
      pending_confirmation_count_status: 'observed',
      approval_events: [{
        approval_event_id: approvalEventIdFor(CID, CALL_ID),
        action_summary: SUMMARY,
        risk: 'high-risk-write',
        available_grant_types: ['proceed_once', 'cancel'],
      }],
    },
  };
  const manager = new EventEmitter();
  manager.store = { all: () => [task], get: (id) => (id === task.id ? task : null) };
  manager.view = (value) => ({ task_id: value.id });
  return { cfg, workspace, manager, task };
}

function cardCalls() {
  const sent = [];
  const updated = [];
  const patched = [];
  return {
    sent,
    updated,
    patched,
    sendCard: async (input) => {
      sent.push(input);
      return { ok: true, send_status: 'sent', message_id: 'om_card' };
    },
    updateCard: async (input) => {
      updated.push(input);
      return { ok: true };
    },
    patchCard: async (input) => {
      patched.push(input);
      return { ok: true };
    },
  };
}

/** 只有「已确认回调通道在听」时，通知才会走按钮版卡片。 */
function readyNotifier(f, overrides = {}) {
  const notifier = new ApprovalFeishuNotifier({
    cfg: f.cfg,
    manager: f.manager,
    sendCard: overrides.sendCard,
    updateCard: overrides.updateCard,
    // 测试里绝不能让默认实现真的去 spawn lark-cli。
    patchCard: overrides.patchCard ?? (async () => ({ ok: true })),
    listConfirmations: overrides.listConfirmations ?? (async () => ({
      ok: true,
      items: [{
        call_id: CALL_ID,
        msg_id: MSG_ID,
        title: SUMMARY,
        risk: 'high-risk-write',
        options: ['proceed_once', 'proceed_always_tool', 'cancel'],
      }],
    })),
    confirmRequest: overrides.confirmRequest,
    permissionStore: { load: async () => ({}) },
  });
  notifier.callbackStatus = { state: 'listening' };
  return notifier;
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition timed out');
}

test('approve from the card writes the real grant value to AionUi and rewrites the card', async (t) => {
  const f = await fixture(t);
  const calls = cardCalls();
  const confirms = [];
  const notifier = readyNotifier(f, {
    sendCard: calls.sendCard,
    updateCard: calls.updateCard,
    patchCard: calls.patchCard,
    confirmRequest: async (input) => { confirms.push(input); return { ok: true }; },
  });
  t.after(() => notifier.close());

  await waitFor(() => calls.sent.length === 1);
  const buttons = [];
  const collect = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(collect);
    if (node.tag === 'button') buttons.push(node);
    Object.values(node).forEach(collect);
  };
  collect(calls.sent[0].card);
  assert.equal(buttons.length, 3, 'callback-ready + resolved confirmation => actionable card');

  const approve = buttons.find((b) => b.behaviors[0].value.a === 'approve_once');
  await notifier._handleCardAction({
    action_tag: 'button',
    action_value: approve.behaviors[0].value,
    token: 'tok_123',
    operator_id: OPERATOR,
  });

  assert.equal(confirms.length, 1);
  assert.equal(confirms[0].conversationId, CID);
  assert.equal(confirms[0].callId, CALL_ID);
  assert.equal(confirms[0].msgId, MSG_ID);
  assert.equal(confirms[0].value, 'proceed_once', 'the value must be one the agent actually offered');
  assert.equal(confirms[0].alwaysAllow, false);

  // 回写优先走 message_id（不受「token 只能用两次」限制），token 只作退路。
  assert.equal(calls.patched.length, 1);
  assert.equal(calls.patched[0].message_id, 'om_card');
  assert.match(JSON.stringify(calls.patched[0].card), /已允许这一次/u);

  const record = notifier.getDiagnostics(f.task.id).notifications[0];
  assert.equal(record.decision, 'approve_once');
  assert.equal(record.decision_outcome, 'applied');
  assert.equal(record.card_update, 'updated:message_patch');
});

test('always-allow sets always_allow on the value the agent offered', async (t) => {
  const f = await fixture(t);
  const calls = cardCalls();
  const confirms = [];
  const notifier = readyNotifier(f, {
    sendCard: calls.sendCard,
    updateCard: calls.updateCard,
    patchCard: calls.patchCard,
    confirmRequest: async (input) => { confirms.push(input); return { ok: true }; },
  });
  t.after(() => notifier.close());
  await waitFor(() => calls.sent.length === 1);

  await notifier._handleCardAction({
    action_tag: 'button', token: 't1', operator_id: OPERATOR,
    action_value: { c: CID, k: CALL_ID, m: MSG_ID, a: 'approve_always' },
  });

  assert.deepEqual(confirms.map((c) => [c.value, c.alwaysAllow]), [['proceed_always_tool', true]]);
});

test('deny uses the reject option the agent offered', async (t) => {
  const f = await fixture(t);
  const calls = cardCalls();
  const confirms = [];
  const DENY_CALL = 'call_roundtrip_deny';
  // 用一条独立的审批事件，避免与上面那条「已生效」记录冲突。
  f.task.aionui_status.approval_events = [{
    approval_event_id: approvalEventIdFor(CID, DENY_CALL),
    action_summary: SUMMARY,
    risk: 'high-risk-write',
    available_grant_types: ['proceed_once', 'cancel'],
  }];
  const notifier = readyNotifier(f, {
    sendCard: calls.sendCard,
    updateCard: calls.updateCard,
    patchCard: calls.patchCard,
    listConfirmations: async () => ({
      ok: true,
      items: [{ call_id: DENY_CALL, msg_id: MSG_ID, options: ['proceed_once', 'cancel'] }],
    }),
    confirmRequest: async (input) => { confirms.push(input); return { ok: true }; },
  });
  t.after(() => notifier.close());
  await waitFor(() => calls.sent.length === 1);

  await notifier._handleCardAction({
    action_tag: 'button', token: 't1', operator_id: OPERATOR,
    action_value: { c: CID, k: DENY_CALL, m: MSG_ID, a: 'deny' },
  });

  assert.deepEqual(confirms.map((c) => [c.value, c.alwaysAllow]), [['cancel', false]]);
});

test('a forged value cannot approve a conversation Bridge never notified about', async (t) => {
  const f = await fixture(t);
  const calls = cardCalls();
  let confirmed = 0;
  const notifier = readyNotifier(f, {
    sendCard: calls.sendCard,
    updateCard: calls.updateCard,
    patchCard: calls.patchCard,
    confirmRequest: async () => { confirmed += 1; return { ok: true }; },
  });
  t.after(() => notifier.close());
  await waitFor(() => calls.sent.length === 1);

  const result = await notifier._handleCardAction({
    action_tag: 'button',
    token: 'tok',
    action_value: { a: 'approve_once', c: 'some-other-conv', k: 'call_other' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'not_notified');
  assert.equal(confirmed, 0, 'the approval ledger is the only source of truth');
});

test('clicking a button for a confirmation that is already gone writes nothing', async (t) => {
  const f = await fixture(t);
  const calls = cardCalls();
  let confirmed = 0;
  const notifier = readyNotifier(f, {
    sendCard: calls.sendCard,
    updateCard: calls.updateCard,
    patchCard: calls.patchCard,
    confirmRequest: async () => { confirmed += 1; return { ok: true }; },
  });
  t.after(() => notifier.close());
  await waitFor(() => calls.sent.length === 1);
  // 发卡时确实是可操作卡；点击那一刻待批项已经被处理掉了。
  notifier.listConfirmations = async () => ({ ok: true, items: [] });

  const result = await notifier._handleCardAction({
    action_tag: 'button', token: 'tok', operator_id: OPERATOR,
    action_value: { a: 'approve_once', c: CID, k: CALL_ID, m: MSG_ID },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'confirmation_gone');
  assert.equal(confirmed, 0);
  assert.match(JSON.stringify(calls.patched.at(-1).card), /confirmation_gone/u, 'the card says why nothing happened');
});

test('an option the agent did not offer is refused instead of substituted', async (t) => {
  const f = await fixture(t);
  const calls = cardCalls();
  let confirmed = 0;
  const notifier = readyNotifier(f, {
    sendCard: calls.sendCard,
    updateCard: calls.updateCard,
    patchCard: calls.patchCard,
    confirmRequest: async () => { confirmed += 1; return { ok: true }; },
  });
  t.after(() => notifier.close());
  await waitFor(() => calls.sent.length === 1);
  // 发卡时三个选项都在；点击时 agent 只剩「同意这一次」。
  notifier.listConfirmations = async () => ({ ok: true, items: [{ call_id: CALL_ID, msg_id: MSG_ID, options: ['proceed_once'] }] });

  const result = await notifier._handleCardAction({
    action_tag: 'button', token: 'tok', operator_id: OPERATOR,
    action_value: { a: 'approve_always', c: CID, k: CALL_ID },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'option_unavailable');
  assert.equal(confirmed, 0, 'never invent a "always allow" value');
});

test('a failed write-back is recorded as not applied and shown as such on the card', async (t) => {
  const f = await fixture(t);
  const calls = cardCalls();
  const notifier = readyNotifier(f, {
    sendCard: calls.sendCard,
    updateCard: calls.updateCard,
    patchCard: calls.patchCard,
    confirmRequest: async () => ({ ok: false, reason: 'confirm_rejected', http_status: 409 }),
  });
  t.after(() => notifier.close());
  await waitFor(() => calls.sent.length === 1);

  await notifier._handleCardAction({
    action_tag: 'button', token: 'tok', operator_id: OPERATOR,
    action_value: { a: 'approve_once', c: CID, k: CALL_ID, m: MSG_ID },
  });
  const record = notifier.getDiagnostics(f.task.id).notifications[0];
  assert.equal(record.decision_outcome, 'not_applied');
  assert.equal(record.decision_reason, 'confirm_rejected');
  const card = JSON.stringify(calls.patched.at(-1).card);
  assert.match(card, /审批未送达/u);
  assert.match(card, /confirm_rejected/u);
  assert.match(card, /手动处理/u);
});

test('a failed card write-back records why, not just that it failed', async (t) => {
  // 现场踩过：账本里只有 card_update:'failed'，完全查不出是 token 过期、
  // 卡片不合法还是网络问题，只能靠猜。原因必须落盘。
  const f = await fixture(t);
  const calls = cardCalls();
  const notifier = readyNotifier(f, {
    sendCard: calls.sendCard,
    patchCard: async () => ({ ok: false, error: 'api_200621' }),
    updateCard: async () => ({ ok: false, error: 'api_300030' }),
    confirmRequest: async () => ({ ok: true }),
  });
  t.after(() => notifier.close());
  await waitFor(() => calls.sent.length === 1);

  await notifier._handleCardAction({
    action_tag: 'button', token: 'tok', operator_id: OPERATOR,
    action_value: { a: 'approve_once', c: CID, k: CALL_ID, m: MSG_ID },
  });
  const record = notifier.getDiagnostics(f.task.id).notifications[0];
  assert.equal(record.decision_outcome, 'applied');
  assert.equal(record.card_update, 'failed');
  // 两条路都失败时，报的是最后真正试过的那条（token）的错，方便定位。
  assert.equal(record.card_update_error, 'api_300030');
});

test('a successful card write-back records no error', async (t) => {
  const f = await fixture(t);
  const calls = cardCalls();
  const notifier = readyNotifier(f, {
    sendCard: calls.sendCard, updateCard: calls.updateCard, patchCard: calls.patchCard,
    confirmRequest: async () => ({ ok: true }),
  });
  t.after(() => notifier.close());
  await waitFor(() => calls.sent.length === 1);

  await notifier._handleCardAction({
    action_tag: 'button', token: 'tok', operator_id: OPERATOR,
    action_value: { a: 'approve_once', c: CID, k: CALL_ID, m: MSG_ID },
  });
  const record = notifier.getDiagnostics(f.task.id).notifications[0];
  assert.equal(record.card_update, 'updated:message_patch');
  assert.equal(record.card_update_error, null);
});

test('a redelivered click cannot turn an applied approval into a failure', async (t) => {
  // 现场事故：飞书回调 3 秒内没 ack 会重投同一次点击。第一次已经批准成功、待批项
  // 随之消失，重投时就只剩「读不到待批项」这条路，于是账本被覆盖成
  // confirmation_gone —— 明明批准已经生效，记录却说自己没成功。
  const f = await fixture(t);
  const calls = cardCalls();
  const confirms = [];
  // 第一次点击时 AionUi 还有待批项；之后没了——正是重投看到的景象。
  let itemGone = false;
  const notifier = readyNotifier(f, {
    sendCard: calls.sendCard,
    updateCard: calls.updateCard,
    patchCard: calls.patchCard,
    patchCard: calls.patchCard,
    listConfirmations: async () => ({
      ok: true,
      items: itemGone ? [] : [{ call_id: CALL_ID, msg_id: MSG_ID, options: ['proceed_once', 'proceed_always_tool', 'cancel'] }],
    }),
    confirmRequest: async (input) => { confirms.push(input); return { ok: true, value: input.value }; },
  });
  t.after(() => notifier.close());
  await waitFor(() => calls.sent.length === 1);

  const event = {
    action_tag: 'button', token: 'tok_1', operator_id: OPERATOR,
    action_value: { a: 'approve_once', c: CID, k: CALL_ID, m: MSG_ID },
  };
  await notifier._handleCardAction(event);
  itemGone = true;
  await notifier._handleCardAction({ ...event, token: 'tok_2' });

  assert.equal(confirms.length, 1, 'the redelivery must not try to approve again');
  const record = notifier.getDiagnostics(f.task.id).notifications[0];
  assert.equal(record.decision_outcome, 'applied', 'the fact that it landed is not undone by a redelivery');
  assert.equal(record.decision_reason, null);
  assert.equal(record.applied_value, 'proceed_once');
});

test('a different decision after a landed one is recorded without erasing it', async (t) => {
  const f = await fixture(t);
  const calls = cardCalls();
  const confirms = [];
  let itemGone = false;
  const notifier = readyNotifier(f, {
    sendCard: calls.sendCard,
    updateCard: calls.updateCard,
    patchCard: calls.patchCard,
    patchCard: calls.patchCard,
    listConfirmations: async () => ({
      ok: true,
      items: itemGone ? [] : [{ call_id: CALL_ID, msg_id: MSG_ID, options: ['proceed_once', 'proceed_always_tool', 'cancel'] }],
    }),
    confirmRequest: async (input) => { confirms.push(input); return { ok: true, value: input.value }; },
  });
  t.after(() => notifier.close());
  await waitFor(() => calls.sent.length === 1);

  await notifier._handleCardAction({
    action_tag: 'button', token: 't1', operator_id: OPERATOR, action_value: { a: 'approve_once', c: CID, k: CALL_ID, m: MSG_ID },
  });
  itemGone = true;
  await notifier._handleCardAction({
    action_tag: 'button', token: 't2', operator_id: OPERATOR, action_value: { a: 'deny', c: CID, k: CALL_ID, m: MSG_ID },
  });

  assert.equal(confirms.length, 1, 'the second, contradictory click never reaches AionUi');
  const record = notifier.getDiagnostics(f.task.id).notifications[0];
  assert.equal(record.decision, 'approve_once');
  assert.equal(record.decision_outcome, 'applied');
  assert.equal(record.later_conflicting_click.decision, 'deny', 'but it is not silently dropped either');
});

test('non-button or malformed callbacks are ignored', async (t) => {
  const f = await fixture(t);
  const calls = cardCalls();
  const notifier = readyNotifier(f, { sendCard: calls.sendCard, updateCard: calls.updateCard, patchCard: calls.patchCard });
  t.after(() => notifier.close());
  await waitFor(() => calls.sent.length === 1);

  for (const event of [
    { action_tag: 'select_static', action_value: { a: 'approve_once', c: CID, k: CALL_ID } },
    { action_tag: 'button', action_value: '{not json' },
    { action_tag: 'button', action_value: { a: 'do_something_else', c: CID, k: CALL_ID } },
    { action_tag: 'button', action_value: { a: 'approve_once' } },
  ]) {
    const result = await notifier._handleCardAction(event);
    assert.equal(result.ok, false);
  }
  assert.equal(calls.updated.length, 0);
});
