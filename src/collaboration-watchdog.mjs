/**
 * ChatGPT ↔ AionUi 多轮协同的停摆提醒。
 *
 * 要解决的问题：ChatGPT 回完一轮之后可能不再派发下一轮，也可能停在一个只有
 * 用户才能回答的问题上。用户在别处做事，不知道这边停了。已有的飞书通知只覆盖
 * 「AionUi 等待权限审批」，那是另一件事，不能拿它冒充协同停摆。
 *
 * 这个模块**不猜** ChatGPT 在想什么，只做四件事：
 *
 *   1. 接收监控意图：submit_task 里明确写 `collaboration_watch: true` 的任务在
 *      派发时自动登记 `continuation_expected`；后续 `parent_task_id` 续派在同一
 *      绑定代际内自动继承同一意图。普通单次任务（没写这个字段）永不提醒。
 *   2. 接收显式状态登记（MCP `report_collaboration_state`），身份必须来自真实
 *      task_id 与已核验的绑定代际；跨绑定、上一代、或下一轮其实已经派发的写入
 *      一律拒绝。这是 ChatGPT 主动收束（completed / paused）的入口。
 *   3. 由 Bridge 自己的后台节拍复核登记与自动监控的当前状态（绑定还在不在、
 *      子任务有没有起来、审批是不是已经由既有通知覆盖、回复是不是还在生成），
 *      到点才提醒一次。
 *   4. 提醒只发一张卡片：对话链接、可信标题、项目/任务 ID、阶段、已等待时长，
 *      以及 ChatGPT 明确写出、要求用户决定的那一句话。不转发原始 prompt、附件、
 *      会话正文，也不替你批准或决定。
 *
 * 判定上的硬规则：
 *   - 没有监控意图、也没有登记，就永远不提醒。旧任务保持沉默。
 *   - `completed` / `paused` 是正常收束与主动暂停，不提醒。
 *   - `continuation_expected` 必须超过宽限期、且当前阶段确实没有推进才提醒。
 *     宽限从**当前阶段开始**算（Agent 结束、回传送达、回复出现），不是从任务
 *     创建算——跑了两小时的任务刚结束不该立刻被当成停摆。
 *   - 回复正在生成（扩展报 reply_complete=false）不算停摆，只等；是否回完无法
 *     确认时按不确定处理，走宽限后才提醒。
 *   - `late_completed` 只证明 Agent 回合结束，不证明回传送达、更不证明 ChatGPT
 *     已经收工。它按因果链的真实阶段处理，不当作「正常完成」直接消账。
 *   - 失败/取消的子任务不算续派证据：它自己有监控记录就交给它；没有的话这条链
 *     继续监控并按「下一轮失败」提醒，不会永久静默。
 *   - 每个（对话, 绑定代际, 任务, 状态）只提醒一次，不循环催促。
 *   - 重启时正在发送的那条按「结果不明」处理，不重发。
 *   - 台账读坏或写失败一律 fail closed：不发、返回真实的未记录。
 *   - 提醒开关默认关闭；关闭期间的历史登记在重新开启后不补发，除非重新登记。
 *
 * 真正睡眠/断网/进程停机期间无法保证实时，恢复后靠节拍补算；补算只按当前
 * 事实判断，不会因为「算出来该发了」就重复发已经发过的那一条。
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, readJsonSafe } from './util.mjs';
import { sendFeishuSelfCard } from './feishu-send.mjs';
import { isWorkspaceAllowed } from './config.mjs';

export const COLLABORATION_STATES = Object.freeze([
  'continuation_expected',
  'waiting_user',
  'completed',
  'paused',
]);

const ALERT_STATES = new Set(['continuation_expected', 'waiting_user']);
const TRANSIENT_BINDING = new Set(['binding_registry_unavailable', 'binding_lookup_failed']);
// 子任务失败/取消：这一轮没有继续。「timeout」不算——它可能是 late_completed，
// 只是 Bridge 还不知道，按「未定」处理。
const DEAD_CHILD_STATUSES = new Set(['cancelled', 'failed']);
const CHAT_ID_RE = /^[A-Za-z0-9_-]{8,128}$/u;
const TASK_ID_RE = /^[A-Za-z0-9_-]{4,128}$/u;
const MAX_QUESTION_CHARS = 300;
const MAX_SUMMARY_CHARS = 300;
const MAX_LABEL_CHARS = 60;
const MAX_RECORDS = 500;
const MAX_ALERTS = 2000;
const SEND_TIMEOUT_MS = 15_000;

function isChatId(value) {
  return typeof value === 'string' && CHAT_ID_RE.test(value)
    && !['__proto__', 'constructor', 'prototype'].includes(value);
}

function clip(value, max = MAX_QUESTION_CHARS) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function escapeMarkdown(value) {
  return String(value ?? '')
    .replace(/\\/gu, '\\\\')
    .replace(/([*_`[\]<>])/gu, '\\$1');
}

function emptyState() {
  return {
    version: 1,
    // 只有本模块自己的登记与提醒。不碰审批台账、回传台账或绑定台账。
    records: {},
    alerts: {},
    was_enabled: false,
    activation_baseline_at: null,
  };
}

function shortConversationLabel(chatId) {
  const id = String(chatId || '');
  return id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

function shortTaskLabel(taskId) {
  const id = String(taskId || '');
  // task_20261127T010000_aaaaaa → 20261127T010000_aaaaaa，卡片上不必重复前缀。
  const bare = id.startsWith('task_') ? id.slice(5) : id;
  return bare.length > 22 ? `${bare.slice(0, 12)}…${bare.slice(-6)}` : bare;
}

function stageText(stage) {
  switch (stage) {
    case 'waiting_user':
      return '轮到你来决定，ChatGPT 在等你的答复';
    case 'agent_done_return_missing':
      return 'Agent 已结束，回传还没送达';
    case 'return_delivered_no_reply':
      return '回传已送达，还没看到 ChatGPT 回复';
    case 'replied_no_continuation':
      return 'ChatGPT 已回复，但没有继续派发下一轮';
    case 'chatgpt_streaming':
      return 'ChatGPT 正在生成回复';
    case 'reply_status_uncertain':
      return '回传已送达，ChatGPT 是否已回完无法确认';
    case 'return_uncertain':
      return '回传结果不明，需要人核对';
    case 'agent_status_uncertain':
      return 'Agent 状态无法确认（执行端超时）';
    case 'turn_failed':
      return 'Agent 本轮失败或中断';
    case 'continuation_failed':
      return '下一轮任务失败或取消，协作没有继续';
    case 'awaiting_approval':
      return 'AionUi 正在等一次人工批准';
    case 'agent_still_running':
      return 'Agent 仍在执行';
    default:
      return '没有观察到下一轮派发';
  }
}

/**
 * 提醒卡片。字段是白名单式的，只放下面这些内容：
 * 对话链接、可信标题（扩展亲眼看到的页面标题）、项目/任务 ID、阶段、已等待分钟数、
 * 调用方显式给出的一句短标签，以及 waiting_user 时要求用户回答的那句话。
 */
