import {
  PairError,
  getPairedAionUiTeamDetail,
  getPairedAionUiTeamList,
  getPairedAionUiTeamRunState,
  getPairedAionUiTeamTasks,
} from '../scripts/aionui-pair.mjs';
import { AIONUI_RUNTIME_VARIABLES, aionuiRuntimeReady } from './aionui.mjs';

const ERROR_MESSAGES = Object.freeze({
  TEAM_REST_SESSION_UNAVAILABLE: '本机 AionUi desktopPairing 会话不可用或未授权 Team REST。',
  TEAM_REST_AUTH_REQUIRED: 'AionUi Team REST 要求重新完成 desktopPairing。',
  TEAM_REST_PERMISSION_DENIED: '当前配对用户无权读取 AionUi Team 列表。',
  TEAM_REST_IDENTITY_UNAVAILABLE: 'AionUi 未返回可用于限定 Team 列表的当前用户身份。',
  TEAM_REST_INVALID_RESPONSE: 'AionUi 返回了无法识别的 Team REST 响应。',
  TEAM_REST_UNAVAILABLE: 'AionUi Team REST 暂不可用。',
  TEAM_REST_HTTP_ERROR: 'AionUi Team REST 请求失败。',
  TEAM_REST_NOT_FOUND: '当前配对用户的 AionUi Team 不存在或未授权读取。',
  TEAM_REST_ENDPOINT_UNAVAILABLE: '此 AionUi 版本未提供该只读 Team REST 端点。',
  TEAM_REST_INVALID_TEAM_ID: 'AionUi Team ID 格式不合法。',
  TEAM_REST_INVALID_LIMIT: 'AionUi Team 任务列表 limit 必须是 1 到 100 的整数。',
  TEAM_REST_INVALID_MONITOR_WINDOW: 'AionUi Team 进度观察窗口或轮询间隔不合法。',
  invalid_response: 'AionUi 返回了无法识别的 Team REST 响应。',
});

const TEAM_TASK_STATES = new Set(['pending', 'in_progress', 'blocked', 'completed', 'cancelled']);
const TEAM_WORK_STATES = new Set([
  'pending', 'queued', 'running', 'active', 'idle', 'waiting_confirmation',
  'completed', 'blocked', 'failed', 'cancelled', 'paused',
]);

export class AionUiNativeTeamRestError extends Error {
  constructor(code, status = undefined) {
    super(ERROR_MESSAGES[code] || ERROR_MESSAGES.TEAM_REST_HTTP_ERROR);
    this.name = 'AionUiNativeTeamRestError';
    this.code = code;
    if (Number.isInteger(status)) this.status = status;
  }
}

function validId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 256
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validOpaqueId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 128
    && /^[A-Za-z0-9_-]+$/u.test(value);
}

function boundedText(value, max = 256) {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) return null;
  return value;
}

function safeTaskIdList(value) {
  return (Array.isArray(value) ? value : []).filter(validOpaqueId).slice(0, 100);
}

function toTeamRestError(error) {
  if (error instanceof AionUiNativeTeamRestError) return error;
  if (error instanceof PairError) {
    const safeCodes = new Set([
      'TEAM_REST_SESSION_UNAVAILABLE', 'TEAM_REST_AUTH_REQUIRED',
      'TEAM_REST_PERMISSION_DENIED', 'TEAM_REST_IDENTITY_UNAVAILABLE',
      'TEAM_REST_INVALID_RESPONSE', 'TEAM_REST_UNAVAILABLE', 'TEAM_REST_HTTP_ERROR',
      'TEAM_REST_NOT_FOUND', 'TEAM_REST_INVALID_TEAM_ID', 'TEAM_REST_INVALID_LIMIT',
      'TEAM_REST_INVALID_MONITOR_WINDOW',
      'TEAM_REST_ENDPOINT_UNAVAILABLE',
      'TEAM_REST_INVALID_TEAM_LIST',
    ]);
    return new AionUiNativeTeamRestError(
      safeCodes.has(error.code) ? error.code : 'TEAM_REST_UNAVAILABLE', error.status,
    );
  }
  return new AionUiNativeTeamRestError('TEAM_REST_UNAVAILABLE');
}

