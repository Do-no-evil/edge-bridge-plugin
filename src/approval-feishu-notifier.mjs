import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isWorkspaceAllowed } from './config.mjs';
import {
  SELF_FEISHU_OPEN_ID,
  sendFeishuSelfCard,
  sendFeishuSelfDraft,
  patchFeishuCardMessage,
  updateFeishuCard,
} from './feishu-send.mjs';
import { atomicWriteJson } from './util.mjs';
import {
  confirmConversationRequest,
  listPendingConfirmations,
  resolveGrantValues,
} from './aionui-confirmations.mjs';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';
import { CardActionListener } from './approval-feishu-callback.mjs';
import { normalizeReportCardActionEvent } from './report-card.mjs';
import {
  CARD_DECISIONS,
  approvalEventIdFor,
  buildApprovalCard,
  buildResultCard,
} from './approval-feishu-card.mjs';

const ACTIVE_NATIVE_STATES = new Set([
  'queued', 'running', 'starting', 'busy', 'restarting', 'in_progress', 'waiting_confirmation',
]);

function shortWorkspace(workspace) {
  const base = path.basename(path.resolve(String(workspace || 'workspace')));
  return base.replace(/[^A-Za-z0-9._-]/gu, '').slice(0, 60) || 'workspace';
}

function validAnchor(task) {
  return task?.backend === 'aionui'
    && typeof task.conversation_id === 'string' && task.conversation_id.length > 0
    && typeof task.accepted_native_turn_id === 'string' && task.accepted_native_turn_id.length > 0
    && typeof task.accepted_native_msg_id === 'string' && task.accepted_native_msg_id.length > 0;
}

/** 卡片上写的有效期；点击时按同一数值真的拦截，不能只写在文案里。 */
const CARD_VALIDITY_MS = 30 * 60 * 1000;
/** 允许的时钟回拨/超前；超出就当时间戳不可信，fail closed。 */
const CARD_CLOCK_SKEW_MS = 5 * 60 * 1000;
const OPERATOR_ID = /^ou_[A-Za-z0-9_-]{1,64}$/u;

function eventIdOf(event) {
  return typeof event?.approval_event_id === 'string' && event.approval_event_id
    ? event.approval_event_id : null;
}

/**
 * 审批详情不可读时的观察锚点。
 *
 * 只用「观察窗口」本身：同一窗口里待批数量的变化不能证明多了一个事件——可能是
 * 同一条的计数抖动，也可能是另一条审批，Bridge 分辨不了。数量一律不参与指纹，
 * 否则每变一次就多一条记录、多一次打扰。一个窗口最多一条非操作性提醒，可点击的
 * 审批不会在详情不可读时出现。
 */
function noDetailAnchor(aionui) {
  return aionui?.approval_observation_id
    || aionui?.approval_wait_started_at
    || aionui?.reconciliation?.approval_wait_started_at
    || 'no_observation';
}

function fingerprintFor(task, event, status) {
  const aionui = task.aionui_status || {};
  // 详情可读时以事件 ID 为准。详情不可读时不能只看 pending_count 就断定「同一个
  // 事件」——把观察窗口一起放进锚点，至少要能区分「换了窗口」和「数量变了」；
  // 数量相同且窗口相同的连续审批无法区分，这是如实保留的边界。
  const approvalAnchor = eventIdOf(event) || noDetailAnchor(aionui);
  return crypto.createHash('sha256')
    .update([task.conversation_id, approvalAnchor, task.accepted_native_turn_id, task.accepted_native_msg_id, status].join('\0'))
    .digest('hex');
}

function approvalEventsFor(aionui) {
  const events = Array.isArray(aionui?.approval_events) ? aionui.approval_events : [];
  if (events.length > 0) return events;
  return [{
    approval_event_id: null,
    risk: 'unavailable',
    action_summary: '',
    details_status: 'unavailable',
    anchor: aionui?.approval_observation_id || aionui?.approval_wait_started_at || null,
  }];
}

/**
 * 把一次 confirm 的结果分成「已生效 / 明确失败 / 结果不明」。
 *
 * `confirm_failed` 是请求发出后拿不到响应（网络异常、超时）——审批可能已经落到
 * AionUi 了。这种结果既不能报成功，也不能当普通失败，必须单独记成 uncertain。
 */
function classifyOutcome(outcome) {
  if (outcome?.ok === true) return 'applied';
  if (outcome?.reason === 'confirm_failed') return 'uncertain';
  return 'not_applied';
}

function defaultState() {
  return {
    version: 1,
    activation_baseline_at: null,
    notifications: {},
    watches: {},
    // 「这条任务为什么没有通知」的落点。_allowed 不合格时以前是静默 return，
    // 台账里零记录，事后无法区分「没触发」和「被策略挡掉」。这里只存任务 ID
    // 和原因码，不存路径、会话内容或任何凭据。
    eligibility: {},
  };
}

const ELIGIBILITY_MAX_ENTRIES = 40;
const ELIGIBILITY_MIN_REWRITE_MS = 60_000;
const ELIGIBILITY_REASONS = new Set([
  'invalid_anchor',
  'workspace_outside_allowed_roots',
  'workspace_not_in_notification_allowlist',
]);