export function buildCollaborationStallCard({
  state,
  stage = null,
  chatgptConversationId,
  projectKey = null,
  taskId,
  waitedMinutes = 0,
  question = null,
  label = null,
  conversationTitle = null,
}) {
  const chatUrl = `https://chatgpt.com/c/${chatgptConversationId}`;
  const waitingUser = state === 'waiting_user';
  const identity = conversationTitle
    ? `${conversationTitle} · ${shortTaskLabel(taskId)}`
    : `${projectKey ? `${projectKey} · ` : ''}${shortTaskLabel(taskId)}`;
  const elements = [
    {
      tag: 'markdown',
      content: `**[在 ChatGPT 打开这条对话](${chatUrl})**`,
      text_size: 'normal',
    },
    {
      tag: 'div',
      text: {
        tag: 'plain_text',
        text_size: 'notation',
        text_color: 'grey',
        content: identity,
      },
    },
  ];
  if (label) {
    elements.push({
      tag: 'markdown',
      content: `**${escapeMarkdown(clip(label, MAX_LABEL_CHARS))}**`,
      margin: '8px 0 0 0',
    });
  }
  elements.push({
    tag: 'markdown',
    content: `**状态**　${escapeMarkdown(stageText(stage))}\n**已等待**　${waitedMinutes} 分钟`,
    text_size: 'notation',
    margin: '8px 0 0 0',
  });
  if (waitingUser && question) {
    elements.push({
      tag: 'markdown',
      content: `**需要你决定**　${escapeMarkdown(clip(question))}`,
      margin: '10px 0 0 0',
    });
  }
  elements.push({
    tag: 'markdown',
    content: '本条只是提醒，不会自动继续，也不会替你批准或决定。若你已经在处理，忽略即可。',
    text_size: 'notation',
    margin: '10px 0 0 0',
  });
  return {
    schema: '2.0',
    config: { width_mode: 'default' },
    header: {
      title: {
        tag: 'plain_text',
        content: waitingUser ? 'ChatGPT 在等你做决定' : 'ChatGPT 这一轮可能停住了，待确认',
      },
      subtitle: { tag: 'plain_text', content: shortConversationLabel(chatgptConversationId) },
      template: waitingUser ? 'orange' : 'yellow',
      icon: { tag: 'standard_icon', token: 'approval_colorful' },
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
      vertical_spacing: '8px',
      elements,
    },
  };
}

/**
 * @param {object} options
 * @param {object} options.cfg Bridge 配置
 * @param {object} options.manager TaskManager（只用 store.all/get、可选的 causalChainFor 与事件）
 * @param {Function} [options.sendCard] 飞书卡片发送器，签名同 sendFeishuSelfCard
 * @param {Function} [options.resolveBinding] （chatId）=> {ok, binding} | {ok:false, code}
 * @param {Function} [options.now] 可注入时钟
 * @param {Function} [options.setIntervalImpl] 可注入定时器
 */
export class CollaborationWatchdog {
  constructor({
    cfg,
    manager,
    sendCard = sendFeishuSelfCard,
    resolveBinding = null,
    runCli,
    cliPath = cfg?.collaborationStallNotifications?.cliPath,
    now = () => Date.now(),
    setIntervalImpl = setInterval,
    clearIntervalImpl = clearInterval,
  } = {}) {
    this.cfg = cfg;
    this.manager = manager;
    this.config = cfg?.collaborationStallNotifications || {};
    this.enabled = this.config.enabled === true;
    // 与审批通知同一套「准不准为这个目录发飞书」的收口：非空时精确匹配，不是
    // 前缀覆盖。配置形状不对就当作关闭，不猜用户想要哪条。
    const allowlist = this.config.workspaceAllowlist;
    if (allowlist != null && (!Array.isArray(allowlist)
      || allowlist.some((item) => typeof item !== 'string' || !path.isAbsolute(item)))) {
      this.enabled = false;
      this.workspaceAllowlist = [];
    } else {
      this.workspaceAllowlist = (allowlist || []).map((item) => path.resolve(item));
    }
    this.sendCard = sendCard;
    this.runCli = runCli;
    this.cliPath = cliPath;
    this.now = now;
    this.setIntervalImpl = setIntervalImpl;
    this.clearIntervalImpl = clearIntervalImpl;
    this.resolveBinding = resolveBinding || ((chatId) => defaultResolveBinding(manager, chatId));
    const interval = Number(this.config.pollIntervalMs);
    this.intervalMs = Number.isFinite(interval) ? Math.max(10_000, Math.min(10 * 60_000, interval)) : 60_000;
    const grace = Number(this.config.graceSeconds);
    this.graceMs = (Number.isFinite(grace) ? Math.max(30, Math.min(86_400, grace)) : 900) * 1000;
    const retries = Number(this.config.retryCount);
    this.retryCount = Math.max(0, Math.min(2, Number.isFinite(retries) ? retries : 1));
    const base = Number(this.config.retryBaseMs);
    this.retryBaseMs = Number.isFinite(base) ? Math.max(10, Math.min(5_000, base)) : 500;

    this.file = cfg?.dataDir ? path.join(cfg.dataDir, 'collaboration-stall-notifications.json') : null;
    this.ledgerHealthy = true;
    this.closed = false;
    this.timer = null;
    this._pending = Promise.resolve();
    this._ticking = false;
    this._taskListener = null;

    const exists = this.file ? fs.existsSync(this.file) : false;
    const loaded = this.file ? readJsonSafe(this.file, null) : null;
    if (loaded && loaded.version === 1 && isPlainObject(loaded.records) && isPlainObject(loaded.alerts)) {
      this.state = {
        ...emptyState(),
        ...loaded,
        records: loaded.records,
        alerts: loaded.alerts,
      };
    } else {
      // 文件存在但读不出来（JSON 坏、结构不对、空文件）：fail closed。不覆盖
      // 坏文件——覆盖掉会让「已发过哪些提醒」永久丢失，那比停发更危险。
      if (loaded || exists) {
        this.ledgerHealthy = false;
        this.enabled = false;
      }
      this.state = emptyState();
    }
    // 上次进程在「已记账、未确认送达」的窗口里退出：消息可能已经发出去了。
    // 不能当作没发过——再发一次就是重复提醒。
    for (const alert of Object.values(this.state.alerts)) {
      if (alert?.status === 'pending') {
        alert.status = 'uncertain';
        alert.last_failure = 'process_restarted_during_send';
        alert.updated_at = new Date(this.now()).toISOString();
      }
    }
    const previouslyEnabled = this.state.was_enabled === true;
    if (this.enabled && !previouslyEnabled && loaded) {
      // 已有台账、从「关闭」走到「开启」：关闭期间留下的登记不补发，等重新登记。
      // 全新台账没有历史可补，不需要基线。
      this.state.activation_baseline_at = new Date(this.now()).toISOString();
    }
    this.state.was_enabled = this.enabled;
    if (loaded && this.ledgerHealthy) this._save();
  }

