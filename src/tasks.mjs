import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { TaskStore } from './store.mjs';
import {
  collectArtifactsWithStatus, consumeNeedsInput, lateAnchorMatches, openArtifactFile, snapshotWorkspaceFiles,
} from './artifacts.mjs';
import { runCodex } from './codex.mjs';
import {
  AionUiError,
  aionuiRuntimeReady,
  createAionUiConversation,
  extractAionUiText,
  getAionUiConversationAgent,
  getAionUiConversation,
  getAionUiMessages,
  resolveAionUiAgent,
  sendAionUiMessage,
} from './aionui.mjs';
import { buildAnswerPrompt, buildMikaTaskPrompt, buildNewTaskPrompt, buildResumeTaskPrompt } from './prompts.mjs';
import { isMikaTarget } from './routing.mjs';
import { createMulticaClient } from './multica.mjs';
import { clamp, shortId, nowIso, sleep } from './util.mjs';
import { isWorkspaceAllowed } from './config.mjs';
import {
  createNativeConversation,
  inspectNativeConversation,
  readNativeTurnProgress,
  submitNativeMessage,
} from './aionui-native-messages.mjs';
import { normalizeProjectKey } from './project-sessions.mjs';
import { assessTaskResult } from './task-result-assessment.mjs';
import { DeliverableStore, autoRegisterTaskDeliverables } from './deliverables.mjs';
import {
  PERMISSION_PRESETS,
  applyConversationPermission,
  resolvePresetMode,
} from './aionui-permission-mode.mjs';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';
import { FileTransferStore, describeInputFiles } from './file-transfer.mjs';
import { verifyMikaIssueAssignment, verifyMikaRunIdentity } from './task-routes.mjs';

export const TERMINAL = new Set([
  'completed',
  'failed',
  'timeout',
  'cancelled',
  'interrupted',
  'needs_input',
]);

// 原生配对路径（不依赖 AIONUI_* 运行时变量）支持的后端。两者共用同一套
// HTTP 契约：创建、发消息、读 turn 完全一致，所以按 agent 参数化即可。
export const NATIVE_AGENTS = new Set(['codex', 'claude']);

// 软超时之后仍只读观察该回合的最长间隔。间隔有界，既不会高频打执行端，也
// 不会因为一次长任务就把 Bridge 的定时器占满。
const SOFT_TIMEOUT_MAX_INTERVAL_MS = 5 * 60_000;
// idle 无可信终态的有界观察上限：连续这么多次成功读取都只见 idle、无
// finish/error/审批，就按 uncertain 收束交人工核验。计数随任务记录持久化，
// 重启后接着算。取 3：一轮真实的流式执行 runtime 不会停在 idle，3 次连续
// idle 足以排除瞬时观察；又不至于把任务挂到软超时上限。
const UNANCHORED_IDLE_MAX_POLLS = 3;
// 远端 run 可能还活着的超时 mika 任务最多占通道多久；与迟到完成观察的 maxAgeMs 一致。
const REMOTE_BUSY_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * 不同 issue 的 mika 任务会并行跑在同一个 Bridge 工作目录下，各自把远端附件
 * 下载到 mika-results/<任务ID>/。按工作目录快照收产物时，别的任务同期下载的
 * 文件也会被扫进来——这里只排除「属于别的任务的 mika-results 子目录」。
 */
function withoutOtherMikaResults(artifacts, taskId) {
  if (!Array.isArray(artifacts)) return artifacts;
  return artifacts.filter((artifact) => {
    const rel = String(artifact?.path || '').split(/[\\/]+/u);
    return !(rel[0] === 'mika-results' && rel[1] && rel[1] !== taskId);
  });
}

/**
 * 回合推进指纹的观察记录：指纹变了就把 activity_changed_at 记成这一次观察的
 * 时间；没变就沿用上次的时间。随任务记录落盘，Bridge 重启后接着算。
 * reader 没给指纹时清空，避免用旧指纹误判停滞。
 */
function activityObservation(previous, marker, observedAt) {
  if (typeof marker !== 'string' || !marker) {
    return { activity_marker: null, activity_changed_at: null };
  }
  const unchanged = previous?.activity_marker === marker
    && typeof previous?.activity_changed_at === 'string';
  return {
    activity_marker: marker,
    activity_changed_at: unchanged ? previous.activity_changed_at : observedAt,
  };
}

// Multica run 的非终态。集合取自 CLI 的状态词表（`issue runs --active` 的说明）：
// queued / dispatched / running / waiting_local_directory。只认「明显还在跑」的
// 这几个；不在集合里的一律按终态处理，由 _finalizeMikaRun 归成失败或完成——
// 把未知状态当成「还在跑」会让任务一直挂到超时，把一个明确的失败拖成一次超时。
const MIKA_WAIT_STATES = new Set(['queued', 'dispatched', 'waiting_local_directory']);
const MIKA_ACTIVE_RUN_STATES = new Set([...MIKA_WAIT_STATES, 'running']);
const MIKA_RUN_FAILED_STATES = new Set(['failed', 'error', 'timed_out', 'timeout', 'interrupted']);
const MIKA_FINAL_RECONCILIATION_STATES = new Set([
  'run_ended_unsuccessfully', 'run_ended_without_output',
]);

/**
 * 从结果正文里取「需要人工输入」的问题清单。
 *
 * 约定见 buildMikaTaskPrompt 第 3 条：正文最前面单独一行 NEEDS_INPUT，其后
 * 每行一条问题。只认正文开头的这一段——agent 在总结里**提到**这个标记本身时，
 * 不该被当成停下等人工。
 */
function extractMikaNeedsInput(output) {
  const text = typeof output === 'string' ? output : '';
  const lines = text.split('\n').map((line) => line.trim());
  const markerIndex = lines.findIndex((line) => line === 'NEEDS_INPUT'
    || line === '**NEEDS_INPUT**' || line === 'NEEDS_INPUT:');
  if (markerIndex < 0 || markerIndex > 3) return null;
  const questions = lines.slice(markerIndex + 1)
    .map((line) => line.replace(/^(?:[-*•]|\d+[.)])\s*/u, '').trim())
    .filter((line) => line && !line.startsWith('#'));
  return questions.length ? questions.slice(0, 20) : null;
}