/** Notify the fixed current-user Feishu account about approvals on Bridge-owned tasks. */
export class ApprovalFeishuNotifier {
  constructor({
    cfg,
    manager,
    sendDraft = sendFeishuSelfDraft,
    sendCard = sendFeishuSelfCard,
    updateCard = updateFeishuCard,
    patchCard = patchFeishuCardMessage,
    listConfirmations = listPendingConfirmations,
    confirmRequest = confirmConversationRequest,
    permissionStore = null,
    reportCards = null,
    runCli,
    cliPath = cfg?.approvalFeishuNotifications?.cliPath,
    setIntervalImpl = setInterval,
    clearIntervalImpl = clearInterval,
    now = () => Date.now(),
  }) {
    this.cfg = cfg;
    this.manager = manager;
    this.config = cfg?.approvalFeishuNotifications || {};
    this.enabled = this.config.enabled === true;
    if (this.config.workspaceAllowlist != null
      && (!Array.isArray(this.config.workspaceAllowlist)
        || this.config.workspaceAllowlist.some((workspace) => typeof workspace !== 'string' || !path.isAbsolute(workspace)))) {
      this.enabled = false;
    }
    this.sendDraft = sendDraft;
    this.sendCard = sendCard;
    this.updateCard = updateCard;
    this.patchCard = patchCard;
    this.listConfirmations = listConfirmations;
    this.confirmRequest = confirmRequest;
    this.permissionStore = permissionStore;
    // 日报可编辑卡片的处理方。为 null 时日报卡的回调一律被拒绝，审批卡不受影响。
    this.reportCards = reportCards;
    this.runCli = runCli;
    this.cliPath = cliPath;
    this.setIntervalImpl = setIntervalImpl;
    this.clearIntervalImpl = clearIntervalImpl;
    this.now = now;
    this.intervalMs = Math.max(10_000, Math.min(20_000, Number(this.config.pollIntervalMs) || 15_000));
    this.maxWatchMs = Math.max(this.intervalMs, Math.min(6 * 60 * 60 * 1000, Number(this.config.maxWatchMs) || 6 * 60 * 60 * 1000));
    const configuredRetries = Number(this.config.retryCount);
    this.retryCount = Math.max(0, Math.min(2, Number.isFinite(configuredRetries) ? configuredRetries : 2));
    this.retryBaseMs = Math.max(100, Math.min(5_000, Number(this.config.retryBaseMs) || 500));
    this.file = path.join(cfg.dataDir, 'approval-feishu-notifications.json');
    this.ledgerHealthy = true;
    this.state = null;
    if (fs.existsSync(this.file)) {
      try {
        this.state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      } catch {}
      if (!this.state || this.state.version !== 1 || !this.state.notifications
        || typeof this.state.notifications !== 'object' || Array.isArray(this.state.notifications)) {
        this.ledgerHealthy = false;
        this.enabled = false;
      }
    }
    if (!this.state || this.state.version !== 1 || !this.state.notifications
      || typeof this.state.notifications !== 'object' || Array.isArray(this.state.notifications)) {
      this.state = defaultState();
    }
    if (!this.state.watches || typeof this.state.watches !== 'object' || Array.isArray(this.state.watches)) {
      if (fs.existsSync(this.file)) {
        this.ledgerHealthy = false;
        this.enabled = false;
      }
      this.state.watches = {};
    }
    // 旧台账没有 eligibility 段。它是纯诊断，缺失不算台账损坏，补一个空的即可；
    // 形状不对时同样重置，不让它影响通知本身。
    if (!this.state.eligibility || typeof this.state.eligibility !== 'object'
      || Array.isArray(this.state.eligibility)) {
      this.state.eligibility = {};
    }
    this.inFlight = new Set();
    // 每个「已通知的审批」同时只允许一次点击在处理。并发的第二下既不能覆盖第一个
    // 结果，也不能再发一次审批请求，所以直接拒绝而不是排队。
    this.actionLocks = new Set();
    this.watcherTimers = new Map();
    this.closed = false;
    this.cardActionsEnabled = this.config.cardActions === true;
    this.callbackStatus = { state: this.cardActionsEnabled ? 'idle' : 'disabled' };
    this.listener = null;

    // A crash after recording pending may have happened on either side of the send.
    // Keep it as uncertain; only explicit failed responses are eligible for retry.
    for (const record of Object.values(this.state.notifications)) {
      if (record?.status === 'pending') {
        record.status = 'uncertain';
        record.last_failure = 'process_restarted_during_send';
        record.updated_at = new Date(this.now()).toISOString();
      }
      // 重启前正在写审批端点：请求可能已经落到 AionUi。恢复成「结果不明」，此后
      // 所有远程点击都拒绝，只能回 AionUi 看真实状态。
      if (record?.attempt_state === 'dispatching') {
        record.attempt_state = 'settled_after_restart';
        record.decision_outcome = 'uncertain';
        record.decision_reason = 'process_restarted_during_confirm';
        record.updated_at = new Date(this.now()).toISOString();
      }
    }
    if (this.ledgerHealthy) this._save();

    this.onTask = (taskView) => this._onTask(taskView);
    manager?.on?.('task', this.onTask);
    if (this.enabled && manager?.store?.all) {
      if (!Number.isFinite(Date.parse(this.state.activation_baseline_at || ''))) {
        this._establishActivationBaseline();
      }
      for (const task of manager.store.all()) {
        this._onTask(manager.view(task));
        if (task.status === 'timeout') this._ensureTimeoutWatch(task.id);
      }
    }
  }

  /**
   * 由 serve 显式启动卡片回调消费。
   *
   * 不放在构造函数里：单测与诊断脚本会构造这个对象但不该真的去 spawn 一个
   * 长连接进程；启动时机也应由 Bridge 生命周期决定。
   */
  start() {
    if (!this.enabled || this.closed) return;
    this._startCardListener();
  }

  /**
   * 启动卡片回调消费循环。
   *
   * 回调能不能收到，取决于飞书开发者后台是否订阅了 `card.action.trigger`。没订阅时
   * lark-cli 会在启动阶段就返回 `failed_precondition`；我们把状态记下来，卡片据此
   * 退化成「请去 AionUi 处理」，而不是给一排点了没反应的按钮。
   */
  _startCardListener() {
    if (!this.cardActionsEnabled || this.listener || this.closed) return;
    const cliPath = this.cliPath || path.join(os.homedir(), '.local', 'bin', 'lark-cli');
    this.listener = new CardActionListener({
      cliPath,
      // 只有确认收到过真实事件，卡片才敢放按钮。
      onStatus: (status) => { this.callbackStatus = status; },
      onAction: (event) => this._handleCardAction(event),
      now: this.now,
    });
    this.listener.start();
  }

  _cardActionReady() {
    return this.cardActionsEnabled && this.callbackStatus?.state === 'listening';
  }

  /** 回调 value 里只认这三种决定，其余一律拒绝。 */
  async _handleCardAction(event) {
    event = normalizeReportCardActionEvent(event);
    if (this.closed || event?.action_tag !== 'button') return { ok: false, reason: 'ignored' };
    let value = event.action_value;
    if (value == null && this.reportCards && event.form_value != null
      && this.reportCards.findByMessageId?.(event.message_id)) {
      return this.reportCards.handleAction(event);
    }
    if (typeof value === 'string') {
      if (value.trim() === '') {
        // form 内的提交按钮不带 behaviors，回调的 action_value 是空串。
        value = {};
      } else {
        try {
          value = JSON.parse(value);
        } catch {
          return { ok: false, reason: 'invalid_value' };
        }
      }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, reason: 'invalid_value' };
    }
    // 日报卡与审批卡共用同一条 card.action.trigger 消费连接（同一 EventKey 只允许
    // 一个 consumer）。分流看两处：显式 value.t，以及 form 提交（提交按钮按规范
    // 不带 behaviors，回调里没有 action_value，只有 message_id + form_value）。
    if (value.t === 'report') {
      if (!this.reportCards) return { ok: false, reason: 'report_cards_unavailable' };
      return this.reportCards.handleAction(event, value);
    }
    if (this.reportCards && event.form_value
      && this.reportCards.findByMessageId?.(event.message_id)) {
      return this.reportCards.handleAction(event);
    }
    if (!CARD_DECISIONS.includes(value.a)) {
      return { ok: false, reason: 'invalid_value' };
    }
    // 把飞书实际送来的关键字段原样留一份。现场出现过「用户说点的是『同意这一次』，
    // 账本却记成 approve_always」的情况，没有原始 value 就只能猜。只留定位所需的
    // 几个字段（决定/会话/call_id），不留按钮外的任何内容。
    this._lastCardAction = {
      at: new Date(this.now()).toISOString(),
      a: typeof value.a === 'string' ? value.a.slice(0, 32) : null,
      c: typeof value.c === 'string' ? value.c.slice(0, 64) : null,
      k: typeof value.k === 'string' ? value.k.slice(0, 64) : null,
      m: typeof value.m === 'string' ? value.m.slice(0, 64) : null,
      has_f: typeof value.f === 'string',
      operator_id: typeof event.operator_id === 'string' ? event.operator_id.slice(0, 64) : null,
      action_tag: event.action_tag,
    };
    const conversationId = typeof value.c === 'string' ? value.c : null;
    const callId = typeof value.k === 'string' ? value.k : null;
    if (!conversationId || !callId) return { ok: false, reason: 'invalid_value' };
    const operatorId = typeof event.operator_id === 'string' ? event.operator_id : null;