  start() {
    if (this.closed || this.timer || !this.enabled) return;
    // 派发即登记：submit_task 带了 collaboration_watch 的任务由这里自动盯住，
    // 不依赖 ChatGPT 之后再想起来调用 report。
    if (typeof this.manager?.on === 'function') {
      this._taskListener = (view) => {
        try {
          this.trackTask(view);
        } catch { /* 监控登记失败绝不能影响任务派发 */ }
      };
      this.manager.on('task', this._taskListener);
    }
    this.timer = this.setIntervalImpl(() => { this.tick().catch(() => {}); }, this.intervalMs);
    this.timer?.unref?.();
    this.tick().catch(() => {});
  }

  close() {
    this.closed = true;
    if (this._taskListener && typeof this.manager?.off === 'function') {
      this.manager.off('task', this._taskListener);
      this._taskListener = null;
    }
    if (this.timer) {
      this.clearIntervalImpl(this.timer);
      this.timer = null;
    }
  }

  /** 串行执行，测试里用 flush() 等它跑完。report 与 tick 共用同一条队列。 */
  _queue(work) {
    // 前一件失败不能卡死后面的队列，也不能让 flush() 永远抛：把异常吞在这一层，
    // 由调用方自己的 catch 决定怎么处理。
    this._pending = this._pending.then(() => work()).catch(() => {});
    return this._pending;
  }

  async flush() {
    await this._pending;
  }

  _baselineAt() {
    const value = Date.parse(this.state.activation_baseline_at || '');
    return Number.isFinite(value) ? value : null;
  }

  /**
   * 登记一条协同状态。返回给 ChatGPT 的结论必须能直接照着行动。
   */
  async report(input = {}) {
    if (!isPlainObject(input)) return { ok: false, code: 'invalid_input', message: '需要对象参数。' };
    const taskId = typeof input.task_id === 'string' ? input.task_id : '';
    if (!TASK_ID_RE.test(taskId)) return { ok: false, code: 'invalid_task_id', message: 'task_id 不合法。' };
    const state = input.state;
    if (!COLLABORATION_STATES.includes(state)) {
      return {
        ok: false,
        code: 'invalid_state',
        message: `state 必须是 ${COLLABORATION_STATES.join(' / ')} 之一。`,
      };
    }
    if (!this.ledgerHealthy) {
      // 台账读坏或写不进去时不假装记录成功——那会让调用方以为有人在盯。
      return {
        ok: false,
        code: 'ledger_unavailable',
        recorded: false,
        message: '本机协同提醒台账不可用，状态未记录，也不会发送提醒。',
      };
    }
    // 走同一条队列：登记与后台复核（以及发送前复核）不会交错。
    let outcome = null;
    await this._queue(async () => {
      outcome = await this._writeReport({ input, taskId, state });
    });
    return outcome || { ok: false, code: 'internal_error', message: '登记未完成。' };
  }

