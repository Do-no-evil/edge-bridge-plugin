import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, readJsonSafe } from './util.mjs';
import { isWorkspaceAllowed } from './config.mjs';
import { parseReviewFromObservation } from './agent-loop-review-decider.mjs';
import { deriveChainStage, deriveStage } from './agent-loop-stages.mjs';

const FINAL_OUTCOMES = new Set(['completed', 'failed', 'cancelled', 'timeout', 'late_completed']);
const DECISIONS = new Set(['approve', 'revise', 'blocked', 'stop']);
const REVIEW_MODES = new Set(['chatgpt', 'model']);
const CHATGPT_REVIEW_DEFAULT_TIMEOUT_MINUTES = 180;
const CHATGPT_REVIEW_MIN_ROUNDS = 0;
const CHATGPT_REVIEW_MAX_ROUNDS = 5;

function digest(value, length = 32) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, length);
}

function loopError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function within(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/**
 * 下一轮要求的本地执行范围检查。
 *
 * 返回 `{ ok: true }` 或 `{ ok: false, rule, detail }`：拒绝原因必须能说出来。
 * 过去只返回布尔值，被拒时对外只有一句「未通过本地执行范围检查」，看不出一句
 * 普通的「删掉旧的嵌套循环实现」是被哪条规则拦下的——排障时无法区分「策略
 * 误杀」和「真的要危险操作」。
 *
 * 词表判定按「高危动作 + 高危对象」组合，不做单字触发：「删除旧实现」「清理
 * 未使用变量」是正常重构；「删除用户数据」「发布到生产」「rm -rf」才拦。
 */
const DANGEROUS_TARGET = '(?:用户数据|生产|线上|数据库|备份|仓库|release|artifact|credential|secret|token|凭据|密码|密钥)';

function unsafePromptReason(value) {
  const text = String(value || '').trim();
  if (!text) return { ok: false, rule: 'empty', detail: '下一轮要求为空。' };
  // decider 允许到 4000 字；这里若也按 4000 收，两边不会互相打架。
  if (text.length > 4000) return { ok: false, rule: 'too_long', detail: `下一轮要求共 ${text.length} 字，超过 4000 字上限。` };
  const rules = [
    ['network', /(?:https?:\/\/|\bwww\.)/iu, '含外部网络地址'],
    ['privileged_command', /\b(?:sudo|curl|wget|ssh|chmod|chown|keychain)\b/iu, '含特权或网络命令'],
    ['destructive_command', /\b(?:rm\s+-rf|git\s+push|npm\s+(?:install|publish))\b/iu, '含破坏性或发布类命令'],
    // 高危动作只有指向高危对象时才拦：「删除旧实现」放行，「删除用户数据」拦。
    ['high_risk_action', new RegExp(`(?:删除|删掉|清除|清空|rm|drop|truncate)[^。；\\n]{0,20}${DANGEROUS_TARGET}`, 'iu'),
      '要求删除或清空用户数据、生产环境或仓库内容'],
    ['deploy_or_publish', new RegExp(`(?:部署|发布|上线|deploy|release)[^。；\\n]{0,20}(?:${DANGEROUS_TARGET}|正式|production)`, 'iu'),
      '要求部署或发布到生产环境'],
    // 对外发布类动作本身不可逆，没有写明对象也拦：宁可让用户看一眼。
    ['deploy_or_publish_bare', /(?:部署|发布|上线|投产|deploy|release)/iu, '含部署或发布动作'],
    ['outbound_message', /(?:发送消息|群发|通知客户|send\s+message)/iu, '含对外发送消息动作'],
    ['credential', /(?:凭据|密码|密钥|api[_ -]?key|password|secret|token|grant)/iu, '涉及凭据或授权'],
    ['feishu_write', /(?:飞书|lark|docx|审批|授权|权限)/iu, '涉及飞书文档写入或审批授权'],
    ['payment', /(?:付款|转账)/iu, '涉及付款或转账'],
    ['absolute_path', /(?:^|\s)(?:\/|\.\.\/|~\/)[^\s]*/u, '含绝对路径或上级目录路径'],
    ['shell_invocation', /(?:^|\n)\s*(?:[$#]|(?:bash|sh|zsh|python|node|npm|git)\s+(?:-\w|\w+))/iu, '看起来是 shell 命令而不是任务描述'],
  ];
  for (const [rule, pattern, detail] of rules) {
    if (pattern.test(text)) return { ok: false, rule, detail };
  }
  return { ok: true };
}

function safeAutonomousPrompt(value) {
  return unsafePromptReason(value).ok;
}

/** 这条循环由谁审查：ChatGPT 原生对话，还是本地模型 Reviewer。默认本地模型。 */
function reviewModeFor(registration, rootRegistration) {
  const mode = registration?.review_mode || rootRegistration?.review_mode || 'model';
  return REVIEW_MODES.has(mode) ? mode : 'model';
}

function chatgptReviewTimeoutMinutes(cfg) {
  const value = Number(cfg.agentLoop?.chatgptReviewTimeoutMinutes);
  // 默认三小时：人不在电脑前时，审查可能隔很久才发生。太短会把「还没回」判成
  // 「放弃」，太长则一条卡住的循环永远占着项目位。这个值只影响判定「等不到」，
  // 不会自动续派任何东西。
  return Number.isFinite(value) && value >= 1 && value <= 24 * 60
    ? Math.floor(value) : CHATGPT_REVIEW_DEFAULT_TIMEOUT_MINUTES;
}

function workspaceAllowed(cfg, workspace) {  if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || !isWorkspaceAllowed(cfg, workspace)) return false;
  let realWorkspace;
  try { realWorkspace = fs.realpathSync(path.resolve(workspace)); } catch { return false; }
  const realInside = (roots) => (Array.isArray(roots) ? roots : []).some((item) => {
    if (typeof item !== 'string') return false;
    try { return within(fs.realpathSync(path.resolve(item)), realWorkspace); } catch { return false; }
  });
  if (!realInside(cfg.allowedWorkspaceRoots)) return false;
  const explicit = Array.isArray(cfg.agentLoop?.workspaceAllowlist) ? cfg.agentLoop.workspaceAllowlist : [];
  // Agent Loop may observe only the configured default workspace plus explicit
  // Agent Loop roots; a broad Bridge root alone is not sufficient consent.
  const roots = [cfg.defaultWorkspace, ...explicit].filter((item) => typeof item === 'string' && item);
  return roots.length > 0 && realInside(roots);
}

function deriveOutcome(task) {
  if (task?.aionui_status?.reconciliation?.status === 'late_completed'
    && task.aionui_status.reconciliation.matched === true
    && task.aionui_status.reconciliation.message_anchor_verified === true
    && task.aionui_status.reconciliation.runtime_state?.toLowerCase() === 'idle'
    && task.aionui_status.reconciliation.assistant_status === 'finish') return 'late_completed';
  if (task?.status === 'running' && (task.aionui_status?.awaiting_approval === true
    || task.aionui_status?.state?.toLowerCase() === 'waiting_confirmation'
    || (Number.isSafeInteger(task.aionui_status?.pending_confirmation_count)
      && task.aionui_status.pending_confirmation_count > 0))) return 'blocked';
  if (task?.status === 'needs_input') return 'blocked';
  return FINAL_OUTCOMES.has(task?.status) ? task.status : null;
}

function verifyArtifacts(task, workspace) {
  const base = path.resolve(workspace);
  const out = [];
  for (const item of Array.isArray(task.artifacts) ? task.artifacts : []) {
    if (!item || typeof item.path !== 'string' || path.isAbsolute(item.path)) continue;
    const file = path.resolve(base, item.path);
    if (!within(base, file)) continue;
    try {
      const realBase = fs.realpathSync(base);
      const realFile = fs.realpathSync(file);
      if (!within(realBase, realFile) || !fs.statSync(realFile).isFile()) continue;
      const hash = crypto.createHash('sha256').update(fs.readFileSync(realFile)).digest('hex');
      if (item.sha256 && item.sha256 !== hash) continue;
      out.push({ path: item.path, size: fs.statSync(realFile).size, sha256: hash, verified: true });
    } catch {}
  }
  return out;
}

export function verifyAgentLoopEvidence(task, cfg) {
  const workspace = path.resolve(task?.workspace || '.');
  const conversationId = task?.accepted_native_conversation_id || task?.conversation_id || null;
  const turnId = task?.accepted_native_turn_id || task?.aionui_status?.turn_id || null;
  const msgId = task?.accepted_native_msg_id || task?.aionui_message_id || task?.aionui_status?.msg_id || null;
  const late = task?.aionui_status?.reconciliation?.status === 'late_completed';
  const turnConfirmed = late
    ? task.aionui_status?.reconciliation?.message_anchor_verified === true
    : task?.aionui_status?.turn_confirmed === true
      || Boolean(task?.accepted_native_turn_id && task?.accepted_native_msg_id)
      || Boolean(task?.aionui_message_id && task?.aionui_status?.user_message_status === 'finish'
        && task?.aionui_status?.state?.toLowerCase() === 'idle');
  const artifacts = verifyArtifacts(task || {}, workspace);
  const sourceVerified = workspaceAllowed(cfg, workspace)
    && Boolean(task?.finished_at && task?.summary?.trim() && conversationId && turnId && msgId && turnConfirmed)
    && task?.aionui_status?.awaiting_approval !== true;
  return {
    source_verified: sourceVerified,
    workspace_allowed: workspaceAllowed(cfg, workspace),
    conversation_id: conversationId,
    turn_id: turnId,
    message_id: msgId,
    summary_present: Boolean(task?.summary?.trim()),
    artifacts,
  };
}

export function createMockReviewer(script = ['approve']) {
  let index = 0;
  return {
    async review(input) {
      const action = script[Math.min(index, script.length - 1)] || 'approve';
      index += 1;
      if (typeof action === 'string') return {
        decision: action,
        reason: `mock reviewer: ${action}`,
        evidence: [`Mock fixture received verified task ${input.event.task_id}.`],
        next_prompt: '',
        ...(action === 'revise' ? { next_prompt: 'Address the reviewer feedback and complete the requested work.' } : {}),
      };
      return {
        ...action,
        evidence: Array.isArray(action?.evidence) ? action.evidence : [`Mock fixture received verified task ${input.event.task_id}.`],
        next_prompt: typeof action?.next_prompt === 'string' ? action.next_prompt : '',
        ...(action?.decision === 'revise' && !action?.next_prompt
          ? { next_prompt: 'Address the reviewer feedback and complete the requested work.' } : {}),
      };
    },
  };
}

export function createMockDispatcher() {
  const calls = [];
  const ids = new Map();
  return {
    calls,
    async dispatch(input) {
      if (ids.has(input.idempotency_key)) return { task_id: ids.get(input.idempotency_key), duplicate: true };
      const taskId = `mock_${digest(input.idempotency_key, 16)}`;
      ids.set(input.idempotency_key, taskId);
      calls.push({ ...input, task_id: taskId });
      return { task_id: taskId, duplicate: false, mock: true };
    },
  };
}

export function createBridgeDispatcher(manager) {
  return {
    async dispatch({ task, prompt, round, idempotency_key }) {
      const { task: next, duplicate } = manager.submit({
        prompt,
        backend: task.backend,
        agent: task.agent,
        workspace: task.workspace,
        conversation_id: task.conversation_id,
        project_key: task.project_key,
        round,
        parent_id: task.id,
        previous_summary: task.summary,
        idempotency_key,
        timeout_seconds: task.timeout_seconds,
        agent_loop_role: 'worker',
      });
      return { task_id: next.id, duplicate, mock: false };
    },
  };
}

export class AgentLoop {
  constructor({ cfg, manager, reviewer = null, dispatcher = null, maxRounds, maxConcurrent } = {}) {
    if (!cfg?.dataDir || !manager?.store) throw new TypeError('AgentLoop requires cfg and TaskManager');
    this.cfg = cfg;
    this.manager = manager;
    this.file = path.join(cfg.dataDir, 'agent-loop', 'state.json');
    this.jsonlFile = path.join(cfg.dataDir, 'agent-loop', 'events.jsonl');
    this.state = readJsonSafe(this.file, null) || { version: 1, registrations: {}, events: {}, reviews: [], dispatches: {} };
    this.state.registrations ||= {};
    this.state.events ||= {};
    this.state.reviews ||= [];
    this.state.dispatches ||= {};
    this.state.review_calls_started ||= 0;
    this.reviewer = reviewer || (cfg.agentLoop?.realReviewEnabled === true ? null : createMockReviewer());
    this.dispatcher = dispatcher || null;
    this.maxRounds = Math.max(0, Math.min(3, Number(maxRounds ?? cfg.agentLoop?.maxRounds ?? 3) || 0));
    this.maxConcurrent = Math.max(1, Math.min(8, Number(maxConcurrent ?? cfg.agentLoop?.maxConcurrent ?? 1) || 1));
    this.maxReviews = Math.max(1, Number(cfg.agentLoop?.maxReviews ?? 100) || 100);
    this.autoContinueEnabled = cfg.agentLoop?.autoContinueEnabled === true;
    this.chains = new Map();
    this.activeDispatches = 0;
    this.activeReviews = 0;
    this.dispatchWaiters = [];
    this.reviewWaiters = [];
    this.autonomousReviewControllers = new Map();
    this._persist();
    this.listener = (view) => { void this.observeTask(view?.task_id).catch(() => {}); };
    manager.on('task', this.listener);
    this._recover();
    // 等待窗口可以长达数小时；每分钟检查一次截止时间，成本可以忽略，但能让
    // 无人回复的循环落到 WAITING_USER，而不是无限期停在 REVIEW_PENDING。
    this.chatgptReviewTimer = setInterval(() => {
      try { this.sweepReviewDeadlines(); } catch { /* 单次扫描失败不影响服务 */ }
    }, 60_000);
    this.chatgptReviewTimer.unref?.();
  }

  _persist() {
    atomicWriteJson(this.file, this.state);
  }

  async _acquireSlot(kind) {
    const activeKey = kind === 'review' ? 'activeReviews' : 'activeDispatches';
    const waiters = kind === 'review' ? this.reviewWaiters : this.dispatchWaiters;
    if (this[activeKey] >= this.maxConcurrent) {
      await new Promise((resolve) => waiters.push(resolve));
      return;
    }
    this[activeKey] += 1;
  }

  _releaseSlot(kind) {
    const activeKey = kind === 'review' ? 'activeReviews' : 'activeDispatches';
    const waiters = kind === 'review' ? this.reviewWaiters : this.dispatchWaiters;
    const next = waiters.shift();
    if (next) next();
    else this[activeKey] = Math.max(0, this[activeKey] - 1);
  }

  _notify(event) {
    fs.mkdirSync(path.dirname(this.jsonlFile), { recursive: true });
    const contents = fs.existsSync(this.jsonlFile) ? fs.readFileSync(this.jsonlFile, 'utf8') : '';
    const alreadyWritten = contents.split('\n').some((line) => {
      if (!line) return false;
      try { return JSON.parse(line).event_id === event.event_id; } catch { return false; }
    });
    if (alreadyWritten) return;
    fs.appendFileSync(this.jsonlFile, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  }

  _recover() {
    // Repair the JSONL outbox if a process stopped between the durable state write and notification append.
    for (const record of Object.values(this.state.events)) this._notify(record.event);
    for (const record of Object.values(this.state.events)) {
      // 停在等 ChatGPT 回复的记录不能当成「审查被中断」：中断指的是本地模型调用
      // 半途崩掉；等回复本来就是跨进程、跨重启的状态，重启后应当继续等。
      if (record.review_status === 'reviewing') {
        record.review_status = 'done';
        record.decision = { decision: 'blocked', reason: 'review_interrupted_after_restart' };
        record.status = 'blocked';
      }
    }
    this._persist();
    for (const [taskId, registration] of Object.entries(this.state.registrations)) {
      if (registration.state === 'active') void this.observeTask(taskId).catch(() => {});
    }
    for (const record of Object.values(this.state.events)) {
      if (record.decision && record.decision.decision === 'revise' && record.dispatch_status === 'pending') {
        void this._enqueue(record.event.event_id);
      }
      if (record.status === 'pending' && !record.decision) void this._enqueue(record.event.event_id);
    }
    this._recoverChatGptReviews();
  }

  close() {
    this.manager.off('task', this.listener);
    if (this.chatgptReviewTimer) clearInterval(this.chatgptReviewTimer);
    this.chatgptReviewTimer = null;
  }

  /**
   * 注册一条任务为「ChatGPT 原生审查」循环。
   *
   * 与 `registerTask` 的区别只有一处：审查结论来自 ChatGPT 在真实对话里的
   * 回复，而不是本地模型 Reviewer。因此这里**不**要求 `realReviewEnabled`、
   * 不占用 `maxPaidCalls`（不发模型请求就不会产生费用），但其余校验一个不少：
   * 工作区在 Agent Loop 白名单内、AionUi 后端、任务属于某条 ChatGPT 对话
   * （否则结论送不回正确的地方）、已有绑定的对话必须能解析到。
   *
   * 显式开启才能用：`agentLoop.chatgptReviewEnabled=true`。默认关闭，避免任何
   * 测试探针在没被要求的情况下把「请输出审查工件」塞进真实对话。
   */
  registerChatGptReview(taskId, { maxRounds } = {}) {
    if (this.cfg.agentLoop?.chatgptReviewEnabled !== true) {
      throw loopError('chatgpt_review_disabled', 'agentLoop.chatgptReviewEnabled is not enabled');
    }
    const task = this.manager.store.get(String(taskId || ''));
    if (!task) throw loopError('not_found', `task not found: ${taskId}`);
    if (task.agent_loop_role === 'reviewer') throw loopError('reviewer_task_not_listenable', 'Reviewer tasks cannot be registered for worker review');
    if (!workspaceAllowed(this.cfg, task.workspace)) throw loopError('workspace_denied', 'workspace is outside the Agent Loop allowlist');
    if (task.backend !== 'aionui') throw loopError('unsupported_backend', 'Agent Loop only accepts AionUi conversations');
    if (typeof task.chatgpt_conversation_id !== 'string' || !task.chatgpt_conversation_id) {
      throw loopError('chatgpt_conversation_missing', 'task has no recorded ChatGPT conversation; review decision could not be routed back');
    }
    const projectKeys = Array.isArray(this.cfg.agentLoop?.allowedProjectKeys) ? this.cfg.agentLoop.allowedProjectKeys : [];
    if (typeof task.project_key !== 'string' || !projectKeys.includes(task.project_key)) {
      throw loopError('project_key_not_allowlisted', 'task project_key is not listed in agentLoop.allowedProjectKeys');
    }
    const rounds = Math.max(
      CHATGPT_REVIEW_MIN_ROUNDS,
      Math.min(CHATGPT_REVIEW_MAX_ROUNDS, Number(maxRounds ?? this.cfg.agentLoop?.maxRounds ?? 2) || 0),
    );
    const rootTaskId = task.parent_id && this.state.registrations[task.parent_id]
      ? this.state.registrations[task.parent_id].root_task_id : taskId;
    const rootReg = this.state.registrations[rootTaskId];
    this.state.registrations[taskId] = {
      ...(this.state.registrations[taskId] || {}),
      task_id: taskId,
      root_task_id: rootTaskId,
      workspace: path.resolve(task.workspace),
      project_key: task.project_key,
      continuation_round: rootReg?.continuation_round || 0,
      review_mode: 'chatgpt',
      autonomous: true,
      max_rounds: rounds,
      state: 'active',
      registered_at: new Date().toISOString(),
    };
    if (rootReg) {
      rootReg.review_mode = 'chatgpt';
      rootReg.autonomous = true;
      rootReg.max_rounds = rounds;
    }
    this._persist();
    // 任务可能已经跑完、回传已经按「普通完成」入队。把它改写成审查版正文，
    // 否则这条回传投出去时并没有要求 ChatGPT 回填裁决，循环只能等超时。
    this.manager?.browserReturn?.refreshReturnMessage?.(taskId);
    void this.observeTask(taskId).catch(() => {});
    return this.get(taskId);
  }

  /** 这条任务是否登记在 ChatGPT 原生审查循环上（回传正文据此决定末行）。 */
  reviewModeFor(taskId) {
    const registration = this.state.registrations[taskId];
    if (!registration) return null;
    const root = this.state.registrations[registration.root_task_id];
    return reviewModeFor(registration, root);
  }

  registerTask(taskId) {
    const task = this.manager.store.get(taskId);
    if (!task) throw loopError('not_found', `task not found: ${taskId}`);
    if (task.agent_loop_role === 'reviewer') throw loopError('reviewer_task_not_listenable', 'Reviewer tasks cannot be registered for worker review');
    if (!workspaceAllowed(this.cfg, task.workspace)) throw loopError('workspace_denied', 'workspace is outside the Agent Loop allowlist');
    if (task.backend !== 'aionui') throw loopError('unsupported_backend', 'Agent Loop only accepts AionUi conversations');
    const rootTaskId = task.parent_id && this.state.registrations[task.parent_id]
      ? this.state.registrations[task.parent_id].root_task_id : taskId;
    const prior = this.state.registrations[taskId] || {};
    this.state.registrations[taskId] = {
      ...prior,
      task_id: taskId,
      root_task_id: rootTaskId,
      workspace: path.resolve(task.workspace),
      project_key: task.project_key || null,
      continuation_round: this.state.registrations[rootTaskId]?.continuation_round || 0,
      state: 'active',
      registered_at: new Date().toISOString(),
    };
    this._persist();
    void this.observeTask(taskId).catch(() => {});
    return this.get(taskId);
  }

  autonomousPreflight(taskId = null) {
    const settings = this.cfg.agentLoop || {};
    const task = taskId ? this.manager.store.get(taskId) : null;
    const demoWorkspace = path.resolve(this.cfg.root || process.cwd(), 'workspaces/demo-research');
    const projectKeys = Array.isArray(settings.allowedProjectKeys) ? settings.allowedProjectKeys : [];
    const paidCallLimit = Math.min(2, Math.max(0, Number(settings.maxPaidCalls ?? 0) || 0));
    const roundLimit = Math.min(2, Math.max(0, Number(settings.maxRounds ?? 0) || 0));
    const blockers = [];
    if (settings.realReviewEnabled !== true) blockers.push('aionui_reviewer_disabled');
    if (settings.autoContinueEnabled !== true) blockers.push('automatic_dispatch_disabled');
    if (!this.reviewer) blockers.push('reviewer_adapter_unavailable');
    if (!this.dispatcher) blockers.push('dispatcher_adapter_unavailable');
    if (paidCallLimit < 1) blockers.push('review_call_budget_not_configured');
    if (roundLimit < 1) blockers.push('continuation_round_budget_not_configured');
    if (taskId && !task) blockers.push('task_not_found');
    if (task) {
      if (task.backend !== 'aionui' || task.agent_loop_role === 'reviewer') blockers.push('task_backend_not_supported');
      if (path.resolve(task.workspace || '') !== demoWorkspace || !workspaceAllowed(this.cfg, task.workspace)) blockers.push('workspace_not_allowlisted');
      if (typeof task.project_key !== 'string' || !projectKeys.includes(task.project_key)) blockers.push('project_key_not_allowlisted');
      if (typeof task.conversation_id !== 'string' || !task.conversation_id) blockers.push('bound_aionui_conversation_missing');
    }
    return {
      ready: blockers.length === 0,
      provider: settings.reviewerProvider || 'aionui',
      real_reviewer_enabled: settings.realReviewEnabled === true,
      auto_continue_enabled: settings.autoContinueEnabled === true,
      reviewer_adapter_available: Boolean(this.reviewer),
      dispatcher_available: Boolean(this.dispatcher),
      workspace_allowlist: [demoWorkspace],
      allowed_project_keys: projectKeys,
      max_continuation_rounds: roundLimit,
      max_reviewer_calls: paidCallLimit,
      task_id: taskId,
      task_allowed: task ? blockers.every((item) => ![
        'task_backend_not_supported', 'workspace_not_allowlisted', 'project_key_not_allowlisted', 'bound_aionui_conversation_missing',
      ].includes(item)) : null,
      blockers,
    };
  }

  startAutonomous(taskId) {
    const task = this.manager.store.get(taskId);
    const preflight = this.autonomousPreflight(taskId);
    if (!preflight.ready) throw loopError('autonomous_loop_not_ready', preflight.blockers.join(','));
    const existing = this.state.registrations[taskId];
    const rootTaskId = existing?.root_task_id || (task.parent_id && this.state.registrations[task.parent_id]
      ? this.state.registrations[task.parent_id].root_task_id : taskId);
    const conflicting = Object.values(this.state.registrations).find((item) => item.autonomous === true
      && item.state === 'active' && item.root_task_id !== rootTaskId
      && item.project_key === task.project_key && path.resolve(item.workspace) === path.resolve(task.workspace));
    if (conflicting) throw loopError('autonomous_project_already_active', 'an autonomous loop is already active for this project/workspace');
    const registration = {
      ...(existing || {}),
      task_id: taskId,
      root_task_id: rootTaskId,
      workspace: path.resolve(task.workspace),
      project_key: task.project_key,
      continuation_round: this.state.registrations[rootTaskId]?.continuation_round || 0,
      autonomous: true,
      state: 'active',
      registered_at: new Date().toISOString(),
    };
    this.state.registrations[taskId] = registration;
    const rootRegistration = this.state.registrations[rootTaskId];
    if (rootRegistration) {
      rootRegistration.autonomous = true;
      rootRegistration.project_key = task.project_key;
      rootRegistration.workspace = path.resolve(task.workspace);
      rootRegistration.review_calls_started ||= 0;
      rootRegistration.continuation_round = Math.min(2, rootRegistration.continuation_round || 0);
    }
    this._persist();
    void this.observeTask(taskId).catch(() => {});
    return { ...this.get(taskId), preflight };
  }

  stopAutonomous(taskId) {
    const registration = this.state.registrations[taskId];
    if (!registration || registration.autonomous !== true) throw loopError('autonomous_loop_not_found', 'no autonomous loop is registered for this task');
    const rootTaskId = registration.root_task_id;
    const stoppedAt = new Date().toISOString();
    for (const item of Object.values(this.state.registrations)) {
      if (item.root_task_id === rootTaskId) {
        item.state = 'stopped';
        item.stopped_at = stoppedAt;
      }
    }
    this.autonomousReviewControllers.get(rootTaskId)?.abort();
    for (const record of Object.values(this.state.events)) {
      if (!record.event.task_id || this.state.registrations[record.event.task_id]?.root_task_id !== rootTaskId) continue;
      // 正在等 ChatGPT 回复的那条也要停：只停「pending」会让一条 chatgpt-review
      // 记录继续接收对话里的回复，把手动停止变成「先停后又被续派」。
      if (record.status === 'pending' || record.review_status === 'pending_chatgpt') {
        record.status = 'stopped';
        record.review_status = 'done';
        record.decision = { decision: 'blocked', reason: 'manually_stopped' };
      }
    }
    this._persist();
    return this.get(taskId);
  }

  get(taskId) {
    const registration = this.state.registrations[taskId];
    if (!registration) return { registered: false, task_id: taskId, events: [], reviews: [] };
    const taskIds = new Set(Object.values(this.state.registrations)
      .filter((item) => item.root_task_id === registration.root_task_id).map((item) => item.task_id));
    const events = Object.values(this.state.events).filter((record) => taskIds.has(record.event.task_id));
    const rootRegistration = this.state.registrations[registration.root_task_id] || registration;
    const mode = reviewModeFor(registration, rootRegistration);
    // 阶段由事实推导，不读任何可写状态位。重启、重放、重算都必须得到同一个
    // 结果——这是「恢复后从哪一步接着跑」的唯一依据。
    const chain = [...taskIds].map((id) => {
      const records = events.filter((record) => record.event.task_id === id);
      const latest = records.sort((a, b) => String(a.event.timestamp).localeCompare(String(b.event.timestamp))).at(-1) || null;
      return {
        task_id: id,
        stage: deriveStage({
          record: latest,
          task: this.manager.store.get(id),
          registration: this.state.registrations[id],
        }),
        round: this.state.registrations[id]?.continuation_round ?? 0,
        event_id: latest?.event?.event_id || null,
        review_source: latest?.decision?.review_source || null,
        dispatch_status: latest?.dispatch_status || null,
      };
    });
    return {
      registered: true,
      registration: { ...registration },
      events: events.map((item) => ({ ...item })),
      reviews: this.state.reviews.filter((item) => taskIds.has(item.task_id)),
      auto_continue_enabled: this.autoContinueEnabled,
      mode: mode === 'chatgpt' ? 'chatgpt-review' : registration.autonomous ? 'autonomous-aionui' : this.cfg.agentLoop?.realReviewEnabled === true ? 'real-review' : 'mock',
      stage: deriveChainStage(events, { task: this.manager.store.get(taskId), registration }),
      chain,
    };
  }

  list() {
    return Object.values(this.state.registrations).filter((item) => item.task_id === item.root_task_id)
      .map((item) => this.get(item.task_id));
  }

  /**
   * 启动时把还没走完的 ChatGPT 审查循环接回去。
   *
   * 不是「重新发起」：已经派出过的轮次由 `dispatches` 的幂等键挡住，这里只把
   * 停在等待审查（或审查已出结论但续派没落地）的记录重新排进队列。所有判断都
   * 基于已落盘事实，所以重启一次、重启十次结果相同。
   */
  _recoverChatGptReviews() {
    for (const [eventId, record] of Object.entries(this.state.events)) {
      if (record.review_mode !== 'chatgpt') continue;
      const registration = this.state.registrations[record.event?.task_id];
      if (!registration) continue;
      const root = this.state.registrations[registration.root_task_id];
      if (!root || root.state !== 'active') continue;
      if (record.decision?.decision === 'revise' && record.dispatch_status === 'pending') {
        void this._enqueue(eventId);
      }
    }
    this.sweepReviewDeadlines();
  }

  /**
   * 把等过头的 ChatGPT 审查交给用户。
   *
   * 进程活着和进程重启后都要执行：只在启动时检查，会让一个连续运行的服务
   * 永远停在 REVIEW_PENDING 上，把「没人回复」和「正在等回复」混为一谈。
   */
  sweepReviewDeadlines(now = Date.now()) {
    let changed = false;
    for (const [eventId, record] of Object.entries(this.state.events)) {
      if (record.review_mode !== 'chatgpt') continue;
      if (record.review_status !== 'pending_chatgpt' || record.decision) continue;
      const registration = this.state.registrations[record.event?.task_id];
      if (!registration || this.state.registrations[registration.root_task_id]?.state !== 'active') continue;
      const deadline = Date.parse(record.review_deadline_at || '');
      if (!Number.isFinite(deadline) || now <= deadline) continue;
      // 超过截止时间仍未拿到可解析的裁决：交给用户判断，不自动续派。
      record.status = 'blocked';
      record.review_status = 'done';
      record.decision = {
        decision: 'blocked',
        reason: 'chatgpt_review_timeout',
        review_source: 'chatgpt',
        evidence: ['在等待窗口内没有观察到可解析的 ChatGPT 审查结论。'],
        next_prompt: '',
      };
      this.state.reviews.push({
        task_id: record.event.task_id, root_task_id: registration.root_task_id,
        event_id: eventId, ...record.decision, at: new Date().toISOString(),
      });
      changed = true;
    }
    if (changed) this._persist();
    return changed;
  }

  /**
   * 收到扩展观察到的 ChatGPT 回复。这是「ChatGPT 审查」路径唯一的结论来源。
   *
   * 只做三件事：
   *   1. 找到这条回传对应的、正在等审查的那条记录；不是就忽略。
   *   2. 从回复正文里解析审查工件。解析不出就只记 `last_reply`，停在
   *      REVIEW_PENDING——「回了但没按格式给结论」不等于「还在等」，也不等于
   *      「阅过同意」，两种情况都不能自动续派。
   *   3. 解析出结论就落盘并（在该模式允许时）派下一轮。
   *
   * 幂等：同一个 review_decision 只会被消费一次（`record.review_consumed_at`），
   * 浏览器每轮都会重发同一条 reply_observation，重复调用不会派第二次。
   */
  /**
   * 把一条浏览器回传对应到正在等审查的循环记录。
   *
   * 两边的事件 ID 不是同一个命名空间：浏览器回传是 `br_evt_*`（一条投递记录），
   * Agent Loop 是 `evt_*`（一条完成事件，含 outcome 与锚点）。按 ID 直接查表
   * 永远查不到；必须按「同一条任务 + 正在等 ChatGPT 审查」来对齐。
   *
   * 一条任务在任何一个时刻只可能有一条记录在等审查（下一轮是新任务），所以
   * 这个对齐是唯一的。用 `reply_consumed_at` 保证已经出过结论的那条不会被
   * 后续回传再消费一次。
   */
  _recordForReply(event) {
    const direct = this.state.events[event.event_id];
    if (direct) return direct;
    const taskId = typeof event.task_id === 'string' ? event.task_id : '';
    if (!taskId) return null;
    const candidates = Object.values(this.state.events)
      .filter((record) => record.review_mode === 'chatgpt'
        && record.event?.task_id === taskId
        && record.review_status === 'pending_chatgpt')
      .sort((a, b) => String(b.review_pending_at || '').localeCompare(String(a.review_pending_at || '')));
    return candidates[0] || null;
  }

  async onChatGptReply(event, observation) {
    if (!event?.event_id || !observation) return null;
    const record = this._recordForReply(event);
    if (!record) return null;
    const registration = this.state.registrations[record.event.task_id];
    const rootReg = registration ? this.state.registrations[registration.root_task_id] : null;
    if (!registration || reviewModeFor(registration, rootReg) !== 'chatgpt') return null;
    if (record.review_mode !== 'chatgpt') return null;

    // 回复必须属于「我们已经送达的那条回传」。没有 reply_seen 只有 user_seen
    // 时说明我们的消息进了对话、但还没有回复，继续等。
    const replySeen = observation.reply_seen === true && observation.reply_complete === true;
    record.last_reply = {
      reply_seen: observation.reply_seen === true,
      reply_complete: observation.reply_complete === true,
      reply_message_id: observation.reply_message_id || null,
      observed_at: observation.observed_at || new Date().toISOString(),
      // 诊断字段与裁决用同一份判定：真实页面上围栏被渲染成 <pre><code>，
      // 只看正文永远看不到工件，这里以观察器的代码块为准。
      has_artifact: parseReviewFromObservation(observation, {
        taskId: record.event.task_id, eventId: record.event.event_id,
      }).has_artifact,
    };
    if (record.review_consumed_at) { this._persist(); return this.get(record.event.task_id); }
    if (!replySeen) { this._persist(); return record; }
    // 已经出过结论的记录不再消费第二条回复：一轮只有一个裁决。
    if (record.decision) { this._persist(); return record; }

    const parsed = parseReviewFromObservation(observation, {
      taskId: record.event.task_id, eventId: record.event.event_id,
    });
    if (!parsed.decision) {
      record.review_rejections = Math.min(20, (record.review_rejections || 0) + 1);
      record.last_review_reject_code = parsed.code;
      this._persist();
      return record;
    }
    const task = this.manager.store.get(record.event.task_id);
    if (!task) return record;
    const evidence = [parsed.reason];
    const nextTaskPolicy = parsed.decision === 'REVISE' ? unsafePromptReason(parsed.next_task) : { ok: true };
    if (!nextTaskPolicy.ok) {
      // 续派内容越界（含命令、路径、凭据或结论过长等）：不自动执行，交给用户。
      // 这是唯一一处对 ChatGPT 给出的 next_task 做本地审视，因为接下来它会被
      // 原样当作下一轮 prompt 发给 Agent。
      //
      // 拒绝原因要能读：只说「未通过范围检查」时，一句「删掉旧的嵌套循环实现」
      // 被拦下也看不出是哪条规则，排障时无法区分策略误杀与真实危险操作。
      record.next_task_policy_rejection = {
        rule: nextTaskPolicy.rule,
        detail: nextTaskPolicy.detail,
        at: new Date().toISOString(),
      };
      return this._settleDecision(record, task, registration, {
        decision: 'blocked',
        reason: 'chatgpt_review_next_task_policy_rejected',
        evidence: [`下一轮要求被本地策略拒绝：${nextTaskPolicy.detail}（规则 ${nextTaskPolicy.rule}）。`],
        next_prompt: '',
        review_source: 'chatgpt',
        chatgpt_reply: { message_id: observation.reply_message_id || null, reason: parsed.reason },
      }, { autonomous: true });
    }
    const decision = {
      decision: parsed.decision === 'ACCEPT' ? 'approve'
        : parsed.decision === 'REVISE' ? 'revise' : 'blocked',
      reason: parsed.reason.slice(0, 1000),
      evidence,
      next_prompt: parsed.next_task || '',
      review_source: 'chatgpt',
      review_code: parsed.code,
      chatgpt_reply: {
        // 平台没有提供授权的消息 ID 读取接口；这里记录的是扩展在 DOM 上读到的
        // `data-response-body` 属性值，原样保存，不声称它是官方消息 ID。
        message_id: observation.reply_message_id || null,
        observed_at: observation.observed_at || null,
      },
    };
    record.review_consumed_at = new Date().toISOString();
    const settled = await this._settleDecision(record, task, registration, decision, { autonomous: true });
    return settled;
  }

  async observeTask(taskId) {    if (!taskId || !this.state.registrations[taskId]) return null;
    const task = this.manager.store.get(taskId);
    const registration = this.state.registrations[taskId];
    if (!task || !registration || registration.state !== 'active') return null;
    const outcome = deriveOutcome(task);
    if (!outcome) return null;
    if (outcome === 'blocked' && task.aionui_status?.awaiting_approval !== true
      && task.status !== 'needs_input' && task.aionui_status?.state?.toLowerCase() !== 'waiting_confirmation') return null;
    const anchor = outcome === 'blocked'
      ? task.aionui_status?.approval_observation_id || task.aionui_status?.approval_wait_started_at || task.finished_at || task.updated_at
      : task.finished_at || task.aionui_status?.reconciliation?.observed_at;
    if (!anchor) return null;
    const evidence = verifyAgentLoopEvidence(task, this.cfg);
    const eventId = `evt_${digest([task.id, outcome, anchor, evidence.turn_id || '', evidence.message_id || ''].join('|'), 24)}`;
    if (!this.state.events[eventId]) {
      const event = {
        event_id: eventId,
        task_id: task.id,
        conversation_id: evidence.conversation_id,
        turn_id: evidence.turn_id,
        message_id: evidence.message_id,
        project_key: task.project_key || null,
        workspace: path.resolve(task.workspace),
        outcome,
        timestamp: new Date().toISOString(),
        delivered_at: task.finished_at || null,
        artifact_refs: evidence.artifacts,
        evidence,
        ...(outcome === 'blocked' ? { block_reason: task.status === 'needs_input' ? 'needs_input' : 'waiting_confirmation' } : {}),
      };
      this.state.events[eventId] = { event, status: 'pending', review_status: 'pending', dispatch_status: null, decision: null };
      this._persist();
      this._notify(event);
    }
    await this._enqueue(eventId);
    return this.state.events[eventId];
  }

  _enqueue(eventId) {
    const record = this.state.events[eventId];
    if (!record) return Promise.resolve(null);
    const reg = this.state.registrations[record.event.task_id];
    const key = reg?.autonomous
      ? `project:${path.resolve(reg.workspace)}:${reg.project_key}`
      : reg?.root_task_id || record.event.task_id;
    const previous = this.chains.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(() => this._process(eventId)).catch((error) => {
      record.status = 'blocked';
      record.review_status = 'done';
      record.decision = { decision: 'blocked', reason: `agent_loop_error:${String(error?.message || error).slice(0, 200)}` };
      this._persist();
      return record;
    });
    this.chains.set(key, next);
    return next.finally(() => { if (this.chains.get(key) === next) this.chains.delete(key); });
  }

  async _process(eventId) {
    const record = this.state.events[eventId];
    if (!record || (record.status !== 'pending'
      && !(record.decision?.decision === 'revise' && record.dispatch_status === 'pending'))) return record;
    const event = record.event;
    const registration = this.state.registrations[event.task_id];
    const task = this.manager.store.get(event.task_id);
    if (!registration || !task) return record;
    if (record.decision) {
      if (record.decision.decision === 'revise' && record.dispatch_status === 'pending') {
        await this._dispatch(record, task, registration);
      }
      return record;
    }
    if (!workspaceAllowed(this.cfg, event.workspace) || !workspaceAllowed(this.cfg, task.workspace)) {
      record.status = 'blocked';
      record.review_status = 'done';
      record.decision = { decision: 'blocked', reason: 'workspace_not_allowlisted' };
      this._persist();
      return record;
    }
    if (event.outcome === 'blocked') {
      record.status = 'blocked';
      record.review_status = 'done';
      record.decision = { decision: 'blocked', reason: event.block_reason || 'human_action_required' };
      this.state.reviews.push({ task_id: event.task_id, event_id: eventId, ...record.decision, at: new Date().toISOString() });
      this._persist();
      return record;
    }
    if (event.outcome === 'timeout' || event.outcome === 'failed' || event.outcome === 'cancelled') {
      record.status = 'stopped';
      record.review_status = 'done';
      record.decision = { decision: 'stop', reason: `task_${event.outcome}` };
      this.state.reviews.push({ task_id: event.task_id, event_id: eventId, ...record.decision, at: new Date().toISOString() });
      this._persist();
      return record;
    }
    if (!event.evidence.source_verified) {
      record.status = 'blocked';
      record.review_status = 'done';
      record.decision = { decision: 'blocked', reason: 'delivery_source_or_evidence_unverified' };
      this.state.reviews.push({ task_id: event.task_id, event_id: eventId, ...record.decision, at: new Date().toISOString() });
      this._persist();
      return record;
    }
    const rootReg = this.state.registrations[registration.root_task_id];
    const autonomous = registration.autonomous === true || rootReg?.autonomous === true;
    // ChatGPT 原生审查：结论来自 ChatGPT 在真实对话里的回复，不调用任何本地
    // 模型。这条路径跳过 Reviewer 适配器、付费调用预算和模型策略检查——那些
    // 都是为「本地模型审查」准备的闸门，套在 ChatGPT 审查上只会让一条不发模型
    // 请求的路径被误判为「预算未配置」。审查者本身就是 ChatGPT，不需要再花钱。
    if (reviewModeFor(registration, rootReg) === 'chatgpt') {
      record.review_status = 'pending_chatgpt';
      record.review_mode = 'chatgpt';
      record.review_pending_at ||= new Date().toISOString();
      record.review_deadline_at ||= new Date(
        Date.now() + chatgptReviewTimeoutMinutes(this.cfg) * 60_000,
      ).toISOString();
      this._persist();
      this._notify({
        event_id: `${record.event.event_id}:review_pending`,
        task_id: event.task_id,
        root_task_id: registration.root_task_id,
        type: 'review_pending',
        review_mode: 'chatgpt',
        conversation_id: event.conversation_id,
        deadline_at: record.review_deadline_at,
        timestamp: new Date().toISOString(),
      });
      return record;
    }
    const perLoopReviewLimit = autonomous ? Math.min(2, Number(this.cfg.agentLoop?.maxPaidCalls ?? 0) || 0) : this.maxReviews;
    if (autonomous && (rootReg?.review_calls_started || 0) >= perLoopReviewLimit) {
      record.status = 'blocked';
      record.review_status = 'done';
      record.decision = { decision: 'blocked', reason: 'autonomous_review_call_budget_exhausted' };
      this._persist();
      return record;
    }
    if (this.state.review_calls_started >= this.maxReviews || !this.reviewer) {
      record.status = 'blocked';
      record.review_status = 'done';
      record.decision = { decision: 'blocked', reason: !this.reviewer ? 'real_reviewer_adapter_not_configured' : 'review_budget_exhausted' };
      this.state.reviews.push({ task_id: event.task_id, root_task_id: registration.root_task_id, event_id: eventId, ...record.decision, at: new Date().toISOString() });
      this._persist();
      return record;
    }
    await this._acquireSlot('review');
    if (this.state.review_calls_started >= this.maxReviews) {
      record.status = 'blocked';
      record.review_status = 'done';
      record.decision = { decision: 'blocked', reason: 'review_budget_exhausted' };
      this._persist();
      this._releaseSlot('review');
      return record;
    }
    this.state.review_calls_started += 1;
    if (autonomous) rootReg.review_calls_started = (rootReg.review_calls_started || 0) + 1;
    record.review_status = 'reviewing';
    this._persist();
    let result;
    try {
      const reviewerTask = {
        id: task.id,
        task_id: task.id,
        status: task.status,
        workspace: task.workspace,
        conversation_id: task.conversation_id,
        project_key: task.project_key || null,
        summary: task.summary,
        initial_goal: this.manager.store.get(registration.root_task_id)?.prompt || task.prompt || '',
        round: rootReg?.continuation_round || 0,
        accepted_native_turn_id: task.accepted_native_turn_id || null,
        accepted_native_msg_id: task.accepted_native_msg_id || null,
        aionui_message_id: task.aionui_message_id || null,
        validation_results: task.validation_results || null,
        test_results: task.test_results || null,
        aionui_status: {
          turn_id: task.aionui_status?.turn_id || null,
          msg_id: task.aionui_status?.msg_id || null,
          user_message_status: task.aionui_status?.user_message_status || null,
          state: task.aionui_status?.state || null,
          awaiting_approval: task.aionui_status?.awaiting_approval === true,
          reconciliation: task.aionui_status?.reconciliation || null,
        },
      };
      const controller = autonomous ? new AbortController() : null;
      if (controller) this.autonomousReviewControllers.set(registration.root_task_id, controller);
      result = await this.reviewer.review({
        event, task: reviewerTask, evidence: event.evidence, idempotency_key: `review:${eventId}`,
        autonomous, root_task_id: registration.root_task_id, signal: controller?.signal,
      });
      if (controller && this.autonomousReviewControllers.get(registration.root_task_id) === controller) {
        this.autonomousReviewControllers.delete(registration.root_task_id);
      }
    } catch (error) {
      result = { decision: 'blocked', reason: `reviewer_error:${String(error?.message || error).slice(0, 200)}` };
    } finally {
      this.autonomousReviewControllers.delete(registration.root_task_id);
      this._releaseSlot('review');
    }
    if (autonomous && rootReg?.state !== 'active') {
      record.review_status = 'done';
      record.status = 'stopped';
      record.decision = { decision: 'blocked', reason: 'manually_stopped' };
      this._persist();
      return record;
    }
    const validEvidence = Array.isArray(result?.evidence) && result.evidence.length > 0 && result.evidence.length <= 8
      && result.evidence.every((item) => typeof item === 'string' && item.trim() && item.length <= 800);
    const validNextPrompt = typeof result?.next_prompt === 'string' && result.next_prompt.length <= 20_000
      && (result.decision !== 'revise' || result.next_prompt.trim());
    const localPolicy = autonomous && result?.decision === 'revise'
      ? unsafePromptReason(result.next_prompt) : { ok: true };
    if (autonomous && result?.decision === 'revise' && !localPolicy.ok) {
      result = {
        decision: 'blocked',
        reason: 'autonomous_continuation_policy_rejected',
        evidence: [`模型给出的下一轮要求被本地策略拒绝：${localPolicy.detail}（规则 ${localPolicy.rule}）。`],
        next_prompt: '',
        autonomous_decision: {
          decision: 'NEEDS_HUMAN',
          delivery_summary: '',
          next_task: '',
          acceptance_criteria: '',
          reason: `autonomous_continuation_policy_rejected:${localPolicy.rule}`,
          question: 'The proposed next step needs a human review before execution.',
        },
      };
      record.next_task_policy_rejection = {
        rule: localPolicy.rule, detail: localPolicy.detail, at: new Date().toISOString(),
      };
    }
    const decision = result && DECISIONS.has(result.decision) && validEvidence && validNextPrompt
      ? {
        decision: result.decision,
        reason: String(result.reason || result.evidence.join('; ')).slice(0, 1000),
        evidence: result.evidence.map((item) => item.trim()),
        next_prompt: result.next_prompt.trim(),
        review_source: 'local_model',
        ...(autonomous ? { autonomous_decision: result.autonomous_decision || {
          decision: result.decision === 'approve' ? 'DONE' : result.decision === 'revise' ? 'CONTINUE' : 'NEEDS_HUMAN',
          delivery_summary: result.decision === 'approve' ? String(result.reason || result.evidence.join('; ')).slice(0, 800) : '',
          next_task: result.decision === 'revise' ? result.next_prompt.trim().slice(0, 1200) : '',
          acceptance_criteria: result.decision === 'revise' ? '完成下一步后提供可核验的结果摘要。' : '',
          reason: String(result.reason || '').slice(0, 800),
          question: ['blocked', 'stop'].includes(result.decision) ? String(result.reason || '需要人工决策。').slice(0, 500) : '',
        } } : {}),
      }
      : { decision: 'blocked', reason: 'reviewer_returned_invalid_decision', review_source: 'local_model' };
    return this._settleDecision(record, task, registration, decision, { autonomous });
  }

  /**
   * 落盘一个审查结论，并决定是否续派。本地模型审查与 ChatGPT 审查共用这一段，
   * 区别只在结论来源与轮数上限——两种审查不该各自实现一套「什么时候停」。
   */
  async _settleDecision(record, task, registration, decision, { autonomous = false } = {}) {
    const event = record.event;
    const eventId = event.event_id;
    const rootReg = this.state.registrations[registration.root_task_id];
    record.decision = decision;
    record.review_status = 'done';
    record.status = decision.decision === 'approve' ? 'approved'
      : decision.decision === 'revise' ? 'revising'
        : decision.decision === 'stop' ? 'stopped' : 'blocked';
    this.state.reviews.push({ task_id: event.task_id, root_task_id: registration.root_task_id, event_id: eventId, ...decision, at: new Date().toISOString() });
    if (decision.decision === 'revise') {
      const continuationRound = rootReg?.continuation_round || 0;
      // ChatGPT 审查的轮数上限来自登记时显式给出的值；本地模型路径沿用原上限。
      const roundLimit = decision.review_source === 'chatgpt'
        ? Math.max(0, Math.min(CHATGPT_REVIEW_MAX_ROUNDS, Number(rootReg?.max_rounds ?? this.maxRounds) || 0))
        : autonomous ? Math.min(2, this.maxRounds) : this.maxRounds;
      if (continuationRound >= roundLimit) {
        decision.decision = 'stop';
        decision.reason = `max_rounds_reached:${roundLimit}`;
        record.status = 'stopped';
        this.state.reviews[this.state.reviews.length - 1] = {
          task_id: event.task_id, root_task_id: registration.root_task_id, event_id: eventId,
          ...decision, at: new Date().toISOString(),
        };
      } else if (this._autoContinueFor(decision)) {
        record.dispatch_status = 'pending';
      } else {
        record.dispatch_status = 'dry_run';
        record.status = 'dry_run';
        record.proposed_prompt = decision.next_prompt || '';
      }
    }
    this._persist();
    if (decision.decision === 'revise' && record.dispatch_status === 'pending') await this._dispatch(record, task, registration);
    return record;
  }

  /**
   * 是否允许自动派出下一轮。
   *
   * ChatGPT 审查与本地模型审查用两个独立的开关。把两者绑在一起会让「只想让
   * ChatGPT 审、不想让本地模型花钱」这种组合无法配置；反过来，只开本地模型
   * 的部署也不会因为有人在对话里贴了一段审查工件就自动派任务。
   */
  _autoContinueFor(decision) {
    if (decision?.review_source === 'chatgpt') {
      return this.cfg.agentLoop?.chatgptReviewAutoContinue === true && Boolean(this.dispatcher);
    }
    return this.autoContinueEnabled && Boolean(this.dispatcher);
  }

  async _dispatch(record, task, registration) {
    if (registration.autonomous && registration.state !== 'active') {
      record.dispatch_status = 'stopped';
      record.status = 'stopped';
      record.decision = { ...record.decision, reason: 'manually_stopped_before_dispatch' };
      this._persist();
      return record;
    }
    if (!this._autoContinueFor(record.decision) || !this.dispatcher) {
      record.dispatch_status = 'dry_run';
      record.status = 'dry_run';
      this._persist();
      return record;
    }
    await this._acquireSlot('dispatch');
    const nextRound = (this.state.registrations[registration.root_task_id]?.continuation_round || 0) + 1;
    const idempotencyKey = `agent-loop:${digest(`${task.id}|${nextRound}|${record.event.event_id}`, 48)}`;
    const dispatch = this.state.dispatches[idempotencyKey] || {
      idempotency_key: idempotencyKey,
      task_id: task.id,
      event_id: record.event.event_id,
      round: nextRound,
      status: 'pending',
    };
    this.state.dispatches[idempotencyKey] = dispatch;
    record.dispatch_status = 'pending';
    record.idempotency_key = idempotencyKey;
    this._persist();
    // 续派只传增量目标（communication-compact-r2）：父 prompt 不再整体重复。
    // 安全前提：续派一定落在与父任务相同的原生会话（dispatcher adapter 验证
    // next.conversation_id === task.conversation_id，失败即抛错），Agent 在会话
    // 历史里能看到上一轮的完整上下文；审查意见与 next_prompt 就是本轮增量。
    // 父任务没有会话（防御，正常到不了这里）时保留父 prompt 全文——没有可靠
    // 上下文就安全回退，不赌 Agent 能猜到前情。
    const sameConversationContinuation = Boolean(task.conversation_id);
    const prompt = [
      ...(sameConversationContinuation
        ? [`[第 ${nextRound} 轮续派，父任务 ${task.id}；上下文见本会话历史]`]
        : [task.prompt]),
      record.decision.review_source === 'chatgpt'
        ? `[ChatGPT 审查意见，第 ${nextRound} 轮]`
        : `[Agent Loop review: revise, round ${nextRound}]`,
      record.decision.reason ? `Reviewer feedback: ${record.decision.reason}` : '',
      record.decision.next_prompt || '',
    ].filter(Boolean).join('\n');
    try {
      const result = await this.dispatcher.dispatch({ task, event: record.event, decision: record.decision, prompt, round: nextRound, idempotency_key: idempotencyKey });
      dispatch.status = 'submitted';
      dispatch.result = result;
      dispatch.finished_at = new Date().toISOString();
      record.dispatch_status = 'submitted';
      record.status = 'continued';
      const childId = result?.task_id;
      if (childId && this.manager.store.get(childId)) {
        const next = this.manager.store.get(childId);
        const root = this.state.registrations[registration.root_task_id];
        root.continuation_round = nextRound;
        this.state.registrations[childId] = {
          task_id: childId,
          root_task_id: registration.root_task_id,
          workspace: path.resolve(next.workspace),
          project_key: next.project_key || task.project_key || null,
          continuation_round: nextRound,
          autonomous: registration.autonomous === true || root?.autonomous === true,
          state: 'active',
          registered_at: new Date().toISOString(),
        };
      }
    } catch (error) {
      dispatch.status = 'failed';
      dispatch.error = String(error?.message || error).slice(0, 500);
      record.dispatch_status = 'failed';
      record.status = 'blocked';
    }
    this._persist();
    this._releaseSlot('dispatch');
    return record;
  }
}