    // 只处理自己发过通知的会话：卡片 value 可被伪造，不能凭它直接批准任何会话。
    // 账本是唯一权威：会话 + call_id 必须与某条已发出的通知严格对应，fingerprint
    // 只用于交叉核对，不能顶替这条对应关系。
    const records = this._findNotifiedRecords(conversationId, callId, value.f);
    if (records.length === 0) return { ok: false, reason: 'not_notified' };
    const record = records[0];

    // 点击者身份：只认固定本人投递账号（卡片也只发到这个账号）。缺身份、非本人
    // 一律拒绝远程审批，把用户留在 AionUi 本地处理。不根据「第一次是谁点的」学习
    // 任何信任，也不把卡片 value 里的字段当身份。
    if (!operatorId) {
      this._noteRefusedRecord(record, 'operator_missing');
      return { ok: false, reason: 'operator_missing' };
    }
    if (operatorId !== SELF_FEISHU_OPEN_ID) {
      this._noteRefusedRecord(record, 'operator_not_trusted');
      return { ok: false, reason: 'operator_not_trusted' };
    }

    // 飞书回调 3 秒内没 ack 会重投同一次点击。上一次已经批准成功时，重投会看到
    // 「待批项已经没了」而误判成 confirmation_gone，把成功记录覆盖成失败。决定
    // 一旦落到 AionUi 就是既成事实，重投只能回放那个结果，不能改写它。
    if (record.decision_outcome === 'applied') {
      if (record.decision !== value.a) {
        // 已经生效后又来了一个不同的决定：这次点击确实没起作用（待批项早没了），
        // 但不能因此把「已生效」改写成「未生效」——那会让人以为审批丢了。
        record.later_conflicting_click = { decision: value.a, at: new Date(this.now()).toISOString() };
        this._save();
      }
      return { ok: true, reason: 'already_applied', value: record.applied_value || null };
    }
    // 同一记录一次只允许一个点击在处理。并发/重投的第二下直接拒绝：既不能再发
    // 一次审批请求，也不能覆盖第一个结果。锁按事件 ID 取，同一事件的两张历史卡片
    // 也不能同时写同一条待批项。
    //
    // 这一步必须排在「不确定」判断之前：请求飞行期间记录本身就是 uncertain
    // （attempt_state=dispatching），第二下要报「正在处理」，而不是把自己当成
    // 一次已经落定的未知结果。
    const lockKey = record.approval_event_id || record.fingerprint;
    if (this.actionLocks.has(lockKey)) {
      return { ok: false, reason: 'action_in_progress' };
    }
    // 上一次的结果不明（请求发出后没拿到响应）：审批可能已经落到 AionUi。此后
    // 不再接受远程点击——再点一次就可能对同一条待批项重复写入。用户回 AionUi 看
    // 真实状态再处理。
    if (record.decision_outcome === 'uncertain') {
      record.later_click_after_uncertain = {
        decision: value.a,
        at: new Date(this.now()).toISOString(),
      };
      this._save();
      return { ok: false, reason: 'outcome_uncertain' };
    }
    // 同一事件的其他卡片已经落定的结论，对这张卡同样有效。历史双卡里常见「一张
    // 已批准、另一张还没点」或「一张结果不明、另一张还在」；只看被点的那条记录
    // 会把整条事件的安全性判断漏掉。
    const siblings = Object.values(this.state.notifications).filter((item) => (
      item && item !== record
      && item.conversation_id === record.conversation_id
      && item.approval_event_id === record.approval_event_id
      && item.approval_event_id
      && ['sent', 'duplicated'].includes(item.status)
    ));
    const landed = siblings.find((item) => item.decision_outcome === 'applied');
    if (landed) {
      if (landed.decision !== value.a) {
        record.later_conflicting_click = { decision: value.a, at: new Date(this.now()).toISOString() };
        this._save();
      }
      return { ok: true, reason: 'already_applied', value: landed.applied_value || null };
    }
    const unknown = siblings.find((item) => item.decision_outcome === 'uncertain');
    if (unknown) {
      // 同一事件已经有一次「可能写进去了」的尝试：这张卡也不能再远程批准。
      // 把它一起标成不确定，避免下次从这张卡绕过去。
      record.later_click_after_uncertain = {
        decision: value.a,
        at: new Date(this.now()).toISOString(),
        via_sibling: unknown.fingerprint,
      };
      record.decision_outcome = 'uncertain';
      record.decision_reason = 'sibling_outcome_uncertain';
      record.shared_decision_from = unknown.fingerprint;
      this._save();
      return { ok: false, reason: 'outcome_uncertain' };
    }