  async _writeReport({ input, taskId, state }) {
    const task = this.manager?.store?.get?.(taskId) || null;
    if (!task) return { ok: false, code: 'task_not_found', message: `任务不存在: ${taskId}` };

    // 身份只认任务记录里已核验过的那一份，不接受调用方自带绑定号。
    const chatId = task.chatgpt_conversation_id;
    if (!isChatId(chatId)) {
      return {
        ok: false,
        code: 'task_without_verified_chat',
        message: '这条任务没有已核验的 ChatGPT 对话身份，无法登记协同状态。',
      };
    }
    const taskBindingId = typeof task.route_binding_id === 'string' ? task.route_binding_id : null;
    const taskBindingRevision = Number.isInteger(task.route_binding_revision)
      ? task.route_binding_revision : null;
    if (!taskBindingId || taskBindingRevision === null) {
      return {
        ok: false,
        code: 'task_without_verified_binding',
        message: '这条任务没有已核验的绑定代际（旧任务或显式指定会话），不能据此登记跨轮状态。',
      };
    }
    const current = this._bindingFor(chatId);
    if (!current.ok) {
      return { ok: false, code: current.code || 'binding_not_verified', message: '当前绑定无法核验，拒绝登记。' };
    }
    const binding = current.binding;
    if (binding.binding_id !== taskBindingId || binding.binding_revision !== taskBindingRevision) {
      return {
        ok: false,
        code: 'binding_target_changed',
        message: '这条任务的绑定已经换代或改指别处，旧状态不能写入新绑定。',
      };
    }
    const workspaceCheck = this._workspaceVerdict(task);
    if (!workspaceCheck.ok) return workspaceCheck;
    // 下一轮其实已经派发了：这是一条过期写入。再记下来只会提醒一件已经发生的事。
    if (ALERT_STATES.has(state) && this._continuationForRecord({
      chatgpt_conversation_id: chatId,
      binding_id: binding.binding_id,
      binding_revision: binding.binding_revision,
    }, task)) {
      return {
        ok: false,
        code: 'continuation_already_dispatched',
        message: '这条任务已经有后续任务，状态登记已过期。',
      };
    }

    const question = typeof input.question === 'string' && input.question.trim()
      ? clip(input.question) : null;
    const summary = typeof input.summary === 'string' && input.summary.trim()
      ? clip(input.summary, MAX_SUMMARY_CHARS) : null;
    const label = normalizeLabel(input.label);
    const override = Number(input.timeout_seconds);
    const graceMs = Number.isFinite(override) && override >= 30 && override <= 86_400
      ? Math.round(override * 1000) : this.graceMs;

    const record = this._applyRecord({
      chatId,
      binding,
      task,
      state,
      question,
      summary,
      label,
      graceMs,
      auto: false,
    });
    if (!record) {
      return {
        ok: false,
        code: 'ledger_write_failed',
        recorded: false,
        message: '登记写入台账失败，状态未记录，也不会发送提醒。',
      };
    }

    // waiting_user 是「明确要人决定」，立即复核一次，不等后台节拍；等它跑完再
    // 如实回报这一条到底发没发出去。
    let notification = this.enabled ? 'enabled' : 'disabled';
    if (this.enabled && state === 'waiting_user') {
      await this._evaluate(record, { immediate: true });
      const alert = this.state.alerts[this._deliverKey(record)] || null;
      notification = alert?.status
        || (record.suppressed_reason ? 'suppressed' : (record.resolution ? 'not_sent' : 'pending'));
    }
    return {
      ok: true,
      recorded: true,
      state,
      task_id: taskId,
      binding_revision: binding.binding_revision,
      // 与卡片同一套口径：waiting_user 就是「在等你」，不看因果链。
      stage: state === 'waiting_user' ? 'waiting_user' : this._stageForReport(task),
      // 诚实回报：登记本身永远成功，发不发飞书、发成没发成是另一件事。
      notification,
      ...(record.resolution ? { resolution: record.resolution } : {}),
      ...(record.suppressed_reason ? { suppressed_reason: record.suppressed_reason } : {}),
      ...(this.enabled ? {} : { note: '本机协同提醒开关未开启，状态已记录但不会发送飞书提醒；重新开启后不会补发，除非重新登记。' }),
      grace_seconds: record.grace_seconds,
    };
  }

  /**
   * 派发即登记。由 MCP submit_task 调用，也由 `task` 事件驱动。
   *
   * 只认任务记录上显式的 `collaboration_watch === true`；不接受文本猜测、也不
   * 看浏览器里「像是完成了」的痕迹。任何失败都返回结构化原因，绝不抛出——
   * 监控登记失败不能让正常任务派发失败。
   */
  trackTask(task) {
    if (!task) return { ok: true, registered: false, reason: 'no_task' };
    if (task.collaboration_watch !== true) {
      return { ok: true, registered: false, reason: 'no_watch_intent' };
    }
    if (!this.ledgerHealthy) {
      return { ok: false, code: 'ledger_unavailable', registered: false, message: '协同提醒台账不可用，未登记监控。' };
    }
    try {
      const taskId = typeof task.task_id === 'string' ? task.task_id : task.id;
      if (!TASK_ID_RE.test(String(taskId || ''))) {
        return { ok: false, code: 'invalid_task_id', registered: false };
      }
      const record = this.manager?.store?.get?.(taskId) || null;
      if (!record) return { ok: false, code: 'task_not_found', registered: false };
      const chatId = record.chatgpt_conversation_id;
      if (!isChatId(chatId)) {
        return { ok: false, code: 'task_without_verified_chat', registered: false };
      }
      if (typeof record.route_binding_id !== 'string' || !record.route_binding_id
        || !Number.isInteger(record.route_binding_revision)) {
        return { ok: false, code: 'task_without_verified_binding', registered: false };
      }
      const current = this._bindingFor(chatId);
      if (!current.ok) return { ok: false, code: current.code || 'binding_not_verified', registered: false };
      const sameBinding = current.binding.binding_id === record.route_binding_id
        && current.binding.binding_revision === record.route_binding_revision;
      // 派发时绑定刚好换代：不替它记到旧代际，也不静默忽略。
      if (!sameBinding) return { ok: false, code: 'binding_target_changed', registered: false };
      const workspaceCheck = this._workspaceVerdict(record);
      if (!workspaceCheck.ok) {
        return { ok: false, code: workspaceCheck.code, registered: false, message: workspaceCheck.message };
      }
      if (!this.enabled) {
        // 关闭期间不登记：重新开启后也不补发，避免一次升级就补一堆旧提醒。
        return { ok: true, registered: false, reason: 'disabled', message: '协同提醒开关未开启，未登记监控。' };
      }
      const existing = this.state.records[recordKey(chatId, current.binding, taskId)];
      if (existing) {
        // 已有登记（显式报告或上一轮自动登记）一律不覆盖：自动监控不能把
        // ChatGPT 明确写的 completed / paused / waiting_user 顶掉。
        return {
          ok: true,
          // 这条自动登记已经在了（例如 task 事件先一步登记），对调用方来说
          // 「被盯着」这个事实成立。
          registered: existing.auto === true && !existing.resolved_at,
          reason: 'already_recorded',
          state: existing.state,
          resolution: existing.resolution || null,
        };
      }
      const chain = this._chainFor(taskId);
      const continuation = this._continuationForRecord({
        chatgpt_conversation_id: chatId,
        binding_id: current.binding.binding_id,
        binding_revision: current.binding.binding_revision,
      }, record);
      if (continuation) {
        return { ok: true, registered: false, reason: 'continuation_already_dispatched' };
      }
      const applied = this._applyRecord({
        chatId,
        binding: current.binding,
        task: record,
        state: 'continuation_expected',
        question: null,
        summary: null,
        label: null,
        graceMs: this.graceMs,
        auto: true,
      });
      if (!applied) return { ok: false, code: 'ledger_write_failed', registered: false };
      return {
        ok: true,
        registered: true,
        task_id: taskId,
        state: 'continuation_expected',
        binding_revision: current.binding.binding_revision,
        grace_seconds: applied.grace_seconds,
        stage: this._stageFromChain(chain, record).stage,
      };
    } catch {
      return { ok: false, code: 'internal_error', registered: false, message: '自动登记监控时出错，未登记。' };
    }
  }