// 软超时等待本身的睡眠不持有进程：Bridge 有自己的 HTTP 服务保活，测试进程
// 与一次性脚本可以正常退出，不会被一个仍在跑的回合拖住。
function sleepUnref(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export class BadRequest extends Error {
  constructor(message) {
    super(message);
    this.code = 'bad_request';
  }
}

export class NotFound extends Error {
  constructor(message) {
    super(message);
    this.code = 'not_found';
  }
}

function sanitizeThreadId(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  if (!/^[A-Za-z0-9_-]{4,100}$/.test(s)) throw new BadRequest('thread_id 格式不合法');
  return s;
}

function sanitizeConversationId(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  if (!/^[A-Za-z0-9_-]{4,100}$/.test(s)) throw new BadRequest('conversation_id 格式不合法');
  return s;
}

function aionUiWorkspace(conversation) {
  return conversation?.extra?.workspace || conversation?.workspace || null;
}

function aionUiErrorText(err) {
  if (err instanceof AionUiError) return `${err.code}: ${err.message}`;
  return String(err?.message || err || '未知错误');
}

/**
 * 交付物收集没成功时，给出一句人能据以行动的原因。
 *
 * `artifact_collection_status: "unknown"` 本身不是信息：它同时覆盖「基线没拍全」
 * 「工作目录超出授权」「这次扫描超预算」三种完全不同的情况，对应动作也不同
 * （分别是用 Artifacts 声明补登、核对绑定目录、拆小工作区或调上限）。这里把
 * 收集结果里的 reason / scan_reason / baseline_reason 拼成一句短说明，随任务
 * 记录一起返回；没有原因时如实说没有，不编。
 */
function describeCollectionFailure(collection) {
  if (!collection || typeof collection !== 'object') return 'collection_result_missing';
  const parts = [collection.reason].filter((item) => typeof item === 'string' && item);
  if (typeof collection.scan_reason === 'string' && collection.scan_reason) parts.push(`scan=${collection.scan_reason}`);
  if (typeof collection.baseline_reason === 'string' && collection.baseline_reason) parts.push(`baseline=${collection.baseline_reason}`);
  if (Number.isFinite(collection.baseline_files)) parts.push(`baseline_files=${collection.baseline_files}`);
  return parts.length ? parts.join(' ') : 'collection_failed_without_reason';
}

const LATE_COMPLETION_STATUSES = Object.freeze(['ready', 'none', 'scan_incomplete', 'attribution_refused']);

/**
 * 这一回合真正可用的成果，统一只从这里取。
 *
 * 一切读取入口（get_task 顶层、get_artifact / get_artifact_binary、HTTP 读取、
 * 回传正文）都必须看到同一份东西：正常完成是任务上的 summary/artifacts；已经
 * 核实锚点的迟到完成是 late_completion 里的那一份。沿用两套视图的结果就是
 * 「回传列出了文件，get_artifact 却只认 task.artifacts，于是什么也读不到」。
 *
 * 摘要只在锚点证明是同一回合时才取：late_completion 必须带
 * message_anchor_verified、锚点与本轮接受的那一个一致（AionUi 是 turn/msg，
 * mika 是 run）、且不在审批中。
 * 文件则再严一档，只认 status=ready（见 artifacts.mjs 的 effectiveArtifacts）。
 */
function lateCompletionResult(task) {
  const late = task?.aionui_status?.late_completion;
  if (!late || typeof late !== 'object' || !LATE_COMPLETION_STATUSES.includes(late.status)) return null;
  if (task.status !== 'timeout' || late.message_anchor_verified !== true
    || late.awaiting_approval === true || task.aionui_user_action_required === true) return null;
  if (!lateAnchorMatches(task, late)) return null;
  return late;
}

function effectiveResultFields(task) {
  const late = lateCompletionResult(task);
  if (!late) {
    return {
      summary: task.summary,
      artifacts: Array.isArray(task.artifacts) ? task.artifacts : [],
      // 任务 status 是 completed 时才谈「收集完整与否」；其他终态沿用原语义。
      artifact_collection_status: task.status === 'completed'
        ? (task.artifact_collection_status || 'unknown')
        : TERMINAL.has(task.status) ? 'not_completed' : 'pending',
      artifact_collection_reason: task.status === 'completed'
        ? (typeof task.artifact_collection_reason === 'string'
          ? task.artifact_collection_reason
          : (task.artifact_collection_status && task.artifact_collection_status !== 'ready'
            ? 'reason_not_recorded_for_legacy_task' : null))
        : (TERMINAL.has(task.status) ? 'task_not_completed' : 'task_not_finished'),
      result_source: 'task',
      // 原超时事实只在迟到完成时另存，普通完成没有这一段。
      preserved_timeout: null,
    };
  }
  const artifacts = late.status === 'ready' && Array.isArray(late.artifacts) ? late.artifacts : [];
  return {
    summary: typeof late.summary === 'string' ? late.summary : task.summary,
    artifacts,
    artifact_collection_status: late.artifact_collection_status
      || (late.status === 'ready' || late.status === 'none' ? late.status : 'unknown'),
    artifact_collection_reason: late.artifact_collection_reason
      || (late.status === 'ready' || late.status === 'none' ? null : late.status),
    result_source: 'late_completion',
    preserved_timeout: late.preserved_timeout || null,
  };
}

function taskMarker(task) {
  return `[BRIDGE TASK ${task.id} |`;
}

function pendingConfirmationCount(runtime) {
  const count = runtime?.pending_confirmations;
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function safeApprovalEvents(events) {
  if (!Array.isArray(events)) return [];
  return events.filter((event) => event && typeof event.approval_event_id === 'string'
      && /^approval_[a-f0-9]{24}$/u.test(event.approval_event_id))
    .slice(0, 20)
    .map((event) => ({
      approval_event_id: event.approval_event_id,
      action_summary: typeof event.action_summary === 'string' ? event.action_summary.slice(0, 240) : 'unavailable',
      reason: typeof event.reason === 'string' ? event.reason.slice(0, 240) : 'unavailable',
      scope: typeof event.scope === 'string' ? event.scope.slice(0, 240) : 'unavailable',
      risk: typeof event.risk === 'string' ? event.risk.slice(0, 64) : 'unavailable',
      approval_location: 'AionUi conversation UI',
      available_grant_types: Array.isArray(event.available_grant_types)
        ? event.available_grant_types.filter((value) => typeof value === 'string').slice(0, 8)
        : [],
      grant_type: 'unavailable',
    }));
}

function observeApprovalEvents(events, history, observedAt) {
  const historyById = new Map((Array.isArray(history) ? history : [])
    .filter((event) => typeof event?.approval_event_id === 'string')
    .map((event) => [event.approval_event_id, event]));
  const observedEvents = [...new Map(safeApprovalEvents(events)
    .map((event) => [event.approval_event_id, event])).values()]
    .map((event) => {
      const previous = historyById.get(event.approval_event_id);
      const record = {
        ...event,
        first_seen_at: previous?.first_seen_at || observedAt,
        last_seen_at: observedAt,
        observations: (previous?.observations || 0) + 1,
        repeated: Boolean(previous),
        newly_observed: !previous,
      };
      historyById.set(event.approval_event_id, record);
      return record;
    });
  return {
    events: observedEvents,
    history: [...historyById.values()].slice(-20),
  };
}

export class TaskManager extends EventEmitter {
  constructor(cfg, nativeApi = {}) {
    super();
    this.cfg = cfg;
    this.nativeApi = {
      createNativeConversation: nativeApi.createNativeConversation || createNativeConversation,
      inspectNativeConversation: nativeApi.inspectNativeConversation || inspectNativeConversation,
      submitNativeMessage: nativeApi.submitNativeMessage || submitNativeMessage,
      readNativeTurnProgress: nativeApi.readNativeTurnProgress || readNativeTurnProgress,
      // AionCore 运行时上下文探测也走注入点：它同样是对外部环境的探测，
      // 和上面几条一样必须能被测试替换。之前直接调用模块级函数，导致用例
      // 注入的 `aionuiRuntimeReady: () => ({ready:true})` 形同虚设，一条
      // 「缺 Agent 就拒绝」的用例在无 AIONUI_* 变量的机器上被环境检查抢先
      // 拦下，误报成代码缺陷（RUIJIE-170 基线那一轮）。
      aionuiRuntimeReady: nativeApi.aionuiRuntimeReady || aionuiRuntimeReady,
    };
    // Multica CLI 客户端。mika 目标的唯一对外通道。没有配置时仍可注入一个
    // （测试用），configured 为 false 时 mika 任务会在 submit() 被拒。
    this.multica = nativeApi.multica || createMulticaClient({ cfg });
    this.store = new TaskStore(cfg).load();
    this.deliverables = new DeliverableStore(cfg);
    // ChatGPT → AionUi 的文件传输台账。`resolveTarget` 由 browser-return 注入
    // （它持有绑定台账和 AionUi 侧边栏快照）；没注入时传输层不做绑定交叉核对，
    // 只有会话自己声明的目标，测试里用得着。
    this.transfers = new FileTransferStore({
      cfg,
      // 工作目录还要过派发白名单这一关：绑定台账可能记着一个 Bridge 并不允许
      // Agent 执行的位置（旧快照、旁路写入）。文件不落进那种目录。
      allowedRoots: Array.isArray(cfg.allowedWorkspaceRoots) ? cfg.allowedWorkspaceRoots : null,
    });
    this.running = new Map(); // taskId -> task
    this.queues = new Map(); // workspace -> taskId[]
    this.reconciliationInFlight = new Map(); // taskId -> read-only progress refresh
    this._recoverStale();
    queueMicrotask(() => this._schedule());
  }

  _recoverStale() {
    // store.all() 按 created_at 倒序；重建队列必须从旧到新，否则重启后同一
    // issue 的 R7 会排到 R6 前面（RUIJIE-170，Mac 本地验证复现）。
    for (const t of [...this.store.all()].reverse()) {
      if (t.backend === 'aionui' && t.status === 'queued') {
        this._queueFor(t.workspace).push(t.id);
        continue;
      }
      // mika 任务的 `backend` 也是 aionui，`conversation_id` 装的是 issue UUID。
      // 不先拦住它，下面那条「有 conversation_id 就重新挂接原生会话」会把一条
      // Multica 任务当成 AionUi 原生会话去 resume——它根本没有原生会话，重连
      // 只会让这条任务跑进一条和它无关的执行路径。mika 的恢复语义是「按 run
      // 锚点只读跟进」，那由超时收口与迟到完成观察负责，不在这里重新派发。
      if (t.backend === 'aionui' && t.status === 'running'
        && (t.target_type === 'mika' || Boolean(t.multica_run_id))) {
        // 重启那一刻 Bridge 已经不知道远端 run 跑到哪了。落成 timeout 而不是
        // 假装还在跑：本地确实不再等它，远端仍可能活着，由迟到完成观察跟进。
        t.status = 'timeout';
        t.timed_out = true;
        t.error = 'Bridge 进程已重启，本地不再等待这一轮；Multica 上的 run 可能仍在执行，'
          + 'Bridge 会只读跟进它的终态。';
        t.finished_at = nowIso();
        t.aionui_status = {
          ...(t.aionui_status || {}),
          state: 'timeout',
          is_processing: false,
          timeout_exceeded: true,
          timeout_reason: 'bridge_restarted',
          timeout_at: t.finished_at,
          reconciliation: {
            ...(t.aionui_status?.reconciliation || {}),
            status: t.multica_run_id ? 'awaiting_run_terminal' : 'unfollowable',
            effective_status: 'timeout',
            observed_at: t.finished_at,
          },
        };
        t.history = [...(t.history || []), {
          at: t.finished_at, status: 'timeout', note: 'mika_restart_handoff_to_reconcile',
        }];
        this.store.save(t);
        continue;
      }
      if (t.backend === 'aionui' && t.status === 'running' && (t.conversation_id || t.native_create_attempted)) {
        t.status = 'queued';
        t.resume_remote = true;
        t.error = null;
        t.history = [...(t.history || []), { at: nowIso(), status: 'queued', note: 'resume_aionui_monitor' }];
        this.store.save(t);
        this._queueFor(t.workspace).push(t.id);
        continue;
      }
      if (t.status === 'queued' || t.status === 'running') {
        t.status = 'interrupted';
        t.error = 'bridge 进程已重启，任务被标记为中断；请重新提交或确认结果文件。';
        t.finished_at = nowIso();
        t.history = [...(t.history || []), { at: t.finished_at, status: 'interrupted' }];
        this.store.save(t);
      }
    }
  }

  _prepareProjectConversation(task) {
    if (task.backend !== 'aionui' || !task.project_key || task.conversation_id) return;

    const sessions = this.store.listProjectSessions(task.project_key, task.workspace);
    const candidates = task.agent
      ? sessions.filter((session) => session.agent === task.agent)
      : sessions;
    if (!task.agent && candidates.length > 1) {
      throw new BadRequest('该 project_key 在此 workspace 下关联多个 Agent；请显式指定 agent。');
    }
    const binding = candidates[0];
    if (!binding) return;
    if (binding.state !== 'ready' || !binding.conversation_id) {
      throw new BadRequest(
        `project_key=${task.project_key} 的会话绑定状态为 ${binding.state || 'unknown'}；为避免重复建会话，请先核对原任务。`
      );
    }

    task.conversation_id = sanitizeConversationId(binding.conversation_id);
    task.agent = binding.agent;
    task.project_conversation_reused = true;
    this.store.save(task);
  }

  _claimProjectConversation(task, agent, workspace = task.workspace) {
    if (task.backend !== 'aionui' || !task.project_key) return true;
    const claim = this.store.claimProjectSession({
      projectKey: task.project_key,
      workspace,
      agent,
      taskId: task.id,
    });
    if (claim.status === 'ready' && claim.session?.conversation_id) {
      task.conversation_id = sanitizeConversationId(claim.session.conversation_id);
      task.agent = agent;
      task.project_conversation_reused = true;
      this.store.save(task);
      return false;
    }
    if (claim.status === 'claimed') return true;
    throw new BadRequest(
      `project_key=${task.project_key} 的会话正在创建或状态未确认；拒绝并发创建。`
    );
  }

  _bindProjectConversation(task, agent, conversationId, workspace = task.workspace) {
    if (task.backend !== 'aionui' || !task.project_key) return;
    const result = this.store.bindProjectSession({
      projectKey: task.project_key,
      workspace,
      agent,
      taskId: task.id,
      conversationId,
    });
    if (!result.ok) {
      throw new BadRequest(
        `project_key=${task.project_key} 已绑定其他会话或有并发创建；拒绝覆盖。`
      );
    }
  }

  _markProjectConversationUncertain(task, agent = task.agent, workspace = task.workspace) {
    if (task.backend !== 'aionui' || !task.project_key || !agent) return;
    this.store.markProjectSessionUncertain({
      projectKey: task.project_key,
      workspace,
      agent,
      taskId: task.id,
    });
  }

  _releaseProjectConversationClaim(task, agent = task.agent, workspace = task.workspace) {
    if (task.backend !== 'aionui' || !task.project_key || !agent) return;
    this.store.releaseProjectSessionClaim({
      projectKey: task.project_key,
      workspace,
      agent,
      taskId: task.id,
    });
  }

  _queueCompletedDeliverableRegistration(task) {
    if (task?.status !== 'completed') return;
    // Keep task finalization synchronous and unchanged; index writes run after task state is saved.
    queueMicrotask(() => {
      try { autoRegisterTaskDeliverables(this.deliverables, task); } catch {}
    });
  }

  _queueFor(ws) {
    if (!this.queues.has(ws)) this.queues.set(ws, []);
    return this.queues.get(ws);
  }

  submit(opts = {}) {
    const cfg = this.cfg;
    const prompt = String(opts.prompt || '').trim();
    if (!prompt) throw new BadRequest('prompt 不能为空');
    if (prompt.length > 200_000) throw new BadRequest('prompt 过长（>200000 字符）');

    let projectKey;
    try {
      projectKey = normalizeProjectKey(opts.project_key);
    } catch {
      throw new BadRequest('project_key 格式不合法');
    }
    let deliverableProject;
    try {
      deliverableProject = normalizeProjectKey(opts.deliverable_project);
    } catch {
      throw new BadRequest('deliverable_project 格式不合法');
    }
    if (projectKey && deliverableProject && projectKey !== deliverableProject) {
      throw new BadRequest('project_key 与 deliverable_project 不一致');
    }
    // 续派因果：调用方说「本轮是读了哪条回传之后做的」。这里只校验指向真实
    // 任务，不要求该任务是完成态——只作为记录，不参与任何执行判断。
    let parentId = null;
    if (opts.parent_id != null && opts.parent_id !== '') {
      parentId = String(opts.parent_id);
      if (!/^task_[A-Za-z0-9_-]{6,120}$/u.test(parentId)) throw new BadRequest('parent_task_id 格式不合法');
      if (!this.store.get(parentId)) throw new BadRequest(`parent_task_id 指向的任务不存在: ${parentId}`);
    }
    // 协同监控意图：调用方（或从父任务继承）明确要求这一轮结束后继续盯着。
    // 只接受布尔值，缺省就是没有意图。这里只记事实，发不发提醒由
    // collaboration-watchdog 按自己的开关与绑定核验决定，派发不受它影响。
    let collaborationWatch = null;
    let collaborationWatchOrigin = null;
    if (opts.collaboration_watch !== undefined) {
      if (typeof opts.collaboration_watch !== 'boolean') throw new BadRequest('collaboration_watch 只接受布尔值');
      collaborationWatch = opts.collaboration_watch;
      collaborationWatchOrigin = typeof opts.collaboration_watch_origin === 'string'
        ? opts.collaboration_watch_origin.slice(0, 32) : 'caller';
    }
    const backend = String(
      opts.backend || (opts.thread_id ? 'codex_cli' : cfg.execution?.backend || 'aionui')
    ).toLowerCase();
    // 权限档位：默认不指定（null），也就是完全不动会话现有的模式——用户在
    // AionUi 或扩展弹窗里选过什么就保持什么。只有调用方显式传 read/full 时，
    // 才把这一档落到会话上。默认给 read 会把用户已经选好的 full 悄悄改回去。
    const permissionPreset = opts.permission_preset == null || opts.permission_preset === ''
      ? null
      : String(opts.permission_preset).toLowerCase();
    if (permissionPreset !== null && !Object.values(PERMISSION_PRESETS).includes(permissionPreset)) {
      throw new BadRequest('permission_preset 只支持 read 或 full');
    }
    if (backend === 'codex_cli' && permissionPreset !== null) {
      throw new BadRequest('permission_preset 仅用于 aionui 后端；codex_cli 备用后端不读取 AionUi 权限模式');
    }
    if (backend === 'codex_cli' && projectKey !== null) {
      throw new BadRequest('project_key 仅用于 aionui 后端');
    }

    const idemKey = opts.idempotency_key ? String(opts.idempotency_key).slice(0, 200) : null;
    if (idemKey) {
      const existing = this.store.findByIdem(idemKey);
      if (existing) return { task: existing, duplicate: true };
    }

    const threadId = sanitizeThreadId(opts.thread_id);
    let conversationId = sanitizeConversationId(opts.conversation_id);
    let agent = opts.agent == null || opts.agent === '' ? null : String(opts.agent);
    if (!['aionui', 'codex_cli'].includes(backend)) {
      throw new BadRequest('backend 只支持 aionui 或 codex_cli');
    }
    if (backend === 'codex_cli' && conversationId) {
      throw new BadRequest('codex_cli 模式使用 thread_id；conversation_id 仅用于 aionui 模式');
    }
    if (backend === 'aionui' && threadId) {
      throw new BadRequest('aionui 模式使用 conversation_id；thread_id 仅用于 codex_cli 模式');
    }
    if (backend === 'codex_cli' && agent) {
      throw new BadRequest('agent 仅用于 aionui 后端；codex_cli 备用后端继续使用 thread_id');
    }
    // 没带 agent 但指定了会话的，同样走原生路径（实际 Agent 由会话自己证明），
    // 所以长度上限一起管。这里不再用 `|| 'codex'` 猜身份：猜出来的 Agent 只
    // 会影响校验分支，却会让人误以为「默认就是 codex」。
    //
    // mika 目标同样是一条原生路径（一轮 run 就是一次完整回合），prompt 直接进
    // issue 评论，长度上限按同一口径管——超长评论会被 Multica 侧拒得莫名其妙。
    if (backend === 'aionui' && (NATIVE_AGENTS.has(agent) || isMikaTarget(agent) || (!agent && conversationId))
      && prompt.length > 200000) {
      throw new BadRequest('原生会话 prompt 过长（>200000 字符）；未截断或提交');
    }

    const requestedWorkspace = opts.workspace ? path.resolve(opts.workspace) : null;
    let workspace = requestedWorkspace || path.resolve(cfg.defaultWorkspace);

    // 权威路由：先确定「这条任务属于哪条 ChatGPT 对话、那个对话绑的是哪个
    // Agent 和原生会话」，再决定往哪派。这一步是「绑定 Claude 却派到 Codex」
    // 的正面修法——过去派发路径从不读绑定，缺省 Agent 又静默取 codex。
    //
    // 绑定解析器由 browser-return 注入（它持有绑定台账和 AionUi 侧边栏）。
    // 解析结果分三种：给了明确目标就用它；有绑定但无法确认/有冲突就拒绝；
    // 没有可套用的绑定，则要求调用方自己给出明确 Agent，绝不缺省。
    let route = null;
    let routeChatId = opts.chatgpt_conversation_id || null;
    // 来源必须如实记：几条识别路径强度不同，事后审计要能分清这条任务的身份
    // 是调用方明确给的、心跳推断的，还是靠「只有一条 active 绑定」套上的。
    let routeSource = routeChatId ? 'caller' : null;
    let routeConfidence = routeChatId ? 'explicit' : null;
    // 调用方点名了原生会话（conversation_id）却没说 chat id：这时它给的是一条
    // 具体、可核验的会话号，比「哪个标签开着」强。标记下来，解析成功时如实记账；
    // 解析不出来也不退回心跳推断——那会把任务送进调用方没说过的会话。
    const conversationPinnedByCaller = Boolean(conversationId && !routeChatId);
    // 续派信息比心跳更强的身份来源：调用方说「我接的是哪一轮」，那一轮任务里
    // 已经落盘了它自己的 ChatGPT 对话、Agent、原生会话和项目——这些是 Bridge
    // 亲自观察并核验过的持久化记录，不是推断。
    //
    // 过去 parent_id 只写进任务记录，完全不参与路由。真实后果：只传
    // parent_task_id 续派时，身份退到最弱的 presence 推断，两条已绑定对话里
    // 只要有唯一一条开着，任务就会被派进那条——项目、Agent、原生会话全部换掉，
    // 而它声明的父任务其实在另一条对话里。这正是「跨对话串线」。
    if (!routeChatId && parentId) {
      const parentTask = this.store.get(parentId);
      if (parentTask && typeof parentTask.chatgpt_conversation_id === 'string'
        && parentTask.chatgpt_conversation_id) {
        routeChatId = parentTask.chatgpt_conversation_id;
        routeSource = 'parent_task';
        routeConfidence = 'parent_task_record';
      }
    }
    if (backend === 'aionui' && typeof this.routeResolver === 'function') {
      // 调用方（ChatGPT 的模型）通常无法可靠地填写 chatgpt_conversation_id：
      // 隧道不传对话标识，它只能猜或照抄上文。没有显式传入时，先看「用户刚在
      // 哪条对话里亲手发过消息」——那是这次调用的因果上游，比「哪个标签可见」
      // 强：用户完全可能在这一轮执行期间切到另一条对话去读东西。
      if (!routeChatId && !conversationPinnedByCaller && typeof this.userTurnResolver === 'function') {
        let armed;
        try {
          armed = this.userTurnResolver();
        } catch {
          armed = null;
        }
        if (armed?.ambiguous === true) {
          throw new BadRequest(
            '最近有多条已绑定的 ChatGPT 对话被用户输入过，无法确定这次调用来自哪一条；'
            + '请显式传 chatgpt_conversation_id，或稍后再试。'
          );
        }
        // 用户刚在一条没绑定的对话里发了消息：这次调用多半来自那里。不派发，
        // 也不退回心跳或 project_key 去套别的绑定。
        if (armed?.unbound_caller === true) {
          throw new BadRequest(
            '用户最近所在的 ChatGPT 对话尚未绑定 AionUi 会话；拒绝派发（不会改派给其他绑定，也不会新建 Codex 会话）。'
            + '请在扩展弹窗里为这条对话绑定一个 Claude 或 Codex 会话后重试。'
          );
        }
        if (armed?.chatgpt_conversation_id) {
          routeChatId = armed.chatgpt_conversation_id;
          routeSource = 'user_turn_window';
          routeConfidence = armed.confidence || 'user_message_observed';
        }
      }
      // 其次才是 presence 心跳：它只证明「这条对话开着 / 在前台」，不证明这次
      // 调用由它发起。推断不出唯一一条就不猜，退回原来的显式路径。
      if (!routeChatId && !conversationPinnedByCaller && typeof this.chatContextResolver === 'function') {
        let inferred;
        try {
          inferred = this.chatContextResolver();
        } catch {
          inferred = null;
        }
        if (inferred?.ambiguous === true) {
          throw new BadRequest(
            '当前有多条可见的 ChatGPT 对话同时打开，无法确定这次调用来自哪一条；'
            + '请显式传 chatgpt_conversation_id，或只保留一个标签页。'
          );
        }
        // 用户眼前的对话没有绑定：这条任务多半就是从它发起的。不能拿别的绑定
        // 顶替（那是「项目里有活跃 Claude 绑定，别的对话的任务也进 Claude」），
        // 也不能退回到 project_key 静默路由。如实拒绝并告诉用户怎么恢复。
        if (inferred?.unbound_caller === true) {
          throw new BadRequest(
            '当前所在的 ChatGPT 对话尚未绑定 AionUi 会话；拒绝派发（不会改派给其他绑定）。'
            + '请在扩展弹窗里为这条对话绑定一个项目/Agent 后重试。'
          );
        }
        if (inferred?.chatgpt_conversation_id) {
          routeChatId = inferred.chatgpt_conversation_id;
          routeSource = 'presence_heartbeat';
          // 心跳只证明「这条对话开着」，不证明「这次调用由它发起」。置信度如实
          // 落进任务记录，事后能分清哪些任务是强身份、哪些是推断出来的。
          if (inferred.confidence) routeConfidence = inferred.confidence;
        }
      }
      let resolved;
      try {
        resolved = this.routeResolver({
          chatgpt_conversation_id: routeChatId,
          project_key: projectKey,
          conversation_id: conversationId,
          agent,
        });
      } catch {
        throw new BadRequest('绑定解析失败；拒绝派发。');
      }
      if (resolved && resolved.ok === true) {
        route = resolved;
        if (!routeSource) {
          if (conversationPinnedByCaller && resolved.conversation_id === conversationId) {
            // 命中的是调用方点名的那条会话本身：身份来自它给的会话号，不是心跳。
            routeSource = 'caller_conversation';
            routeConfidence = 'explicit_conversation';
          } else {
            // 没拿到显式 ID 也没推断出来，却仍解析成功：只能是 project_key 命中，
            // 或全局唯一 active 绑定。如实记录，不冒充心跳推断。
            routeSource = projectKey ? 'project_key' : 'single_active_binding';
          }
        }
        // 父任务与解析结果必须一致：调用方声明「续的是 T」，而 T 跑在另一个
        // AionUi 会话或另一个 Agent 上，说明这条任务想把一条链接到别处去。
        // 不静默接受，也不按父任务强行改路由（那可能覆盖用户显式指定的目标）；
        // 直接拒绝，让调用方自己说清楚。
        //
        // 这一条对来源是 caller 的调用同样成立：显式传的 chat id 若与父任务
        // 记录矛盾，说明调用方自己前后不一致，不能挑一边执行。
        if (parentId) {
          const parentTask = this.store.get(parentId);
          const conflicts = [];
          if (parentTask?.conversation_id
            && parentTask.conversation_id !== resolved.conversation_id) conflicts.push('conversation');
          if (parentTask?.agent && parentTask.agent !== resolved.agent) conflicts.push('agent');
          if (parentTask?.project_key && projectKey && parentTask.project_key !== projectKey) conflicts.push('project');
          if (conflicts.length) {
            throw new BadRequest(
              `parent_task_id 指向的任务跑在另一个 ${conflicts.join('/')} 上（父任务会话 ${parentTask?.conversation_id || '未知'}、`
              + `Agent ${parentTask?.agent || '未知'}、项目 ${parentTask?.project_key || '未知'}），`
              + `与本次解析出的目标（会话 ${resolved.conversation_id}、Agent ${resolved.agent}、项目 ${resolved.project_key}）不一致；`
              + '拒绝派发，未改派到任何会话。请确认续派的父任务与目标会话属于同一条协作链。'
            );
          }
        }
        agent = resolved.agent;
        conversationId = sanitizeConversationId(resolved.conversation_id);
        projectKey = resolved.project_key;
        // 调用方没指定工作目录时，用绑定会话自己的工作目录，避免同一个会话
        // 被不同目录的任务复用。
        if (!requestedWorkspace) workspace = path.resolve(resolved.workspace);
      } else if (resolved && resolved.applicable === true) {
        throw new BadRequest(
          `无法确认任务应派给哪个 Agent/会话（${resolved.code}）；拒绝派发，未回退到任何 Agent。`
        );
      } else if (!agent && !conversationId) {
        // 没有可套用的绑定，也没有明确 Agent：这是过去静默落到 Codex 的那条路。
        throw new BadRequest(
          '未指定 agent，也没有可解析的 ChatGPT 绑定或会话；拒绝派发（不会默认使用 Codex）。'
        );
      }
      // 调用方显式点名 mika，但没有任何绑定可套用：不能就这样把它交给 AionUi
      // 路径（那条路没有 mika 的执行方式），也不能退回 Codex。如实拒绝。
      if (agent && isMikaTarget(agent) && !route) {
        throw new BadRequest(
          'agent=mika 必须由一条绑定了 Mika 的 ChatGPT 对话发起；当前没有可套用的 mika 绑定，拒绝派发。'
        );
      }
    } else if (backend === 'aionui' && isMikaTarget(agent)) {
      // 没有注入路由解析器的调用方（独立使用 TaskManager 的脚本/测试）显式点名
      // mika：没有绑定台账能证明这条 issue 归属，拒绝而不是猜一条。
      throw new BadRequest(
        'agent=mika 只能由绑定了 Mika 的 ChatGPT 对话派发；本次调用没有可核验的绑定，拒绝派发。'
      );
    }

    // 已解析出的目标是 mika：把它显式标记到任务上，后续所有分支都以这个字段
    // 判定，不再从 agent 名字反推。Mika 不经过 AionUi 的 desktopPairing，也不
    // 进 NATIVE_AGENTS——那是「AionUi 原生会话」的专用集合。
    const mikaTarget = Boolean(route && isMikaTarget(route.target_type));
    if (mikaTarget) {
      if (backend !== 'aionui') {
        throw new BadRequest('mika 目标只走 aionui 后端；backend=codex_cli 不能用于 Mika 绑定。');
      }
      if (!this.multica || this.multica.configured !== true) {
        throw new BadRequest(
          'Mika 目标需要 Multica CLI 配置（cfg.multica.profile）；当前未配置，拒绝派发。'
        );
      }
      // 绑定里装 issue ID 的那一格就是 aionui_conversation_id。这里同步到
      // conversation_id，让「这条任务跑在哪个目标」在既有字段上仍然可读。
      conversationId = sanitizeConversationId(route.conversation_id);
      agent = 'mika';
      projectKey = route.project_key;
      if (!requestedWorkspace) workspace = path.resolve(route.workspace);
    }

    // Fixed task routes are injected only by the persistent task-route adapter. They are
    // never accepted from submit_task/REST request fields. Their pinned execution identity
    // is rechecked immediately before the Multica comment is posted and against the run
    // response before its result can be accepted.
    const fixedTaskRoute = opts._fixed_task_route == null ? null : opts._fixed_task_route;
    if (fixedTaskRoute !== null) {
      if (!fixedTaskRoute || typeof fixedTaskRoute !== 'object' || Array.isArray(fixedTaskRoute)
        || !mikaTarget
        || !/^[a-z][a-z0-9-]{0,63}$/u.test(fixedTaskRoute.task_key || '')
        || !Number.isSafeInteger(fixedTaskRoute.generation) || fixedTaskRoute.generation < 1
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(fixedTaskRoute.expected_agent_id || '')
        || typeof fixedTaskRoute.expected_runtime_id !== 'string'
        || !/^[A-Za-z0-9_-]{4,128}$/u.test(fixedTaskRoute.expected_runtime_id)
        || typeof fixedTaskRoute.expected_agent_name !== 'string'
        || fixedTaskRoute.expected_agent_name.toLowerCase() !== 'mika'
        || fixedTaskRoute.expected_workspace_id !== route.multica_workspace_id
        || fixedTaskRoute.expected_project_id !== route.multica_project_id
        || route.issue_id !== conversationId) {
        throw new BadRequest('固定 Mika 路由身份字段缺失或与当前绑定不一致；拒绝派发。');
      }
    }

    let st;
    try {
      st = fs.statSync(workspace);
    } catch {
      throw new BadRequest(`工作目录不存在: ${workspace}`);
    }
    if (!st.isDirectory()) throw new BadRequest(`工作目录不是目录: ${workspace}`);
    if (!isWorkspaceAllowed(cfg, workspace)) {
      throw new BadRequest(
        `工作目录不在允许范围内: ${workspace}；允许的根目录: ${cfg.allowedWorkspaceRoots.join(', ')}`
      );
    }

    // 项目默认位不再否决已确定的派发目标。
    //
    // 过去这里在「默认位指向别的会话」时拒绝提交，理由是「不能悄悄改派」。但
    // 派发目标已经由绑定或调用方点名的会话确定，默认位只是「只给 project_key
    // 时复用哪个会话」的答案，两者不是一回事。同一个 AionUi 项目本来就能有多个
    // 同 Agent 的会话，默认位指向其中之一，不该让另一条的合法派发无法提交。
    //
    // 唯一的硬约束留在 store 层：一条会话不能同时是两个项目的默认位；默认位
    // 正被另一个任务创建中时也不抢。那两条是真实的归属/并发冲突。
    let projectConversationReused = false;
    if (backend === 'aionui' && projectKey && !conversationId) {
      const sessions = this.store.listProjectSessions(projectKey, workspace);
      const candidates = agent
        ? sessions.filter((session) => session.agent === agent)
        : sessions;
      if (!agent && candidates.length > 1) {
        throw new BadRequest('该 project_key 在此 workspace 下关联多个 Agent；请显式指定 agent。');
      }
      const binding = candidates[0];
      if (binding?.state === 'ready' && binding.conversation_id) {
        conversationId = sanitizeConversationId(binding.conversation_id);
        agent = binding.agent;
        projectConversationReused = true;
      }
    }

    // 本轮要交给 Agent 的文件。只接受已经提交、已校验、且属于「这条 ChatGPT
    // 对话 + 这个 AionUi 会话 + 这个工作目录」的传输——文件引用是跨对话串线的
    // 新入口，不能只信调用方给的一串 ID。
    let inputFiles = [];
    if (opts.input_files !== undefined && opts.input_files !== null) {
      if (!Array.isArray(opts.input_files)) throw new BadRequest('input_files 必须是文件引用 ID 的数组');
      if (opts.input_files.length > 50) throw new BadRequest('input_files 单轮最多 50 个');
      if (opts.input_files.length > 0) {
        const chatId = route?.chatgpt_conversation_id || routeChatId || null;
        if (!chatId) {
          throw new BadRequest(
            '传入 input_files 时必须能确定这条任务属于哪条 ChatGPT 对话；'
            + '请显式传 chatgpt_conversation_id，或先完成会话绑定。未派发。'
          );
        }
        const resolvedFiles = this.transfers.resolveFileRefs({
          chatId,
          conversationId,
          workspace,
          fileRefs: opts.input_files,
          // 绑定代际随任务一起定格：解绑重绑同一条会话之后，上一代上传的文件
          // 不能继续被引用。没有解析出绑定（例如调用方显式给了会话）时不传，
          // 保持原有的三重核对语义。
          ...(route?.binding_id ? { bindingId: route.binding_id } : {}),
          ...(Number.isInteger(route?.binding_revision) ? { bindingRevision: route.binding_revision } : {}),
        });
        if (!resolvedFiles.ok) throw new BadRequest(`${resolvedFiles.message}；未派发。`);
        inputFiles = resolvedFiles.files;
      }
    }

    // 监控意图继承：续派任务默认继承父任务的同一份意图，但只在父任务确实
    // 属于同一代绑定、同一对话时继承。换了绑定代际或换了对话，父任务上的
    // 「继续盯着」不该自动落到一条新的协作关系上——那会让旧意图替新对话发提醒。
    // 调用方显式给了 collaboration_watch 就以它为准（false 可以明确关掉）。
    if (parentId && collaborationWatch === null) {
      const parentTask = this.store.get(parentId);
      const sameGeneration = parentTask
        && typeof parentTask.route_binding_id === 'string' && parentTask.route_binding_id
        && Number.isInteger(parentTask.route_binding_revision)
        && route
        && parentTask.route_binding_id === route.binding_id
        && parentTask.route_binding_revision === route.binding_revision;
      if (sameGeneration && typeof parentTask.collaboration_watch === 'boolean') {
        collaborationWatch = parentTask.collaboration_watch;
        collaborationWatchOrigin = 'parent_task';
      }
    }

    const maxTimeout = cfg.execution?.maxTimeoutSeconds || 7200;
    const timeoutSeconds = clamp(
      opts.timeout_seconds ?? cfg.execution?.timeoutSeconds ?? 1800,
      10,
      maxTimeout
    );

    const round = Number.isFinite(Number(opts.round)) && Number(opts.round) > 0
      ? Number(opts.round)
      : threadId || (conversationId && !mikaTarget)
        ? 2
        : 1;

    const task = {
      id: shortId('task'),
      status: 'queued',
      prompt,
      workspace,
      thread_id: threadId,
      conversation_id: conversationId,
      project_key: projectKey,
      ...(deliverableProject ? { deliverable_project: deliverableProject } : {}),
      project_conversation_reused: projectConversationReused,
      agent,
      backend,
      // 执行目标的种类。缺省是 aionui 原生会话；mika 目标由这一格显式标记，
      // 之后所有分支都以它判定，不再从 agent 名字反推（避免 mika 混进
      // NATIVE_AGENTS 那条 desktopPairing 专用路径）。
      target_type: mikaTarget ? 'mika' : (NATIVE_AGENTS.has(agent) ? agent : null),
      // mika 任务的那条 Multica issue，以及它属于哪个工作区/项目。落盘的理由：
      // 收口、取消、迟到核对都要在进程重启后仍能定位同一条 issue，不能靠
      // 重新解析绑定（绑定可能已经被用户解除）。
      ...(mikaTarget ? {
        multica_issue_id: route.issue_id || conversationId,
        multica_workspace_id: route.multica_workspace_id || null,
        multica_project_id: route.multica_project_id || null,
        multica_issue_identifier: route.issue_identifier || null,
        multica_run_id: null,
        multica_comment_id: null,
      } : {}),
      ...(fixedTaskRoute ? {
        fixed_task_route: {
          task_key: fixedTaskRoute.task_key,
          generation: fixedTaskRoute.generation,
          binding_id: route.binding_id,
          binding_revision: route.binding_revision,
          expected_agent_id: fixedTaskRoute.expected_agent_id.toLowerCase(),
          expected_runtime_id: fixedTaskRoute.expected_runtime_id,
          verification_state: 'pending',
        },
        multica_expected_agent_id: fixedTaskRoute.expected_agent_id.toLowerCase(),
        multica_expected_runtime_id: fixedTaskRoute.expected_runtime_id,
        multica_expected_agent_name: 'Mika',
        multica_expected_workspace_id: fixedTaskRoute.expected_workspace_id,
        multica_expected_project_id: fixedTaskRoute.expected_project_id,
      } : {}),
      // 派发目标是怎么确定的：来源对话、绑定 id/版本、Agent 与原生会话。
      // 回传消息与审计都靠它回答「这次任务进的是哪个 Agent 的哪个会话」。
      ...(route ? {
        route,
        chatgpt_conversation_id: route.chatgpt_conversation_id,
        // 来源对话是调用方给的、还是从扩展心跳推断的。两者都算证据，但强度
        // 不同：推断来自浏览器亲身证明「哪个标签在哪个对话」，调用方给的则
        // 只是它自己说的。审计要能分开看。
        chatgpt_conversation_source: routeSource,
        chatgpt_conversation_confidence: routeConfidence,
        route_binding_id: route.binding_id,
        route_binding_revision: route.binding_revision,
      } : {}),
      requested_workspace: requestedWorkspace,
      parent_id: parentId,
      // 派发侧语义分离（communication-compact-r1）：goal 是本轮目的的一句话
      // 陈述（调用方可选提供；回传正文「目的」行优先用它，避免从长 prompt 里
      // 机械截断），notes 是长期项目规范（只存档、不注入每轮 prompt——避免
      // 重复注入）。两者都不替代 prompt：Agent 收到的 prompt 原样下发，
      // 不擅改原始任务。
      ...(typeof opts.goal === 'string' && opts.goal.trim()
        ? { goal: opts.goal.trim().slice(0, 2000) } : {}),
      ...(typeof opts.notes === 'string' && opts.notes.trim()
        ? { project_notes: opts.notes.trim().slice(0, 20_000) } : {}),
      // 协同监控意图。null = 没表达过（旧调用方、普通单次任务）；true/false 是
      // 调用方或父任务明确说的。只看这个字段，不看 prompt 文本、也不看浏览器
      // 里「看起来完成了」的痕迹。
      ...(collaborationWatch === null ? {} : {
        collaboration_watch: collaborationWatch,
        collaboration_watch_origin: collaborationWatchOrigin,
        collaboration_watch_at: nowIso(),
      }),
      ...(opts.agent_loop_role === 'reviewer' || opts.agent_loop_role === 'worker'
        ? { agent_loop_role: opts.agent_loop_role } : {}),
      round,
      attempts: 0,
      mode: 'task',
      answers: [],
      questions: [],
      timeout_seconds: timeoutSeconds,
      approval_timeout_seconds: clamp(
        this.cfg.aionui?.approvalTimeoutSeconds ?? 3600,
        1,
        86_400
      ),
      model: opts.model ? String(opts.model) : null,
      sandbox: opts.sandbox ? String(opts.sandbox) : null,
      permission_preset: permissionPreset,
      idempotency_key: idemKey,
      // 本轮交给 Agent 的输入文件。落盘位置、大小、哈希都记下来，事后能核对
      // Agent 读到的究竟是不是用户上传的那份字节。
      input_files: inputFiles.map((file) => ({
        file_ref: file.file_ref,
        filename: file.filename,
        path: file.path,
        workspace: file.workspace,
        relative_path: file.relative_path,
        size: file.size,
        sha256: file.sha256,
      })),
      previous_summary: opts.previous_summary ? String(opts.previous_summary).slice(0, 20_000) : null,
      summary: null,
      error: null,
      exit_code: null,
      timed_out: false,
      artifacts: [],
      artifact_collection_status: 'pending',
      files: {},
      pid: null,
      aionui_status: null,
      aionui_message_id: null,
      aionui_delivery_status: null,
      aionui_submission_started_at: null,
      aionui_user_action_required: false,
      native_create_attempted: false,
      native_conversation_created: false,
      native_create_attempted_at: null,
      native_send_attempted: false,
      accepted_native_turn_id: null,
      accepted_native_msg_id: null,
      accepted_native_conversation_id: null,
      resume_remote: false,
      created_at: nowIso(),
      updated_at: nowIso(),
      started_at: null,
      finished_at: null,
      history: [{ at: nowIso(), status: 'queued' }],
    };

    this.store.save(task);
    // 项目规范（communication-compact-r2）：一次建立、按 project_key+workspace
    // 版本化复用。显式传了 notes → 写入/更新项目级规范（version+1）；续派
    // （parent_id）没传 notes → 继承父任务当时用的规范版本号（引用，不复制
    // 全文）。都没传 → 任务不带规范，不向 Agent 声称有。注入边界不变：规范
    // 不进每轮 prompt，Agent 按 get_task / 会话约定引用。
    try {
      if (typeof opts.notes === 'string' && opts.notes.trim() && projectKey) {
        // setProjectNotes 返回规范条目本身（含 version），不是 { value } 包装。
        const established = this.store.setProjectNotes({
          projectKey, workspace, notes: opts.notes, taskId: task.id,
        });
        if (established?.version) {
          task.project_notes_version = established.version;
          task.project_notes_established_here = true;
        }
      } else if (parentId && !opts.notes) {
        const parent = this.store.get(parentId);
        const parentVersion = Number(parent?.project_notes_version) || null;
        if (parentVersion) {
          task.project_notes_version = parentVersion;
        } else if (parent?.project_notes && projectKey) {
          // 父任务早于版本化机制（只有全文）：把它登记为第一版，续派链从此有版本。
          const established = this.store.setProjectNotes({
            projectKey, workspace, notes: parent.project_notes, taskId: parent.id,
          });
          if (established?.version) task.project_notes_version = established.version;
        }
      } else if (projectKey && !opts.notes) {
        // 同项目的全新任务：项目规范已建立过就引用当前最新版本（一次建立、
        // 按项目复用）。没有建立过 → 任务不带规范，不向 Agent 声称有。
        const established = this.store.getProjectNotes(projectKey, workspace);
        if (established?.version) task.project_notes_version = established.version;
      }
      if (task.project_notes_version) {
        this.store.save(task);
      }
    } catch {
      // 规范登记失败不阻塞派发：任务照常执行，只是没有版本化规范引用。
    }
    this.store.bindIdem(idemKey, task.id);
    this._queueFor(workspace).push(task.id);
    this.emit('task', this.view(task));
    queueMicrotask(() => this._schedule());
    return { task, duplicate: false };
  }

  answer(id, text) {
    const task = this.store.get(id);
    if (!task) throw new NotFound(`任务不存在: ${id}`);
    if (task.status !== 'needs_input') {
      throw new BadRequest(`任务当前状态为 ${task.status}，只有 needs_input 状态可以补充信息`);
    }
    const answer = String(text || '').trim();
    if (!answer) throw new BadRequest('answer 不能为空');

    task.answers.push({ at: nowIso(), text: answer });
    task.status = 'queued';
    task.mode = 'answer';
    task.questions = [];
    task.error = null;
    task.finished_at = null;
    // mika 的「下一轮」是 issue 上的**下一条评论**，不是同一个 run 的继续。
    // 锚点必须清掉：不清的话 `_runMika` 看到已有 `multica_comment_id` 就不会
    // 再发评论，而是回头去轮询上一轮那条已经终态的 run，直接把旧结果当成
    // 这一轮的产出——用户补充的信息根本没有送到 agent 手上。
    if (task.target_type === 'mika') {
      task.multica_comment_id = null;
      task.multica_run_id = null;
      task.multica_dispatch_at = null;
      task.round = (Number(task.round) || 1) + 1;
    }
    task.history.push({ at: nowIso(), status: 'queued', note: 'human_input_received' });
    this.store.save(task);
    this.emit('task', this.view(task));
    this._queueFor(task.workspace).push(task.id);
    queueMicrotask(() => this._schedule());
    return task;
  }

  cancel(id) {
    const task = this.store.get(id);
    if (!task) throw new NotFound(`任务不存在: ${id}`);
    // 本地已超时、但 Multica 上那条 run 还在跑的 mika 任务：它仍占着同一 issue
    // 的通道（_remoteBusyMika），下一轮会一直排队。这时取消必须可用——停掉的是
    // 远端 run，本地台账仍记 timeout（RUIJIE-170：飞牛 R8 被 R7 挡住、取消被拒）。
    if (task.target_type === 'mika' && task.status === 'timeout' && this._isRemoteBusyMika(task)) {
      return this._cancelRemoteAfterTimeout(task);
    }
    if (TERMINAL.has(task.status)) throw new BadRequest(`任务已结束（${task.status}），无法取消`);
    // mika 目标有真正的远程取消：Multica 的 `issue cancel-task`。这不是「请去
    // 界面里停」那种只能靠人的路径，所以它先于下面那条 AionUi 的分支处理。
    // 返回 Promise 的语义因此不同：调用方是 MCP/HTTP handler，它们已经 await。
    if (task.target_type === 'mika') {
      return this._cancelMika(task);
    }
    if (task.backend === 'aionui' && (task.status === 'running' || task.resume_remote)) {
      throw new BadRequest('AionUi 稳定 CLI 未提供远程停止命令；请在 AionUi 会话中停止本轮任务。桥接器继续读取该会话的实际状态。');
    }

    if (task.status === 'queued') {
      const q = this._queueFor(task.workspace);
      const i = q.indexOf(task.id);
      if (i >= 0) q.splice(i, 1);
    }
    if (task.status === 'running' && task.pid) {
      try {
        process.kill(-task.pid, 'SIGTERM');
      } catch {
        try {
          process.kill(task.pid, 'SIGTERM');
        } catch {}
      }
    }
    task.status = 'cancelled';
    task.error = '已被调用方取消';
    task.finished_at = nowIso();
    task.history.push({ at: task.finished_at, status: 'cancelled' });
    this.store.save(task);
    this.running.delete(task.id);
    this.emit('task', this.view(task));
    queueMicrotask(() => this._schedule());
    return task;
  }

  /**
   * mika 任务的取消。
   *
   * 与 AionUi 的差别在这里：Multica 有真正的远程取消（`issue cancel-task`），
   * 所以不需要让用户去界面里点。但「本地标记已取消」和「远端真的停了」是两件
   * 事，不能合并：远端取消失败时如实报错并保持运行态，否则台账说已取消、
   * agent 还在写文件，用户会以为安全了。
   *
   * 返回 Promise；非 mika 的 cancel() 仍然是同步的（既有调用方与用例都按同步
   * 契约写）。调用方需要 await 这一支。
   */
  async _cancelMika(task) {
    const issueId = task.multica_issue_id || task.conversation_id || null;
    const runId = task.multica_run_id || null;

    if (task.status === 'queued') {
      const q = this._queueFor(task.workspace);
      const i = q.indexOf(task.id);
      if (i >= 0) q.splice(i, 1);
      this._markMikaCancelled(task, { remote: 'not_started' });
      return task;
    }

    // 评论已发出但还没观察到 run：此刻取消本地任务，并如实记下「可能迟到一个
    // run」。不给用户一个假的「远端已停」。
    if (!runId) {
      this._markMikaCancelled(task, {
        remote: 'no_run_observed',
        note: '派发评论已发出但尚未观察到 run；若有 run 随后出现，Bridge 不会再认领它。',
      });
      return task;
    }

    try {
      await this._multicaFor(task).cancelTask(runId, { issueRef: issueId });
    } catch (err) {
      task.aionui_status = {
        ...(task.aionui_status || {}),
        cancel_error_code: err?.code || 'MULTICA_CANCEL_FAILED',
        cancel_error_at: nowIso(),
        observed_at: nowIso(),
      };
      this.store.save(task);
      // 本地状态不动：远端仍在跑，说已取消就是撒谎。
      throw new BadRequest(
        `远程取消失败（${err?.code || 'MULTICA_CANCEL_FAILED'}）：${String(err?.message || err).slice(0, 300)}；`
        + '该 run 可能仍在执行，请稍后重试或在 Multica 里直接停止。'
      );
    }
    this._markMikaCancelled(task, { remote: 'cancelled', run_id: runId });
    return task;
  }

  async _cancelRemoteAfterTimeout(task) {
    const issueId = task.multica_issue_id || task.conversation_id || null;
    const runId = task.multica_run_id;
    try {
      await this._multicaFor(task).cancelTask(runId, { issueRef: issueId });
    } catch (err) {
      throw new BadRequest(
        `远程取消失败（${err?.code || 'MULTICA_CANCEL_FAILED'}）：${String(err?.message || err).slice(0, 300)}；`
        + '该 run 可能仍在执行，同一项目的下一轮会继续排队。请稍后重试或在 Multica 里直接停止。'
      );
    }
    const at = nowIso();
    task.aionui_status = {
      ...(task.aionui_status || {}),
      multica_cancel: { remote: 'cancelled_after_timeout', run_id: runId, at },
      reconciliation: {
        ...(task.aionui_status?.reconciliation || {}),
        status: 'run_ended_unsuccessfully',
        run_state: 'cancelled',
        effective_status: task.status,
        observed_at: at,
      },
    };
    task.history = [...(task.history || []), { at, status: task.status, note: 'multica_remote_cancelled_after_timeout' }];
    this.store.save(task);
    this.emit('task', this.view(task));
    queueMicrotask(() => this._schedule());
    return task;
  }

  _markMikaCancelled(task, { remote, run_id = null, note = null } = {}) {
    task.status = 'cancelled';
    task.error = '已被调用方取消';
    task.finished_at = nowIso();
    task.aionui_status = {
      ...(task.aionui_status || {}),
      state: 'cancelled',
      is_processing: false,
      multica_cancel: {
        remote,
        ...(run_id ? { run_id } : {}),
        ...(note ? { note } : {}),
        at: task.finished_at,
      },
      observed_at: task.finished_at,
    };
    task.history.push({ at: task.finished_at, status: 'cancelled', note: `multica_remote_${remote}` });
    this.store.save(task);
    this.running.delete(task.id);
    this.emit('task', this.view(task));
    queueMicrotask(() => this._schedule());
  }

  /**
   * 调度通道（lane）：同一通道内串行，不同通道互不等待。
   *
   * RUIJIE-170（2026-12-08）：原来所有任务按 Bridge 工作目录排队、每个目录只跑
   * 一个。两个独立的 mika 项目（RUIJIE-254 / RUIJIE-276）都落在默认工作目录
   * demo-research 下，于是 Pax8 的长任务跑了 50 多分钟，飞牛 R5–R7 一直
   * queued。mika 任务实际在 Multica 远端执行，只往本地 mika-results/<任务ID>/
   * 下载产物，不和本地 Agent 抢工作目录，所以按 issue 分通道：同一 issue 有序、
   * 不同 issue 并行。其它任务（本地 AionUi 等）仍按工作目录，行为不变。
   */
  _laneOf(task) {
    if (task?.target_type === 'mika') {
      const issueId = task.multica_issue_id || task.conversation_id;
      if (issueId) return `mika:${issueId}`;
    }
    return `ws:${task?.workspace}`;
  }

  _laneLimit(lane) {
    const exec = this.cfg.execution || {};
    return lane.startsWith('mika:')
      ? Math.max(1, Number(exec.maxConcurrentPerProject) || 1)
      : Math.max(1, Number(exec.maxConcurrentPerWorkspace) || 1);
  }

  /**
   * 排队中的任务为什么还没派发。只读：调度通道、同通道里挡着它的任务、全局
   * 并发占用。BridgeWatch / monitor_overview / get_task 用它说明排队原因，
   * 而不是笼统地说「执行中」。
   */
  /**
   * 本地已经不等、但 Multica 远端那条 run 可能还在跑的 mika 任务：Bridge 重启
   * 时被落成 timeout，或者本地等待超时。它们不在 this.running 里，但同一 issue
   * 再派发下一轮就会和远端那条撞在一起（Mac 本地验证 acbdf34 时复现）。所以
   * 在迟到观察给出终态之前，照样占着它那条通道（一时读不到 run 列表也算占着，
   * 宁可多等一轮观察，不和远端撞车）。24 小时后迟到观察也不再跟，
   * 这里同步放手，免得一条查不到终态的 run 把通道永久锁死。
   */
  _isRemoteBusyMika(task, now = Date.now()) {
    return task?.target_type === 'mika'
      && task.status === 'timeout'
      && typeof task.multica_run_id === 'string' && Boolean(task.multica_run_id)
      && ['awaiting_run_terminal', 'run_active', 'unavailable'].includes(task.aionui_status?.reconciliation?.status)
      && !(now - Date.parse(task.finished_at || '') > REMOTE_BUSY_MAX_MS);
  }

  _remoteBusyMika() {
    const now = Date.now();
    return (this.store?.all?.() || []).filter((task) => this._isRemoteBusyMika(task, now));
  }

  queueReason(task) {
    const lane = this._laneOf(task);
    const globalMax = Math.max(1, Number(this.cfg.execution?.maxConcurrent) || 4);
    const sameLane = [...this.running.values()].filter((active) => this._laneOf(active) === lane);
    const remoteBusy = this._remoteBusyMika().filter((other) => this._laneOf(other) === lane);
    const blockedBy = [...sameLane, ...remoteBusy].map((active) => active.id);
    let reason;
    if (blockedBy.length >= this._laneLimit(lane)) {
      reason = sameLane.length ? 'same_lane_busy' : 'remote_run_still_active';
    } else if (this.running.size >= globalMax) {
      reason = 'global_limit';
    } else {
      const queue = this.queues.get(task.workspace) || [];
      const ahead = queue.slice(0, Math.max(0, queue.indexOf(task.id)))
        .filter((id) => { const other = this.store.get(id); return other && this._laneOf(other) === lane; });
      reason = ahead.length ? 'earlier_task_in_lane' : 'awaiting_scheduler';
      if (ahead.length) blockedBy.push(...ahead);
    }
    return {
      lane,
      reason,
      blocked_by: blockedBy,
      running_total: this.running.size,
      max_concurrent: globalMax,
      lane_limit: this._laneLimit(lane),
    };
  }

  _schedule() {
    const globalMax = Math.max(1, Number(this.cfg.execution?.maxConcurrent) || 4);
    const runningPerLane = new Map();
    let runningTotal = this.running.size;
    for (const active of [...this.running.values(), ...this._remoteBusyMika()]) {
      const lane = this._laneOf(active);
      runningPerLane.set(lane, (runningPerLane.get(lane) || 0) + 1);
    }
    for (const [, queue] of this.queues) {
      // 本轮已经有任务在排队等待的通道：后面同通道的任务不能插队。
      const waitingLanes = new Set();
      for (let i = 0; i < queue.length;) {
        const id = queue[i];
        const task = this.store.get(id);
        if (!task || task.status !== 'queued') { queue.splice(i, 1); continue; }
        const lane = this._laneOf(task);
        const blocked = waitingLanes.has(lane)
          || runningTotal >= globalMax
          || (runningPerLane.get(lane) || 0) >= this._laneLimit(lane)
          || (task.backend === 'aionui' && task.project_key
            && [...this.running.values()].some((active) => active.backend === 'aionui'
              && active.project_key === task.project_key
              && active.workspace === task.workspace))
          || (task.conversation_id && [...this.running.values()].some(
            (active) => active.conversation_id === task.conversation_id));
        if (blocked) {
          waitingLanes.add(lane);
          i += 1;
          continue;
        }
        queue.splice(i, 1);
        runningTotal += 1;
        runningPerLane.set(lane, (runningPerLane.get(lane) || 0) + 1);
        this._run(task).catch((err) => {
          task.status = 'failed';
          task.error = task.backend === 'aionui'
            ? `AionUi 执行失败: ${aionUiErrorText(err)}`
            : `内部错误: ${err?.stack || err}`;
          task.finished_at = nowIso();
          this.store.save(task);
          this.running.delete(task.id);
          this.emit('task', this.view(task));
          this._schedule();
        });
      }
    }
  }

  async _run(task) {
    const recoveringRemote = task.backend === 'aionui' && task.resume_remote;
    const attempt = recoveringRemote ? (task.attempts || 1) : (task.attempts || 0) + 1;
    task.attempts = attempt;
    task.resume_remote = false;
    task.status = 'running';
    if (!recoveringRemote || !task.started_at) task.started_at = nowIso();
    if (!task.artifact_baseline_status) {
      let baseline = { status: 'unavailable', files: [] };
      if (!recoveringRemote) {
        try {
          baseline = snapshotWorkspaceFiles({ workspace: task.workspace, cfg: this.cfg });
        } catch {}
      }
      task.artifact_baseline_status = baseline.status;
      task.artifact_baseline = baseline;
      task.artifact_baseline_at = nowIso();
    }
    task.finished_at = null;
    task.error = null;
    task.timed_out = false;
    task.exit_code = null;
    task.pid = null;
    task.history.push({
      at: nowIso(),
      status: 'running',
      note: recoveringRemote ? 'reattached_to_aionui_session' : `attempt ${attempt}`,
    });
    this.store.save(task);
    this.running.set(task.id, task);
    this.emit('task', this.view(task));

    // 生产 Bridge 由 LaunchAgent 启动，没有 AIONUI_* 运行时变量，AionCore CLI
    // 路径必然失败。原生配对路径对 codex 与 claude 都成立，因此按 agent 路由，
    // 只有明确请求其他 Agent 时才退到 AionCore（并要求运行时上下文）。
    //
    // 没有 agent 但指定了会话时也必须走原生路径：会话自己会证明它是哪个 Agent，
    // 由 `_runPairedNative` 回读校验。这里用 `|| 'codex'` 判断会出现「无 agent 的
    // 原生会话任务被当成 AionCore 任务」的静默错路由。
    //
    // mika 目标单独一支：它复用 aionui 后端，但目标是一条 Multica issue，
    // AionUi 的 desktopPairing（NATIVE_AGENTS）与 AionCore CLI 都不适用。
    // 用 task.target_type 判定而不是 `NATIVE_AGENTS.has(agent)`——mika 从没进
    // 那个集合，也不该进：那是「AionUi 原生会话」的名单。
    if (task.target_type === 'mika') {
      await this._runMika(task);
      return;
    }
    if (task.backend === 'aionui'
      && (NATIVE_AGENTS.has(task.agent) || (!task.agent && task.conversation_id))) {
      await this._runPairedNative(task);
      return;
    }

    const isResume = Boolean(task.thread_id || task.conversation_id);
    let prompt;
    if (task.mode === 'answer') {
      const lastAnswer = task.answers[task.answers.length - 1]?.text || '';
      prompt = buildAnswerPrompt({ task, answer: lastAnswer, workspace: task.workspace });
    } else if (isResume) {
      prompt = buildResumeTaskPrompt({
        task,
        prompt: task.prompt,
        round: task.round,
        workspace: task.workspace,
        previousSummary: task.previous_summary,
      });
    } else {
      prompt = buildNewTaskPrompt({
        task,
        prompt: task.prompt,
        round: task.round,
        workspace: task.workspace,
      });
    }

    if (task.backend === 'aionui') {
      let aionPrompt;
      try {
        aionPrompt = this._withInputFiles(task, prompt);
      } catch (err) {
        task.status = 'failed';
        task.error = err.message;
        task.finished_at = nowIso();
        task.history.push({ at: task.finished_at, status: 'failed', note: 'input_file_unverified' });
        this.store.save(task);
        this.running.delete(task.id);
        this.emit('task', this.view(task));
        this._schedule();
        return;
      }
      await this._runAionUi(task, aionPrompt, { recoveringRemote });
      return;
    }

    const result = await runCodex({
      cfg: this.cfg,
      task,
      prompt,
      isResume,
      timeoutMs: task.timeout_seconds * 1000,
      onSpawn: (pid) => {
        task.pid = pid;
        this.store.save(task);
      },
    });

    this._finalize(task, result);
  }

  /**
   * 给提示词加上输入文件的位置声明，两条 AionUi 路径共用。
   *
   * 文件在提交后可能被改过或被删掉，所以在真正发出去之前再核一次哈希。核不上
   * 就返回 null，调用方据此停止发送——把一份对不上的文件交给 Agent，等于让它
   * 在错误的前提上干活。
   */
  _withInputFiles(task, prompt) {
    const files = Array.isArray(task.input_files) ? task.input_files : [];
    if (files.length === 0) return prompt;
    // 每份输入文件带着自己的落盘位置与所属工作目录，核对以它为准；任务记录里
    // 的工作目录可能已经被改过，不能拿它倒推。
    for (const file of files) {
      const workspace = file.workspace || task.workspace || null;
      const broken = this.transfers.verifyFiles([file], { workspace });
      if (broken) {
        const error = new BadRequest(broken);
        error.code = 'INPUT_FILE_UNVERIFIED';
        throw error;
      }
    }
    return `${describeInputFiles(files)}${prompt}`;
  }

  /**
   * mika 版的输入文件声明：插在 `本轮任务：` 之前，不动首行锚点。
   *
   * 复用 `_withInputFiles` 的校验（哈希对不上就抛 `INPUT_FILE_UNVERIFIED`），
   * 只是拼接位置不同——`_withInputFiles` 一律前置，而 mika 正文的首行是
   * `[BRIDGE TASK <id> | ROUND <n>]`，被顶掉就失去了回读锚点。
   *
   * 没有 `本轮任务：` 标记时（理论上不该发生）退回前置，宁可锚点后移也不把
   * 文件声明丢掉。
   */
  _withMikaInputFiles(task, prompt) {
    const files = Array.isArray(task.input_files) ? task.input_files : [];
    if (files.length === 0) return prompt;
    for (const file of files) {
      const workspace = file.workspace || task.workspace || null;
      const broken = this.transfers.verifyFiles([file], { workspace });
      if (broken) {
        const error = new BadRequest(broken);
        error.code = 'INPUT_FILE_UNVERIFIED';
        throw error;
      }
    }
    const uploaded = this.cfg.multica?.uploadInputFiles !== false;
    const block = uploaded
      ? describeInputFiles(files).replace(/\n\n$/u, '\n')
        + '这些文件同时作为本条评论的附件上传。如果你不在 Bridge 所在的机器上、读不到上面的路径，'
        + '用 `multica attachment download <附件ID> -o <目录>` 把本条评论的附件下载下来再用。\n\n'
      : describeInputFiles(files);
    const marker = '本轮任务：\n';
    const at = prompt.indexOf(marker);
    if (at === -1) return `${block}${prompt}`;
    return `${prompt.slice(0, at)}${block}${prompt.slice(at)}`;
  }

  /**
   * 这条 mika 任务该用哪个工作区的 CLI 客户端。任务落盘时记下了它绑定的
   * `multica_workspace_id`；按它查，而不是按配置里的默认工作区——不同对话
   * 可以绑在不同工作区的 issue 上。旧任务没有这一格时退回默认客户端。
   */
  _multicaFor(task) {
    const ws = task?.multica_workspace_id;
    if (ws && typeof this.multica?.forWorkspace === 'function') return this.multica.forWorkspace(ws);
    return this.multica;
  }

  async _verifyFixedMikaExecutionTarget(task) {
    if (!task?.multica_expected_agent_id) return true;
    const route = {
      agent: {
        id: task.multica_expected_agent_id,
        runtime_id: task.multica_expected_runtime_id,
        name: task.multica_expected_agent_name || 'Mika',
      },
      target: {
        issue_id: task.multica_issue_id || task.conversation_id,
        workspace_id: task.multica_expected_workspace_id,
        project_id: task.multica_expected_project_id,
      },
    };
    try {
      if (typeof this.taskRouteRegistry?.assertTaskCurrent !== 'function') {
        const error = new Error('固定路由注册表不可用');
        error.code = 'task_route_adapter_unavailable';
        throw error;
      }
      await this.taskRouteRegistry.assertTaskCurrent(task.fixed_task_route);
      const proof = await verifyMikaIssueAssignment({
        client: this._multicaFor(task),
        route,
      });
      await this.taskRouteRegistry.assertTaskCurrent(task.fixed_task_route);
      task.multica_pre_dispatch_identity = proof;
      task.fixed_task_route = {
        ...(task.fixed_task_route || {}),
        verification_state: 'issue_and_agent_verified',
      };
      this.store.save(task);
      return true;
    } catch (error) {
      const reason = error?.code || 'execution_identity_unavailable';
      task.fixed_task_route = {
        ...(task.fixed_task_route || {}),
        verification_state: 'pre_dispatch_rejected',
        rejection_code: reason,
      };
      this.store.save(task);
      this._finishPairedNativeFailure(task, {
        error: `固定 Mika 路由执行端身份核验失败 (${reason})；未发送。`,
        code: `FIXED_ROUTE_${String(reason).toUpperCase()}`,
        state: 'identity_unverified',
      });
      return false;
    }
  }

  _rejectFixedMikaRunIdentity(task, run, reason) {
    const actualAgentId = typeof run?.agent_id === 'string' ? run.agent_id : null;
    const actualRuntimeId = typeof run?.runtime_id === 'string' ? run.runtime_id : null;
    task.fixed_task_route = {
      ...(task.fixed_task_route || {}),
      verification_state: 'run_identity_rejected',
      rejection_code: reason,
    };
    task.multica_execution_identity = {
      verified: false,
      issue_id: task.multica_issue_id || task.conversation_id,
      expected_agent_id: task.multica_expected_agent_id,
      reported_agent_id: actualAgentId,
      expected_runtime_id: task.multica_expected_runtime_id || null,
      reported_runtime_id: actualRuntimeId,
      run_id: typeof run?.id === 'string' ? run.id : null,
      source: 'multica_run_response',
      observed_at: nowIso(),
    };
    this.store.save(task);
    this._finishPairedNativeFailure(task, {
      error: `Multica run 未能证明由固定路由登记的 Mika agent 执行 (${reason})；结果已拒绝。`,
      code: reason,
      state: 'identity_unverified',
    });
  }

  /**
   * mika 目标的执行：把这一轮写成一条 issue 评论，然后轮询那条 issue 上的 run。
   *
   * 语义上它和 AionUi 原生回合是同一件事——「把一段 prompt 交给某个 agent，
   * 等它做完，取结果」。差别全在观测面：
   *
   *   - AionUi 有 turn/msg 锚点、有逐次可读的进度、有审批事件；
   *   - Multica 只有 run 记录：queued → dispatched → running → completed，
   *     以及终态时的 `result.output`。**没有逐 token 的中间输出**，所以这里
   *     不伪造进度百分比，`aionui_status` 只写实际读到的事实（state 与
   *     observed_at），让 BridgeWatch 既有判定能照常工作。
   *
   * 幂等：评论发出后把 `multica_comment_id` 落盘。进程重启导致同一任务重跑时，
   * 已经有评论就不再发第二条——重复发一条会让 agent 把同一轮任务做两遍。
   * 同理，`multica_run_id` 一旦锚定，之后只轮询那条 run，不再挑「这条 issue
   * 上最新的 run」（那可能是别的来源触发的）。
   */
  async _runMika(task) {
    if (!this.multica || this.multica.configured !== true) {
      this._finishPairedNativeFailure(task, {
        error: 'Multica CLI 未配置（cfg.multica.profile 缺失）；mika 任务未发送。',
        code: 'MULTICA_NOT_CONFIGURED',
        state: 'failed',
      });
      return;
    }
    const issueId = task.multica_issue_id || task.conversation_id;
    if (!issueId) {
      this._finishPairedNativeFailure(task, {
        error: 'mika 任务没有可派发的 issue；未发送。',
        code: 'MULTICA_ISSUE_MISSING',
        state: 'failed',
      });
      return;
    }

    let prompt;
    if (task.mode === 'answer') {
      prompt = buildMikaTaskPrompt({
        task,
        prompt: task.prompt,
        round: task.round,
        workspace: task.workspace,
        previousSummary: task.previous_summary,
        answer: task.answers[task.answers.length - 1]?.text || '',
      });
    } else {
      prompt = buildMikaTaskPrompt({
        task,
        prompt: task.prompt,
        round: task.round,
        workspace: task.workspace,
        previousSummary: task.previous_summary,
        // 「续」指的是同一条 issue 上接着上一轮做，不是同一个 run。run 永远是
        // 一次性的，所以这里看的是有没有上一轮的摘要，而不是还有没有 run ID
        // （`answer()` 会清掉 run ID，但那一轮仍然是接着做）。
        resume: Boolean(task.previous_summary) || (Number(task.round) || 1) > 1,
      });
    }

    // 输入文件的位置声明必须进这一轮的正文——mika 路径原先漏了这一步。
    //
    // AionUi 的两条路径（`_run` 的 aionui 分支、`_runPairedNative`）都在发出前
    // 调 `_withInputFiles`，只有 mika 没有。后果不是「文件没传过来」——上传、
    // 校验、落盘都照常发生——而是评论里没有 `[BRIDGE INPUT FILES]` 那段声明，
    // Mika 不知道工作目录里多了文件，也就不会去读。表现是「文件传了但没人用」，
    // 比直接失败更难查。
    //
    // 不能直接前置到整段正文最前面：首行的 `[BRIDGE TASK <id> | ROUND <n>]`
    // 是回读锚点，被文件块顶掉会让排查认不出这一轮。所以插在 `本轮任务：` 之前，
    // 与业务指令分开、又不动锚点。
    //
    // 校验不过就停下：文件在提交后被改过还照发，等于让 Mika 在错误的前提上干活。
    try {
      prompt = this._withMikaInputFiles(task, prompt);
    } catch (err) {
      this._finishPairedNativeFailure(task, {
        error: err.message,
        code: 'INPUT_FILE_UNVERIFIED',
        state: 'preflight_failed',
      });
      return;
    }

    // 第一步：把这一轮写进 issue。已经有评论就不再发（见方法头的幂等说明）。
    if (!task.multica_comment_id) {
      if (!await this._verifyFixedMikaExecutionTarget(task)) return;
      const promptFile = this._writeMikaPromptFile(task, prompt);
      let posted;
      try {
        posted = await this._multicaFor(task).postComment(issueId, {
          contentFile: promptFile,
          attachments: this._mikaInputAttachmentPaths(task),
        });
      } catch (err) {
        const code = err?.code || 'MULTICA_COMMENT_FAILED';
        // 明确拒绝（issue 不在本工作区、参数被拒）与临时失败分开：前者重试无意义，
        // 后者已经由客户端按边界重试过，到这里就是这一轮真的没发出去。
        this._finishPairedNativeFailure(task, {
          error: `向 Multica 发派发评论失败 (${code})${err?.message ? `：${String(err.message).slice(0, 300)}` : ''}；未发送。`,
          code: `MULTICA_COMMENT_${String(code).toUpperCase()}`,
          state: 'failed',
        });
        return;
      }
      const commentId = posted?.id || posted?.comment?.id || null;
      task.multica_comment_id = commentId;
      task.multica_dispatch_at = nowIso();
      task.aionui_status = {
        ...(task.aionui_status || {}),
        state: 'dispatched',
        observed_at: nowIso(),
      };
      this.store.save(task);
      this.emit('task', this.view(task));
    }

    // 第二步：轮询。间隔 2–5 秒——比 AionUi 的 1.2 秒慢，因为一条 run 的最小
    // 生命周期是几十秒；比 10 秒快，因为用户会盯着「到底动没动」。
    const pollMs = clamp(this.cfg.multica?.pollIntervalMs ?? 3000, 2000, 5000);
    const timeoutMs = task.timeout_seconds * 1000;
    const startedAt = Date.now();
    // Keep a separate, bounded wait for a worker. Observation failures have
    // their own deadline so a long queue cannot exhaust it before the first error.
    const queueLimitMs = (this.cfg.execution?.maxTimeoutSeconds || 7200) * 1000;
    let executionStart = null;
    let lastObservation = startedAt;
    let notFoundPolls = 0;
    let lastHistoryLookupAt = 0;

    for (;;) {
      if (this.store.get(task.id)?.status === 'cancelled') {
        this.running.delete(task.id);
        this._schedule();
        return;
      }
      let runs;
      try {
        const multica = this._multicaFor(task);
        runs = typeof multica.listActiveRuns === 'function'
          ? await multica.listActiveRuns(issueId)
          : await multica.listRuns(issueId, { active: true });
      } catch (err) {
        // 读不到 issue 的 run 列表：可能是临时不可用。如实记下观察失败，
        // 继续有界重试，直到超时。不把「读不到」当成「没派出去」。
        task.aionui_status = {
          ...(task.aionui_status || {}),
          state: 'observation_unavailable',
          native_error_code: err?.code || 'MULTICA_RUNS_UNAVAILABLE',
          observed_at: nowIso(),
        };
        this.store.save(task);
        if (Date.now() - lastObservation >= timeoutMs) {
          this._finalizeMikaTimeout(task, {
            error: `读取 Multica run 状态超时（${task.timeout_seconds}s）；本轮结果未确认。`,
            timeoutReason: 'multica_runs_unavailable',
          });
          return;
        }
        await sleepUnref(pollMs);
        continue;
      }

      let run = this._pickMikaRun(task, runs);
      if (!run) {
        // --active keeps the common 3-second poll small. A just-finished run can
        // disappear before we observe it, so occasionally consult history for a
        // comment-anchored match (immediately on the first miss, then at most
        // every 30 seconds). Once a run ID is known, a miss may mean it just
        // finished; the same bounded fallback finds its terminal result.
        const historyIntervalMs = Math.max(30_000, pollMs * 10);
        if (!lastHistoryLookupAt || Date.now() - lastHistoryLookupAt >= historyIntervalMs) {
          lastHistoryLookupAt = Date.now();
          try {
            const history = await this._multicaFor(task).listRuns(issueId, { active: false });
            run = this._pickMikaRun(task, history);
          } catch (err) {
            // The active query succeeded, so keep its observation. A history
            // fallback failure must not turn a known active poll into a failure.
          }
        }
      }
      if (!run) {
        notFoundPolls += 1;
        task.aionui_status = {
          ...(task.aionui_status || {}),
          state: task.multica_run_id ? 'observation_unavailable' : 'dispatched',
          multica_run_missing_polls: notFoundPolls,
          observed_at: nowIso(),
        };
        this.store.save(task);
        this.emit('task', this.view(task));
        if (Date.now() - lastObservation >= timeoutMs) {
          // 评论发出去了但从没出现过 run：这是需要人看一眼的状态，不是完成。
          this._finalizeMikaTimeout(task, {
            error: `派发评论已发出，但在 ${task.timeout_seconds}s 内没有出现对应的 Multica run；`
              + '本轮结果未确认（agent 可能被停用、issue 被归档或工作区额度用尽）。',
            timeoutReason: 'multica_run_missing',
          });
          return;
        }
        await sleepUnref(pollMs);
        continue;
      }

      const runId = String(run.id || '');
      if (runId && task.multica_run_id !== runId) {
        task.multica_run_id = runId;
        this.store.save(task);
      }
      const status = String(run.status || '').toLowerCase();
      const active = MIKA_ACTIVE_RUN_STATES.has(status);
      if (task.multica_expected_agent_id) {
        let reason = 'EXECUTION_IDENTITY_UNVERIFIED';
        try {
          verifyMikaRunIdentity({
            expectedAgentId: task.multica_expected_agent_id,
            expectedRuntimeId: task.multica_expected_runtime_id,
            run,
          });
        } catch (error) {
          reason = String(error?.code || reason).toUpperCase();
          this._rejectFixedMikaRunIdentity(task, run, reason);
          return;
        }
      }
      const now = Date.now();
      lastObservation = now;
      const waiting = MIKA_WAIT_STATES.has(status);
      if (status === 'running' && executionStart === null) {
        const remoteStart = Date.parse(run.started_at);
        executionStart = Number.isFinite(remoteStart)
          ? Math.max(startedAt, Math.min(now, remoteStart)) : now;
      }
      task.aionui_status = {
        ...(task.aionui_status || {}),
        state: status || 'unknown',
        remote_queue_ms: (executionStart ?? now) - startedAt,
        remote_execution_ms: executionStart === null ? 0 : now - executionStart,
        // run ID 顶替 AionUi 的 turn ID：BridgeWatch 的既有判定读的是这个名字，
        // 换成新字段等于让监控端看不见这一侧在动。
        turn_id: runId || null,
        is_processing: status === 'running',
        has_task: true,
        observed_at: nowIso(),
      };
      this.store.save(task);
      this.emit('task', this.view(task));

      if (active) {
        if (waiting && executionStart === null && now - startedAt >= queueLimitMs) {
          this._finalizeMikaTimeout(task, {
            error: `Multica 等待启动超过 ${queueLimitMs / 1000}s（run ${runId}），请勿重复派发。`,
            timeoutReason: 'multica_queue_timeout',
            runId,
          });
          return;
        }
        if (executionStart !== null && now - executionStart >= timeoutMs) {
          this._finalizeMikaTimeout(task, {
            error: `Multica run 超过 ${task.timeout_seconds}s 未结束（run ${runId}）；取消请用 cancel_task。`,
            timeoutReason: 'multica_run_timeout',
            runId,
          });
          return;
        }
        await sleepUnref(pollMs);
        continue;
      }

      // 终态：把 run 的结果读成这一轮的摘要。
      if (task.multica_expected_agent_id) {
        let runProof;
        try {
          runProof = verifyMikaRunIdentity({
            expectedAgentId: task.multica_expected_agent_id,
            expectedRuntimeId: task.multica_expected_runtime_id,
            run,
          });
        } catch (error) {
          this._rejectFixedMikaRunIdentity(
            task,
            run,
            String(error?.code || 'execution_identity_unverified').toUpperCase(),
          );
          return;
        }
        task.fixed_task_route = {
          ...(task.fixed_task_route || {}),
          verification_state: 'run_identity_verified',
        };
        task.multica_execution_identity = {
          verified: true,
          issue_id: task.multica_issue_id || task.conversation_id,
          expected_agent_id: task.multica_expected_agent_id,
          reported_agent_id: runProof.agent_id,
          expected_runtime_id: task.multica_expected_runtime_id,
          reported_runtime_id: runProof.runtime_id,
          workspace_id: task.multica_expected_workspace_id,
          project_id: task.multica_expected_project_id,
          run_id: runProof.run_id,
          source: 'multica_run_response',
          verified_at: nowIso(),
        };
        this.store.save(task);
      }
      await this._finalizeMikaRun(task, run);
      return;
    }
  }

  /**
   * 从该 issue 的 run 列表里挑出属于这一轮的 run。
   *
   * 优先用已锚定的 run ID。没有锚点时只认「由我们那条评论触发」的 run——
   * 别的 agent 的交接、用户直接在页面上评论都会产生 run，拿「最新一条」当
   * 自己的结果，等于把别人的工作算到自己头上。匹配不上就继续等，不猜。
   */
  _pickMikaRun(task, runs) {
    const list = Array.isArray(runs) ? runs.filter((r) => r && typeof r === 'object') : [];
    // 评论锚点优先于 run 锚点。
    //
    // run 是「这一轮」的临时对象，评论是「这一轮」永久留下的那条请求。重启后
    // 内存里可能残留上一轮的 run ID（任务记录里 `multica_run_id` 是最后一条
    // 跑过的 run），而 `answer()` 产生的新一轮已经有新评论、旧 run 早已终态。
    // 先认 run 就会把上一轮的结果当成这一轮的产出——用户补充的信息根本没送到。
    // 评论 ID 变了，就说明这是一个新轮次，旧 run 一律不算。
    const commentId = task.multica_comment_id;
    if (commentId) {
      const mine = list.filter((r) => {
        if (r.trigger_comment_id === commentId) return true;
        const evidence = r.attribution?.evidence;
        return evidence && evidence.kind === 'comment' && evidence.ref_id === commentId;
      });
      if (mine.length === 0) return null;
      // 同一条评论理论上只触发一个 run；真有多条时取最新那条，之后由
      // `multica_run_id` 锚定，不会再漂移到别的 run。
      return mine.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))[0];
    }
    if (task.multica_run_id) {
      return list.find((r) => String(r.id) === String(task.multica_run_id)) || null;
    }
    return null;
  }

  /**
   * 把终态 run 落成任务结果。
   *
   * 结果正文来源只有一个：`result.output`。这是 Multica 对「这一轮 agent 产出」
   * 的权威陈述；读不到就是读不到，不拿别的评论拼凑一段摘要。
   */
  async _finalizeMikaRun(task, run) {
    const status = String(run.status || '').toLowerCase();
    const output = typeof run.result?.output === 'string' ? run.result.output.trim() : '';
    const errorText = typeof run.error === 'string' ? run.error : '';

    // 本轮结果正文里出现 NEEDS_INPUT（见 buildMikaTaskPrompt 第 3 条）：
    // agent 按约定停下等人工。这是「等输入」，不是失败。
    const needsInput = output ? extractMikaNeedsInput(output) : null;
    if (output && !MIKA_RUN_FAILED_STATES.has(status) && status !== 'cancelled' && status !== 'canceled') {
      // 执行方挂在结果评论上的附件落到工作目录里，随后的产物收集会把它们当作
      // 本轮新增文件登记并回传。失败只记录、不影响本轮结论。
      await this._pullMikaResultFiles(task);
    }
    if (needsInput && MIKA_RUN_FAILED_STATES.has(status) === false) {
      task.summary = output;
      task.questions = needsInput;
      task.aionui_status = {
        ...(task.aionui_status || {}),
        state: 'needs_input',
        awaiting_approval: false,
        observed_at: nowIso(),
      };
      this._finalizeAionUi(task, {
        status: 'completed', summary: output, runtime: { state: 'needs_input' },
      });
      // _finalizeAionUi 会把 completed 写成终态；需要人工输入的语义要覆盖回去。
      const current = this.store.get(task.id);
      if (current && current.status === 'completed') {
        current.status = 'needs_input';
        current.questions = needsInput;
        current.history.push({ at: nowIso(), status: 'needs_input', note: 'multica_needs_input' });
        this.store.save(current);
        this.emit('task', this.view(current));
      }
      return;
    }

    if (status === 'cancelled' || status === 'canceled') {
      // 本地已经被调用方取消时，_finalizeAionUi 会保留 cancelled（它检查现状）。
      this._finalizeAionUi(task, {
        status: 'failed',
        error: 'Multica run 被取消。',
        runtime: { state: 'cancelled' },
      });
      return;
    }
    if (MIKA_RUN_FAILED_STATES.has(status)) {
      this._finalizeAionUi(task, {
        status: 'failed',
        error: errorText
          ? `Multica run ${status}：${errorText.slice(0, 800)}`
          : `Multica run 终态为 ${status}。`,
        runtime: { state: 'failed' },
      });
      return;
    }

    // completed（以及其它未归入失败的非活跃终态）：有正文才算完成。
    if (!output) {
      this._finalizeAionUi(task, {
        status: 'failed',
        error: 'Multica run 已结束，但没有可读的结果正文（result.output 为空）；本轮结果未确认。',
        runtime: { state: 'failed' },
      });
      return;
    }
    task.summary = output;
    // 终态一律落到 idle：run 已经结束，这一侧就不再「在动」。轮询循环里最后一次
    // 写入的是 `state: <run 状态>`（completed/failed），那是 run 的终态词，不是
    // 执行侧的活动状态；BridgeWatch 读的是后者。映射与 AionUi 原生路径一致——
    // 回合结束就是 idle。
    this._finalizeAionUi(task, {
      status: 'completed', summary: output, runtime: { state: 'idle' },
    });
  }

  /**
   * mika 这一轮的超时收口。三处超时（读不到 run 列表 / 评论发出但没出现 run /
   * run 一直不结束）共用这一条，原因是它们要落下的东西完全一样：
   *
   *   - 本地任务承认自己不等了（status=timeout）；
   *   - `aionui_status.state` 写成 `timeout`，**不能**沿用超时前那次观察的
   *     `running`。mika 的这一格是 Bridge 自己写的观察载体，不是 AionUi 原生
   *     会话的实时状态，`preserveNativeRuntime` 那套「原生会话可能还在、别替它
   *     宣布结束」的理由在这里不成立。留着 `running` 的后果是监控端读到一个
   *     已经收口的任务仍在执行。
   *   - `reconciliation` 记下可跟进性：有 run 锚点的任务由
   *     `reconcileTimedOutMikaTask` 只读跟进到终态；没有 run 的（评论发了、
   *     run 从未出现）没有可跟的东西，如实记 none。
   *
   * 这里不取消、不重发、不重新调度——远端 run 可能真的还在跑。
   */
  _finalizeMikaTimeout(task, { error, timeoutReason, runId = null } = {}) {
    const anchored = typeof task.multica_run_id === 'string' && task.multica_run_id.length > 0;
    task.aionui_status = {
      ...(task.aionui_status || {}),
      remote_wait_state: MIKA_WAIT_STATES.has(task.aionui_status?.state) ? task.aionui_status.state : null,
      timeout_exceeded: true,
      timeout_reason: timeoutReason || 'multica_run_timeout',
      timeout_at: nowIso(),
      // _finalizeAionUi saves and schedules synchronously. Reserve this
      // issue in the same save, before queued work can be dispatched.
      reconciliation: {
        status: anchored ? 'awaiting_run_terminal' : 'unfollowable',
        effective_status: 'timeout',
        observed_at: nowIso(),
        run_id: runId || task.multica_run_id || null,
        matched: null,
        message_anchor_verified: false,
      },
    };
    this._finalizeAionUi(task, {
      status: 'timeout',
      error,
      runtime: { state: 'timeout' },
    });
  }

  /**
   * 超时 mika 任务的只读跟进。
   *
   * 与 AionUi 的 reconcileTimedOutAionUiTask 是同一条语义：只观察、只落证据，
   * 不重发、不重新调度、不替用户取消。差别只在锚点——mika 没有原生 turn/msg，
   * 它这一轮的证据是 Bridge 亲手发的那条评论触发的、被 `multica_run_id` 钉住
   * 的那条 run。
   *
   * 完成时把结果写进 `aionui_status.late_completion`，任务状态、summary、
   * artifacts 一律不改写：那是超时那一刻的台账。视图的 effective_status 与
   * 回传的 late_completed 都从这里取。
   */
  async reconcileTimedOutMikaTask(id) {
    const task = this.store.get(id);
    if (!task || task.backend !== 'aionui' || task.target_type !== 'mika' || task.status !== 'timeout') {
      return task;
    }
    const issueId = task.multica_issue_id || task.conversation_id;
    const runId = task.multica_run_id;
    if (!issueId || typeof runId !== 'string' || !runId) {
      // 没有锚定的 run 就没有可跟的对象（评论发出但 run 从未出现）。如实记为
      // 不可跟进，绝不按「issue 上最新一条 run」去认领——那可能是别人触发的。
      task.aionui_status = {
        ...(task.aionui_status || {}),
        reconciliation: {
          ...(task.aionui_status?.reconciliation || {}),
          status: 'unfollowable',
          observed_at: nowIso(),
        },
      };
      this.store.save(task);
      return task;
    }
    // 已有定论的不再读。与原生路径一样，按 done 状态冻结。
    const existing = task.aionui_status?.late_completion;
    if (existing && typeof existing === 'object'
      && ['ready', 'none', 'scan_incomplete', 'attribution_refused'].includes(existing.status)) {
      return task;
    }
    if (MIKA_FINAL_RECONCILIATION_STATES.has(task.aionui_status?.reconciliation?.status)) {
      return task;
    }
    const active = this.reconciliationInFlight.get(id);
    if (active) return active;

    const refresh = (async () => {
      let runs;
      try {
        runs = await this._multicaFor(task).listRuns(issueId, { active: false });
      } catch (err) {
        runs = { unavailable: true, code: err?.code || 'MULTICA_RUNS_UNAVAILABLE' };
      }
      const current = this.store.get(id);
      // 期间被用户取消、或换了轮次/锚点：这次读到的结论属于旧代际，丢弃。
      if (!current || current.status !== 'timeout' || current.target_type !== 'mika'
        || (current.multica_issue_id || current.conversation_id) !== issueId
        || current.multica_run_id !== runId) return current;

      const observedAt = nowIso();
      if (runs?.unavailable) {
        current.aionui_status = {
          ...(current.aionui_status || {}),
          reconciliation: {
            ...(current.aionui_status?.reconciliation || {}),
            status: 'unavailable',
            observed_at: observedAt,
            error_code: String(runs.code || 'MULTICA_RUNS_UNAVAILABLE').slice(0, 64),
          },
        };
        this.store.save(current);
        return current;
      }

      const list = Array.isArray(runs) ? runs : [];
      const run = list.find((item) => String(item?.id || '') === runId) || null;
      if (!run) {
        // run 已经不在这个 issue 的列表里（被归档、历史被裁剪）。锚点给不出
        // 结论就不给：不猜「大概跑完了」。
        current.aionui_status = {
          ...(current.aionui_status || {}),
          reconciliation: {
            ...(current.aionui_status?.reconciliation || {}),
            status: 'run_missing',
            observed_at: observedAt,
          },
        };
        this.store.save(current);
        return current;
      }

      const status = String(run.status || '').toLowerCase();
      const isActive = MIKA_ACTIVE_RUN_STATES.has(status);
      const output = typeof run.result?.output === 'string' ? run.result.output.trim() : '';
      // 仍在跑：只更新可跟进性，不改终态、不写完成证据。
      if (isActive) {
        current.aionui_status = {
          ...(current.aionui_status || {}),
          reconciliation: {
            ...(current.aionui_status?.reconciliation || {}),
            status: 'run_active',
            effective_status: current.status,
            observed_at: observedAt,
            run_id: runId,
            run_state: status,
            matched: null,
            message_anchor_verified: false,
          },
        };
        this.store.save(current);
        this.emit('task', this.view(current));
        return current;
      }

      // 终态。只有「确实完成且有正文」才写迟到完成证据；失败/取消/空正文都只在
      // reconciliation 里如实记下 run 的终态，不伪造完成。
      const failedStates = MIKA_RUN_FAILED_STATES.has(status) || status === 'cancelled' || status === 'canceled';
      if (failedStates || !output) {
        current.aionui_status = {
          ...(current.aionui_status || {}),
          reconciliation: {
            ...(current.aionui_status?.reconciliation || {}),
            status: failedStates ? 'run_ended_unsuccessfully' : 'run_ended_without_output',
            effective_status: current.status,
            observed_at: observedAt,
            run_id: runId,
            run_state: status,
            matched: false,
            message_anchor_verified: false,
          },
        };
        this.store.save(current);
        this.emit('task', this.view(current));
        return current;
      }

      this._completeLateMikaRun(current, {
        runId, output, observedAt, runState: status,
      });
      this.store.save(current);
      this.emit('task', this.view(current));
      return current;
    })();
    this.reconciliationInFlight.set(id, refresh);
    try {
      return await refresh;
    } finally {
      if (this.reconciliationInFlight.get(id) === refresh) this.reconciliationInFlight.delete(id);
      // 远端 run 有了终态，这条 issue 的通道可能刚空出来：让排队的下一轮接上。
      queueMicrotask(() => this._schedule());
    }
  }

  /**
   * 超时 mika 任务的迟到完成事务。
   *
   * 与 `_completeLateNativeTurn` 同一个形状：只写 `aionui_status.late_completion`，
   * 原 timeout 历史整份保留在 `preserved_timeout` 里。任务状态、summary、artifacts
   * 不改写——那是超时那一刻的样子。
   *
   * 可重入：同一代际（run + 超时时刻）只写一次，后续只读观察不会覆盖已落盘的证据。
   * 归属判断按 mika 的语义：同一 issue 上如果已经有更新的、真正启动过的轮次，这一
   * 轮的产物可能已被后一轮改写，整条归属拒绝。
   */
  _completeLateMikaRun(task, { runId, output, observedAt, runState }) {
    const generation = [runId, task.finished_at || task.started_at || ''].join('\0');
    const existing = task.aionui_status?.late_completion;
    if (existing && typeof existing === 'object'
      && ['ready', 'none', 'scan_incomplete', 'attribution_refused'].includes(existing.status)
      && existing.generation === generation) {
      return existing;
    }

    const startedMs = Date.parse(task.started_at || '') || 0;
    const finishedMs = Date.parse(task.finished_at || '') || startedMs;
    // mika 的一轮工作范围是「这条任务独占的工作目录」。同一 issue 上更晚启动过的
    // 任务（续轮）会覆写同一批文件，旧一轮的产物就无法从目录里区分。
    const laterTask = this.store.all().find((other) => other.id !== task.id
      && other.target_type === 'mika'
      && (other.multica_issue_id || other.conversation_id) === (task.multica_issue_id || task.conversation_id)
      && typeof other.started_at === 'string'
      && (Date.parse(other.started_at) || 0) > finishedMs
      && other.status !== 'cancelled');
    // 同一工作区里超时之后又启动过别的任务：之后落盘的文件可能属于它们。
    const laterWorkspaceTask = this.store.all().find((other) => other.id !== task.id
      && other.backend === 'aionui'
      && other.workspace === task.workspace
      && other.status !== 'cancelled'
      && typeof other.started_at === 'string'
      && (Date.parse(other.started_at) || 0) > finishedMs);

    const baseline = task.artifact_baseline;
    let artifactStatus = 'scan_incomplete';
    let reason = null;
    let artifacts = [];
    if (laterTask || laterWorkspaceTask) {
      artifactStatus = 'attribution_refused';
      reason = laterTask ? 'later_round_in_same_issue' : 'later_task_in_same_workspace';
    } else if (!baseline || typeof baseline !== 'object' || baseline.status !== 'complete') {
      reason = !baseline ? 'baseline_missing' : 'baseline_incomplete';
    } else {
      try {
        const collection = collectArtifactsWithStatus({
          workspace: task.workspace,
          sinceMs: startedMs,
          hints: [],
          cfg: this.cfg,
          taskId: task.id,
          taskStatus: 'completed',
          baseline,
        });
        if (collection.status === 'ready') {
          const endMs = Date.parse(observedAt) || Date.now();
          artifacts = collection.artifacts.filter((artifact) => {
            const mtime = Date.parse(artifact?.mtime || '');
            return Number.isFinite(mtime) && mtime >= startedMs - 2000 && mtime <= endMs + 2000;
          });
          artifactStatus = artifacts.length > 0 ? 'ready' : 'none';
        } else {
          reason = describeCollectionFailure(collection);
        }
      } catch (err) {
        reason = `collection_threw:${err?.code || err?.name || 'error'}`;
      }
    }

    const text = typeof output === 'string' ? output.trim().slice(0, 3000) : '';
    const record = {
      status: artifactStatus,
      generation,
      // 锚点字段沿用原生路径的名字，读侧因此不需要为两种目标各写一套判据
      // （见 artifacts.mjs 的 lateAnchorMatches）。
      turn_id: runId,
      msg_id: null,
      message_anchor_verified: true,
      // 这一格是 run 的终态词，不是 AionUi 的 idle/finish。原生路径的
      // runtime_state/assistant_status 在这里没有对应物，如实置空。
      runtime_state: null,
      assistant_status: null,
      run_state: runState || null,
      awaiting_approval: false,
      anchored_at: observedAt,
      completed_at: observedAt,
      summary: text || null,
      summary_source: text ? 'multica_run_output' : null,
      turn_tools: [],
      artifacts,
      artifact_collection_status: artifactStatus === 'ready' || artifactStatus === 'none'
        ? artifactStatus : artifactStatus === 'attribution_refused' ? 'not_collected_attribution_refused' : 'unknown',
      artifact_collection_reason: reason,
      attribution: {
        workspace: task.workspace,
        baseline_status: baseline?.status || 'missing',
        baseline_at: task.artifact_baseline_at || null,
        later_task: laterTask?.id || null,
        later_workspace_task: laterWorkspaceTask?.id || null,
      },
      preserved_timeout: {
        status: task.status,
        error: task.error || null,
        timeout_reason: task.aionui_status?.timeout_reason || null,
        timeout_at: task.aionui_status?.timeout_at || null,
        finished_at: task.finished_at || null,
      },
    };
    task.aionui_status = {
      ...(task.aionui_status || {}),
      late_completion: record,
      reconciliation: {
        status: 'late_completed',
        effective_status: 'late_completed',
        observed_at: observedAt,
        run_id: runId,
        run_state: runState || null,
        matched: true,
        message_anchor_verified: true,
      },
    };
    return record;
  }

  /**
   * 本轮要随派发评论上传的输入文件（绝对路径）。
   *
   * Multica agent 不一定和 Bridge 在同一台机器上：评论里写的路径对远端执行方
   * 没有意义，所以把文件本身作为附件带上。只上传核对过哈希、仍在原位的文件
   * （`_withMikaInputFiles` 已经核过一遍；这里只做存在性检查）。
   */
  _mikaInputAttachmentPaths(task) {
    if (this.cfg.multica?.uploadInputFiles === false) return [];
    const files = Array.isArray(task.input_files) ? task.input_files : [];
    const out = [];
    for (const file of files) {
      const workspace = file.workspace || task.workspace || null;
      const abs = typeof file.path === 'string' && path.isAbsolute(file.path)
        ? file.path
        : (workspace && file.relative_path ? path.join(workspace, file.relative_path) : null);
      try {
        if (abs && fs.statSync(abs).isFile()) out.push(abs);
      } catch {}
    }
    return out;
  }

  /**
   * 回收执行方挂在结果评论上的附件，下载到 `<工作目录>/mika-results/<任务ID>/`。
   *
   * 只认这一轮的回复：父评论必须是 Bridge 这一轮发出的派发评论，作者必须是
   * agent。别的评论（人写的、上一轮的）不算本轮产出。下载失败只记录原因，
   * 不改变本轮结论——正文结果已经拿到了，文件缺失由回传里的产物清单如实体现。
   */
  async _pullMikaResultFiles(task) {
    if (this.cfg.multica?.downloadResultFiles === false) return;
    const issueId = task.multica_issue_id || task.conversation_id;
    const commentId = task.multica_comment_id;
    if (!issueId || !commentId || !task.workspace) return;
    const client = this._multicaFor(task);
    if (typeof client?.listIssueComments !== 'function'
      || typeof client?.downloadAttachment !== 'function') return;
    const maxFiles = clamp(this.cfg.multica?.maxResultFiles ?? 20, 1, 100);
    const maxBytes = clamp(this.cfg.multica?.maxResultFileBytes ?? 100 * 1024 * 1024, 1, 1024 * 1024 * 1024);
    const pulled = [];
    const skipped = [];
    try {
      const comments = await client.listIssueComments(issueId, {
        since: task.multica_dispatch_at || null,
      });
      const replies = comments.filter((c) => c.parent_id === commentId
        && c.id !== commentId
        && String(c.author_type || '').toLowerCase() === 'agent');
      const dir = path.join(task.workspace, 'mika-results', task.id);
      for (const reply of replies) {
        for (const att of Array.isArray(reply.attachments) ? reply.attachments : []) {
          if (!att?.id) continue;
          if (pulled.length >= maxFiles) { skipped.push({ id: att.id, reason: 'too_many_files' }); continue; }
          const size = Number(att.size_bytes);
          if (Number.isFinite(size) && size > maxBytes) { skipped.push({ id: att.id, reason: 'too_large' }); continue; }
          fs.mkdirSync(dir, { recursive: true });
          const got = await client.downloadAttachment(att.id, { dir });
          pulled.push({
            attachment_id: att.id,
            comment_id: reply.id,
            filename: got?.filename || att.filename || null,
            path: got?.path ? path.relative(task.workspace, got.path) : null,
            size: Number(got?.size ?? att.size_bytes) || null,
          });
        }
      }
      task.mika_result_files = pulled;
      task.mika_result_files_skipped = skipped;
      task.mika_result_files_error = null;
    } catch (err) {
      task.mika_result_files = pulled;
      task.mika_result_files_skipped = skipped;
      task.mika_result_files_error = `${err?.code || 'error'}: ${String(err?.message || err).slice(0, 300)}`;
    }
    this.store.save(task);
  }

  /**
   * 把执行方（Multica agent）主动发起的一条消息登记成一条「已完成」的 mika
   * 任务，让既有的浏览器回传链路把它投递进绑定的 ChatGPT 对话。
   *
   * 为什么借任务记录而不是另开一条投递通道：回传的去重、台账、绑定校验、
   * 扩展协议全部以任务为单位。复用它们，ChatGPT 侧看到的就是一条普通回传，
   * 回复方式也和平时一样（submit_task 续派到同一个 mika 目标）。
   *
   * 幂等：任务 ID 由评论 ID 决定，同一条评论只会登记一次。
   *
   * @param {{ binding: object, comment: object, message: string, workspace: string,
   *           projectKey: string, issueIdentifier?: string|null, downloadFiles?: boolean }} opts
   */
  async recordMikaAgentMessage({
    binding, comment, message, workspace, projectKey, issueIdentifier = null, downloadFiles = true,
  } = {}) {
    const id = `mikamsg_${String(comment?.id || '').replace(/[^A-Za-z0-9_-]/gu, '')}`;
    if (!comment?.id || id.length < 12) throw new BadRequest('invalid_agent_message');
    const existing = this.store.get(id);
    if (existing) return { task: existing, duplicate: true };
    const issueId = binding.aionui_conversation_id;
    const at = nowIso();
    let baseline = { status: 'unavailable', files: [] };
    try { baseline = snapshotWorkspaceFiles({ workspace, cfg: this.cfg }); } catch {}
    const task = {
      id,
      status: 'running',
      origin: 'mika_agent_message',
      prompt: `（Mika 主动发起）${String(message).split('\n')[0].slice(0, 200)}`,
      goal: 'Mika 主动发来的消息，请处理后用 submit_task 回复同一个 mika 目标',
      workspace,
      thread_id: null,
      conversation_id: issueId,
      project_key: projectKey,
      agent: 'mika',
      backend: 'aionui',
      target_type: 'mika',
      multica_issue_id: issueId,
      multica_workspace_id: binding.identity?.multica?.workspace_id || this.multica?.workspaceId || null,
      multica_project_id: null,
      multica_issue_identifier: issueIdentifier,
      // 主动消息没有 run 可锚定：用评论 ID 充当锚点，完成证据核对的是同一个值。
      multica_run_id: comment.id,
      multica_comment_id: comment.id,
      chatgpt_conversation_id: binding.chatgpt_conversation_id,
      chatgpt_conversation_source: 'mika_agent_message',
      route_binding_id: binding.binding_id || null,
      round: 1,
      attempts: 1,
      mode: 'task',
      answers: [],
      questions: [],
      timeout_seconds: 60,
      input_files: [],
      previous_summary: null,
      summary: null,
      error: null,
      exit_code: null,
      timed_out: false,
      artifacts: [],
      artifact_collection_status: 'pending',
      artifact_baseline_status: baseline.status,
      artifact_baseline: baseline,
      artifact_baseline_at: at,
      files: {},
      pid: null,
      aionui_status: { state: 'idle', turn_id: comment.id, is_processing: false, has_task: false, observed_at: at },
      aionui_user_action_required: false,
      created_at: comment.created_at || at,
      updated_at: at,
      started_at: at,
      finished_at: null,
      history: [{ at, status: 'running', note: `mika_agent_message ${comment.id}` }],
    };
    if (downloadFiles) {
      task.multica_dispatch_at = null;
      const dir = path.join(workspace, 'mika-results', id);
      const pulled = [];
      try {
        for (const att of Array.isArray(comment.attachments) ? comment.attachments : []) {
          if (!att?.id || pulled.length >= clamp(this.cfg.multica?.maxResultFiles ?? 20, 1, 100)) continue;
          fs.mkdirSync(dir, { recursive: true });
          const got = await this._multicaFor(task).downloadAttachment(att.id, { dir });
          pulled.push({ attachment_id: att.id, filename: got?.filename || att.filename || null,
            path: got?.path ? path.relative(workspace, got.path) : null });
        }
        task.mika_result_files_error = null;
      } catch (err) {
        task.mika_result_files_error = `${err?.code || 'error'}: ${String(err?.message || err).slice(0, 300)}`;
      }
      task.mika_result_files = pulled;
    }
    const reply = `\n\n---\n回复方式：用 submit_task 派给当前绑定的 mika 目标（parent_id=${id}），`
      + 'Mika 会在同一条 Multica issue 上收到并继续。';
    task.summary = `${String(message).trim()}${reply}`;
    let artifacts = [];
    try {
      const collection = collectArtifactsWithStatus({
        workspace, sinceMs: Date.parse(at), hints: [], cfg: this.cfg,
        taskId: id, taskStatus: 'completed', baseline,
      });
      artifacts = collection.artifacts;
      task.artifact_collection_status = collection.status;
      task.artifact_collection_reason = collection.reason || null;
    } catch (err) {
      task.artifact_collection_status = 'unknown';
      task.artifact_collection_reason = `collection_threw:${err?.code || err?.name || 'error'}`;
    }
    task.artifacts = artifacts;
    task.status = 'completed';
    task.finished_at = nowIso();
    task.history.push({ at: task.finished_at, status: 'completed' });
    this.store.save(task);
    this.emit('task', this.view(task));
    return { task, duplicate: false };
  }

  /**
   * 派发正文落盘。评论正文走 `--content-file`，不拼进 argv：完整 prompt 可能
   * 几十 KB，塞进命令行会撞上参数长度上限，中文与换行也更容易在 argv 里坏掉。
   */
  _writeMikaPromptFile(task, prompt) {
    const dir = path.join(this.cfg.dataDir, 'tasks', task.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `mika-prompt-${task.attempts || 1}.md`);
    fs.writeFileSync(file, prompt, { mode: 0o600 });
    return file;
  }

  _finishPairedNativeFailure(task, { error, code, state = 'failed', uncertain = false } = {}) {
    task.aionui_status = {
      ...(task.aionui_status || {}),
      state,
      native_error_code: code || null,
      native_send_attempted: Boolean(task.native_send_attempted),
      ...(uncertain ? { is_processing: null, has_task: null } : {}),
      observed_at: nowIso(),
    };
    this._finalizeAionUi(task, {
      status: 'failed',
      error: uncertain
        ? `FAILED_UNCERTAIN_NEEDS_MANUAL_RECONCILIATION${code ? ` (${code})` : ''}`
        : error,
      preserveNativeRuntime: true,
    });
  }

  async _runPairedNative(task) {
    // 显式指定的 agent 必须被尊重；没有显式 agent 时，身份只能由两处证明：
    // 任务携带的已绑定目标（`task.route`），或会话自己回读出的 Agent。
    // 两者都没有就拒绝派发——绝不落到 Codex 上。
    const requestedAgent = NATIVE_AGENTS.has(task.agent) ? task.agent : null;
    if (task.agent && !requestedAgent) {
      this._finishPairedNativeFailure(task, {
        error: `原生配对路径不支持 agent=${task.agent}；未发送。`,
        code: 'UNSUPPORTED_AGENT',
      });
      return;
    }
    let targetAgent = requestedAgent;
    task.agent = targetAgent;

    if (!task.conversation_id && task.native_create_attempted === true) {
      this._markProjectConversationUncertain(task, targetAgent);
      this._finishPairedNativeFailure(task, {
        uncertain: true,
        code: 'CREATE_PREVIOUSLY_ATTEMPTED_WITHOUT_ID',
        state: 'uncertain',
      });
      return;
    }

    this._prepareProjectConversation(task);
    // 复用的项目会话可能属于另一个 Agent，之后一律按它的实际 Agent 校验与绑定。
    if (task.conversation_id) targetAgent = task.agent || targetAgent;

    // 走到这里还没有 Agent，只可能是「有会话但没 Agent」——会话自己可以证明它是
    // 哪个 Agent。完全没有会话也没有 Agent 的任务在 submit() 阶段就被拒了。
    if (!targetAgent && !task.conversation_id) {
      this._finishPairedNativeFailure(task, {
        error: '未指定 agent，也没有可解析的已绑定会话；拒绝派发（不会默认使用 Codex）。',
        code: 'AGENT_IDENTITY_UNCONFIRMED',
        state: 'failed',
      });
      return;
    }
    // 有会话但没 Agent 时，后续一律以会话回读出的 Agent 为准，先把它记到任务上，
    // 让权限档位等依赖 task.agent 的步骤有一个确定的起点。
    if (!targetAgent && task.conversation_id) task.agent = null;

    if (!task.conversation_id) {
      task.agent = targetAgent;
      const shouldCreate = this._claimProjectConversation(task, targetAgent);
      if (shouldCreate) {
        task.native_create_attempted = true;
        task.native_create_attempted_at = nowIso();
        this.store.save(task);

        // 建会话时就把档位带上：运行时第一次起来就按这个模式跑，省掉「先按
        // 出厂默认起一个回合、再补写模式」的空窗。带了 assistant 时平台会用
        // assistant 自己的权限默认值覆盖它，所以下面仍要做一次写入确认。
        //
        // 只认任务自己带的档位：新会话这一刻还没有绑定，绑定上的档位属于别的
        // 会话，不能拿来替这个新会话决定权限。
        const createSessionMode = task.permission_preset == null
          ? null
          : resolvePresetMode({ preset: task.permission_preset, backend: targetAgent });

        let created;
        try {
          created = await this.nativeApi.createNativeConversation({
            workspace: task.workspace,
            name: `ChatGPT Bridge ${task.id}`,
            backend: targetAgent,
            sessionMode: createSessionMode,
            ...(task.aionui_project_id ? { projectId: task.aionui_project_id } : {}),
          });
        } catch {
          created = { ok: false, code: 'CREATE_RESULT_UNCERTAIN' };
        }

        let createdConversationId = null;
        try {
          createdConversationId = sanitizeConversationId(created?.conversation_id);
        } catch {
          // An invalid ID is not safe to use or persist.
        }

        const workspaceMatches = typeof created?.workspace === 'string'
          && created.workspace.trim()
          && typeof task.workspace === 'string'
          && task.workspace.trim()
          && (created.workspace === task.workspace
            || path.resolve(created.workspace) === path.resolve(task.workspace));
        const creationVerified = created?.ok === true
          && createdConversationId
          && workspaceMatches
          && created.agent === targetAgent;

        if (!creationVerified) {
          if (createdConversationId) {
            task.conversation_id = createdConversationId;
            this.store.save(task);
          }
          const definitelyNotCreated = [
            'HTTP_REJECTED', 'CSRF_REQUIRED', 'INVALID_WORKSPACE', 'INVALID_NAME',
            'INVALID_BACKEND', 'INVALID_PROJECT_ID',
          ].includes(created?.code);
          if (definitelyNotCreated) this._releaseProjectConversationClaim(task, targetAgent);
          else this._markProjectConversationUncertain(task, targetAgent);
          this._finishPairedNativeFailure(task, {
            uncertain: !definitelyNotCreated,
            error: definitelyNotCreated ? `原生会话创建失败 (${created?.code})。` : undefined,
            code: created?.code || 'CREATE_RESULT_UNCERTAIN',
            state: definitelyNotCreated ? 'failed' : 'uncertain',
          });
          return;
        }

        task.conversation_id = createdConversationId;
        task.accepted_native_conversation_id = createdConversationId;
        task.agent = targetAgent;
        task.native_conversation_created = true;
        if (typeof created.project_id === 'string' && created.project_id) {
          task.aionui_project_id = created.project_id;
        }
        this._bindProjectConversation(task, targetAgent, createdConversationId, path.resolve(created.workspace));
        this.store.save(task);
      }
    }

    const conversationId = task.accepted_native_conversation_id || task.conversation_id;
    if (task.accepted_native_turn_id) {
      if (!conversationId || conversationId !== task.conversation_id) {
        this._finishPairedNativeFailure(task, {
          uncertain: true,
          code: 'ACCEPTED_TURN_CONVERSATION_MISMATCH',
          state: 'uncertain',
        });
        return;
      }
      await this._pollPairedNativeTurn(task, conversationId, task.accepted_native_turn_id);
      return;
    }

    if (task.native_send_attempted) {
      this._finishPairedNativeFailure(task, {
        uncertain: true,
        code: 'RECOVERED_WITHOUT_ACCEPTED_TURN_ID',
        state: 'uncertain',
      });
      return;
    }
    if (task.prompt.length > 200000) {
      this._finishPairedNativeFailure(task, {
        error: '原生 AionUi 会话 prompt 过长（>200000 字符）；未发送。',
        code: 'PROMPT_TOO_LONG',
      });
      return;
    }

    let inspected;
    try {
      inspected = await this.nativeApi.inspectNativeConversation({
        conversationId: task.conversation_id,
        backend: targetAgent,
      });
    } catch {
      inspected = { ok: false, code: 'PREFLIGHT_UNAVAILABLE' };
    }
    if (inspected?.ok !== true) {
      this._finishPairedNativeFailure(task, {
        error: `原生会话预检失败${inspected?.code ? ` (${String(inspected.code).slice(0, 128)})` : ''}；未发送。`,
        code: inspected?.code || 'PREFLIGHT_FAILED',
        state: 'preflight_failed',
      });
      return;
    }
    if (inspected.conversation_id !== task.conversation_id
      || typeof inspected.workspace !== 'string' || !inspected.workspace.trim()) {
      this._finishPairedNativeFailure(task, {
        error: '原生会话未返回可验证的工作目录；未发送。',
        code: 'WORKSPACE_UNAVAILABLE',
        state: 'preflight_failed',
      });
      return;
    }

    const targetWorkspace = path.resolve(inspected.workspace);
    // 两种情况分开报，因为处置方式不同：
    //   - 会话真实工作目录不在允许范围内 → 白名单问题，要改配置。
    //   - 调用方请求的 workspace 与会话真实工作目录不相等 → 调用方传错了目录
    //     （最常见的是传了会话下的子目录）。AionUi 会话的工作目录不能由单条
    //     消息覆盖，所以这里只能拒绝，但错在请求侧，不该被读成「白名单没配好」。
    // 过去两者共用一条「与请求不一致或不在白名单内」，真实出现过把子目录当
    // workspace 提交、然后在预检报出一句像配置故障的错误。
    const workspaceRequestMismatch = Boolean(task.requested_workspace
      && targetWorkspace !== path.resolve(task.requested_workspace));
    const workspaceNotCreatedMatch = Boolean(task.native_conversation_created
      && targetWorkspace !== path.resolve(task.workspace || ''));
    const workspaceDenied = !isWorkspaceAllowed(this.cfg, targetWorkspace);
    if (workspaceRequestMismatch || workspaceNotCreatedMatch || workspaceDenied) {
      const detail = workspaceDenied
        ? `目标会话工作目录不在桥接白名单内：${targetWorkspace}`
        : `目标会话工作目录 ${targetWorkspace} 与请求的 ${path.resolve(task.requested_workspace || task.workspace || '')} 不相等；AionUi 会话的工作目录不可由单条消息覆盖，请把请求目录改成会话自己的工作目录`;
      this._finishPairedNativeFailure(task, {
        error: `${detail}；未发送。`,
        code: workspaceDenied ? 'WORKSPACE_REJECTED' : 'WORKSPACE_MISMATCH',
        state: 'preflight_failed',
      });
      return;
    }

    // 已有会话只信它自己的 backend；新建会话必须与请求的 Agent 一致。
    const observedAgent = NATIVE_AGENTS.has(inspected.agent) ? inspected.agent
      : (task.native_conversation_created ? targetAgent : null);
    if (!observedAgent
      || (task.agent && observedAgent !== task.agent)
      || (task.native_conversation_created && observedAgent !== targetAgent)) {
      this._finishPairedNativeFailure(task, {
        error: `目标会话的 Agent 与请求不一致（请求 ${task.agent || targetAgent}，实际 ${inspected.agent || '未知'}）；未发送。`,
        code: observedAgent ? 'AGENT_MISMATCH' : 'AGENT_UNVERIFIED',
        state: 'preflight_failed',
      });
      return;
    }
    targetAgent = observedAgent;

    task.workspace = targetWorkspace;
    task.agent = targetAgent;
    try {
      this._bindProjectConversation(task, targetAgent, task.conversation_id, targetWorkspace);
    } catch (err) {
      this._finishPairedNativeFailure(task, {
        error: err.message,
        code: 'PROJECT_SESSION_CONFLICT',
        state: 'preflight_failed',
      });
      return;
    }

    // 权限档位必须在真正发消息之前落到会话上。
    //
    // 生产的 Bridge 走的就是这条原生配对路径，而这里原先完全没有落档位的代码
    // ——档位只在 `_runAionUi`（需要 AionCore 运行时上下文的 CLI 路径）里应用，
    // 那条路在 LaunchAgent 下根本走不到。结果就是：扩展里选了「全部放开」，
    // 绑定上记着 full，任务却照样按 agent 出厂默认逐个要批准（用户现场是读
    // 19 个文档被问 19 次）。落不上不算致命，照常发消息，但如实记在任务上。
    await this._ensurePermissionApplied(task);

    // 提示词原样下发：Bridge 不改写、不追加任何业务指令，也不替 Agent 选
    // 技能——需要什么由 ChatGPT 在 prompt 里写明，执行 Agent 也可以自主决定。
    //
    // 唯一的例外是用户上传的输入文件：Agent 不会自己去猜文件落在哪，所以把
    // 位置、大小、哈希作为固定前缀发出去。这是位置声明，不是任务内容。
    let content;
    try {
      content = this._withInputFiles(task, task.prompt);
    } catch (err) {
      this._finishPairedNativeFailure(task, {
        error: err.message,
        code: 'INPUT_FILE_UNVERIFIED',
        state: 'preflight_failed',
      });
      return;
    }
    task.native_send_attempted = true;
    task.native_send_attempted_at = nowIso();
    this.store.save(task);

    let accepted;
    try {
      accepted = await this.nativeApi.submitNativeMessage({
        conversationId: task.conversation_id,
        content,
        expectedWorkspace: targetWorkspace,
        backend: targetAgent,
      });
    } catch {
      accepted = { ok: false, code: 'HTTP_UNAVAILABLE' };
    }
    if (accepted?.ok !== true) {
      // 这两类都在发送前被拒绝，可以确定没有产生消息，允许人工重试。
      if (accepted?.code === 'WORKSPACE_MISMATCH' || accepted?.code === 'BACKEND_MISMATCH') {
        task.native_send_attempted = false;
        task.aionui_status = { state: 'preflight_failed', native_error_code: accepted.code };
        this.store.save(task);
        this._finishPairedNativeFailure(task, {
          error: accepted.code === 'WORKSPACE_MISMATCH'
            ? '原生会话工作目录在发送前发生变化；未发送。'
            : '原生会话的 Agent 在发送前发生变化；未发送。',
          code: accepted.code,
          state: 'preflight_failed',
        });
        return;
      }
      this._finishPairedNativeFailure(task, {
        uncertain: true,
        code: accepted?.code || 'SUBMISSION_RESULT_UNAVAILABLE',
        state: 'uncertain',
      });
      return;
    }

    if (accepted.conversation_id !== task.conversation_id
      || typeof accepted.turn_id !== 'string' || !accepted.turn_id
      || typeof accepted.msg_id !== 'string' || !accepted.msg_id) {
      this._finishPairedNativeFailure(task, {
        uncertain: true,
        code: 'ACCEPTED_RESPONSE_UNSUPPORTED',
        state: 'uncertain',
      });
      return;
    }

    task.accepted_native_conversation_id = accepted.conversation_id;
    task.accepted_native_turn_id = accepted.turn_id;
    task.accepted_native_msg_id = accepted.msg_id;
    task.conversation_id = accepted.conversation_id;
    task.aionui_status = {
      state: accepted.runtime_state || 'queued',
      turn_id: accepted.turn_id,
      msg_id: accepted.msg_id,
      accepted_http_status: accepted.accepted_http_status || null,
      observed_at: nowIso(),
    };
    this.store.save(task);
    this.emit('task', this.view(task));
    await this._pollPairedNativeTurn(task, accepted.conversation_id, accepted.turn_id);
  }

  async _pollPairedNativeTurn(task, conversationId, turnId) {
    const msgId = task.accepted_native_msg_id;
    if (typeof msgId !== 'string' || !msgId) {
      this._finishPairedNativeFailure(task, {
        uncertain: true,
        code: 'ACCEPTED_MESSAGE_ID_MISSING',
        state: 'uncertain',
      });
      return;
    }
    const pollMs = clamp(this.cfg.aionui?.pollIntervalMs || 1200, 500, 10_000);
    const executionTimeoutMs = task.timeout_seconds * 1000;
    const approvalTimeoutSeconds = clamp(
      task.approval_timeout_seconds ?? this.cfg.aionui?.approvalTimeoutSeconds ?? 3600,
      1,
      86_400
    );
    const approvalTimeoutMs = approvalTimeoutSeconds * 1000;
    let previousAwaitingApproval = task.aionui_status?.awaiting_approval === true;
    let approvalWaitStartedAt = Date.parse(task.aionui_status?.approval_wait_started_at || '') || null;
    let activeExecutionMs = Number.isFinite(task.aionui_status?.active_execution_ms)
      ? Math.max(0, task.aionui_status.active_execution_ms) : 0;
    let lastObservationAt = Date.now();
    let approvalRepeatPolls = 0;
    // 已经接受、锚点齐备的原生回合：业务超时只把轮询降频，不再把任务判成
    // timeout。任务一旦落成 timeout，Bridge 就不会再盯这一回合；长任务恰好
    // 在超时之后完成，成果就只剩一个 late_completed，没有产物、没有回传。
    // 这里不终止原生任务、不重发消息，也不改任何默认超时。
    const softTimeout = Boolean(turnId && msgId);
    let softTimeoutSeconds = task.timeout_seconds;

    for (;;) {
      const currentTask = this.store.get(task.id);
      if (!currentTask || TERMINAL.has(currentTask.status)) return;
      const pollStartedAt = Date.now();
      if (!previousAwaitingApproval) activeExecutionMs += Math.max(0, pollStartedAt - lastObservationAt);
      lastObservationAt = pollStartedAt;
      let progress;
      try {
        progress = await this.nativeApi.readNativeTurnProgress({
          conversationId,
          turnId,
          msgId,
          ...(NATIVE_AGENTS.has(task.agent) ? { backend: task.agent } : {}),
        });
      } catch {
        progress = { ok: false, code: 'PROGRESS_UNAVAILABLE' };
      }
      if (progress?.ok === true && (progress.conversation_id !== conversationId || progress.turn_id !== turnId)) {
        progress = { ok: false, code: 'PROGRESS_SCOPE_MISMATCH' };
      }
      // 失联要能分辨：网络读不到不等于回合停了。连续读不到时如实记下来，
      // 但继续低频重试，而不是把任务直接判成完成或放弃。
      //
      // `unreachable_since` 是「连续不可核验」的起点，不是软超时的起点：一个跑
      // 了两小时的任务中途抖一下，不能因为软超时起点很早就在下一次抖动时被收口。
      // 只有一次锚点可信的成功读取才清除它；进程重启后这个时间随任务记录保留，
      // 恢复出来的连续失联时长接着算，而不是从零开始。
      if (progress?.ok === true) {
        task.aionui_status = {
          ...(task.aionui_status || {}),
          consecutive_progress_failures: 0,
          unreachable_since: null,
        };
      } else {
        const failures = (Number(task.aionui_status?.consecutive_progress_failures) || 0) + 1;
        task.aionui_status = {
          ...(task.aionui_status || {}),
          consecutive_progress_failures: failures,
          last_error_code: progress?.code || 'PROGRESS_UNAVAILABLE',
          unreachable_since: typeof task.aionui_status?.unreachable_since === 'string'
            ? task.aionui_status.unreachable_since : nowIso(),
        };
      }

      if (progress?.ok === true) {
        if (progress.intervening_user_message === true
          && progress.conversation_id === conversationId
          && progress.turn_id === turnId) {
          this._finishPairedNativeFailure(task, {
            uncertain: true,
            code: 'INTERVENING_USER_MESSAGE',
            state: 'uncertain',
          });
          return;
        }
        const confirmed = progress.turn_confirmed === true
          && progress.conversation_id === conversationId
          && progress.turn_id === turnId;
        const text = confirmed && typeof progress.last_assistant_text === 'string'
          ? progress.last_assistant_text.slice(0, 3000)
          : '';
        const runtimeState = typeof progress.runtime_state === 'string'
          ? progress.runtime_state.slice(0, 128)
          : null;
        const pendingConfirmations = Number.isSafeInteger(progress.pending_confirmation_count)
          && progress.pending_confirmation_count >= 0
          ? progress.pending_confirmation_count
          : null;
        const awaitingApproval = progress.awaiting_approval === true
          || runtimeState?.toLowerCase() === 'waiting_confirmation'
          || (pendingConfirmations !== null && pendingConfirmations > 0);
        const observedAt = nowIso();
        if (awaitingApproval && !approvalWaitStartedAt) {
          approvalWaitStartedAt = Date.parse(observedAt);
          approvalRepeatPolls = 0;
        } else if (awaitingApproval) {
          approvalRepeatPolls += 1;
        } else if (approvalWaitStartedAt) {
          const waitDuration = Math.max(0, Date.parse(observedAt) - approvalWaitStartedAt);
          task.aionui_status = {
            ...(task.aionui_status || {}),
            approval_wait_total_ms: (task.aionui_status?.approval_wait_total_ms || 0) + waitDuration,
            approval_resolution: 'cleared',
            approval_wait_started_at: null,
          };
          approvalWaitStartedAt = null;
          approvalRepeatPolls = 0;
        }
        const approvalDetails = progress.approval_details && typeof progress.approval_details === 'object'
          ? progress.approval_details : null;
        const approvalObservations = observeApprovalEvents(
          approvalDetails?.events,
          task.aionui_status?.approval_event_history,
          observedAt,
        );
        const nextStatus = {
          ...(task.aionui_status || {}),
          state: runtimeState || 'unknown',
          awaiting_approval: awaitingApproval,
          pending_confirmation_count: pendingConfirmations ?? 0,
          pending_confirmation_count_status: progress.pending_confirmation_count_status
            || (pendingConfirmations === null ? 'unavailable' : 'observed'),
          approval_details_status: awaitingApproval ? approvalDetails?.status || 'unavailable' : 'unavailable',
          approval_details_source: awaitingApproval ? approvalDetails?.source || 'unavailable' : 'unavailable',
          approval_details_reason: awaitingApproval ? approvalDetails?.reason || 'unavailable' : 'unavailable',
          visible_pending_confirmation_count: awaitingApproval
            ? approvalDetails?.visible_pending_count ?? 'unavailable' : 0,
          approval_events: awaitingApproval ? approvalObservations.events : [],
          approval_event_history: approvalObservations.history,
          active_execution_ms: activeExecutionMs,
          approval_timeout_seconds: approvalTimeoutSeconds,
          ...(awaitingApproval && approvalWaitStartedAt
            ? { approval_wait_started_at: new Date(approvalWaitStartedAt).toISOString() }
            : { approval_wait_started_at: null }),
          ...(awaitingApproval ? {
            approval_observation_id: task.aionui_status?.approval_observation_id
              || `observation_${task.id}_${turnId}_${approvalWaitStartedAt}`,
            approval_observation_repeated: approvalRepeatPolls > 0,
            approval_grant_type: 'unavailable',
            approval_location: 'AionUi conversation UI',
          } : {
            approval_observation_id: null,
            approval_observation_repeated: false,
            approval_grant_type: 'unavailable',
          }),
          turn_id: turnId,
          turn_confirmed: confirmed,
          assistant_status: confirmed ? progress.status || null : null,
          observed_at: observedAt,
          ...activityObservation(task.aionui_status, progress.activity_marker, observedAt),
        };
        task.aionui_status = nextStatus;
        task.aionui_user_action_required = awaitingApproval;
        // 本轮的工具调用记录（只有名字与状态，不含参数与输出）。落盘的理由：
        // 判断「回合结束了但写入被拒」不能只靠摘要在讲什么——摘要在开发任务里
        // 经常会**描述**这个缺陷。结构化旁证要能事后被 get_task 和结果评估读到。
        if (Array.isArray(progress.turn_tool_calls)) {
          task.aionui_turn_tools = progress.turn_tool_calls.slice(0, 200);
        }
        previousAwaitingApproval = awaitingApproval;
        if (['failed', 'error', 'crashed'].includes(runtimeState?.toLowerCase())) {
          this._finishPairedNativeFailure(task, {
            error: `AionUi Agent 当前状态为 ${runtimeState}。`,
            state: runtimeState,
          });
          return;
        }
        // 锚点消息之后出现带 status="error" 的终态文本消息（真实契约
        // MESSAGE_STATUSES 之一）：这一原生回合已经以错误终止，如实按失败收束，
        // 释放调度锁，失败回传照常走 _finalize → 回传 broker。不是 uncertain：
        // 锚点（同 conversation/turn/msg + 无后续用户消息）证明这条错误消息属于
        // 本轮。安全摘要取错误消息文本的前 200 字符——它是执行端自己写下的
        // 失败陈述，不是 Bridge 匹配 "API Error" 字符串猜出来的。
        // 完成路径（idle+confirmed+finish）优先级更高，已在上面处理并 return。
        // R2 收口（必要守卫，防误收）：
        // - runtimeState 必须 idle 或明确终止态——runtime 还在 running/starting
        //   时，status=error 可能只是中途一条错误消息，回合可能仍在跑或会自动
        //   恢复，此时收束并释放锁会让同一会话并发派发新任务；
        // - 无审批（awaitingApproval 优先）；
        // - 最新可见 assistant 文本若还是 work/pending（reader 返回 status
        //   为 null 的流式形态时不进此分支；显式传 'work'/'pending' 也拒绝），
        //   说明原生端仍在推进，旧 error 不能当终态。
        const messageStatus = typeof progress.status === 'string' ? progress.status.toLowerCase() : null;
        const runtimeIdleOrTerminal = runtimeState === 'idle'
          || ['completed', 'stopping', 'cancelled'].includes(runtimeState?.toLowerCase());
        const latestMessageStillStreaming = messageStatus === 'work' || messageStatus === 'pending';
        if (messageStatus === 'error' && runtimeIdleOrTerminal
          && !latestMessageStillStreaming && !awaitingApproval) {
          const errorText = typeof progress.last_assistant_text === 'string'
            && progress.last_assistant_text.trim() ? progress.last_assistant_text.trim().slice(0, 200) : null;
          this._finishPairedNativeFailure(task, {
            error: `原生回合以错误终止（消息 status=error）${errorText ? `：${errorText}` : '；错误消息未带文本'}。`,
            code: 'NATIVE_TURN_MESSAGE_ERROR',
            state: 'failed',
          });
          return;
        }
        if (runtimeState === 'idle' && confirmed && progress.status === 'finish' && text.trim()) {
          task.summary = text.trim();
          this.store.save(task);
          this._finalizeAionUi(task, {
            status: 'completed',
            summary: text,
            runtime: { state: runtimeState },
          });
          return;
        }
        // R2 收口（缺陷 3）：idle 但没有任何可信终态（无 finish、无 error、无
        // 审批、无 intervening）。R1 之前这类观察无限软超时 extended，永远没有
        // 明确结论。有界观察：连续 idle-unverified 次数随任务记录持久化（重启
        // 后接着算），达到上限按 uncertain 如实收束——不伪装失败（idle 本身
        // 不证明失败）、不伪装完成，人工核验出口走既有 uncertain →
        // FAILED_UNCERTAIN_NEEDS_MANUAL_RECONCILIATION。任何一次可信证据
        // （finish/error/审批/intervening/runtime 离开 idle）都会先于本分支
        // 处理，并把计数清零。
        //
        // RUIJIE-170（2026-12-03）：原条件要求 `!confirmed` 且 status 不是
        // finish，于是「idle + 已确认 + finish 但没有回复文本」（用户在 AionUi
        // 里手动停止回合后的真实形态）和「idle + finish 但未确认」两类读数都
        // 不计数，任务在软超时里无限 extended，同会话后面的任务全被调度锁堵住
        // （实测 7 条排队 2 小时以上）。走到这里的 idle 读数已经排除了「确认 +
        // finish + 有文本」（上面完成）和「error」（上面失败），剩下的都没有
        // 可收口的终态证据，统一进入有界观察。
        const idleUnverified = runtimeState === 'idle'
          && messageStatus !== 'error'
          && !awaitingApproval;
        const idleFinishedWithoutReply = idleUnverified && confirmed && messageStatus === 'finish';
        if (idleUnverified) {
          const observed = (Number(task.aionui_status?.idle_unverified_polls) || 0) + 1;
          task.aionui_status = {
            ...task.aionui_status,
            idle_unverified_polls: observed,
            idle_unverified_since: task.aionui_status?.idle_unverified_since
              || new Date(Date.now()).toISOString(),
          };
          if (observed >= UNANCHORED_IDLE_MAX_POLLS) {
            this._finishPairedNativeFailure(task, {
              uncertain: true,
              code: idleFinishedWithoutReply
                ? 'IDLE_FINISHED_WITHOUT_REPLY'
                : 'IDLE_UNVERIFIED_NEEDS_MANUAL_RECONCILIATION',
              state: 'uncertain',
            });
            return;
          }
        } else {
          task.aionui_status = {
            ...(task.aionui_status || {}),
            idle_unverified_polls: 0,
            idle_unverified_since: null,
          };
        }
      } else {
        task.aionui_status = {
          ...(task.aionui_status || {}),
          last_error_code: progress?.code || 'PROGRESS_UNAVAILABLE',
          active_execution_ms: activeExecutionMs,
          observed_at: nowIso(),
        };
      }
      this.store.save(task);
      this.emit('task', this.view(task));

      const now = Date.now();
      const awaitingApproval = task.aionui_status?.awaiting_approval === true;
      const approvalWaitMs = approvalWaitStartedAt ? Math.max(0, now - approvalWaitStartedAt) : 0;
      const approvalTimedOut = awaitingApproval && approvalWaitStartedAt !== null
        && approvalWaitMs >= approvalTimeoutMs;
      // 软超时：回合已经被接受（conversation/turn/msg 锚点齐备）时，业务超时只是
      // 「不再按秒轮询」，不是「回合结束」。原生回合继续跑，Bridge 继续按低频
      // 有界退避只读观察；同会话并发由 running 表与调度器挡住，不会因为旧任务
      // 还在跑就往同一会话再发一条消息。
      const executionTimedOut = !awaitingApproval && activeExecutionMs >= executionTimeoutMs;
      if (executionTimedOut && softTimeout) {
        const soft = task.aionui_status.soft_timeout && typeof task.aionui_status.soft_timeout === 'object'
          ? task.aionui_status.soft_timeout : null;
        const since = Date.parse(soft?.since || '') || now;
        const overPolls = (Number(soft?.polls) || 0) + 1;
        const unreachableSeconds = clamp(
          Number(this.cfg.aionui?.softTimeoutUnreachableSeconds) || 3600,
          60,
          86_400
        );
        const progressFailures = Number(task.aionui_status.consecutive_progress_failures) || 0;
        // 连续失联起点：老记录没有这个字段时退回「本次软超时之后第一次读不到」，
        // 而不是软超时的起点。已经失联了多久按它算。
        const softTimeoutSince = Date.parse(soft?.since || '') || now;
        const unreachableSince = progressFailures > 0
          ? (Date.parse(task.aionui_status.unreachable_since || '') || now)
          : null;
        task.timed_out = false;
        task.aionui_status = {
          ...task.aionui_status,
          timeout_exceeded: true,
          timeout_reason: 'execution_timeout_soft',
          timeout_at: soft?.since || nowIso(),
          active_execution_ms: activeExecutionMs,
          soft_timeout: {
            since: new Date(softTimeoutSince).toISOString(),
            timeout_seconds: soft?.timeout_seconds ?? softTimeoutSeconds,
            polls: overPolls,
            // 还在跑 vs 读不到要分开说：连续读不到才是「无法核验」。
            status: progressFailures > 0 ? 'unreachable' : 'extended',
            consecutive_progress_failures: progressFailures,
            unreachable_since: unreachableSince ? new Date(unreachableSince).toISOString() : null,
            last_error_code: task.aionui_status.last_error_code || null,
            bounded_interval_ms: Math.min(SOFT_TIMEOUT_MAX_INTERVAL_MS, pollMs * (2 ** Math.min(overPolls, 6))),
          },
        };
        this.store.save(task);
        this.emit('task', this.view(task));
        // 原生侧「还活着但不动了」：读数正常、不在等审批，但回合指纹（条目数 +
        // 最新一条）超过 stallTimeoutSeconds 没有任何变化。RUIJIE-170 实测
        // task_20261203080843_6cc24d：runtime=running + finish 读数 67 次软超时
        // 延长、109 分钟毫无推进，占着会话锁让后面 7 条任务排队。按 uncertain
        // 收口、释放锁，不终止原生回合（preserveNativeRuntime），人工核验出口
        // 与其它 uncertain 相同。读数没有指纹（旧 reader / 测试夹具）时不判。
        const stallSeconds = clamp(
          Number(this.cfg.aionui?.stallTimeoutSeconds) || 3600,
          300,
          86_400
        );
        const activityAt = Date.parse(task.aionui_status.activity_changed_at || '');
        if (progressFailures === 0 && !awaitingApproval
          && typeof task.aionui_status.activity_marker === 'string'
          && Number.isFinite(activityAt) && now - activityAt >= stallSeconds * 1000) {
          this._finishPairedNativeFailure(task, {
            uncertain: true,
            code: 'NATIVE_TURN_STALLED',
            state: 'uncertain',
          });
          return;
        }
        // 真正失联到超过上限：不再假装还在盯，按 timeout 如实收口，保留可核验
        // 的锚点供后续只读恢复。仍在推进、只是抖过一次的回合永远不会走到这里。
        if (unreachableSince !== null && now - unreachableSince >= unreachableSeconds * 1000) {
          this._finalizeAionUi(task, {
            status: 'timeout',
            error: `原生 AionUi 回合超过 ${softTimeoutSeconds} 秒仍未结束；已连续 ${progressFailures} 次无法读取该回合状态（自 ${new Date(unreachableSince).toISOString()} 起），已按超时收口。`,
            preserveNativeRuntime: true,
            runtime: { state: task.aionui_status.state || 'unknown' },
          });
          return;
        }
        const backoff = Math.min(
          SOFT_TIMEOUT_MAX_INTERVAL_MS,
          pollMs * (2 ** Math.min(overPolls, 6))
        );
        // 读不到时再退一档，避免对一个已经不响应的执行端反复打满。
        await sleepUnref(progressFailures > 0 ? Math.min(SOFT_TIMEOUT_MAX_INTERVAL_MS, backoff * 2) : backoff);
        continue;
      }
      if (approvalTimedOut || executionTimedOut) {
        task.timed_out = true;
        task.aionui_status.timeout_exceeded = true;
        task.aionui_status.timeout_reason = approvalTimedOut ? 'approval_wait_timeout' : 'execution_timeout';
        task.aionui_status.timeout_at = nowIso();
        this.store.save(task);
        this._finalizeAionUi(task, {
          status: 'timeout',
          error: approvalTimedOut
            ? `等待 AionUi 用户确认超过 ${approvalTimeoutSeconds} 秒；回合仍未确认完成。`
            : `原生 AionUi 活跃执行时间超过 ${task.timeout_seconds} 秒，未能确认该 turn 的最终回复。`,
          preserveNativeRuntime: true,
          runtime: { state: task.aionui_status.state || 'unknown' },
        });
        return;
      }
      const remaining = awaitingApproval
        ? approvalTimeoutMs - approvalWaitMs
        : executionTimeoutMs - activeExecutionMs;
      const delay = awaitingApproval
        ? Math.min(10_000, pollMs * (2 ** Math.min(approvalRepeatPolls, 3)), Math.max(1, remaining))
        : Math.min(pollMs, Math.max(1, remaining));
      await sleep(delay);
    }
  }

  /**
   * 把任务上的权限档位落到已确定的 AionUi 会话。
   *
   * 只在 aionui 后端、且会话确实支持该模式时才写；任何失败都只记录、不中断任务。
   * 返回的结构会写进 task.aionui_permission，并原样带到 get_task 的视图里，
   * 让用户能分清「这条任务为什么还在要审批」。
   */
  /**
   * 把权限档位落到会话上，两条派发路径共用。
   *
   * 语义只有一条：档位是用户为这条对话选的安全设置，Bridge 照写，不代他批准、
   * 也不替他改严或改松。已经成功落过的任务不再重复写——重复写不会改变实际
   * 模式值，只会让状态在 applied / already_set 之间来回跳，看着像又改了一次
   * 权限。上一次写失败（not_applied）才重试。
   */
  async _ensurePermissionApplied(task) {
    if (task.permission_preset == null && task.conversation_id) {
      const fromBinding = this.permissionPresetForConversation?.(task.conversation_id);
      if (fromBinding) task.permission_preset = fromBinding;
    }
    if (task.permission_preset == null) return task.aionui_permission || null;
    const previous = task.aionui_permission;
    const settled = previous && previous.preset === task.permission_preset
      && !['not_applied'].includes(previous.status);
    if (settled) return previous;
    try {
      task.aionui_permission = await this._applyPermissionPreset(task);
    } catch {
      task.aionui_permission = {
        preset: task.permission_preset,
        status: 'not_applied',
        reason: 'apply_threw',
      };
    }
    this.store.save(task);
    return task.aionui_permission;
  }

  async _applyPermissionPreset(task) {
    const preset = task.permission_preset;
    // 没选档位就完全不动会话模式：会话可能已被用户设成别的值，覆写等于替
    // 用户改安全设置。
    if (preset == null) return { preset: null, status: 'unchanged' };
    const agent = String(task.agent || '').toLowerCase();
    if (!NATIVE_AGENTS.has(agent)) {
      return { preset, status: 'unsupported_agent', agent: task.agent || null };
    }
    const result = await applyConversationPermission({
      store: this._permissionStore(),
      conversationId: task.conversation_id,
      preset,
    });
    if (!result.ok) {
      return { preset, status: 'not_applied', reason: result.reason || 'unknown',
        ...(result.backend ? { backend: result.backend } : {}) };
    }
    if (result.retained) {
      // 会话本来就被用户设得比这一档更宽，按默认档位压回去等于替他改严。
      return { preset, status: 'kept_wider', backend: result.backend, mode: result.mode };
    }
    return {
      preset,
      status: result.changed ? 'applied' : 'already_set',
      backend: result.backend,
      mode: result.mode,
      ...(result.previous ? { previous_mode: result.previous } : {}),
      ...(result.effective ? { effective: result.effective } : {}),
      // 建会话之前读到的模式只是预设回显，这次是专门做了一次写入并回读确认的。
      ...(result.verified_write ? { verified_write: true } : {}),
      // 让「applied」能被读懂：mode_changed 是真的改了值；unverified_read 是
      // 读不准所以补写一次确认，实际值可能本来就对。没有这个字段，用户看到
      // applied 会以为 Bridge 又动了一次他的权限。
      ...(result.write_reason ? { write_reason: result.write_reason } : {}),
    };
  }

  _permissionStore() {
    if (!this._permissionSessionStore) {
      this._permissionSessionStore = createPairedSessionStore();
    }
    return this._permissionSessionStore;
  }

  async _runAionUi(task, prompt, { recoveringRemote = false } = {}) {
    this._prepareProjectConversation(task);
    // 先判身份，再判环境：没有 Agent 也没有目标会话的任务是「任务本身不合法」，
    // 它和这台机器有没有 AionCore 运行时上下文无关。顺序颠倒时，生产上（LaunchAgent
    // 不带 AIONUI_* 变量）这类任务会报 runtime_context_unavailable，把一条本该
    // 直接拒绝的请求说成环境问题——2026-12-03 复核 RUIJIE-170 时确认过这条路径。
    if (!task.conversation_id && !task.agent) {
      // 这里过去是 `task.agent || 'codex'`：没有 Agent 的任务会被静默当成 Codex
      // 去新建项目会话。缺 Agent 就是身份不明，只拒绝。
      throw new AionUiError(
        'agent_required',
        '任务没有可确认的 Agent，也没有目标会话；拒绝派发（不会默认使用 Codex）。'
      );
    }
    const readiness = this.nativeApi.aionuiRuntimeReady(this.cfg);
    if (!readiness.ready) {
      throw new AionUiError(
        'runtime_context_unavailable',
        '缺少 AionUi 注入的 AionCore 运行时上下文或 bundled aioncore；未回退到独立 Codex CLI。'
      );
    }

    let conversation;
    let selectedAgent = null;
    if (!task.conversation_id) {
      selectedAgent = await resolveAionUiAgent(this.cfg, task.agent);
      task.agent = selectedAgent.agent;
      const shouldCreate = this._claimProjectConversation(task, selectedAgent.agent);
      if (!shouldCreate) selectedAgent = null;
    }

    if (task.conversation_id) {
      conversation = await getAionUiConversation(this.cfg, task.conversation_id);
      const conversationAgent = await getAionUiConversationAgent(this.cfg, conversation);
      if (!conversationAgent) {
        throw new AionUiError(
          'unsupported_agent',
          '无法把目标 AionUi 会话映射到当前注册的 Agent；未向会话发送消息。'
        );
      }
      if (!conversationAgent.actual_availability) {
        throw new AionUiError(
          'agent_unavailable',
          `目标会话的 AionUi Agent ${conversationAgent.agent} 当前不可用：${conversationAgent.availability_reason || conversationAgent.status}。`
        );
      }
      if (task.agent && task.agent !== conversationAgent.agent) {
        throw new AionUiError(
          'agent_mismatch',
          `目标会话使用 ${conversationAgent.agent}，与请求的 agent=${task.agent} 不匹配；未向会话发送消息。`
        );
      }
      task.agent = conversationAgent.agent;
      const actualWorkspace = aionUiWorkspace(conversation);
      if (!actualWorkspace) {
        throw new AionUiError('workspace_unavailable', '目标 AionUi 会话没有可读取的工作目录。');
      }
      const resolvedWorkspace = path.resolve(actualWorkspace);
      if (task.requested_workspace && resolvedWorkspace !== task.requested_workspace) {
        throw new BadRequest('传入的 workspace 与目标 AionUi 会话工作目录不一致；AionUi 会话的工作目录不可由单条消息覆盖。');
      }
      if (!isWorkspaceAllowed(this.cfg, resolvedWorkspace)) {
        throw new BadRequest(
          `目标 AionUi 会话工作目录不在桥接白名单内: ${resolvedWorkspace}；允许的根目录: ${this.cfg.allowedWorkspaceRoots.join(', ')}`
        );
      }
      task.workspace = resolvedWorkspace;
      this._bindProjectConversation(task, conversationAgent.agent, task.conversation_id, resolvedWorkspace);
    } else {
      let created;
      try {
        created = await createAionUiConversation(this.cfg, {
          name: task.prompt.split(/\r?\n/, 1)[0].trim().slice(0, 70) || `ChatGPT 任务 ${task.id}`,
          workspace: task.workspace,
          assistantId: selectedAgent.assistant_id,
        });
      } catch (err) {
        this._markProjectConversationUncertain(task, selectedAgent.agent);
        throw err;
      }
      if (!created?.id) {
        this._markProjectConversationUncertain(task, selectedAgent.agent);
        throw new AionUiError('conversation_create_failed', 'AionCore 未返回新会话 ID。');
      }
      task.conversation_id = String(created.id);
      task.workspace = path.resolve(created.workspace || task.workspace);
      if (!isWorkspaceAllowed(this.cfg, task.workspace)) {
        throw new BadRequest(`新 AionUi 会话工作目录不在桥接白名单内: ${task.workspace}`);
      }
      this.store.save(task);
      try {
        conversation = await getAionUiConversation(this.cfg, task.conversation_id);
        const actualAgent = await getAionUiConversationAgent(this.cfg, conversation);
        if (!actualAgent || actualAgent.agent !== selectedAgent.agent) {
          throw new AionUiError(
            'agent_mapping_mismatch',
            `AionCore 创建会话时指定了 ${selectedAgent.agent}，但实际会话无法映射到该 Agent。`
          );
        }
        this._bindProjectConversation(task, actualAgent.agent, task.conversation_id, task.workspace);
      } catch (err) {
        this._markProjectConversationUncertain(task, selectedAgent.agent, task.workspace);
        throw err;
      }
    }

    if (!recoveringRemote) {
      // 会话确定了，先把权限档位落到会话上再发消息；档位来源与写入语义和
      // 原生配对路径完全一致（见 `_ensurePermissionApplied`）。
      await this._ensurePermissionApplied(task);
      this.emit('task', this.view(task));

      const startedAtMs = Date.now();
      task.aionui_submission_started_at = startedAtMs;
      task.aionui_message_id = null;
      task.aionui_delivery_status = null;
      this.store.save(task);
      const delivery = await sendAionUiMessage(this.cfg, task.conversation_id, prompt);
      task.aionui_delivery_status = String(
        delivery?.delivery_status || delivery?.status || delivery?.delivery || 'accepted'
      );
      task.aionui_message_id = delivery?.msg_id || delivery?.message_id || delivery?.id || null;
      task.aionui_status = {
        state: 'queued',
        delivery_status: task.aionui_delivery_status,
        conversation_id: task.conversation_id,
      };
      this.store.save(task);
      this.emit('task', this.view(task));
    }

    await this._monitorAionUi(task, { recoveringRemote });
  }

  async _monitorAionUi(task, { recoveringRemote = false } = {}) {
    let consecutiveErrors = 0;
    let sawRemoteWork = recoveringRemote;
    const marker = taskMarker(task);
    const pollMs = clamp(this.cfg.aionui?.pollIntervalMs || 1200, 500, 10_000);

    for (;;) {
      if (this.store.get(task.id)?.status === 'cancelled') return;
      let conversation;
      let messages;
      try {
        conversation = await getAionUiConversation(this.cfg, task.conversation_id);
        messages = await getAionUiMessages(this.cfg, task.conversation_id, 100);
        consecutiveErrors = 0;
      } catch (err) {
        consecutiveErrors += 1;
        task.aionui_status = {
          ...(task.aionui_status || {}),
          state: 'unavailable',
          last_error_code: err?.code || 'diagnose_failed',
          consecutive_errors: consecutiveErrors,
        };
        this.store.save(task);
        this.emit('task', this.view(task));
        if (consecutiveErrors >= 5) {
          task.aionui_status.state = 'unavailable';
          task.aionui_status.last_error = aionUiErrorText(err);
          if (['conversation_not_found', 'target_not_found', 'not_found'].includes(err?.code)) {
            this._finalizeAionUi(task, {
              status: 'failed',
              summary: task.summary,
              error: `AionUi 会话无法恢复: ${aionUiErrorText(err)}`,
            });
            return;
          }
        }
        await sleep(consecutiveErrors >= 5 ? Math.max(pollMs, 5000) : pollMs);
        continue;
      }

      const runtime = conversation.runtime || {};
      const items = Array.isArray(messages?.items) ? messages.items : [];
      const sentMessage = items.find((m) => extractAionUiText(m).includes(marker)) ||
        items.find((m) => task.aionui_message_id && m.id === task.aionui_message_id);
      if (sentMessage && !task.aionui_message_id) {
        task.aionui_message_id = sentMessage.msg_id || sentMessage.id || null;
      }

      const rawMessageTime = sentMessage?.created_at || task.aionui_submission_started_at || 0;
      const messageTime = Number.isFinite(Number(rawMessageTime))
        ? Number(rawMessageTime)
        : Date.parse(rawMessageTime) || 0;
      const outputs = items
        .filter((m) => m.type === 'text' && Number(m.created_at || 0) >= messageTime)
        .filter((m) => !extractAionUiText(m).includes(marker))
        .sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));
      const summary = outputs.map(extractAionUiText).filter(Boolean).at(-1) || '';
      const state = String(runtime.state || conversation.status || 'unknown');
      const taskState = String(runtime.task_status || '').toLowerCase();
      const stateKey = state.toLowerCase();
      const activeStates = ['queued', 'running', 'starting', 'busy', 'restarting', 'in_progress', 'waiting_confirmation'];
      const hasExecutionState = runtime.is_processing != null || runtime.task_status != null || runtime.state != null;
      const pendingConfirmations = pendingConfirmationCount(runtime);
      const awaitingApproval = stateKey === 'waiting_confirmation' || pendingConfirmations > 0;
      // AionCore 2.2.2 keeps has_task=true after finish; use it only when execution state is absent.
      const busy = Boolean(runtime.is_processing) || activeStates.includes(taskState) ||
        activeStates.includes(stateKey) || awaitingApproval || (!hasExecutionState && Boolean(runtime.has_task));
      const userMessageConsumed = sentMessage?.status === 'finish';
      if (busy || outputs.length) sawRemoteWork = true;

      task.aionui_status = {
        state,
        conversation_status: conversation.status || null,
        task_status: runtime.task_status || null,
        is_processing: Boolean(runtime.is_processing),
        has_task: Boolean(runtime.has_task),
        can_send_message: runtime.can_send_message ?? null,
        pending_confirmations: pendingConfirmations,
        turn_id: runtime.turn_id || null,
        supports_midturn_delivery: Boolean(runtime.supports_midturn_delivery),
        delivery_status: task.aionui_delivery_status,
        user_message_status: sentMessage?.status || null,
        last_message_at: sentMessage?.created_at || null,
        observed_at: nowIso(),
      };
      task.aionui_status.awaiting_approval = awaitingApproval;
      task.aionui_user_action_required = task.aionui_status.awaiting_approval;
      if (summary) task.summary = summary;
      this.store.save(task);
      this.emit('task', this.view(task));

      if (['failed', 'error', 'crashed'].includes(state) || conversation.status === 'error') {
        this._finalizeAionUi(task, {
          status: 'failed',
          summary,
          error: `AionUi Agent 当前状态为 ${state}。`,
          runtime,
        });
        return;
      }

      if (sentMessage?.status === 'error' && !busy) {
        this._finalizeAionUi(task, {
          status: 'failed',
          summary,
          error: 'AionUi 标记本轮输入消息执行失败。',
          runtime,
        });
        return;
      }

      if (userMessageConsumed && !busy && sawRemoteWork) {
        this._finalizeAionUi(task, {
          status: 'completed',
          summary,
          runtime,
        });
        return;
      }

      if (task.started_at && Date.now() - Date.parse(task.started_at) > task.timeout_seconds * 1000) {
        task.aionui_status.timeout_exceeded = true;
        task.aionui_status.timeout_note = 'AionUi 仍在执行；桥接超时不会伪报完成或终止 AionUi 会话。';
        this.store.save(task);
      }
      await sleep(pollMs);
    }
  }

  _finalizeAionUi(task, result) {
    const current = this.store.get(task.id);
    if (!current || current.status === 'cancelled') {
      this.running.delete(task.id);
      this._schedule();
      return;
    }

    const taskDir = path.join(this.cfg.dataDir, 'tasks', task.id);
    // `.bridge/NEEDS_INPUT.md` 是 AionUi 侧的落盘约定。mika 目标按约定把「需要
    // 人工」写进结果正文（见 buildMikaTaskPrompt），不写这个文件。如果这里照读，
    // 同一个工作目录里另一轮 AionUi 任务遗留的那份文件会把一条正常完成的 mika
    // 任务判成「等输入」。
    const needs = result.status === 'completed' && task.target_type !== 'mika'
      ? consumeNeedsInput({ workspace: task.workspace, taskDir, attempt: task.attempts })
      : null;
    let artifacts = [];
    const artifactTaskStatus = result.status === 'completed' && !needs ? 'completed' : (needs ? 'needs_input' : result.status);
    let artifactCollectionStatus = artifactTaskStatus === 'completed' ? 'unknown' : 'not_completed';
    let artifactCollectionReason = artifactTaskStatus === 'completed' ? 'collection_not_reached' : 'task_not_completed';
    try {
      const collection = collectArtifactsWithStatus({
        workspace: task.workspace,
        sinceMs: task.started_at ? Date.parse(task.started_at) : Date.now(),
        hints: [],
        cfg: this.cfg,
        taskId: task.id,
        taskStatus: artifactTaskStatus,
        baseline: task.artifact_baseline,
      });
      artifacts = collection.artifacts;
      artifactCollectionStatus = collection.status;
      artifactCollectionReason = collection.reason || null;
      if (collection.status !== 'ready') artifactCollectionReason = describeCollectionFailure(collection);
    } catch (err) {
      artifactCollectionReason = `collection_threw:${err?.code || err?.name || 'error'}`;
    }

    task.summary = (result.summary || '').trim() || task.summary || null;
    task.artifacts = artifacts;
    task.artifact_collection_status = artifactCollectionStatus;
    task.artifact_collection_reason = artifactCollectionReason;
    task.pid = null;
    task.finished_at = nowIso();
    task.aionui_status = {
      ...(task.aionui_status || {}),
      state: result.runtime?.state || task.aionui_status?.state || (result.preserveNativeRuntime ? 'unknown' : 'idle'),
      is_processing: result.preserveNativeRuntime
        ? (task.aionui_status?.is_processing ?? null)
        : false,
      has_task: result.preserveNativeRuntime
        ? (task.aionui_status?.has_task ?? null)
        : false,
      observed_at: task.finished_at,
    };
    task.aionui_user_action_required = result.status === 'timeout'
      && result.preserveNativeRuntime === true
      && task.aionui_status.awaiting_approval === true;
    if (result.status !== 'timeout') {
      task.aionui_status.awaiting_approval = false;
      task.aionui_status.pending_confirmation_count = 0;
    }
    if (result.status === 'failed') {
      task.status = 'failed';
      task.error = result.error || 'AionUi Agent 执行失败。';
    } else if (result.status === 'timeout') {
      task.status = 'timeout';
      task.error = result.error || `AionUi 回合超过 ${task.timeout_seconds} 秒。`;
      task.timed_out = true;
    } else if (needs) {
      task.status = 'needs_input';
      task.questions = needs.questions;
      task.error = null;
    } else {
      task.status = 'completed';
      task.error = null;
    }
    task.history.push({ at: task.finished_at, status: task.status });
    this.store.save(task);
    this._queueCompletedDeliverableRegistration(task);
    this.running.delete(task.id);
    this.emit('task', this.view(task));
    this._schedule();
  }

  _finalize(task, result) {
    const current = this.store.get(task.id);
    if (!current) return;
    // 取消操作已经把状态写死，不要再覆盖。
    if (current.status === 'cancelled') {
      this.running.delete(task.id);
      this._schedule();
      return;
    }

    const taskDir = path.join(this.cfg.dataDir, 'tasks', task.id);
    const needs = consumeNeedsInput({
      workspace: task.workspace,
      taskDir,
      attempt: task.attempts,
    });

    const since = task.started_at ? Date.parse(task.started_at) : Date.now();
    let artifacts = [];
    const artifactStatus = result.timedOut ? 'timeout'
      : result.turnFailed || result.exitCode !== 0 ? 'failed'
        : needs ? 'needs_input' : 'completed';
    let artifactCollectionStatus = artifactStatus === 'completed' ? 'unknown' : 'not_completed';
    let artifactCollectionReason = artifactStatus === 'completed' ? 'collection_not_reached' : 'task_not_completed';
    try {
      const collection = collectArtifactsWithStatus({
        workspace: task.workspace,
        sinceMs: since,
        hints: result.fileChanges || [],
        cfg: this.cfg,
        taskId: task.id,
        taskStatus: artifactStatus,
        baseline: task.artifact_baseline,
      });
      artifacts = task.target_type === 'mika'
        ? withoutOtherMikaResults(collection.artifacts, task.id)
        : collection.artifacts;
      artifactCollectionStatus = collection.status;
      artifactCollectionReason = collection.reason || null;
      if (collection.status !== 'ready') artifactCollectionReason = describeCollectionFailure(collection);
    } catch (err) {
      artifactCollectionReason = `collection_threw:${err?.code || err?.name || 'error'}`;
    }

    task.thread_id = result.threadId || task.thread_id;
    task.summary = (result.summary || '').trim() || null;
    task.exit_code = result.exitCode;
    task.timed_out = Boolean(result.timedOut);
    task.artifacts = artifacts;
    task.artifact_collection_status = artifactCollectionStatus;
    task.artifact_collection_reason = artifactCollectionReason;
    task.pid = null;
    task.finished_at = nowIso();
    task.files = {
      events: path.relative(this.cfg.dataDir, result.eventsFile),
      stderr: path.relative(this.cfg.dataDir, result.stderrFile),
      last_message: path.relative(this.cfg.dataDir, result.summaryFile),
    };

    if (result.timedOut) {
      task.status = 'timeout';
      task.error = `执行超过 ${task.timeout_seconds} 秒，已终止 Codex 进程。`;
    } else if (result.turnFailed) {
      task.status = 'failed';
      task.error = `Codex 回合失败: ${JSON.stringify(result.turnFailed).slice(0, 2000)}`;
    } else if (result.exitCode !== 0) {
      task.status = 'failed';
      task.error = `Codex 退出码 ${result.exitCode}。stderr: ${result.stderrTail || '(空)'}`;
    } else if (needs) {
      task.status = 'needs_input';
      task.questions = needs.questions;
      task.error = null;
    } else {
      task.status = 'completed';
      task.error = null;
    }

    task.history.push({ at: task.finished_at, status: task.status });
    this.store.save(task);
    this._queueCompletedDeliverableRegistration(task);
    this.running.delete(task.id);
    this.emit('task', this.view(task));
    this._schedule();
  }

  /**
   * 超时任务迟到完成的唯一完成事务。
   *
   * 只在锚点已经核实（同一 conversation、turn、msg，回合 idle/finish、无审批）
   * 之后调用。它把这一回合真正的最终摘要、工具痕迹与可归属的产物写成任务上的
   * `aionui_status.late_completion`，原 timeout 记录原样保留。任务状态、summary、
   * artifacts 都不改写——那几项是「超时那一刻台账里的样子」，历史不能被迟到
   * 的结果覆盖。
   *
   * 可重入：同一个完成代际（turn + msg + 超时时刻）只写一次，后续 reconcile、
   * 别的会话状态、进程重启都不会改写已落盘的证据。归属不安全时如实拒绝，不把
   * 整个工作区后续写入算给旧任务。
   */
  _completeLateNativeTurn(task, {
    summary, toolCalls, observedAt, runtimeState, assistantStatus,
  }) {
    const turnId = task.accepted_native_turn_id;
    const msgId = task.accepted_native_msg_id;
    const generation = [turnId, msgId, task.finished_at || task.started_at || ''].join('\0');
    const existing = task.aionui_status?.late_completion;
    // 同一代际的完成证据一旦落盘就冻结。scan_incomplete 也算结论：工作区当时
    // 读不到就如实记「收集不完整」，不靠后来重扫把之后才出现的文件算给旧任务。
    if (existing && typeof existing === 'object'
      && ['ready', 'none', 'scan_incomplete', 'attribution_refused'].includes(existing.status)
      && existing.generation === generation) {
      return existing;
    }

    // 同一原生会话里已经开始了后续任务：这一回合的最终消息可能已被新回合取代，
    // 迟到读到的内容未必是旧回合的。summary 只认锚点到的那条 finish 消息，但
    // 产物完全无法从工作区区分，所以整条归属拒绝。
    // 归属判断用真实 started_at，不用 created_at：还停在队列里没启动的任务没有
    // 碰过工作区，不能因为「排队在后」就把旧任务的成果作废；只有真正启动过、
    // 可能写过工作区的后续任务才构成污染风险。
    const laterConversationTask = this.store.all().find((other) => other.id !== task.id
      && other.backend === 'aionui'
      && (other.conversation_id === task.conversation_id
        || other.accepted_native_conversation_id === task.conversation_id)
      && typeof other.started_at === 'string'
      && (Date.parse(other.started_at) || 0) > (Date.parse(task.started_at || '') || 0));
    // 同一工作区里超时之后又启动过别的任务：之后落盘的文件可能属于那条任务。
    const finishedMs = Date.parse(task.finished_at || '') || Date.parse(task.started_at || '') || 0;
    const laterWorkspaceTask = this.store.all().find((other) => other.id !== task.id
      && other.backend === 'aionui'
      && other.workspace === task.workspace
      && other.status !== 'cancelled'
      && typeof other.started_at === 'string'
      && (Date.parse(other.started_at) || 0) > finishedMs);

    const baseline = task.artifact_baseline;
    let artifactStatus = 'scan_incomplete';
    let reason = null;
    let artifacts = [];
    if (laterConversationTask || laterWorkspaceTask) {
      artifactStatus = 'attribution_refused';
      reason = laterConversationTask
        ? 'later_task_in_same_conversation' : 'later_task_in_same_workspace';
    } else if (!baseline || typeof baseline !== 'object' || baseline.status !== 'complete') {
      reason = !baseline ? 'baseline_missing' : 'baseline_incomplete';
    } else {
      try {
        const startMs = Date.parse(task.started_at || task.created_at || '');
        const collection = collectArtifactsWithStatus({
          workspace: task.workspace,
          sinceMs: startMs,
          hints: [],
          cfg: this.cfg,
          taskId: task.id,
          taskStatus: 'completed',
          baseline,
        });
        if (collection.status === 'ready') {
          // 只保留落在本回合时间窗内的文件：基线已经排除了任务开始前的旧文件，
          // 这里再排除超时收口之后才落盘的东西。
          const endMs = Date.parse(observedAt) || Date.now();
          artifacts = collection.artifacts.filter((artifact) => {
            const mtime = Date.parse(artifact?.mtime || '');
            return Number.isFinite(mtime) && mtime >= startMs - 2000 && mtime <= endMs + 2000;
          });
          artifactStatus = artifacts.length > 0 ? 'ready' : 'none';
        } else {
          reason = describeCollectionFailure(collection);
        }
      } catch (err) {
        reason = `collection_threw:${err?.code || err?.name || 'error'}`;
      }
    }
    // 暂时性原因导致的扫描失败允许有限重试：原会话没有后续任务、工作区也没有
    // 归属污染时，重扫只是把同一代际的证据补完整，不会把后来出现的文件算进来
    // （时间窗过滤仍然生效）。基线缺失/不完整永远补不回来，不重试。
    const retryable = artifactStatus === 'scan_incomplete' && !laterConversationTask && !laterWorkspaceTask
      && reason && !/^baseline_/u.test(reason);

    const text = typeof summary === 'string' ? summary.trim().slice(0, 3000) : '';
    const record = {
      status: artifactStatus,
      generation,
      turn_id: turnId,
      msg_id: msgId,
      message_anchor_verified: true,
      runtime_state: runtimeState || null,
      assistant_status: assistantStatus || null,
      awaiting_approval: false,
      anchored_at: observedAt,
      completed_at: observedAt,
      summary: text || null,
      summary_source: text ? 'native_turn_final_message' : null,
      turn_tools: Array.isArray(toolCalls) ? toolCalls.slice(0, 200) : [],
      artifacts,
      artifact_collection_status: artifactStatus === 'ready' || artifactStatus === 'none'
        ? artifactStatus : artifactStatus === 'attribution_refused' ? 'not_collected_attribution_refused' : 'unknown',
      artifact_collection_reason: reason,
      attribution: {
        workspace: task.workspace,
        baseline_status: baseline?.status || 'missing',
        baseline_at: task.artifact_baseline_at || null,
        later_conversation_task: laterConversationTask?.id || null,
        later_workspace_task: laterWorkspaceTask?.id || null,
      },
      // 原超时历史不抹掉：把收口那一刻的事实整份留在完成证据里。
      preserved_timeout: {
        status: task.status,
        error: task.error || null,
        timeout_reason: task.aionui_status?.timeout_reason || null,
        timeout_at: task.aionui_status?.timeout_at || null,
        finished_at: task.finished_at || null,
      },
      retry: {
        allowed: retryable,
        attempts: 0,
        max: 3,
      },
    };
    task.aionui_status = { ...(task.aionui_status || {}), late_completion: record };
    this.store.save(task);
    return record;
  }

  /**
   * Refresh a timed-out native turn using its original conversation/turn/msg
   * tuple. This only records evidence; it never resubmits or reschedules work.
   */
  async reconcileTimedOutAionUiTask(id) {
    const task = this.store.get(id);
    if (!task || task.backend !== 'aionui' || task.status !== 'timeout') return task;
    // mika 的兜底跟进是另一条路径（按 run 锚点读 Multica），它没有原生
    // conversation/turn/msg。不先拦住，这里会走进下面的 unverifiable 分支，
    // 把 mika 已经写好的 reconciliation 覆盖成「无法核实」——get_task 每读一次
    // 就把「正在等 run 终态」擦掉一次。转发到它自己的跟进函数，语义不串台。
    if (task.target_type === 'mika') return this.reconcileTimedOutMikaTask(id);
    const conversationId = task.conversation_id;
    const turnId = task.accepted_native_turn_id;
    const msgId = task.accepted_native_msg_id;
    if (![conversationId, turnId, msgId].every((value) => typeof value === 'string' && value.length > 0)) {
      task.aionui_status = {
        ...(task.aionui_status || {}),
        reconciliation: { status: 'unverifiable', observed_at: nowIso(), matched: null },
      };
      this.store.save(task);
      return task;
    }
    const active = this.reconciliationInFlight.get(id);
    if (active) return active;

    const refresh = (async () => {
      let progress;
      try {
        progress = await this.nativeApi.readNativeTurnProgress({
          conversationId,
          turnId,
          msgId,
          ...(NATIVE_AGENTS.has(task.agent) ? { backend: task.agent } : {}),
        });
      } catch {
        progress = { ok: false, code: 'PROGRESS_UNAVAILABLE' };
      }
      const current = this.store.get(id);
      if (!current || current.status !== 'timeout'
        || current.conversation_id !== conversationId
        || current.accepted_native_turn_id !== turnId
        || current.accepted_native_msg_id !== msgId) return current;

      const observedAt = nowIso();
      const responseScopeMatches = progress?.ok === true
        && progress.conversation_id === conversationId
        && progress.turn_id === turnId;
      const runtimeState = responseScopeMatches && typeof progress.runtime_state === 'string'
        ? progress.runtime_state.slice(0, 128) : null;
      const awaitingApproval = responseScopeMatches && (
        progress.awaiting_approval === true
        || runtimeState?.toLowerCase() === 'waiting_confirmation'
        || (Number.isSafeInteger(progress.pending_confirmation_count)
          && progress.pending_confirmation_count > 0)
      );
      const messageAnchorVerified = responseScopeMatches && progress.turn_confirmed === true;
      const lateCompleted = messageAnchorVerified && !awaitingApproval
        && runtimeState?.toLowerCase() === 'idle' && progress.status === 'finish';
      const status = !progress?.ok ? 'unavailable'
        : !responseScopeMatches ? 'scope_mismatch'
          : awaitingApproval ? 'awaiting_approval'
            : lateCompleted ? 'late_completed' : 'runtime_observed';

      const pendingCount = Number.isSafeInteger(progress?.pending_confirmation_count)
        && progress.pending_confirmation_count >= 0 ? progress.pending_confirmation_count : null;
      const approvalDetails = progress?.approval_details && typeof progress.approval_details === 'object'
        ? progress.approval_details : null;
      let approvalStartedAt = current.aionui_status?.reconciliation?.approval_wait_started_at || null;
      if (awaitingApproval && !approvalStartedAt) approvalStartedAt = observedAt;
      if (!awaitingApproval) approvalStartedAt = null;
      const approvalObservations = Array.isArray(approvalDetails?.events)
        ? observeApprovalEvents(
          approvalDetails.events,
          current.aionui_status?.approval_event_history,
          observedAt,
        )
        : null;

      current.aionui_status = {
        ...(current.aionui_status || {}),
        awaiting_approval: awaitingApproval,
        pending_confirmation_count: awaitingApproval ? pendingCount ?? 0 : 0,
        pending_confirmation_count_status: progress?.pending_confirmation_count_status
          || (pendingCount === null ? 'unavailable' : 'observed'),
        approval_wait_started_at: approvalStartedAt,
        approval_observation_id: awaitingApproval
          ? current.aionui_status?.approval_observation_id
            || `observation_${current.id}_${turnId}_${approvalStartedAt}`
          : null,
        approval_events: awaitingApproval ? approvalObservations?.events || [] : [],
        approval_event_history: approvalObservations?.history
          || current.aionui_status?.approval_event_history || [],
        reconciliation: {
          status,
          effective_status: lateCompleted ? 'late_completed' : current.status,
          observed_at: observedAt,
          matched: lateCompleted ? true : responseScopeMatches ? false : null,
          message_anchor_verified: messageAnchorVerified,
          runtime_state: runtimeState,
          awaiting_approval: awaitingApproval,
          pending_confirmation_count: awaitingApproval ? pendingCount ?? 0 : 0,
          approval_wait_started_at: approvalStartedAt,
          assistant_status: responseScopeMatches && typeof progress.status === 'string'
            ? progress.status.slice(0, 128) : null,
          ...(status === 'unavailable' && typeof progress?.code === 'string'
            ? { error_code: progress.code.slice(0, 64) } : {}),
        },
      };
      current.aionui_user_action_required = awaitingApproval;
      if (lateCompleted && !awaitingApproval) {
        // 完成事务先落盘，再让任何回传逻辑读到它。证据保存失败也只会少一条
        // 迟到结果，不会让已经收到的摘要和产物消失——所以整段包在 try 里。
        try {
          this._completeLateNativeTurn(current, {
            summary: progress.last_assistant_text,
            toolCalls: progress.turn_tool_calls,
            observedAt,
            runtimeState,
            assistantStatus: progress.status,
          });
          // scan_incomplete 的有限重试：同一代际、锚点再次核实才补扫。每次真实
          // 重扫记一次数，重试完仍不完整就永久冻结为终局结论。
          const existing = current.aionui_status.late_completion;
          if (existing?.status === 'scan_incomplete' && existing.retry?.allowed === true) {
            existing.retry.attempts = Number(existing.retry.attempts || 0) + 1;
            existing.retry.last_attempt_at = observedAt;
          }
        } catch {
          // 下一次只读观察会重试同一代际；没有证据时 state 里也不写空壳。
        }
      }
      this.store.save(current);
      if (responseScopeMatches) this.emit('task', this.view(current));
      return current;
    })();
    this.reconciliationInFlight.set(id, refresh);
    try {
      return await refresh;
    } finally {
      if (this.reconciliationInFlight.get(id) === refresh) this.reconciliationInFlight.delete(id);
    }
  }

  async waitForTerminal(id, timeoutMs = 50_000) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      let t = this.store.get(id);
      if (!t) throw new NotFound(`任务不存在: ${id}`);
      if (TERMINAL.has(t.status)) return t;
      if (t.aionui_status?.awaiting_approval === true) {
        t = await this.refreshAwaitingAionUiApproval(id);
        if (t?.aionui_status?.awaiting_approval === true) return t;
        if (!t || TERMINAL.has(t.status)) return t;
      }
      if (Date.now() >= deadline) return t;
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  /** One authenticated read after a reported confirmation, so a manual UI decision is reflected on the next tool call. */
  async refreshAwaitingAionUiApproval(id) {
    const task = this.store.get(id);
    if (!task || task.backend !== 'aionui' || task.status !== 'running'
      || task.aionui_status?.awaiting_approval !== true
      || typeof task.conversation_id !== 'string'
      || typeof task.accepted_native_turn_id !== 'string'
      || typeof task.accepted_native_msg_id !== 'string') return task;

    let progress;
    try {
      progress = await this.nativeApi.readNativeTurnProgress({
        conversationId: task.conversation_id,
        turnId: task.accepted_native_turn_id,
        msgId: task.accepted_native_msg_id,
        ...(NATIVE_AGENTS.has(task.agent) ? { backend: task.agent } : {}),
      });
    } catch {
      return task;
    }
    if (progress?.ok !== true
      || progress.conversation_id !== task.conversation_id
      || progress.turn_id !== task.accepted_native_turn_id) return task;

    const pendingCount = Number.isSafeInteger(progress.pending_confirmation_count)
      && progress.pending_confirmation_count >= 0 ? progress.pending_confirmation_count : null;
    const state = typeof progress.runtime_state === 'string' ? progress.runtime_state.slice(0, 128) : 'unknown';
    const stillAwaiting = progress.awaiting_approval === true
      || state.toLowerCase() === 'waiting_confirmation'
      || (pendingCount !== null && pendingCount > 0);
    const observedAt = nowIso();
    const hasApprovalEventList = Array.isArray(progress.approval_details?.events);
    const approvalObservations = hasApprovalEventList
      ? observeApprovalEvents(
        progress.approval_details.events,
        task.aionui_status.approval_event_history,
        observedAt,
      )
      : null;
    task.aionui_status = {
      ...(task.aionui_status || {}),
      state,
      awaiting_approval: stillAwaiting,
      pending_confirmation_count: pendingCount ?? 0,
      pending_confirmation_count_status: progress.pending_confirmation_count_status
        || (pendingCount === null ? 'unavailable' : 'observed'),
      approval_wait_started_at: stillAwaiting ? task.aionui_status.approval_wait_started_at : null,
      approval_details_status: stillAwaiting ? progress.approval_details?.status || 'unavailable' : 'unavailable',
      approval_details_source: stillAwaiting ? progress.approval_details?.source || 'unavailable' : 'unavailable',
      approval_details_reason: stillAwaiting ? progress.approval_details?.reason || 'unavailable' : 'unavailable',
      visible_pending_confirmation_count: stillAwaiting
        ? progress.approval_details?.visible_pending_count ?? 'unavailable' : 0,
      approval_events: stillAwaiting
        ? (approvalObservations?.events || task.aionui_status.approval_events || []) : [],
      approval_event_history: approvalObservations?.history || task.aionui_status.approval_event_history || [],
      approval_observation_id: stillAwaiting ? task.aionui_status.approval_observation_id : null,
      approval_observation_repeated: stillAwaiting ? task.aionui_status.approval_observation_repeated : false,
      turn_id: task.accepted_native_turn_id,
      turn_confirmed: progress.turn_confirmed === true,
      assistant_status: progress.turn_confirmed === true ? progress.status || null : null,
      observed_at: observedAt,
      ...(!stillAwaiting ? { approval_resolution: 'cleared' } : {}),
    };
    task.aionui_user_action_required = stillAwaiting;
    if (!stillAwaiting && state.toLowerCase() === 'idle' && progress.turn_confirmed === true
      && progress.status === 'finish' && typeof progress.last_assistant_text === 'string'
      && progress.last_assistant_text.trim()) {
      task.summary = progress.last_assistant_text.slice(0, 3000).trim();
      this.store.save(task);
      this._finalizeAionUi(task, {
        status: 'completed',
        summary: task.summary,
        runtime: { state },
      });
      return this.store.get(id);
    }
    this.store.save(task);
    this.emit('task', this.view(task));
    return task;
  }

  /**
   * 迟完成的有界后台观察。
   *
   * 只处理「已经接受、锚点齐备、已落成 timeout」的任务：按低频率、每次有上限地
   * 调用只读 reconcile，不重发消息、不重新调度、不替用户批准。它与审批通知的
   * timeout watch 共用 `reconciliationInFlight`，同一任务同一时刻只有一次读取，
   * 不会因为两个监控器同时盯同一条任务而加倍打执行端。真正的完成证据由
   * `_completeLateNativeTurn` 落盘；本观察只负责在没人调用 get_task 时也能走到。
   */
  startLateCompletionWatch({
    intervalMs = 60_000,
    maxAgeMs = 24 * 60 * 60 * 1000,
    maxPerSweep = 5,
  } = {}) {
    if (this._lateWatchTimer) return this._lateWatchTimer;
    this._lateWatchClosed = false;
    const period = clamp(intervalMs, 30_000, 30 * 60_000);
    const sweep = () => { void this.sweepLateCompletions({ maxAgeMs, maxPerSweep }); };
    this._lateWatchTimer = setInterval(sweep, period);
    this._lateWatchTimer.unref?.();
    // 启动时补一次：进程重启前已经超时、之后才完成的回合不用等第一个节拍。
    queueMicrotask(sweep);
    return this._lateWatchTimer;
  }

  closeLateCompletionWatch() {
    if (this._lateWatchTimer) clearInterval(this._lateWatchTimer);
    this._lateWatchTimer = null;
    this._lateWatchClosed = true;
  }

  async sweepLateCompletions({ maxAgeMs = 24 * 60 * 60 * 1000, maxPerSweep = 5 } = {}) {
    if (this._lateSweepInFlight || this._lateWatchClosed) return 0;
    this._lateSweepInFlight = true;
    try {
      const now = Date.now();
      const cutoff = now - Math.max(60_000, maxAgeMs);
      const eligible = this.store.all().filter((task) => {
        if (task?.backend !== 'aionui' || task.status !== 'timeout') return false;
        // 锚点形状随目标类型不同：AionUi 要原生 conversation/turn/msg 三元组，
        // mika 只要「Issue + 被 Bridge 那条评论钉住的 run」。过去只认前者，
        // 于是每一条超时的 mika 任务都被静默排除在补救路径之外。
        const anchored = task.target_type === 'mika'
          ? Boolean((task.multica_issue_id || task.conversation_id)
            && typeof task.multica_run_id === 'string' && task.multica_run_id)
          : [task.conversation_id, task.accepted_native_turn_id, task.accepted_native_msg_id]
            .every((value) => typeof value === 'string' && value.length > 0);
        if (!anchored) return false;
        // 审批通知的 timeout watch 已经在只读观察这条任务：不重复读，两边都写同一
        // 份 late_completion，由它先落盘更省一次网络调用。
        if (this.approvalFeishuNotifier?.watcherTimers?.has?.(task.id)) return false;
        const finishedAt = Date.parse(task.finished_at || '') || Date.parse(task.started_at || '') || 0;
        if (finishedAt && finishedAt < cutoff) return false;
        const late = task.aionui_status?.late_completion;
        // 已经有定论的不再读。scan_incomplete 只在允许的有限重试次数内继续参与；
        // 基线缺失/不完整是终局，重扫也不会变。
        if (late && ['ready', 'none', 'attribution_refused'].includes(late.status)) return false;
        if (late?.status === 'scan_incomplete'
          && !(late.retry?.allowed === true
            && Number(late.retry.attempts || 0) < Number(late.retry.max || 0))) {
          return false;
        }
        if (task.target_type === 'mika'
          && MIKA_FINAL_RECONCILIATION_STATES.has(task.aionui_status?.reconciliation?.status)) {
          return false;
        }
        return true;
      });
      // 固定取前 5 条会让排在后面的任务永远轮不到（长期不可核验的任务一直占着
      // 前面几位）。按创建时间稳定排序，从上一轮处理过的位置继续，处理环形轮转。
      eligible.sort((a, b) => (String(a.created_at || '') < String(b.created_at || '') ? -1 : 1));
      let start = 0;
      if (this._lateSweepCursor) {
        const index = eligible.findIndex((task) => task.id === this._lateSweepCursor);
        if (index >= 0) start = index + 1;
      }
      const ordered = [...eligible.slice(start), ...eligible.slice(0, start)];
      const failures = this._lateSweepFailures || (this._lateSweepFailures = new Map());
      const budget = Math.max(1, maxPerSweep);
      const picked = [];
      for (const task of ordered) {
        if (picked.length >= budget) break;
        // 读失败的任务退避一段时间，并且不占这一轮的名额：它失败了也轮不到别的
        // 任务，等于把整批都堵住。
        const failure = failures.get(task.id);
        if (failure && failure.nextAt > now) continue;
        picked.push(task);
      }
      let processed = 0;
      for (const task of picked) {
        if (this._lateWatchClosed) return processed;
        this._lateSweepCursor = task.id;
        try {
          if (task.target_type === 'mika') await this.reconcileTimedOutMikaTask(task.id);
          else await this.reconcileTimedOutAionUiTask(task.id);
          failures.delete(task.id);
          processed += 1;
        } catch {
          const count = (failures.get(task.id)?.count || 0) + 1;
          failures.set(task.id, {
            count,
            nextAt: now + Math.min(30 * 60_000, 60_000 * (2 ** Math.min(count, 5))),
          });
        }
      }
      for (const id of failures.keys()) if (!this.store.get(id)) failures.delete(id);
      return processed;
    } finally {
      this._lateSweepInFlight = false;
    }
  }

  view(task) {
    const remoteStillRunning = task?.target_type === 'mika' && task.status === 'timeout'
      && Boolean(task.multica_run_id)
      && ['awaiting_run_terminal', 'run_active'].includes(task.aionui_status?.reconciliation?.status);
    if (!task) return null;
    const remoteQueued = task.target_type === 'mika' && (
      (task.status === 'running' && task.multica_run_id && MIKA_WAIT_STATES.has(task.aionui_status?.state))
      || (remoteStillRunning && MIKA_WAIT_STATES.has(task.aionui_status.reconciliation.run_state
        ?? task.aionui_status.remote_wait_state)));
    const businessResult = assessTaskResult(task);
    const effectiveResult = effectiveResultFields(task);
    return {
      task_id: task.id,
      status: task.status,
      // 只有排队中的任务才有：为什么还没派发、被谁挡着（RUIJIE-170）。
      ...(task.status === 'queued' ? { queue: this.queueReason(task) } : {}),
      round: task.round,
      attempts: task.attempts,
      // backend 缺省值曾经写成 codex_cli：16 条早期任务没有这个字段，于是
      // 它们在 get_task 里一律被报成 Codex 执行。真实的缺省是 aionui（见
      // submit 里 `opts.backend || ... || cfg.execution?.backend || 'aionui'`），
      // 而且任务没跑过就无从谈起「Codex 执行」。没记录就如实说 null。
      backend: task.backend || null,
      agent: task.agent || null,
      // 执行目标是 codex / claude / mika 三者之一；mika 的 conversation_id 装的是
      // Multica issue ID。只报 backend/agent 的话，读侧分不清「这是 AionUi 会话号
      // 还是 issue 号」。
      target_type: task.target_type || null,
      ...(task.target_type === 'mika' ? {
        multica_issue_id: task.multica_issue_id || null,
        multica_issue_identifier: task.multica_issue_identifier || null,
        multica_run_id: task.multica_run_id || null,
        multica_workspace_id: task.multica_workspace_id || null,
        multica_project_id: task.multica_project_id || null,
      } : {}),
      ...(task.fixed_task_route ? {
        fixed_task_route: {
          task_key: task.fixed_task_route.task_key,
          generation: task.fixed_task_route.generation,
          binding_id: task.fixed_task_route.binding_id || null,
          binding_revision: task.fixed_task_route.binding_revision ?? null,
          expected_agent_id: task.fixed_task_route.expected_agent_id || null,
          expected_runtime_id: task.fixed_task_route.expected_runtime_id || null,
          verification_state: task.fixed_task_route.verification_state || 'pending',
          rejection_code: task.fixed_task_route.rejection_code || null,
        },
        multica_pre_dispatch_identity: task.multica_pre_dispatch_identity || null,
        multica_execution_identity: task.multica_execution_identity || null,
      } : {}),
      workspace: task.workspace,
      thread_id: task.thread_id,
      conversation_id: task.conversation_id || null,
      project_key: task.project_key || null,
      // 派发目标的来源与置信度必须对调用方可见：用户在浏览器里绑了 Claude，
      // 凭什么认定这次就派给它？路由台账记了，但过去只有任务文件里有，get_task
      // 看不到，等于「身份是否经验证」无从核对。缺省（早期任务、codex_cli 任务）
      // 就是 null，不补造一个来源。
      // 来源对话本身也要露出来：只知道「来自心跳推断」而不知道「推断成哪条」，
      // 多对话并行时无法核对这次派发到底属于哪条对话。
      chatgpt_conversation_id: task.chatgpt_conversation_id || null,
      chatgpt_conversation_source: task.chatgpt_conversation_source || null,
      chatgpt_conversation_confidence: task.chatgpt_conversation_confidence || null,
      route_binding_id: task.route_binding_id || null,
      route_binding_revision: task.route_binding_revision ?? null,
      ...(task.deliverable_project ? { deliverable_project: task.deliverable_project } : {}),
      project_conversation_reused: Boolean(task.project_conversation_reused),
      aionui_status: task.aionui_status || null,
      // 权限档位本身也要露出来：只看 aionui_permission 只能知道「写成了什么」，
      // 不知道「要求写什么」。用户问「这个 full 是哪来的」时，得能看到任务上
      // 确实带着这个档位，而不是从某处凭空出现。
      permission_preset: task.permission_preset ?? null,
      // 权限档位是否真的落到了会话上，必须对调用方可见：
      // status=not_applied 时用户仍会逐项被问，不能当成已放开。
      aionui_permission: task.aionui_permission || null,
      // 本回合工具调用的结构痕迹：总数 + 以错误/拒绝结束的那几个（只有名字与
      // 状态，不含参数与输出）。回合结束不等于工具都成功，判断成败要看这里。
      aionui_turn_tools: Array.isArray(task.aionui_turn_tools) ? {
        total: task.aionui_turn_tools.length,
        failed: task.aionui_turn_tools
          .filter((call) => ['error', 'failed', 'failure', 'denied', 'rejected', 'cancelled', 'interrupted']
            .includes(String(call?.status || '').toLowerCase()))
          .map((call) => ({ name: call?.name || null, status: String(call.status).toLowerCase() })),
      } : null,
      effective_status: task.aionui_status?.reconciliation?.status === 'late_completed'
        || (task.aionui_status?.late_completion
          && LATE_COMPLETION_STATUSES.includes(task.aionui_status.late_completion.status))
        ? 'late_completed' : remoteQueued ? 'remote_queued' : (remoteStillRunning ? 'remote_running' : task.status),
      // RUIJIE-170：mika 长任务超过本地等待时限后，status 是 timeout，但 Multica
      // 上那条 run 还在正常干活。只看 timeout 的调用方（ChatGPT）会以为卡死、
      // 想重派或拆任务。这里明确告诉它：远端仍在执行，结果会自动回传，别重派。
      ...(remoteQueued ? {
        status_note: 'Multica 已接收，正在等待执行资源。请勿重复派发。',
      } : remoteStillRunning ? {
        status_note: 'Bridge 本地等待已到时限（timeout_seconds），但 Mika 在 Multica 上仍在执行这一轮'
          + `（run ${task.multica_run_id}）。这不是卡死：run 结束后 Bridge 会自动读取结果并回传，`
          + '不要重新派发同一轮，否则会有两轮同时改同一份产物。',
      } : {}),
      // 迟到完成的持久证据。只有锚点核实过的那一份才展开摘要与产物；没核实
      // （锚点对不上、仍在审批）只留状态与原因，避免把不可信的内容摆成结果。
      late_completion: task.aionui_status?.late_completion
        ? (lateCompletionResult(task)
          ? {
            status: task.aionui_status.late_completion.status,
            turn_id: task.aionui_status.late_completion.turn_id,
            msg_id: task.aionui_status.late_completion.msg_id,
            anchored_at: task.aionui_status.late_completion.anchored_at,
            summary: task.aionui_status.late_completion.summary,
            artifacts: task.aionui_status.late_completion.artifacts || [],
            artifact_collection_status: task.aionui_status.late_completion.artifact_collection_status,
            artifact_collection_reason: task.aionui_status.late_completion.artifact_collection_reason,
            attribution: task.aionui_status.late_completion.attribution || null,
            preserved_timeout: task.aionui_status.late_completion.preserved_timeout || null,
          }
          : {
            status: task.aionui_status.late_completion.status,
            readable: false,
            artifact_collection_reason: task.aionui_status.late_completion.artifact_collection_reason || null,
          })
        : null,
      ...effectiveResult,
      ...(businessResult ? { business_result: businessResult } : {}),
      ...(task.aionui_status?.timeout_reason ? { timeout_reason: task.aionui_status.timeout_reason } : {}),
      aionui_delivery_status: task.aionui_delivery_status || null,
      parent_task_id: task.parent_id,
      // 协同监控意图：null 表示没表达过（普通单次任务）。调用方要能核对
      // 「这一轮到底有没有被盯着」，而不是只看飞书有没有响。
      collaboration_watch: typeof task.collaboration_watch === 'boolean' ? task.collaboration_watch : null,
      ...(typeof task.collaboration_watch === 'boolean'
        ? {
          collaboration_watch_origin: task.collaboration_watch_origin || null,
          collaboration_watch_at: task.collaboration_watch_at || null,
        }
        : {}),
      // 本轮真正交给 Agent 的输入文件（路径、字节数、哈希）。回执里不露这个，
      // 调用方无法核对 Agent 读的是不是自己传的那份字节，也无法在后续轮次里
      // 判断该复用哪个引用。
      input_files: Array.isArray(task.input_files) ? task.input_files : [],
      prompt: task.prompt,
      // 本轮目的（一句话陈述，communication-compact-r1 起可选）：回传「目的」行
      // 优先用它。get_task 也要能看到——调用方核对回传里那句目的是不是当初
      // 传入的那句，而不是从 prompt 机械截断的。
      goal: typeof task.goal === 'string' ? task.goal : null,
      // 项目规范引用（r3 可访问性）：version 是这个任务绑定的版本号；
      // established_here = 本任务建立的这一版。规范全文不进任务视图（20KB
      // 文本不该在每次 get_task 里重复传输），读规范用 get_project_notes。
      project_notes_version: Number.isInteger(task.project_notes_version)
        ? task.project_notes_version : null,
      project_notes_established_here: task.project_notes_established_here === true,
      // summary / artifacts / artifact_collection_* 由 effectiveResult 统一提供，
      // 迟到完成时取已核实的那一份，不在末尾再用任务上的旧值覆盖回去。
      error: task.error,
      questions: task.questions || [],
      user_action_required: task.status === 'needs_input'
        || Boolean(task.aionui_user_action_required)
        || Boolean(task.aionui_status?.awaiting_approval)
        || businessResult?.status === 'attention_required',
      exit_code: task.exit_code,
      timed_out: task.timed_out,
      timeout_seconds: task.timeout_seconds,
      created_at: task.created_at,
      started_at: task.started_at,
      finished_at: task.finished_at,
      answers: task.answers || [],
    };
  }

  listViews(limit = 20) {
    return this.store.all().slice(0, clamp(limit, 1, 100)).map((t) => this.view(t));
  }
}