/** List Teams owned by the authenticated desktopPairing user, without writes. */
export async function listAionUiNativeTeams(_cfg, options = {}) {
  const getTeamList = options.getTeamList || getPairedAionUiTeamList;
  let payload;
  try {
    payload = await getTeamList(options);
  } catch (error) {
    if (error instanceof PairError && error.code === 'TEAM_REST_INVALID_TEAM_LIST') {
      throw new AionUiNativeTeamRestError('invalid_response');
    }
    throw toTeamRestError(error);
  }

  if (payload?.success !== true || !Array.isArray(payload?.data)) {
    throw new AionUiNativeTeamRestError('invalid_response');
  }

  const teams = payload.data.map((team) => {
    if (!team || typeof team !== 'object' || Array.isArray(team)
      || !validId(team.id)
      || typeof team.name !== 'string'
      || team.name.length > 256
      || !Array.isArray(team.assistants)) {
      throw new AionUiNativeTeamRestError('invalid_response');
    }
    return {
      team_id: team.id,
      name: team.name,
      assistant_count: team.assistants.length,
      ...(validId(team.leader_assistant_id) ? { leader_assistant_id: team.leader_assistant_id } : {}),
      ...(Number.isFinite(team.created_at) ? { created_at: team.created_at } : {}),
      ...(Number.isFinite(team.updated_at) ? { updated_at: team.updated_at } : {}),
    };
  });

  return {
    ok: true,
    native: true,
    source: 'desktopPairing_team_rest',
    scope: 'authenticated_current_user',
    aioncore_runtime_equivalent: false,
    teams,
  };
}

/** Read safe Team and run-state metadata; never return messages or workspace paths. */
export async function getAionUiNativeTeamDetail(_cfg, {
  teamId,
  getTeamDetail = getPairedAionUiTeamDetail,
  getRunState = getPairedAionUiTeamRunState,
  ...options
} = {}) {
  if (!validOpaqueId(teamId)) throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_TEAM_ID');

  let detail;
  try {
    detail = await getTeamDetail(teamId, options);
  } catch (error) {
    throw toTeamRestError(error);
  }
  if (!detail || typeof detail !== 'object' || Array.isArray(detail) || detail.id !== teamId) {
    throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_RESPONSE');
  }

  let runState = null;
  try {
    runState = await getRunState(teamId, options);
  } catch (error) {
    const safeError = toTeamRestError(error);
    if (safeError.status !== 404) throw safeError;
  }

  const rawAgents = Array.isArray(detail.agents)
    ? detail.agents
    : Array.isArray(detail.assistants) ? detail.assistants : [];
  const agents = rawAgents.slice(0, 100).map((agent) => {
    if (!agent || typeof agent !== 'object' || Array.isArray(agent)) return null;
    const slotId = agent.slot_id ?? agent.slotId;
    const assistantId = agent.assistant_id ?? agent.assistant?.id;
    const name = boundedText(agent.name ?? agent.assistant?.name);
    return {
      ...(validOpaqueId(slotId) ? { slot_id: slotId } : {}),
      ...(validOpaqueId(assistantId) ? { assistant_id: assistantId } : {}),
      ...(name ? { name } : {}),
    };
  }).filter((agent) => agent && Object.keys(agent).length > 0);

  const leaderSlotId = detail.lead_agent_id ?? detail.leader_slot_id;
  const activeRun = runState?.active_run && typeof runState.active_run === 'object'
    ? runState.active_run
    : null;
  const slotWork = runState?.slot_work && typeof runState.slot_work === 'object'
    ? runState.slot_work
    : null;
  const sessions = [];
  if (activeRun) {
    const conversationId = activeRun.conversation_id;
    const sessionId = activeRun.session_id;
    const runId = activeRun.id ?? activeRun.team_run_id;
    sessions.push({
      ...(validOpaqueId(runId) ? { run_id: runId } : {}),
      ...(validOpaqueId(conversationId) ? { conversation_id: conversationId } : {}),
      ...(validOpaqueId(sessionId) ? { session_id: sessionId } : {}),
      ...(boundedText(activeRun.status, 64) ? { status: activeRun.status } : {}),
      active: true,
    });
  }
  if (slotWork) {
    const entries = Array.isArray(slotWork)
      ? slotWork.map((work) => [work?.slot_id, work])
      : Object.entries(slotWork);
    for (const [slotId, work] of entries.slice(0, 100)) {
      if (!work || typeof work !== 'object' || !validOpaqueId(slotId)) continue;
      const conversationId = work.conversation_id;
      const sessionId = work.session_id;
      sessions.push({
        slot_id: slotId,
        ...(validOpaqueId(conversationId) ? { conversation_id: conversationId } : {}),
        ...(validOpaqueId(sessionId) ? { session_id: sessionId } : {}),
        ...(boundedText(work.status, 64) ? { status: work.status } : {}),
        ...(typeof work.active === 'boolean' ? { active: work.active } : {}),
      });
    }
  }

  return {
    ok: true,
    native: true,
    source: 'desktopPairing_team_rest',
    scope: 'authenticated_current_user',
    aioncore_runtime_equivalent: false,
    team: {
      team_id: teamId,
      ...(boundedText(detail.name) ? { name: detail.name } : {}),
      ...(boundedText(detail.workspace_mode, 64) ? { workspace_mode: detail.workspace_mode } : {}),
      ...(boundedText(detail.session_mode, 64) ? { session_mode: detail.session_mode } : {}),
      ...(validOpaqueId(leaderSlotId) ? { leader_slot_id: leaderSlotId } : {}),
      ...(validOpaqueId(detail.leader_assistant_id) ? { leader_assistant_id: detail.leader_assistant_id } : {}),
      ...(Number.isFinite(detail.created_at) ? { created_at: detail.created_at } : {}),
      ...(Number.isFinite(detail.updated_at) ? { updated_at: detail.updated_at } : {}),
      agent_count: agents.length,
      agents,
    },
    session_metadata: {
      available: Boolean(runState && (runState.active_run !== undefined || runState.slot_work !== undefined)),
      active_run: Boolean(activeRun),
      sessions,
    },
  };
}