  _applyRecord({ chatId, binding, task, state, question, summary, label, graceMs, auto }) {
    const key = recordKey(chatId, binding, task.id);
    const at = new Date(this.now()).toISOString();
    const previous = this.state.records[key];
    const sameState = previous?.state === state;
    const record = {
      ...(previous || {}),
      key,
      chatgpt_conversation_id: chatId,
      binding_id: binding.binding_id,
      binding_revision: binding.binding_revision,
      project_key: typeof task.project_key === 'string' ? task.project_key : null,
      task_id: task.id,
      state,
      question: question ?? null,
      summary: summary ?? null,
      label: label ?? null,
      auto: auto === true,
      grace_seconds: Math.round(graceMs / 1000),
      reported_at: at,
      // 状态变了就重置等待窗口；同一状态重复登记不重置，否则调用方重复上报
      // 一次就能把「已经等够宽限」永久推后。
      state_changed_at: sameState && previous?.state_changed_at ? previous.state_changed_at : at,
      state_seq: sameState ? (Number(previous?.state_seq) || 1) : (Number(previous?.state_seq) || 0) + 1,
      resolved_at: null,
      resolution: null,
      ...(sameState ? {} : { suppressed_reason: null }),
    };
    this.state.records[key] = record;
    this._trim();
    if (!this._save()) {
      delete this.state.records[key];
      return null;
    }
    return record;
  }

  async tick() {
    if (this.closed) return;
    return this._queue(async () => {
      if (this._ticking) return;
      this._ticking = true;
      try {
        for (const record of Object.values(this.state.records)) {
          if (this.closed) return;
          await this._evaluate(record, { immediate: false });
        }
      } finally {
        this._ticking = false;
      }
    });
  }

  async _evaluate(record, { immediate }) {
    const verdict = this._assess(record, { immediate });
    await this._apply(record, verdict);
  }

  async _apply(record, verdict) {
    if (!verdict || verdict.action === 'done') return;
    if (verdict.action === 'resolve') {
      this._resolve(record, verdict.resolution);
      return;
    }
    if (verdict.action === 'suppress') {
      this._noteSuppression(record, verdict.reason);
      return;
    }
    if (verdict.action === 'wait') {
      if (verdict.reason) this._noteSuppression(record, verdict.reason);
      return;
    }
    if (verdict.action === 'alert') {
      await this._deliver(record, {
        stage: verdict.stage,
        waitedMinutes: verdict.waitedMinutes,
      });
    }
  }

  /**
   * 单拍判定。只读现有台账与绑定视图，不新增对 ChatGPT 的读取。
   * 返回动作，不产生副作用；发送前会再跑一次，防止拿过期结论发卡。
   */
  _assess(record, { immediate } = {}) {
    if (!record || record.resolved_at) return { action: 'done' };
    if (!ALERT_STATES.has(record.state)) {
      // completed / paused：正常收束与主动暂停，不提醒。标记收束是为了不再复核。
      return { action: 'resolve', resolution: record.state === 'paused' ? 'voluntarily_paused' : 'completed' };
    }
    const baseline = this._baselineAt();
    const reportedAt = Date.parse(record.reported_at || '');
    if (baseline !== null && Number.isFinite(reportedAt) && reportedAt <= baseline) {
      // 关闭期间留下的登记：重新开启后不补发，等重新登记。
      return { action: 'suppress', reason: 'reported_before_enable' };
    }

    // 绑定必须仍是当初那一代。换代/解绑之后这条登记属于旧绑定，提醒会指向
    // 一个已经不存在的协作关系。
    const current = this._bindingFor(record.chatgpt_conversation_id);
    if (!current.ok) {
      // 只读视图暂时读不到（浏览器扩展快照还没预热）不是「绑定没了」。等下一个
      // 节拍再核；把这种瞬时失败当作终态会让一条真停摆的协同永久静默。
      if (TRANSIENT_BINDING.has(current.code)) {
        return { action: 'wait', reason: `binding_pending:${current.code}` };
      }
      return { action: 'resolve', resolution: `binding_unverified:${current.code || 'unknown'}` };
    }
    if (current.binding.binding_id !== record.binding_id
      || current.binding.binding_revision !== record.binding_revision) {
      return { action: 'resolve', resolution: 'binding_changed' };
    }

    const task = this.manager?.store?.get?.(record.task_id) || null;
    if (!task) return { action: 'resolve', resolution: 'task_missing' };

    const continuation = this._continuationForRecord(record, task);
    if (continuation && (continuation.alive || continuation.monitored)) {
      return { action: 'resolve', resolution: 'continuation_observed' };
    }
    const awaitingApproval = task.aionui_status?.awaiting_approval === true;
    if (awaitingApproval && this._approvalCovered()) {
      // 人工审批已经由既有审批通知负责，这里不再发一张同义卡片。
      return { action: 'suppress', reason: 'approval_notification_owns_it' };
    }
    if (task.status === 'running' || task.status === 'queued') {
      // 子任务/本轮还在跑：不能把「正在执行」说成中断。
      return { action: 'suppress', reason: 'agent_still_running' };
    }

    const chain = this._chainFor(record.task_id);
    let stage = awaitingApproval ? 'awaiting_approval' : this._stageFromChain(chain, task).stage;
    if (continuation && !continuation.alive && !continuation.monitored) {
      // 子任务失败了、也没人接手：这条链不能永久静默。
      stage = 'continuation_failed';
    }
    if (stage === 'agent_still_running') return { action: 'suppress', reason: 'agent_still_running' };
    if (stage === 'chatgpt_streaming') {
      // 回复还在生成：不是停摆，等它写完。宽限从这一阶段开始自动重算。
      return { action: 'wait', reason: 'reply_streaming' };
    }

    const since = this._stageStart(record, chain, task, { stage, continuation });
    if (record.state === 'waiting_user' || immediate) {
      return {
        action: 'alert',
        stage: record.state === 'waiting_user' ? 'waiting_user' : stage,
        since,
        waitedMinutes: waitedMinutesSince(this.now(), since),
      };
    }
    const grace = (Number(record.grace_seconds) || Math.round(this.graceMs / 1000)) * 1000;
    const waited = Number.isFinite(since) ? this.now() - since : Infinity;
    if (!(waited >= grace)) {
      return { action: 'wait', reason: `within_grace:${stage}`, since };
    }
    return {
      action: 'alert',
      stage,
      since,
      waitedMinutes: waitedMinutesSince(this.now(), since),
    };
  }

