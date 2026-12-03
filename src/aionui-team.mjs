import { AIONUI_RUNTIME_VARIABLES, aionuiRuntimeReady, runAionCore } from './aionui.mjs';

const SAFE_NATIVE_ERRORS = new Set([
  'runtime_context_missing',
  'runtime_auth_failed',
  'team_not_found',
  'conversation_not_found',
  'agent_not_found',
  'not_in_team',
  'permission_denied',
  'transport_unavailable',
  'schema_validation_failed',
  'invalid_response',
]);

const SAFE_MESSAGES = {
  runtime_context_unavailable: '当前 Bridge 进程没有可用的 AionUi Team 运行时上下文。',
  runtime_context_missing: 'AionUi Team 运行时上下文缺失。',
  runtime_auth_failed: 'AionUi Team 运行时认证失败。',
  team_not_found: '当前 AionUi 对话没有关联原生 Team。',
  conversation_not_found: '当前 AionUi 对话不存在。',
  agent_not_found: '指定的原生 Team Agent 不存在。',
  not_in_team: '当前 AionUi 对话不属于原生 Team。',
  permission_denied: '当前 Team 角色无权执行此操作。',
  transport_unavailable: 'AionUi 原生 Team 服务暂不可用。',
  schema_validation_failed: 'AionUi 拒绝了不符合原生 Team 协议的请求。',
  explicit_approval_required: '创建原生 Team 成员前需要用户明确批准。',
  invalid_input: '原生 Team 请求参数不合法。',
  team_operation_failed: 'AionUi 原生 Team 操作失败。',
  invalid_response: 'AionUi 返回了无法识别的 Team 协议响应。',
};

export class AionUiTeamError extends Error {
  constructor(code, message = SAFE_MESSAGES[code] || SAFE_MESSAGES.team_operation_failed) {
    super(message);
    this.name = 'AionUiTeamError';
    this.code = code;
  }
}

function wrapNativeError(error) {
  const code = SAFE_NATIVE_ERRORS.has(error?.code) ? error.code : 'team_operation_failed';
  return new AionUiTeamError(code);
}

function assertRuntime(cfg, readiness) {
  const runtime = readiness(cfg);
  if (!runtime?.ready) throw new AionUiTeamError('runtime_context_unavailable');
}

function assertObject(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new AionUiTeamError('invalid_response');
  }
}

function validText(value, maxLength) {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.length <= maxLength
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

/** Read the installed AionCore Team contract. This command is explicitly runtime-free. */
export async function getAionUiTeamCapabilities(cfg, { run = runAionCore } = {}) {
  let data;
  try {
    data = await run(cfg, ['team', 'capabilities']);
  } catch (error) {
    throw wrapNativeError(error);
  }
  assertObject(data);
  if (data.contract !== 'agent-facing-team-cli' || !Array.isArray(data.tools)) {
    throw new AionUiTeamError('invalid_response');
  }
  return { ok: true, native: true, source: 'aioncore team capabilities', ...data };
}

/** Monitor only the native Team attached to the current AionUi conversation. */
export async function getAionUiTeamStatus(cfg, { run = runAionCore, readiness = aionuiRuntimeReady } = {}) {
  assertRuntime(cfg, readiness);
  try {
    const context = await run(cfg, ['team', 'context']);
    const members = await run(cfg, ['team', 'members']);
    const tasks = await run(cfg, ['team', 'task', 'list'], {});
    return {
      ok: true,
      native: true,
      scope: 'current_aionui_conversation',
      context,
      members,
      tasks,
    };
  } catch (error) {
    throw wrapNativeError(error);
  }
}

/** Diagnose runtime injection and the current conversation's Team/Lead role without exposing IDs or credentials. */
export async function getAionUiTeamRuntimeDiagnostics(
  cfg,
  { run = runAionCore, readiness = aionuiRuntimeReady } = {}
) {
  const runtime = readiness(cfg) || {};
  const missing = AIONUI_RUNTIME_VARIABLES.filter((name) => runtime.missing?.includes(name));
  const runtimeFailure = missing.length > 0
    ? 'runtime_variables_missing'
    : runtime.helper_exists === false
      ? 'aioncore_helper_missing'
      : 'runtime_unavailable';
  const base = {
    ok: true,
    native: true,
    runtime_context: {
      available: runtime.ready === true,
      missing,
      helper_available: runtime.helper_exists === true,
    },
    desktop_pairing_supplies_runtime_context: false,
  };

  if (runtime.ready !== true) {
    return {
      ...base,
      team_context: {
        checked: false,
        linked: null,
        role: null,
        is_leader: null,
        reason: runtimeFailure,
      },
      next_step: runtime.helper_exists === false
        ? 'configure_aioncore_helper'
        : 'use_aionui_native_team_tools',
    };
  }

  try {
    const context = await run(cfg, ['team', 'context']);
    assertObject(context);
    const normalizedRole = String(context.role || '').trim().toLowerCase();
    const role = ['lead', 'teammate'].includes(normalizedRole)
      ? normalizedRole
      : null;
    return {
      ...base,
      team_context: {
        checked: true,
        linked: true,
        role,
        is_leader: role === null ? null : role === 'lead',
        reason: role === null ? 'role_unavailable' : null,
      },
      next_step: role === 'lead' ? 'lead_confirmed' : 'leader_not_confirmed',
    };
  } catch (error) {
    const code = SAFE_NATIVE_ERRORS.has(error?.code) ? error.code : 'team_operation_failed';
    const notLinked = code === 'team_not_found' || code === 'not_in_team';
    return {
      ...base,
      team_context: {
        checked: true,
        linked: notLinked ? false : null,
        role: null,
        is_leader: null,
        reason: code,
      },
      next_step: notLinked ? 'open_or_create_team_in_aionui' : 'check_aionui_runtime_auth_or_service',
    };
  }
}

/** Read the real assistant catalog used by native Team spawn-agent. */
export async function listAionUiTeamAssistants(cfg, { run = runAionCore, readiness = aionuiRuntimeReady } = {}) {
  assertRuntime(cfg, readiness);
  try {
    const data = await run(cfg, ['team', 'list-assistants']);
    if (!Array.isArray(data)) assertObject(data);
    return { ok: true, native: true, assistants: data };
  } catch (error) {
    if (error instanceof AionUiTeamError) throw error;
    throw wrapNativeError(error);
  }
}

/**
 * Manually add one real teammate to the current native Team. The native CLI
 * remains authoritative for team membership and lead-only authorization.
 */
export async function spawnAionUiTeamAgent(
  cfg,
  { name, assistant_id, approval_confirmed } = {},
  { run = runAionCore, readiness = aionuiRuntimeReady } = {}
) {
  if (approval_confirmed !== true) throw new AionUiTeamError('explicit_approval_required');
  if (!validText(name, 80) || !validText(assistant_id, 200)) {
    throw new AionUiTeamError('invalid_input');
  }
  assertRuntime(cfg, readiness);
  try {
    const result = await run(cfg, ['team', 'spawn-agent'], {
      name: name.trim(),
      assistant_id: assistant_id.trim(),
    });
    assertObject(result);
    return { ok: true, native: true, operation: 'spawn-agent', result };
  } catch (error) {
    if (error instanceof AionUiTeamError) throw error;
    throw wrapNativeError(error);
  }
}