/**
 * Resolve the Team-owned Leader conversation from the authenticated Team detail.
 * AionUi's read-only run-state reports runs/work, not whether each agent runtime
 * is ready. Keep that distinction explicit: this can identify a linked slot,
 * but cannot attest an active AionCore runtime or authorize sending to it.
 */
export async function preflightAionUiNativeTeamLeader(_cfg, {
  teamId,
  getTeamDetail = getPairedAionUiTeamDetail,
  getRunState = getPairedAionUiTeamRunState,
  ...options
} = {}) {
  if (!validOpaqueId(teamId)) throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_TEAM_ID');

  let detail;
  try {
    detail = await getTeamDetail(teamId, options);
  } catch (error) {
    throw toTeamRestError(error);
  }
  if (!detail || typeof detail !== 'object' || Array.isArray(detail) || detail.id !== teamId) {
    throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_RESPONSE');
  }

  let runState = null;
  try {
    runState = await getRunState(teamId, options);
    if (!runState || typeof runState !== 'object' || Array.isArray(runState)) {
      throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_RESPONSE');
    }
  } catch (error) {
    const safeError = toTeamRestError(error);
    if (safeError.status !== 404) throw safeError;
  }

  // AionUi v2.2.2's renderer maps role=lead to Leader and uses the conversation_id
  // on that exact assistant slot. Do not infer this binding from assistant IDs.
  const members = Array.isArray(detail.assistants)
    ? detail.assistants
    : Array.isArray(detail.agents) ? detail.agents : [];
  const leaders = members.filter((member) => member && typeof member === 'object'
    && !Array.isArray(member) && (member.role === 'lead' || member.role === 'leader'));

  let reason = null;
  let leader = null;
  if (leaders.length !== 1) {
    reason = leaders.length === 0 ? 'leader_slot_not_linked' : 'leader_slot_ambiguous';
  } else {
    const [member] = leaders;
    const slotId = member.slot_id ?? member.slotId;
    const conversationId = member.conversation_id ?? member.conversationId;
    const slotMatches = members.filter((candidate) => candidate?.slot_id === slotId).length;
    const conversationMatches = members.filter((candidate) => candidate?.conversation_id === conversationId).length;
    if (!validOpaqueId(slotId) || slotMatches !== 1) {
      reason = 'leader_slot_not_linked';
    } else if (!validOpaqueId(conversationId)) {
      reason = 'leader_conversation_missing';
    } else if (conversationMatches !== 1) {
      reason = 'leader_conversation_ambiguous';
    } else {
      leader = { slot_id: slotId, conversation_id: conversationId };
      reason = 'runtime_attestation_unavailable';
    }
  }

  const activeRun = runState?.active_run;
  const slotWork = runState?.slot_work;
  const slotWorkCount = Array.isArray(slotWork)
    ? slotWork.length
    : slotWork && typeof slotWork === 'object' ? Object.keys(slotWork).length : 0;
  const linked = Boolean(leader);

  return {
    ok: true,
    native: true,
    operation: 'leader_preflight',
    source: 'desktopPairing_team_rest',
    scope: 'authenticated_current_user',
    aioncore_runtime_equivalent: false,
    team_id: teamId,
    status: linked ? 'leader_identified_runtime_unverified' : 'blocked',
    leader_slot_linked: linked,
    ...(leader ? { leader } : {}),
    team_run: {
      available: Boolean(runState),
      active_run: Boolean(activeRun && typeof activeRun === 'object'),
      slot_work_count: slotWorkCount,
    },
    team_runtime: {
      attested: false,
      ready: null,
      reason: 'runtime_attestation_unavailable',
    },
    send_path: {
      supported: false,
      reason: 'native_team_messages_route_required',
    },
    reason,
    next_step: linked
      ? '在 AionUi Team UI 中查看 Lead slot；Team 页面会调用 ensureSession，Bridge 不会替你启动 runtime。'
      : '在 AionUi Team UI 核实 Lead slot 及其会话关联后重试只读检查。',
  };
}