  _resolve(record, resolution) {
    if (record.resolution === resolution && record.resolved_at) return;
    record.resolution = resolution;
    record.resolved_at = new Date(this.now()).toISOString();
    this._save();
  }

  /**
   * 「这一拍压住了，但没结束」。原因变了才写盘：节拍可能每分钟都走到这里，
   * 不能每次都重写台账。
   */
  _noteSuppression(record, reason) {
    if (record.suppressed_reason === reason) return;
    record.suppressed_reason = reason;
    this._save();
  }

  _deliverKey(record) {
    // 去重键就是需求里那一组：对话 + 绑定代际 + 任务 + 状态。
    return `${record.chatgpt_conversation_id}|${record.binding_id}|${record.binding_revision}|${record.task_id}|${record.state}`;
  }

  async _deliver(record, { stage, waitedMinutes }) {
    if (!this.enabled || this.closed) return;
    // 同一条任务在同一条绑定里最多只提醒一次；唯一例外是升级到 waiting_user
    // （「有件事需要你决定」比「可能中断」更强，值得单独说一次）。否则状态在
    // 两个阶段之间来回变就会变成循环催促。
    if (record.state !== 'waiting_user') {
      const already = Object.values(this.state.alerts).find((alert) => (
        alert
        && alert.task_id === record.task_id
        && alert.binding_id === record.binding_id
        && alert.binding_revision === record.binding_revision
        && ['sent', 'uncertain', 'pending'].includes(alert.status)
      ));
      if (already) {
        this._noteSuppression(record, `already_alerted:${already.state}`);
        return;
      }
    }
    const dedupKey = this._deliverKey(record);
    const existing = this.state.alerts[dedupKey];
    if (existing) {
      // 已发出、结果不明、或正在发：都不再发第二条。失败的有界重试。
      if (existing.status !== 'failed') return;
      if ((Number(existing.attempts) || 0) > this.retryCount) return;
    }
    const alert = existing || {
      key: dedupKey,
      chatgpt_conversation_id: record.chatgpt_conversation_id,
      binding_id: record.binding_id,
      binding_revision: record.binding_revision,
      task_id: record.task_id,
      state: record.state,
      attempts: 0,
      created_at: new Date(this.now()).toISOString(),
    };
    const firstPass = this._assess(this.state.records[record.key] || record, {
      immediate: record.state === 'waiting_user',
    });
    if (firstPass.action !== 'alert') {
      // 还没到点/这一拍不该发：不建一条悬空的 pending 记录。
      if (!existing) delete this.state.alerts[dedupKey];
      await this._apply(this.state.records[record.key] || record, firstPass);
      return;
    }
    this.state.alerts[dedupKey] = alert;
    this._trim();

    for (let attempt = Number(alert.attempts) || 0; attempt <= this.retryCount; attempt += 1) {
      // 发送（以及每次重试）前按最新事实复核一次：登记可能已被改写、绑定可能
      // 换代、子任务可能已经起来、用户可能已经在别处处理了审批。拿过期结论
      // 发卡比不发更糟。
      const latest = this.state.records[record.key] || record;
      if (latest.resolved_at) return;
      const verdict = this._assess(latest, { immediate: latest.state === 'waiting_user' });
      if (verdict.action !== 'alert') {
        await this._apply(latest, verdict);
        return;
      }
      stage = verdict.stage;
      waitedMinutes = verdict.waitedMinutes;
      alert.status = 'pending';
      alert.attempts = attempt + 1;
      alert.updated_at = new Date(this.now()).toISOString();
      alert.last_failure = null;
      alert.stage = stage;
      if (!this._save()) return;
      let result;
      try {
        result = await this.sendCard({
          card: buildCollaborationStallCard({
            state: latest.state,
            stage,
            chatgptConversationId: latest.chatgpt_conversation_id,
            projectKey: latest.project_key,
            taskId: latest.task_id,
            waitedMinutes,
            question: latest.question,
            label: latest.label,
            // 标题只认扩展亲眼看到的页面标题；绑定核验已在这一拍通过。
            conversationTitle: this._conversationTitle(latest.chatgpt_conversation_id),
          }),
          idempotency_key: `collab_${hashKey(dedupKey)}`,
        }, {
          ...(this.runCli ? { runCli: this.runCli } : {}),
          ...(this.cliPath ? { cliPath: this.cliPath } : {}),
          timeoutMs: SEND_TIMEOUT_MS,
        });
      } catch {
        result = { ok: false, send_status: 'unknown', error: 'send_exception' };
      }
      if (result?.ok === true && result.send_status === 'sent') {
        alert.status = 'sent';
        alert.sent_at = new Date(this.now()).toISOString();
        alert.message_id = typeof result.message_id === 'string' ? result.message_id : null;
        alert.updated_at = alert.sent_at;
        this._save();
        return;
      }
      if (result?.send_status === 'unknown') {
        // 结果不明：可能已经送达。不重试，交给用户核对。
        alert.status = 'uncertain';
        alert.last_failure = 'send_result_unknown';
        alert.updated_at = new Date(this.now()).toISOString();
        this._save();
        return;
      }
      alert.status = 'failed';
      alert.last_failure = typeof result?.error === 'string' && /^[a-z0-9_:-]{1,64}$/u.test(result.error)
        ? result.error : 'send_failed';
      alert.updated_at = new Date(this.now()).toISOString();
      if (!this._save()) return;
      if (attempt < this.retryCount) {
        await new Promise((resolve) => setTimeout(resolve, this.retryBaseMs * (2 ** attempt)));
      }
    }
  }