    this.actionLocks.add(lockKey);
    try {
      return await this._runCardAction(event, record, value, conversationId, callId, operatorId);
    } finally {
      this.actionLocks.delete(lockKey);
    }
  }

  /** 真正执行一次点击；调用方已确认身份、账本对应关系与并发互斥。 */
  async _runCardAction(event, record, value, conversationId, callId, operatorId) {
    const task = this._getTask(record.task_id);
    // 卡片文案承诺 30 分钟有效，这里按同一数值真的拦截。时间戳解析不出、或落在
    // 未来（超出允许的时钟偏差）都不可信——不可信就当作不能远程批准，绝不因为
    // 「算不出过期」而放行。
    const sentAt = Date.parse(record.sent_at || record.created_at || '');
    if (!Number.isFinite(sentAt)) {
      record.timestamp_rejected_at = new Date(this.now()).toISOString();
      record.timestamp_rejected_reason = 'unparsable';
      return this._finishCardAction(event, record, task, value.a, { ok: false, reason: 'card_timestamp_invalid' }, operatorId);
    }
    if (sentAt - this.now() > CARD_CLOCK_SKEW_MS) {
      record.timestamp_rejected_at = new Date(this.now()).toISOString();
      record.timestamp_rejected_reason = 'in_the_future';
      return this._finishCardAction(event, record, task, value.a, { ok: false, reason: 'card_timestamp_invalid' }, operatorId);
    }
    // 恰好 30 分钟不再算「30 分钟内」。
    if (this.now() - sentAt >= CARD_VALIDITY_MS) {
      record.expired_at = new Date(this.now()).toISOString();
      return this._finishCardAction(event, record, task, value.a, { ok: false, reason: 'card_expired' }, operatorId);
    }

    if (!task || !this._allowed(task)) {
      this._noteRefusedRecord(record, 'not_allowed');
      return { ok: false, reason: 'not_allowed' };
    }

    // 只允许「实际发出过可操作按钮」的卡片。详情不可读、回调未开通时发出的提醒
    // 没有按钮；第 1 轮之前的历史记录也没有留下按钮证据。证据不足一律拒绝远程
    // 批准，本地 AionUi 人工审批照旧。
    const offered = record.grant_values;
    const actionable = record.confirmation_actionable === true
      && record.confirmation_call_id === callId
      && offered !== null && typeof offered === 'object' && !Array.isArray(offered);
    if (!actionable) {
      this._noteRefusedRecord(record, 'card_not_actionable');
      return { ok: false, reason: 'card_not_actionable' };
    }
    // 这次点的是不是发卡当时就有的按钮。发卡时没有给出的决定（例如当时的选项里
    // 没有「总是允许」）不能靠构造 value 补出来。
    if (typeof offered[value.a] !== 'string' || offered[value.a].length === 0) {
      return this._finishCardAction(event, record, task, value.a, { ok: false, reason: 'option_unavailable' }, operatorId);
    }

    // 重新读一次 AionUi 的真实待批项：30 分钟内它可能已经被处理、或选项变了。
    const pending = await this.listConfirmations({
      store: this._permissionStore(),
      conversationId,
    });
    if (!pending.ok) {
      return this._finishCardAction(event, record, task, value.a, { ok: false, reason: pending.reason }, operatorId);
    }
    const item = pending.items.find((candidate) => candidate.call_id === callId);
    if (!item) {
      return this._finishCardAction(event, record, task, value.a, { ok: false, reason: 'confirmation_gone' }, operatorId);
    }
    const grants = resolveGrantValues(item.options);
    const grantValue = grants[value.a];
    if (!grantValue) {
      return this._finishCardAction(event, record, task, value.a, { ok: false, reason: 'option_unavailable' }, operatorId);
    }

    // 事件级尝试先落盘，再发请求。请求发出后进程崩溃时，重启必须知道「这条审批
    // 可能已经写进去了」，从而拒绝任何重试；否则同一个待批项会被再写一遍。
    const attemptAt = new Date(this.now()).toISOString();
    record.attempt_state = 'dispatching';
    record.attempt_decision = value.a;
    record.attempt_at = attemptAt;
    record.confirm_attempts = (Number(record.confirm_attempts) || 0) + 1;
    record.decision = value.a;
    record.decision_at = attemptAt;
    record.decision_operator = OPERATOR_ID.test(operatorId) ? operatorId : null;
    record.decision_outcome = 'uncertain';
    record.decision_reason = 'confirm_in_flight';
    if (!this._save()) {
      // 账本写不进去就不能发：发出去之后没有任何记录能证明这次尝试发生过。
      return { ok: false, reason: 'ledger_unwritable' };
    }

    // 待批项自己的 msg_id 是权威。卡片里带的 m 只用于核对，不一致时以 AionUi 为准，
    // 且不把二者混用。
    let outcome;
    try {
      outcome = await this.confirmRequest({
        store: this._permissionStore(),
        conversationId,
        callId,
        msgId: item.msg_id,
        value: grantValue,
        alwaysAllow: value.a === 'approve_always',
      });
    } catch {
      // 抛异常和「请求已发出但没有响应」是同一类事实：不知道写进去没有。必须当场
      // 把尝试标成已落定，否则同一进程内的下一次点击会把它当成还在飞、再发一遍。
      outcome = { ok: false, reason: 'confirm_failed' };
    }
    return this._finishCardAction(event, record, task, value.a, outcome, operatorId);
  }

  _permissionStore() {
    if (!this.permissionStore) this.permissionStore = createPairedSessionStore();
    return this.permissionStore;
  }

  /**
   * 在通知账本里找到「这条会话 + 这个 call_id」对应的记录。
   *
   * 账本里存的是 approval_event_id（conversation + call_id 的摘要），反查必须严格
   * 相等：不同 call_id 的待批项绝不能靠 fingerprint 顶替。`value.f` 只在卡片带了
   * 它的时候用作交叉核对——带了却对不上，说明这张卡不是我们发的，拒绝。
   *
   * 同一事件可能有多条记录（同会话上的两条任务各发过一张卡，历史数据里真实发生
   * 过）。它们指向同一条 AionUi 待批项，所以全部返回，由调用方同步结案。
   */
  _findNotifiedRecords(conversationId, callId, fingerprint) {
    const expectedEventId = approvalEventIdFor(conversationId, callId);
    const candidates = Object.values(this.state.notifications).filter((record) => (
      record
      && record.conversation_id === conversationId
      && record.approval_event_id === expectedEventId
      // 只有确认发出过（sent）的记录才对应一张真实存在的卡片。uncertain 表示
      // 不知道卡片是否送达，fail closed：让用户回 AionUi 处理。
      && record.status === 'sent'
    ));
    if (candidates.length === 0) return [];
    if (typeof fingerprint === 'string' && fingerprint && !candidates.some((record) => record.fingerprint === fingerprint)) {
      return [];
    }
    const matching = typeof fingerprint === 'string' && fingerprint
      ? candidates.filter((record) => record.fingerprint === fingerprint)
      : candidates;
    // 被点的那张卡排在前面：它的 message_id 才是这次要回写的那张。
    return [...matching, ...candidates.filter((record) => !matching.includes(record))];
  }

  /** 被拒绝的点击也要留痕，但不能写成「决定」。 */
  _noteRefusedRecord(record, reason) {
    if (!record) return;
    record.last_refused_action = {
      reason: String(reason).slice(0, 64),
      at: new Date(this.now()).toISOString(),
    };
    this._save();
  }

  async _finishCardAction(event, record, task, decision, outcome, operatorId = null) {
    const verdict = classifyOutcome(outcome);
    // 已生效的决定不可被任何后来者覆盖：重投、冲突点击、迟到的失败都不行。
    if (record.decision_outcome === 'applied') return outcome;
    // 上一次已经是不明结果（请求发出后没拿到响应，或进程在请求飞行期间退出）：
    // 只有本次自己写下的「派发中」标记可以推进它，其它任何调用都不能把它改写成
    // 失败或成功。
    const ownDispatch = record.attempt_state === 'dispatching' && record.decision_reason === 'confirm_in_flight';
    if (record.decision_outcome === 'uncertain' && !ownDispatch) return outcome;
    record.decision = decision;
    record.decision_at = new Date(this.now()).toISOString();
    // 记下是谁点的：同一个 bot 消息可能被多人看到，出问题时「谁批的」是第一现场。
    // 走到这里 operator 已经被校验为固定本人账号。
    record.decision_operator = typeof operatorId === 'string' && OPERATOR_ID.test(operatorId) ? operatorId : null;
    record.decision_outcome = verdict;
    record.decision_reason = verdict === 'applied' ? null : String(outcome?.reason || 'unknown').slice(0, 64);
    // 只结算真的派发过的那次尝试；没走到端点的拒绝不该伪造一个「已尝试」。
    if (record.attempt_state === 'dispatching') record.attempt_state = 'settled';
    if (verdict === 'applied' && typeof outcome.value === 'string') {
      record.applied_value = outcome.value.slice(0, 64);
      record.applied_always_allow = outcome.always_allow === true;
    }
    // 同一事件的其他记录同步结案。applied 与 uncertain 都要共享：只要这个事件已经
    // 有了一次不确定的远程尝试，另一张卡的点击就可能对同一条待批项重复写入，
    // 必须一起拒掉，而不是留一张还能点的卡。
    if (verdict === 'applied' || verdict === 'uncertain') {
      for (const sibling of Object.values(this.state.notifications)) {
        if (sibling === record || sibling?.approval_event_id !== record.approval_event_id) continue;
        if (sibling.conversation_id !== record.conversation_id) continue;
        if (!['sent', 'duplicated'].includes(sibling.status) || sibling.decision_outcome === 'applied') continue;
        if (sibling.decision_outcome === 'uncertain') continue;
        sibling.decision = decision;
        sibling.decision_at = record.decision_at;
        sibling.decision_operator = record.decision_operator;
        sibling.decision_outcome = verdict;
        sibling.decision_reason = record.decision_reason;
        sibling.applied_value = record.applied_value ?? null;
        sibling.applied_always_allow = record.applied_always_allow === true;
        sibling.shared_decision_from = record.fingerprint;
      }
    }
    this._save();
    await this._writeBackCard(event, record, task, decision, outcome);
    return outcome;
  }

  /**
   * 把结果写回那张卡片。
   *
   * 优先按 message_id 走 messages.patch：它不依赖回调带回的延迟 token（30 分钟、
   * 只能用两次），重复回调把 token 用掉了也照样能写。只有拿不到 message_id 时才
   * 退回 token 那条路。写回失败不影响审批结果，所以只记账不抛错。
   */
  async _writeBackCard(event, record, task, decision, outcome) {
    const card = buildResultCard({
      task,
      event: { action_summary: record.action_summary, risk: record.risk },
      decision,
      outcome,
      at: record.decision_at,
    });
    const cliOptions = {
      ...(this.runCli ? { runCli: this.runCli } : {}),
      ...(this.cliPath ? { cliPath: this.cliPath } : {}),
    };
    let updated = { ok: false, error: 'no_route' };
    let route = null;
    if (typeof record.message_id === 'string' && record.message_id) {
      route = 'message_patch';
      updated = await this.patchCard({ message_id: record.message_id, card }, cliOptions);
    }
    if (updated?.ok !== true && typeof event?.token === 'string' && event.token) {
      // Card 1.0 才需要 open_ids；2.0 传了反而可能被拒，所以只在有 operator 时带。
      const openIds = typeof event.operator_id === 'string' && event.operator_id.startsWith('ou_')
        ? [event.operator_id] : undefined;
      const viaToken = await this.updateCard(
        { token: event.token, card, ...(openIds ? { open_ids: openIds } : {}) },
        cliOptions,
      );
      if (viaToken?.ok === true) route = 'update_token';
      updated = viaToken;
    }
    // 只存 'failed' 会让你永远查不出为什么失败（token 过期 / 卡片不合法 /
    // 网络）。原因必须留在账本里，否则每次只能靠猜。
    record.card_update = updated?.ok === true ? `updated:${route}` : 'failed';
    record.card_update_error = updated?.ok === true ? null : String(updated?.error || 'unknown').slice(0, 64);
    this._save();
  }

  _save() {
    if (!this.ledgerHealthy) return false;
    try {
      atomicWriteJson(this.file, this.state);
      return true;
    } catch {
      this.ledgerHealthy = false;
      this.enabled = false;
      return false;
    }
  }

  _getTask(taskId) {
    return this.manager?.store?.get?.(taskId) || null;
  }

  _establishActivationBaseline() {
    const baselineAt = new Date(this.now()).toISOString();
    this.state.activation_baseline_at = baselineAt;
    for (const task of this.manager.store.all()) {
      if (task?.status !== 'timeout' || !this._allowed(task)
        || task.aionui_status?.awaiting_approval !== true) continue;
      for (const event of approvalEventsFor(task.aionui_status)) {
        const fingerprint = fingerprintFor(task, event, 'waiting');
        const existing = this.state.notifications[fingerprint];
        if (existing) {
          if (existing.status === 'failed') {
            existing.status = 'suppressed';
            existing.updated_at = baselineAt;
            existing.last_failure = 'pre_enable_timeout_snapshot';
          }
          continue;
        }
        this.state.notifications[fingerprint] = {
          fingerprint,
          task_id: task.id,
          conversation_id: task.conversation_id,
          workspace: shortWorkspace(task.workspace),
          approval_event_id: event?.approval_event_id || null,
          status: 'suppressed',
          attempts: 0,
          created_at: baselineAt,
          updated_at: baselineAt,
          last_attempt_at: null,
          last_failure: 'pre_enable_timeout_snapshot',
        };
      }
    }
    this._save();
  }

  /**
   * 这条任务为什么能/不能被通知。返回原因码，不返回路径。
   *
   * 分成两个层次说清楚，是因为它们由两份不同配置决定，现场最容易被混为一谈：
   *   - `allowedWorkspaceRoots` / 会话范围授权：Bridge 准不准这个目录干活；
   *   - `approvalFeishuNotifications.workspaceAllowlist`：准不准为这个目录发飞书。
   * 后者非空时是精确匹配，不是前缀覆盖。范围授权（`aionuiConversationScope`）
   * 明确不绕过它。
   */
  _eligibility(task) {
    try {
      if (!validAnchor(task)) return { allowed: false, reason: 'invalid_anchor' };
      if (!this.cfg?.allowedWorkspaceRoots) {
        return { allowed: false, reason: 'workspace_outside_allowed_roots' };
      }
      const coveredByRoots = isWorkspaceAllowed(this.cfg, task.workspace);
      const configured = this.config.workspaceAllowlist;
      const allowlist = Array.isArray(configured) ? configured : [];
      const workspace = path.resolve(String(task?.workspace || ''));
      const exactMatch = allowlist.some((item) => workspace === path.resolve(item));
      const allowlistPass = allowlist.length === 0 || exactMatch;
      // 细项只用于诊断：哪一层挡住的，以及白名单条目数。不含任何路径。
      const evidence = {
        covered_by_allowed_roots: coveredByRoots,
        exact_allowlist_match: exactMatch,
        allowlist_entries: allowlist.length,
      };
      if (!coveredByRoots) return { allowed: false, reason: 'workspace_outside_allowed_roots', evidence };
      if (!allowlistPass) {
        return { allowed: false, reason: 'workspace_not_in_notification_allowlist', evidence };
      }
      return { allowed: true, reason: null, evidence };
    } catch {
      return { allowed: false, reason: 'workspace_outside_allowed_roots' };
    }
  }

  _allowed(task) {
    return this.enabled && this._eligibility(task).allowed;
  }

  /**
   * 把「这次为什么没通知」落到台账里。
   *
   * 只在原因变化、或同一原因已超过一分钟时才写盘：这是每轮轮询都会走到的路径，
   * 不能每次都重写台账。记录里只有任务 ID、原因码和几个布尔值，没有路径、会话
   * 内容或凭据。
   */
  _noteEligibility(task, verdict) {
    const taskId = task?.id;
    if (!taskId || verdict.allowed) return;
    const existing = this.state.eligibility[taskId];
    const at = new Date(this.now()).toISOString();
    const sameReason = existing?.reason === verdict.reason;
    const lastAt = Date.parse(existing?.checked_at || '');
    if (sameReason && Number.isFinite(lastAt) && this.now() - lastAt < ELIGIBILITY_MIN_REWRITE_MS) {
      // 同一原因还在持续：只在内存里加计数，不写盘。
      existing.observations = (Number(existing.observations) || 0) + 1;
      if (verdict.evidence) existing.evidence = verdict.evidence;
      return;
    }
    this.state.eligibility[taskId] = {
      reason: ELIGIBILITY_REASONS.has(verdict.reason) ? verdict.reason : 'workspace_outside_allowed_roots',
      checked_at: at,
      observations: sameReason ? (Number(existing.observations) || 0) + 1 : 1,
      workspace: shortWorkspace(task.workspace),
      // 只记可对上的审批事件数，用来区分「没触发」和「被挡掉」。
      approval_events: approvalEventsFor(task.aionui_status || {}).length,
      ...(verdict.evidence ? { evidence: verdict.evidence } : {}),
    };
    const entries = Object.entries(this.state.eligibility)
      .sort((a, b) => String(b[1]?.checked_at || '').localeCompare(String(a[1]?.checked_at || '')));
    for (const [id] of entries.slice(ELIGIBILITY_MAX_ENTRIES)) delete this.state.eligibility[id];
    this._save();
  }

  /** 合格后撤掉旧的拒绝记录，免得留下「其实早就能发了」的陈旧原因。 */
  _clearEligibility(task) {
    const taskId = task?.id;
    if (!taskId || !this.state.eligibility[taskId]) return;
    delete this.state.eligibility[taskId];
    this._save();
  }

  _onTask(taskView) {
    if (!this.enabled || this.closed || !taskView?.task_id) return;
    const task = this._getTask(taskView.task_id);
    if (!task) return;
    // 只有未结束的任务才可能带着待批项。已结束的任务不记拒绝原因——那会给每条
    // 完成的任务留一条噪声记录，反而埋掉真正需要看的那条。
    if (!['running', 'timeout'].includes(task.status)) return;
    const verdict = this._eligibility(task);
    if (!verdict.allowed) {
      this._noteEligibility(task, verdict);
      return;
    }
    this._clearEligibility(task);
    const aionui = task.aionui_status || {};
    if (aionui.awaiting_approval !== true) {
      if (task.status === 'timeout') this._ensureTimeoutWatch(task.id);
      return;
    }
    const pendingCount = aionui.pending_confirmation_count_status === 'unavailable'
      ? null
      : Number.isSafeInteger(aionui.pending_confirmation_count)
        ? aionui.pending_confirmation_count : null;
    // Old timeout snapshots are seeded as suppressed at first enable. A later
    // approval with a different event fingerprint remains eligible for delivery.
    for (const event of approvalEventsFor(aionui)) this._enqueue(task, event, pendingCount);
    if (task.status === 'timeout') this._ensureTimeoutWatch(task.id);
  }

  _enqueue(task, event, pendingCount) {
    const fingerprint = fingerprintFor(task, event, task.aionui_status?.awaiting_approval ? 'waiting' : 'not_waiting');
    let record = this.state.notifications[fingerprint];
    if (record) {
      if (record.status === 'failed' && record.attempts <= this.retryCount && !this.inFlight.has(fingerprint)) {
        void this._deliver(task, event, pendingCount, fingerprint, record);
      }
      return;
    }
    const aionui = task.aionui_status || {};
    const observationId = aionui.approval_observation_id
      || aionui.approval_wait_started_at
      || aionui.reconciliation?.approval_wait_started_at
      || null;
    const eventId = eventIdOf(event);
    // 同一真实会话上的同一个审批事件只发一张卡。
    //
    // 详情可读时按「会话 + 事件 ID」跨任务去重：两条任务共用会话、各自锚定同一
    // turn 时，fingerprint 因 turn/msg 不同而不同；若都发，就会有两张卡指向同一条
    // 待批项，而点击只能结案其中一条记录。
    //
    // 详情不可读时没有事件 ID，退化为「会话 + 观察窗口」去重。这里绝不假设
    // 「计数不同就是另一个事件」——同一窗口里数量相同或不同的连续审批无法区分，
    // 只保证不重复打扰；卡片本身也不给按钮（见 _resolveConfirmation）。
    const primary = Object.values(this.state.notifications).find((item) => (
      item && item.conversation_id === task.conversation_id
      && ['pending', 'sent', 'uncertain'].includes(item.status)
      && (eventId
        ? item.approval_event_id === eventId
        : item.approval_event_id === null && observationId && item.observation_id === observationId)
    ));
    if (primary) {
      this.state.notifications[fingerprint] = {
        fingerprint,
        task_id: task.id,
        conversation_id: task.conversation_id,
        workspace: shortWorkspace(task.workspace),
        approval_event_id: eventId,
        action_summary: typeof event?.action_summary === 'string' ? event.action_summary.slice(0, 240) : null,
        risk: typeof event?.risk === 'string' ? event.risk.slice(0, 64) : null,
        details_status: eventId ? (event?.details_status || null) : 'unavailable',
        observation_id: observationId,
        status: 'duplicated',
        deduplicated_to: primary.fingerprint,
        attempts: 0,
        created_at: new Date(this.now()).toISOString(),
        updated_at: new Date(this.now()).toISOString(),
        last_attempt_at: null,
        last_failure: null,
      };
      // 先发的那条记下还有哪些任务观测到同一事件，点击时一起结案。
      primary.shared_tasks = [...new Set([...(primary.shared_tasks || []), task.id])];
      this._save();
      return;
    }
    record = {
      fingerprint,
      task_id: task.id,
      conversation_id: task.conversation_id,
      workspace: shortWorkspace(task.workspace),
      approval_event_id: eventId,
      action_summary: typeof event?.action_summary === 'string' ? event.action_summary.slice(0, 240) : null,
      risk: typeof event?.risk === 'string' ? event.risk.slice(0, 64) : null,
      details_status: event?.details_status || (eventId ? null : 'unavailable'),
      observation_id: observationId,
      status: 'pending',
      attempts: 0,
      created_at: new Date(this.now()).toISOString(),
      updated_at: new Date(this.now()).toISOString(),
      last_attempt_at: null,
      last_failure: null,
    };
    // 详情恢复后正确关联：同一观察窗口里先发过「详情不可读」的非操作性提醒时，
    // 新记录指向它，旧记录也指向新记录。两条都在账本里，可看出是一次审批的
    // 两个阶段，不是两次审批。
    if (eventId) {
      const placeholder = Object.values(this.state.notifications).find((item) => (
        item && item !== record
        && item.conversation_id === task.conversation_id
        && item.approval_event_id === null
        && ['sent', 'uncertain', 'pending'].includes(item.status)
        && !item.decision_outcome
        && observationId && item.observation_id === observationId
      ));
      if (placeholder) {
        record.supersedes = placeholder.fingerprint;
        placeholder.superseded_by = fingerprint;
        placeholder.superseded_at = new Date(this.now()).toISOString();
      }
    }
    this.state.notifications[fingerprint] = record;
    if (!this._save()) return;
    void this._deliver(task, event, pendingCount, fingerprint, record);
  }

  /**
   * 为某条审批找到 AionUi 里真实存在的待批项。
   *
   * 只有拿到 call_id，卡片才能给按钮；否则给了也是点了没用的。事件 ID 由
   * conversation + call_id 摘要而来，所以能反查回具体那一条。
   */
  async _resolveConfirmation(task, event) {
    if (!this.cardActionsEnabled) return { confirmation: null, reason: 'card_actions_disabled' };
    const wanted = event?.approval_event_id;
    // 审批详情不可读时没有事件 ID，也就无法把卡片按钮绑定到「实际那一条待批
    // 事项」。此时不读也不猜待批列表：只发一条非操作性的提醒，让用户回 AionUi。
    if (!wanted) return { confirmation: null, reason: 'details_unavailable' };
    const pending = await this.listConfirmations({
      store: this._permissionStore(),
      conversationId: task.conversation_id,
    });
    if (!pending.ok) return { confirmation: null, reason: pending.reason };
    const match = pending.items.find((item) => approvalEventIdFor(task.conversation_id, item.call_id) === wanted);
    if (!match) return { confirmation: null, reason: 'confirmation_not_found' };
    return { confirmation: match, reason: null };
  }

  async _deliver(task, event, pendingCount, fingerprint, record) {
    if (this.inFlight.has(fingerprint) || this.closed) return;
    this.inFlight.add(fingerprint);
    const idempotencyKey = `approval_${fingerprint.slice(0, 40)}`;
    try {
      const resolved = await this._resolveConfirmation(task, event);
      record.confirmation_call_id = resolved.confirmation?.call_id || null;
      record.confirmation_source = resolved.confirmation ? 'aionui_confirmations' : 'unavailable';
      record.confirmation_reason = resolved.reason;
      // 这张卡片是否真的带出了可操作按钮，以及当时提供了哪些决定。点击时据此
      // 判断「这次点击对应的按钮确实发出去过」——没有这份证据的历史记录不能远程
      // 批准，只能回 AionUi 手动处理。
      //
      // 只读一次回调状态并同时用于记账和渲染：分两次读，中间通道掉线就会出现
      // 「账本说有按钮、卡片其实没有」的不一致。
      const callbackReady = this._cardActionReady();
      record.confirmation_actionable = callbackReady && Boolean(resolved.confirmation?.call_id);
      record.grant_values = resolved.confirmation
        ? resolveGrantValues(resolved.confirmation.options) : null;
      for (let attempt = record.attempts || 0; attempt <= this.retryCount; attempt += 1) {
        record.status = 'pending';
        record.attempts = attempt + 1;
        record.last_attempt_at = new Date(this.now()).toISOString();
        record.updated_at = record.last_attempt_at;
        record.last_failure = null;
        if (!this._save()) return;
        let result;
        try {
          result = await this.sendCard({
            card: buildApprovalCard({
              task,
              event,
              pendingCount,
              confirmation: resolved.confirmation,
              confirmationReason: resolved.reason,
              fingerprint,
              callbackReady,
              validityMinutes: Math.round(CARD_VALIDITY_MS / 60_000),
            }),
            idempotency_key: idempotencyKey,
          }, {
            ...(this.runCli ? { runCli: this.runCli } : {}),
            ...(this.cliPath ? { cliPath: this.cliPath } : {}),
            timeoutMs: 15_000,
          });
        } catch {
          result = { ok: false, send_status: 'unknown', error: 'send_exception' };
        }
        if (result?.ok === true && result.send_status === 'sent') {
          record.status = 'sent';
          record.last_failure = null;
          // 卡片有效期从「确认送达」起算。点击时按同一个数值真的拦截。
          record.sent_at = new Date(this.now()).toISOString();
          // 存下 message_id：回写结果卡用它（messages.patch），不依赖只能用两次的
          // 延迟 token，重复回调里也不会因为前一次用掉了 token 而写不回去。
          record.message_id = typeof result.message_id === 'string' ? result.message_id : null;
          record.updated_at = new Date(this.now()).toISOString();
          this._save();
          return;
        }
        if (result?.send_status === 'unknown') {
          record.status = 'uncertain';
          record.last_failure = 'send_result_unknown';
          record.updated_at = new Date(this.now()).toISOString();
          this._save();
          return;
        }
        record.status = 'failed';
        record.last_failure = typeof result?.error === 'string' && /^[a-z0-9_:-]{1,64}$/u.test(result.error)
          ? result.error : 'cli_send_failed';
        record.updated_at = new Date(this.now()).toISOString();
        if (!this._save()) return;
        if (attempt < this.retryCount) {
          await new Promise((resolve) => setTimeout(resolve, this.retryBaseMs * (2 ** attempt)));
          if (this.closed) return;
        }
      }
    } finally {
      this.inFlight.delete(fingerprint);
    }
  }

  _ensureTimeoutWatch(taskId) {
    if (!this.enabled || this.closed || this.watcherTimers.has(taskId)) return;
    const task = this._getTask(taskId);
    if (!this._allowed(task) || task.status !== 'timeout' || !validAnchor(task)) return;
    const existing = this.state.watches[taskId];
    if (existing && existing.status !== 'watching') return;
    const startedAt = Number(existing?.started_at) || this.now();
    if (!existing) {
      this.state.watches[taskId] = { started_at: startedAt, status: 'watching' };
      this._save();
    }
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        if (this.closed || this.now() - startedAt >= this.maxWatchMs) {
          this._stopWatch(taskId, this.closed ? 'closed' : 'max_duration');
          return;
        }
        const current = this._getTask(taskId);
        if (!this._allowed(current) || current.status !== 'timeout') {
          this._stopWatch(taskId, 'task_changed');
          return;
        }
        try {
          const updated = await this.manager.reconcileTimedOutAionUiTask(taskId);
          const reconciliation = updated?.aionui_status?.reconciliation;
          const state = String(reconciliation?.runtime_state || '').toLowerCase();
          if (reconciliation?.status === 'late_completed'
            || (state && state !== 'unknown' && !ACTIVE_NATIVE_STATES.has(state))) {
            this._stopWatch(taskId, 'native_turn_inactive');
            return;
          }
          if (reconciliation?.status === 'awaiting_approval') {
            this._onTask(this.manager.view(updated));
          }
        } catch {
          // Read-only progress is retried on the next bounded tick.
        }
      } finally {
        running = false;
      }
    };
    const timer = this.setIntervalImpl(() => { void tick(); }, this.intervalMs);
    timer?.unref?.();
    this.watcherTimers.set(taskId, timer);
    void tick();
  }

  _stopWatch(taskId, status) {
    const timer = this.watcherTimers.get(taskId);
    if (timer) this.clearIntervalImpl(timer);
    this.watcherTimers.delete(taskId);
    if (this.state.watches[taskId]) {
      this.state.watches[taskId].status = status;
      this.state.watches[taskId].stopped_at = new Date(this.now()).toISOString();
      this._save();
    }
  }

  getDiagnostics(taskId = null) {
    const items = Object.values(this.state.notifications)
      .filter((item) => !taskId || item.task_id === taskId)
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
      .map((item) => ({
        task_id: item.task_id,
        conversation_id: item.conversation_id,
        workspace: item.workspace,
        approval_event_id: item.approval_event_id,
        fingerprint: item.fingerprint,
        status: item.status,
        attempts: item.attempts,
        created_at: item.created_at,
        last_attempt_at: item.last_attempt_at,
        updated_at: item.updated_at,
        last_failure: item.last_failure,
        confirmation_call_id: item.confirmation_call_id || null,
        confirmation_source: item.confirmation_source || null,
        confirmation_reason: item.confirmation_reason || null,
        confirmation_actionable: item.confirmation_actionable === true,
        offered_decisions: item.grant_values && typeof item.grant_values === 'object'
          ? Object.keys(item.grant_values).filter((key) => typeof item.grant_values[key] === 'string')
          : null,
        decision: item.decision || null,
        decision_at: item.decision_at || null,
        decision_outcome: item.decision_outcome || null,
        decision_reason: item.decision_reason || null,
        applied_value: item.applied_value || null,
        applied_always_allow: item.applied_always_allow === true,
        decision_operator: item.decision_operator || null,
        later_conflicting_click: item.later_conflicting_click || null,
        later_click_after_uncertain: item.later_click_after_uncertain || null,
        last_refused_action: item.last_refused_action || null,
        sent_at: item.sent_at || null,
        expired_at: item.expired_at || null,
        timestamp_rejected_at: item.timestamp_rejected_at || null,
        timestamp_rejected_reason: item.timestamp_rejected_reason || null,
        attempt_state: item.attempt_state || null,
        attempt_decision: item.attempt_decision || null,
        attempt_at: item.attempt_at || null,
        confirm_attempts: Number(item.confirm_attempts) || 0,
        details_status: item.details_status || null,
        deduplicated_to: item.deduplicated_to || null,
        shared_tasks: item.shared_tasks || null,
        shared_decision_from: item.shared_decision_from || null,
        supersedes: item.supersedes || null,
        superseded_by: item.superseded_by || null,
        message_id: item.message_id || null,
        card_update: item.card_update || null,
        card_update_error: item.card_update_error || null,
      }));
    return {
      enabled: this.enabled,
      mode: !this.ledgerHealthy ? 'ledger_unavailable' : this.enabled ? 'self_feishu_cli' : 'off',
      ledger_status: this.ledgerHealthy ? 'available' : 'unavailable',
      card_actions: {
        enabled: this.cardActionsEnabled,
        ready: this._cardActionReady(),
        ...this.callbackStatus,
        last_action: this._lastCardAction || null,
      },
      watched_timeout_tasks: Object.entries(this.state.watches)
        .filter(([, value]) => value.status === 'watching')
        .map(([id, value]) => ({ task_id: id, started_at: new Date(value.started_at).toISOString() })),
      // 「为什么没有通知」：只按任务 ID 给出原因码和布尔证据，不含路径。有这条
      // 「台账零记录」才能区分是没触发还是被策略挡掉。
      eligibility: Object.entries(this.state.eligibility || {})
        .filter(([id]) => !taskId || id === taskId)
        .map(([id, value]) => ({ task_id: id, ...value }))
        .sort((a, b) => String(b.checked_at || '').localeCompare(String(a.checked_at || ''))),
      notifications: items,
    };
  }

  close() {
    this.closed = true;
    this.manager?.off?.('task', this.onTask);
    this.listener?.close();
    this.listener = null;
    for (const timer of this.watcherTimers.values()) {
      if (timer) this.clearIntervalImpl(timer);
    }
    // Keep persisted watch records in 'watching' state so a new Bridge process
    // resumes the same bounded observation window after restart.
    this.watcherTimers.clear();
  }
}