/**
 * Dry-run diagnostics for the installed Team message path. This deliberately
 * performs only the same authenticated GET detail/run-state reads as the
 * Leader preflight; it never reads message history, obtains a CSRF token, or
 * invokes a Team write/session route.
 */
export async function preflightAionUiNativeTeamMessage(_cfg, {
  teamId,
  getTeamDetail = getPairedAionUiTeamDetail,
  getRunState = getPairedAionUiTeamRunState,
  readiness = aionuiRuntimeReady,
} = {}) {
  const leader = await preflightAionUiNativeTeamLeader(_cfg, {
    teamId,
    getTeamDetail,
    getRunState,
  });

  let runtime = null;
  try {
    runtime = readiness(_cfg || {}) || null;
  } catch {
    runtime = null;
  }
  const missingRuntimeVariables = AIONUI_RUNTIME_VARIABLES.filter((name) => (
    Array.isArray(runtime?.missing) && runtime.missing.includes(name)
  ));
  const runtimeAvailable = runtime?.ready === true;

  const blockedReasons = [];
  if (leader.status === 'blocked') blockedReasons.push(leader.reason);
  if (!runtimeAvailable) blockedReasons.push('runtime_context_missing');
  else blockedReasons.push('runtime_lead_identity_unattested');
  blockedReasons.push('csrf_not_available_from_paired_session');
  blockedReasons.push('server_write_contract_unverified');

  return {
    ok: true,
    native: true,
    operation: 'team_message_preflight',
    status: 'blocked',
    can_send: false,
    request_sent: false,
    target: {
      team_id: leader.team_id,
      ownership: 'verified_authenticated_current_user',
    },
    leader_binding: {
      linked: leader.leader_slot_linked,
      ...(leader.leader ? { ...leader.leader } : {}),
      reason: leader.leader ? null : leader.reason,
    },
    team_run: leader.team_run,
    team_session: {
      readiness: 'not_exposed_by_read_only_run_state',
      active_run_is_not_session_readiness: true,
    },
    aioncore_runtime: {
      context_available: runtime?.ready === true ? true : runtime?.ready === false ? false : null,
      missing_variables: missingRuntimeVariables,
      team_identity_attested: false,
      reason: runtimeAvailable ? 'runtime_lead_identity_unattested' : 'runtime_context_missing',
    },
    csrf: {
      paired_session_retains_token: false,
      token_read: false,
      server_requirement_verified: false,
      bootstrap_pattern: 'pair_flow_reads_optional_cookie_from_auth_status_in_memory',
      team_route_compatibility: 'unverified_backend_contract',
      reason: 'paired_session_excludes_csrf',
    },
    message_route: {
      method: 'POST',
      path: '/api/teams/{team_id}/messages',
      client_body_fields: ['content', 'files'],
      payload_included: false,
      request_sent: false,
      active_session_requirement: 'unverified_backend_contract',
      response_and_pending_contract: 'unverified_backend_contract',
      may_start_team_work: true,
    },
    blocked_reasons: [...new Set(blockedReasons.filter(Boolean))],
    next_step: '只有在用户明确接受模型与 Teammate 成本后，才在 AionUi Team UI 中打开专用测试 Team（打开页面会调用 ensureSession）并由 UI 发起测试；Bridge 写入仍需官方 runtime 身份和 CSRF 契约验证及单独授权。',
  };
}