  _conversationTitle(chatId) {
    try {
      const broker = this.manager?.browserReturn;
      if (!broker || typeof broker.conversationTitleFor !== 'function') return null;
      const title = broker.conversationTitleFor(chatId);
      return typeof title === 'string' && title ? title : null;
    } catch {
      return null;
    }
  }

  /**
   * 既有审批通知是不是真的在负责这条任务。只有它开着、台账可用时才谈「已通知」；
   * 未知（服务不在）不声称已通知。
   */
  _approvalCovered() {
    const notifier = this.manager?.approvalFeishuNotifier;
    if (!notifier) return false;
    if (notifier.enabled !== true) return false;
    if (notifier.ledgerHealthy === false) return false;
    return true;
  }

  _chainFor(taskId) {
    try {
      return typeof this.manager?.causalChainFor === 'function'
        ? this.manager.causalChainFor(taskId) || null
        : null;
    } catch {
      return null;
    }
  }

  _stageForReport(task) {
    if (task && (task.status === 'running' || task.status === 'queued')) return 'agent_still_running';
    return this._stageFromChain(this._chainFor(task?.id), task).stage;
  }

  /**
   * 阶段判定：直接用因果链的六层证据，不新增任何对浏览器的读取。
   * 拿不到因果链时如实报 unknown，而不是猜成「已送达」或「没回复」。
   */
  _stageFromChain(chain, task) {
    if (task && (task.status === 'running' || task.status === 'queued')) {
      return { stage: 'agent_still_running' };
    }
    if (!chain || !Array.isArray(chain.levels)) {
      // 没有因果链（从没派发成功、或观察器没起来）：只按任务自身状态说话。
      if (task?.status === 'timeout') return { stage: 'agent_status_uncertain' };
      if (task?.status === 'failed' || task?.status === 'interrupted') return { stage: 'turn_failed' };
      return { stage: 'unknown' };
    }
    const levels = Object.fromEntries(chain.levels.map((item) => [item.level, item]));
    const returned = levels.return_sent || { state: 'unknown' };
    const replied = levels.chatgpt_replied || { state: 'unknown', evidence: null };
    const agent = levels.agent_turn || { state: 'unknown', evidence: null };
    if (returned.state === 'done') {
      if (replied.state === 'done') {
        // 看到了回复，但扩展没报过它是否写完：不猜「已经回完」，按不确定处理，
        // 宽限走完再提醒；真写完的观察会带 completion=complete。
        if (replied.completion !== 'complete') return { stage: 'reply_status_uncertain' };
        return { stage: 'replied_no_continuation' };
      }
      if (replied.evidence === 'still_streaming') return { stage: 'chatgpt_streaming' };
      return { stage: 'return_delivered_no_reply' };
    }
    if (returned.evidence === 'delivery_uncertain') return { stage: 'return_uncertain' };
    if (agent.state === 'failed' && agent.evidence !== 'still_running') return { stage: 'turn_failed' };
    if (agent.state === 'unknown' && agent.evidence === 'wrapper_timeout') {
      return { stage: 'agent_status_uncertain' };
    }
    return { stage: 'agent_done_return_missing' };
  }

  /**
   * 当前阶段的起点。宽限按它算，而不是按任务创建时间：
   *   Agent 结束 → 回传送达 → 回复出现，每推进一层，宽限重新开始。
   * 拿不到阶段时间就退回登记时刻；不编时间。
   */
  _stageStart(record, chain, task, { stage, continuation } = {}) {
    const parse = (value) => {
      const time = Date.parse(value || '');
      return Number.isFinite(time) ? time : null;
    };
    if (stage === 'continuation_failed' && continuation?.child) {
      const childTime = parse(continuation.child.finished_at) ?? parse(continuation.child.updated_at);
      if (childTime !== null) return childTime;
    }
    const fromChain = parse(chain?.stage_since);
    if (fromChain !== null) return fromChain;
    const reconciliation = parse(task?.aionui_status?.reconciliation?.observed_at);
    if (reconciliation !== null) {
      // late_completed 这类「事后才核实 Agent 已结束」：宽限从核实那一刻算，
      // 不用任务最初超时的时间，免得刚核实就立刻报警。
      return reconciliation;
    }
    const finished = parse(task?.finished_at);
    if (finished !== null) return finished;
    const changed = parse(record.state_changed_at) ?? parse(record.reported_at);
    return changed ?? NaN;
  }

  /**
   * 这条任务是否已有后续任务。必须同对话、同绑定代际；
   * 失败/取消的子任务本身不算「在继续」，除非它自己有监控记录。
   */
  _continuationForRecord(record, task) {
    const taskId = task?.id;
    if (!taskId) return null;
    const all = this.manager?.store?.all?.() || [];
    const children = all.filter((item) => item
      && item.id !== taskId
      && (item.parent_id === taskId || item.parent_task_id === taskId));
    if (children.length === 0) return null;
    const sameChain = children.filter((item) => this._sameGeneration(record, item));
    // 子任务跑在别的对话/别的绑定代际上：那是另一条协作链，不能拿它证明这条在继续。
    if (sameChain.length === 0) return null;
    const alive = sameChain.find((item) => !DEAD_CHILD_STATUSES.has(item.status));
    if (alive) return { child: alive, alive: true, monitored: false };
    const dead = sameChain[0];
    return { child: dead, alive: false, monitored: this._hasActiveRecord(record, dead.id) };
  }

  _sameGeneration(record, child) {
    if (child.chatgpt_conversation_id && record.chatgpt_conversation_id
      && child.chatgpt_conversation_id !== record.chatgpt_conversation_id) return false;
    if (child.route_binding_id != null && child.route_binding_id !== record.binding_id) return false;
    if (child.route_binding_revision != null && child.route_binding_revision !== record.binding_revision) return false;
    return true;
  }