/** Read a bounded task board, excluding descriptions and arbitrary metadata blobs. */
export async function listAionUiNativeTeamTasks(_cfg, {
  teamId,
  limit = 100,
  getTasks = getPairedAionUiTeamTasks,
  ...options
} = {}) {
  if (!validOpaqueId(teamId)) throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_TEAM_ID');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_LIMIT');
  }

  let rawTasks;
  try {
    rawTasks = await getTasks(teamId, { ...options, limit });
  } catch (error) {
    throw toTeamRestError(error);
  }
  if (!Array.isArray(rawTasks)) throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_RESPONSE');

  const tasks = rawTasks.slice(0, limit).map((task) => {
    if (!task || typeof task !== 'object' || Array.isArray(task) || !validOpaqueId(task.id)) {
      throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_RESPONSE');
    }
    return {
      task_id: task.id,
      ...(boundedText(task.subject, 512) ? { subject: task.subject } : {}),
      ...(boundedText(task.status, 64) ? { status: task.status } : {}),
      ...(validOpaqueId(task.owner) ? { owner_slot_id: task.owner } : {}),
      blocked_by: safeTaskIdList(task.blocked_by),
      blocks: safeTaskIdList(task.blocks),
      ...(Number.isFinite(task.created_at) ? { created_at: task.created_at } : {}),
      ...(Number.isFinite(task.updated_at) ? { updated_at: task.updated_at } : {}),
    };
  });

  return {
    ok: true,
    native: true,
    source: 'desktopPairing_team_rest',
    scope: 'authenticated_current_user',
    team_id: teamId,
    limit,
    task_count: tasks.length,
    tasks,
    aioncore_runtime_equivalent: false,
  };
}

function normalizeState(value, allowedStates) {
  if (typeof value !== 'string') return 'unknown';
  const normalized = value.trim().toLowerCase();
  return allowedStates.has(normalized) ? normalized : 'unknown';
}

function safeSlotWork(runState) {
  const raw = runState?.slot_work;
  if (Array.isArray(raw)) return raw.map((work) => [work?.slot_id, work]);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return Object.entries(raw);
  return [];
}

/**
 * Aggregate only allowlisted metadata from the authenticated Team detail,
 * run-state, and task-board GETs. Team Activity is intentionally excluded:
 * the installed renderer exposes it, but its server payload schema is not
 * verified here and activity may contain message content.
 */
export async function getAionUiNativeTeamOverview(_cfg, {
  teamId,
  limit = 50,
  getTeamDetail = getPairedAionUiTeamDetail,
  getRunState = getPairedAionUiTeamRunState,
  getTasks = getPairedAionUiTeamTasks,
} = {}) {
  if (!validOpaqueId(teamId)) throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_TEAM_ID');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_LIMIT');
  }

  let detail;
  try {
    detail = await getTeamDetail(teamId);
  } catch (error) {
    throw toTeamRestError(error);
  }
  if (!detail || typeof detail !== 'object' || Array.isArray(detail) || detail.id !== teamId) {
    throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_RESPONSE');
  }

  const [runResult, taskResult] = await Promise.allSettled([
    getRunState(teamId),
    getTasks(teamId, { limit }),
  ]);

  let runState = null;
  if (runResult.status === 'fulfilled') {
    runState = runResult.value;
    if (!runState || typeof runState !== 'object' || Array.isArray(runState)) {
      throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_RESPONSE');
    }
  } else {
    const error = toTeamRestError(runResult.reason);
    if (error.status !== 404 || error.code !== 'TEAM_REST_ENDPOINT_UNAVAILABLE') throw error;
  }

  let rawTasks = null;
  if (taskResult.status === 'fulfilled') {
    rawTasks = taskResult.value;
    if (!Array.isArray(rawTasks)) throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_RESPONSE');
  } else {
    const error = toTeamRestError(taskResult.reason);
    if (error.status !== 404 || error.code !== 'TEAM_REST_ENDPOINT_UNAVAILABLE') throw error;
  }

  const rawMembers = Array.isArray(detail.assistants)
    ? detail.assistants
    : Array.isArray(detail.agents) ? detail.agents : [];
  const members = rawMembers.slice(0, 100).filter((member) => (
    member && typeof member === 'object' && !Array.isArray(member)
  ));
  const slotCounts = new Map();
  for (const member of members) {
    const slotId = member.slot_id ?? member.slotId;
    if (validOpaqueId(slotId)) slotCounts.set(slotId, (slotCounts.get(slotId) || 0) + 1);
  }

  const rawLeadMembers = members.filter((member) => (
    member.role === 'lead' || member.role === 'leader'
  ));
  const leadMember = rawLeadMembers.length === 1 ? rawLeadMembers[0] : null;
  const leadSlotCandidate = leadMember?.slot_id ?? leadMember?.slotId;
  const leadSlotId = validOpaqueId(leadSlotCandidate)
    && slotCounts.get(leadSlotCandidate) === 1 ? leadSlotCandidate : null;
  const leadConversationCandidate = leadMember?.conversation_id ?? leadMember?.conversationId;
  const leadConversationLinked = Boolean(leadSlotId
    && validOpaqueId(leadConversationCandidate)
    && members.filter((member) => (
      (member.conversation_id ?? member.conversationId) === leadConversationCandidate
    )).length === 1);
  const leaderReason = rawLeadMembers.length !== 1
    ? rawLeadMembers.length === 0 ? 'leader_slot_not_linked' : 'leader_slot_ambiguous'
    : !leadSlotId ? 'leader_slot_not_linked'
      : !validOpaqueId(leadConversationCandidate) ? 'leader_conversation_missing'
        : !leadConversationLinked ? 'leader_conversation_ambiguous' : null;

  const workBySlot = new Map();
  for (const [slotId, work] of safeSlotWork(runState)) {
    if (validOpaqueId(slotId) && !workBySlot.has(slotId)) workBySlot.set(slotId, work);
  }

  const memberOverview = members.map((member) => {
    const slotId = member.slot_id ?? member.slotId;
    const validSlot = validOpaqueId(slotId);
    const ambiguous = validSlot && slotCounts.get(slotId) !== 1;
    const work = validSlot && !ambiguous ? workBySlot.get(slotId) : null;
    const role = member.role === 'lead' || member.role === 'leader'
      ? 'leader'
      : member.role === 'teammate' ? 'teammate' : 'unknown';
    return {
      ...(validSlot ? { slot_id: slotId } : {}),
      role,
      ...(ambiguous ? { slot_ambiguous: true } : {}),
      work_status: work ? normalizeState(work.status, TEAM_WORK_STATES) : 'unknown',
      active: typeof work?.active === 'boolean' ? work.active : null,
    };
  });

  const statusCounts = {
    pending: 0,
    in_progress: 0,
    blocked: 0,
    completed: 0,
    cancelled: 0,
    unknown: 0,
  };
  const tasks = (rawTasks || []).slice(0, limit).map((task) => {
    if (!task || typeof task !== 'object' || Array.isArray(task) || !validOpaqueId(task.id)) {
      throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_RESPONSE');
    }
    const status = normalizeState(task.status, TEAM_TASK_STATES);
    statusCounts[status] += 1;
    return {
      task_id: task.id,
      status,
      ...(validOpaqueId(task.owner) ? { owner_slot_id: task.owner } : {}),
      blocked_by: safeTaskIdList(task.blocked_by),
      blocks: safeTaskIdList(task.blocks),
      ...(Number.isFinite(task.created_at) ? { created_at: task.created_at } : {}),
      ...(Number.isFinite(task.updated_at) ? { updated_at: task.updated_at } : {}),
    };
  });

  const activeRun = runState?.active_run && typeof runState.active_run === 'object'
    && !Array.isArray(runState.active_run) ? runState.active_run : null;
  return {
    ok: true,
    native: true,
    operation: 'team_overview',
    source: 'desktopPairing_team_rest',
    scope: 'authenticated_current_user',
    team_id: teamId,
    observed_at: new Date().toISOString(),
    atomic_snapshot: false,
    leader: {
      slot_id: leadSlotId,
      slot_identified: leadSlotId !== null,
      conversation_linked: leadConversationLinked,
      linked: leadConversationLinked,
      reason: leaderReason,
    },
    member_count: memberOverview.length,
    members_truncated: rawMembers.length > memberOverview.length,
    members: memberOverview,
    run_state: {
      available: runState !== null,
      active_run: Boolean(activeRun),
      ...(activeRun ? {
        status: normalizeState(activeRun.status, TEAM_WORK_STATES),
        ...(Number.isFinite(activeRun.updated_at) ? { updated_at: activeRun.updated_at } : {}),
      } : {}),
      slot_work_count: safeSlotWork(runState).length,
    },
    task_board: {
      available: rawTasks !== null,
      limit,
      returned_count: tasks.length,
      truncated: rawTasks !== null && rawTasks.length > limit,
      status_counts: statusCounts,
      tasks,
    },
    privacy: {
      team_name_included: false,
      message_content_included: false,
      task_subjects_included: false,
      file_names_included: false,
      workspace_paths_included: false,
      arbitrary_payload_included: false,
      user_identity_included: false,
    },
    limitations: [
      'Team Activity API 未使用：已安装客户端没有可确认的服务端活动响应 schema，且活动可能包含消息内容。',
      'run-state/task board 是分别读取的非原子快照；active_run 不证明 Team session 或 Lead runtime 已就绪。',
      '任务状态只透传白名单枚举；未知状态统一显示 unknown。',
    ],
  };
}