  _hasActiveRecord(record, taskId) {
    const key = `${record.chatgpt_conversation_id}|${record.binding_id}|${record.binding_revision}|${taskId}`;
    const found = this.state.records[key];
    return Boolean(found && !found.resolved_at);
  }

  _workspaceVerdict(task) {
    const workspace = path.resolve(String(task.workspace || ''));
    if (this.cfg && !isWorkspaceAllowed(this.cfg, workspace)) {
      return {
        ok: false,
        code: 'workspace_outside_allowed_roots',
        message: '这条任务的工作目录不在允许范围内，不登记协同提醒。',
      };
    }
    // 通知白名单是第二道、独立的一道：Bridge 准不准在这儿干活，和准不准为这儿
    // 发飞书，是两件事。
    if (this.workspaceAllowlist.length > 0 && !this.workspaceAllowlist.includes(workspace)) {
      return {
        ok: false,
        code: 'workspace_not_in_notification_allowlist',
        message: '这条任务的工作目录不在协同提醒的发送白名单里。',
      };
    }
    return { ok: true };
  }

  _bindingFor(chatId) {
    try {
      const result = this.resolveBinding(chatId);
      if (!result || result.ok !== true || !result.binding) {
        return { ok: false, code: result?.code || 'binding_not_verified' };
      }
      const binding = result.binding;
      if (binding.status === 'removed' || binding.status === 'paused') {
        return { ok: false, code: 'binding_inactive' };
      }
      if (typeof binding.binding_id !== 'string' || !binding.binding_id
        || !Number.isInteger(binding.binding_revision)) {
        return { ok: false, code: 'binding_generation_unknown' };
      }
      return { ok: true, binding };
    } catch {
      return { ok: false, code: 'binding_lookup_failed' };
    }
  }

  _trim() {
    const records = Object.values(this.state.records);
    if (records.length > MAX_RECORDS) {
      records
        .sort((a, b) => String(b.reported_at || '').localeCompare(String(a.reported_at || '')))
        .slice(MAX_RECORDS)
        .forEach((record) => { delete this.state.records[record.key]; });
    }
    const alerts = Object.values(this.state.alerts);
    if (alerts.length > MAX_ALERTS) {
      alerts
        .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
        .slice(MAX_ALERTS)
        .forEach((alert) => { delete this.state.alerts[alert.key]; });
    }
  }

  _save() {
    if (!this.ledgerHealthy || !this.file) return false;
    try {
      atomicWriteJson(this.file, this.state);
      return true;
    } catch {
      // 台账写不进去就不再假装自己还在工作：不发提醒，也不再改内存状态。
      this.ledgerHealthy = false;
      this.enabled = false;
      this.close();
      return false;
    }
  }

  /** 只读诊断：不含对话链接、问题原文或任何路径。 */
  getDiagnostics(taskId = null) {
    const records = Object.values(this.state.records)
      .filter((record) => !taskId || record.task_id === taskId)
      .sort((a, b) => String(b.reported_at || '').localeCompare(String(a.reported_at || '')))
      .map((record) => ({
        task_id: record.task_id,
        chatgpt_conversation_id: record.chatgpt_conversation_id,
        binding_id: record.binding_id,
        binding_revision: record.binding_revision,
        state: record.state,
        auto: record.auto === true,
        state_changed_at: record.state_changed_at || null,
        reported_at: record.reported_at || null,
        grace_seconds: record.grace_seconds ?? null,
        question_chars: record.question ? String(record.question).length : 0,
        label_chars: record.label ? String(record.label).length : 0,
        resolution: record.resolution || null,
        resolved_at: record.resolved_at || null,
        suppressed_reason: record.suppressed_reason || null,
      }));
    const alerts = Object.values(this.state.alerts)
      .filter((alert) => !taskId || alert.task_id === taskId)
      .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))
      .map((alert) => ({
        task_id: alert.task_id,
        state: alert.state,
        stage: alert.stage || null,
        binding_revision: alert.binding_revision,
        status: alert.status,
        attempts: alert.attempts,
        created_at: alert.created_at || null,
        sent_at: alert.sent_at || null,
        last_failure: alert.last_failure || null,
      }));
    return {
      enabled: this.enabled,
      ledger_healthy: this.ledgerHealthy,
      activation_baseline_at: this.state.activation_baseline_at || null,
      grace_seconds: Math.round(this.graceMs / 1000),
      poll_interval_ms: this.intervalMs,
      records,
      alerts,
    };
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function waitedMinutesSince(now, since) {
  if (!Number.isFinite(since)) return 0;
  return Math.max(0, Math.round((now - since) / 60_000));
}

/** 显式给的短标签：只接受单行、无控制字符、有界长度的文本。 */
function normalizeLabel(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!text) return null;
  return text.length > MAX_LABEL_CHARS ? `${text.slice(0, MAX_LABEL_CHARS - 1)}…` : text;
}

function recordKey(chatId, binding, taskId) {
  return `${chatId}|${binding.binding_id}|${binding.binding_revision}|${taskId}`;
}

/** 幂等键只允许 [A-Za-z0-9._:-]，所以用十六进制摘要而不是原文。 */
function hashKey(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * 绑定核验走 browser-return 已有的只读视图（它持有绑定台账与 AionUi 身份快照）。
 * 拿不到就如实报不可核验，不去读别的来源凑一个结论。
 */
function defaultResolveBinding(manager, chatId) {
  const broker = manager?.browserReturn || null;
  if (!broker || typeof broker.describeBindingsForMcp !== 'function') {
    return { ok: false, code: 'binding_registry_unavailable' };
  }
  let payload;
  try {
    // 必须带着 broker 调用：这个方法是读实例上的绑定台账与身份快照的，
    // 摘下来单独调用会失去 this。
    payload = broker.describeBindingsForMcp({ chatgpt_conversation_id: chatId });
  } catch {
    return { ok: false, code: 'binding_lookup_failed' };
  }
  if (!payload || payload.ok !== true) return { ok: false, code: payload?.error || 'binding_lookup_failed' };
  const binding = Array.isArray(payload.bindings) ? payload.bindings[0] : null;
  if (!binding) return { ok: false, code: 'chatgpt_conversation_not_bound' };
  return { ok: true, binding };
}