function safeMonitorSnapshot(overview, teamId) {
  if (!overview || typeof overview !== 'object' || Array.isArray(overview)
    || overview.team_id !== teamId
    || !overview.run_state || typeof overview.run_state !== 'object'
    || !overview.task_board || typeof overview.task_board !== 'object') {
    throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_RESPONSE');
  }

  const runState = overview.run_state;
  const taskBoard = overview.task_board;
  const rawCounts = taskBoard.status_counts;
  const taskCounts = Object.fromEntries([...TEAM_TASK_STATES, 'unknown'].map((status) => [
    status,
    Number.isSafeInteger(rawCounts?.[status]) && rawCounts[status] >= 0 ? rawCounts[status] : 0,
  ]));
  const members = (Array.isArray(overview.members) ? overview.members : []).slice(0, 100).map((member) => ({
    slot_id: validOpaqueId(member?.slot_id) ? member.slot_id : null,
    role: member?.role === 'leader' || member?.role === 'teammate' ? member.role : 'unknown',
    work_status: normalizeState(member?.work_status, TEAM_WORK_STATES),
    active: typeof member?.active === 'boolean' ? member.active : null,
  }));
  const tasks = (Array.isArray(taskBoard.tasks) ? taskBoard.tasks : []).slice(0, 100).map((task) => ({
    task_id: validOpaqueId(task?.task_id) ? task.task_id : null,
    status: normalizeState(task?.status, TEAM_TASK_STATES),
    owner_slot_id: validOpaqueId(task?.owner_slot_id) ? task.owner_slot_id : null,
  }));
  const teamRun = {
    available: runState.available === true,
    active_run: runState.active_run === true,
    status: normalizeState(runState.status, TEAM_WORK_STATES),
    slot_work_count: Number.isSafeInteger(runState.slot_work_count) && runState.slot_work_count >= 0
      ? runState.slot_work_count : 0,
  };
  const taskSummary = {
    available: taskBoard.available === true,
    returned_count: Number.isSafeInteger(taskBoard.returned_count) && taskBoard.returned_count >= 0
      ? taskBoard.returned_count : 0,
    truncated: taskBoard.truncated === true,
    status_counts: taskCounts,
  };
  const memberStatusCounts = Object.fromEntries([...TEAM_WORK_STATES, 'unknown'].map((status) => [
    status,
    members.filter((member) => member.work_status === status).length,
  ]));

  return {
    team_run: teamRun,
    leader_linked: overview.leader?.linked === true,
    member_count: Number.isSafeInteger(overview.member_count) && overview.member_count >= 0
      ? Math.min(overview.member_count, 100) : members.length,
    member_status_counts: memberStatusCounts,
    task_board: taskSummary,
    fingerprint: JSON.stringify({ teamRun, members, tasks, taskSummary }),
  };
}

/**
 * Bounded, read-only watcher for evidence that a user-started Team is running
 * and that its task/member state changes. This cannot attest Lead runtime
 * readiness: the documented run-state route does not expose session readiness.
 */
export async function watchAionUiNativeTeamProgress(_cfg, {
  teamId,
  maxWaitSeconds = 15,
  pollIntervalSeconds = 5,
  getOverview = getAionUiNativeTeamOverview,
  waitImpl = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
} = {}) {
  if (!validOpaqueId(teamId)) throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_TEAM_ID');
  if (!Number.isInteger(maxWaitSeconds) || maxWaitSeconds < 0 || maxWaitSeconds > 30
    || !Number.isInteger(pollIntervalSeconds) || pollIntervalSeconds < 5 || pollIntervalSeconds > 30
    || (maxWaitSeconds > 0 && pollIntervalSeconds > maxWaitSeconds)) {
    throw new AionUiNativeTeamRestError('TEAM_REST_INVALID_MONITOR_WINDOW');
  }

  let baseline;
  try {
    baseline = safeMonitorSnapshot(await getOverview(_cfg, { teamId, limit: 100 }), teamId);
  } catch (error) {
    throw toTeamRestError(error);
  }
  let latest = baseline;
  let polls = 1;
  let progressObserved = false;
  const pollCount = maxWaitSeconds === 0 ? 0 : Math.floor(maxWaitSeconds / pollIntervalSeconds);
  for (let index = 0; index < pollCount; index += 1) {
    await waitImpl(pollIntervalSeconds * 1000);
    try {
      latest = safeMonitorSnapshot(await getOverview(_cfg, { teamId, limit: 100 }), teamId);
    } catch (error) {
      throw toTeamRestError(error);
    }
    polls += 1;
    if (latest.fingerprint !== baseline.fingerprint) {
      progressObserved = true;
      break;
    }
  }

  return {
    ok: true,
    native: true,
    operation: 'team_progress_watch',
    source: 'desktopPairing_team_rest',
    scope: 'authenticated_current_user',
    team_id: teamId,
    status: progressObserved ? 'progress_observed' : latest.team_run.active_run ? 'run_observed' : 'no_change_observed',
    polls,
    progress_observed: progressObserved,
    team_run_observed: latest.team_run.active_run,
    team_run_started_during_watch: !baseline.team_run.active_run && latest.team_run.active_run,
    team_runtime: {
      ready: null,
      reason: 'read_only_run_state_does_not_expose_session_or_runtime_readiness',
    },
    leader_linked: latest.leader_linked,
    member_count: latest.member_count,
    member_status_counts: latest.member_status_counts,
    team_run: latest.team_run,
    task_board: latest.task_board,
    observed_at: new Date().toISOString(),
    limitations: [
      '仅观察 Team run-state、成员工作状态和任务板状态变化；不读取消息或 Activity。',
      '该只读端点不证明 Lead runtime ready；active_run 仅作为 run 证据。',
      '观察窗口和轮询次数均有界；错误立即返回，不会对任何写操作重试。',
    ],
  };
}
