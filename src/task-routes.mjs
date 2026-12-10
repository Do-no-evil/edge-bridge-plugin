import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './util.mjs';
import { bindingIdFor } from './routing.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const RUNTIME_ID = /^[A-Za-z0-9_-]{4,128}$/u;
const BINDING_ID = /^bind_[a-f0-9]{24}$/u;
const ISSUE_REF = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Z][A-Z0-9]*-\d+)$/iu;
const TASK_KEY = /^[a-z][a-z0-9-]{0,63}$/u;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,100}$/u;
const MAX_REGISTRY_BYTES = 1_000_000;

export class TaskRouteError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'TaskRouteError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new TaskRouteError(code, message);
}

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function requireString(value, label, predicate = null) {
  if (typeof value !== 'string' || !value.trim() || (predicate && !predicate.test(value))) {
    fail('task_route_registry_invalid', `${label} 格式无效`);
  }
  return value;
}

function normalizeRoute(taskKey, route) {
  if (!TASK_KEY.test(taskKey) || !isRecord(route) || !isRecord(route.binding)
    || !isRecord(route.agent) || !isRecord(route.target)) {
    fail('task_route_registry_invalid', `task_key=${taskKey} 的路由结构无效`);
  }
  if (typeof route.enabled !== 'boolean' || typeof route.authorized !== 'boolean'
    || !Number.isSafeInteger(route.generation) || route.generation < 1) {
    fail('task_route_registry_invalid', `task_key=${taskKey} 的授权或代际字段无效`);
  }
  const bindingId = requireString(route.binding.id, `${taskKey}.binding.id`, BINDING_ID);
  if (!Number.isSafeInteger(route.binding.revision) || route.binding.revision < 1) {
    fail('task_route_registry_invalid', `${taskKey}.binding.revision 必须是正整数`);
  }
  if (route.agent.type !== 'mika') {
    fail('task_route_registry_invalid', `${taskKey}.agent.type 目前只支持 mika`);
  }
  const agentId = requireString(route.agent.id, `${taskKey}.agent.id`, UUID).toLowerCase();
  const runtimeId = requireString(route.agent.runtime_id, `${taskKey}.agent.runtime_id`, RUNTIME_ID);
  const agentName = requireString(route.agent.name, `${taskKey}.agent.name`);
  if (agentName.toLowerCase() !== 'mika') {
    fail('task_route_registry_invalid', `${taskKey}.agent.name 必须明确为 Mika`);
  }
  const issueId = requireString(route.target.issue_id, `${taskKey}.target.issue_id`, ISSUE_REF);
  const workspaceId = requireString(route.target.workspace_id, `${taskKey}.target.workspace_id`, UUID).toLowerCase();
  const projectId = route.target.project_id;
  if (projectId !== null && (typeof projectId !== 'string' || !UUID.test(projectId))) {
    fail('task_route_registry_invalid', `${taskKey}.target.project_id 必须是 UUID 或 null`);
  }
  const workspace = requireString(route.target.workspace, `${taskKey}.target.workspace`);
  if (!path.isAbsolute(workspace)) {
    fail('task_route_registry_invalid', `${taskKey}.target.workspace 必须是绝对路径`);
  }

  return {
    task_key: taskKey,
    enabled: route.enabled,
    authorized: route.authorized,
    generation: route.generation,
    binding: { id: bindingId, revision: route.binding.revision },
    agent: { type: 'mika', id: agentId, runtime_id: runtimeId, name: 'Mika' },
    target: {
      issue_id: issueId,
      workspace_id: workspaceId,
      project_id: projectId === null ? null : projectId.toLowerCase(),
      workspace: path.resolve(workspace),
    },
  };
}

function readRegistry(filePath) {
  if (!fs.existsSync(filePath)) return { version: 1, routes: {} };
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    fail('task_route_registry_unreadable', '固定路由注册表无法读取');
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_REGISTRY_BYTES) {
    fail('task_route_registry_invalid', '固定路由注册表必须是大小不超过 1 MB 的普通文件');
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    fail('task_route_registry_invalid', '固定路由注册表不是合法 JSON');
  }
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.routes)) {
    fail('task_route_registry_invalid', '固定路由注册表版本或 routes 结构无效');
  }
  const routes = {};
  for (const [taskKey, route] of Object.entries(raw.routes)) {
    routes[taskKey] = normalizeRoute(taskKey, route);
  }
  return { version: 1, routes };
}

function sameRoute(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function assertTargetMatches(route, proof) {
  if (!isRecord(proof) || proof.verified !== true
    || proof.issue_id !== route.target.issue_id
    || proof.workspace_id !== route.target.workspace_id
    || proof.project_id !== route.target.project_id
    || proof.agent_id !== route.agent.id
    || proof.runtime_id !== route.agent.runtime_id) {
    fail('execution_identity_unverified', '执行端没有返回与固定路由一致的 issue/agent 核验结果；拒绝派发');
  }
  return true;
}

/**
 * Fixed-key task dispatch core. Host integrations are injected as narrow adapters:
 * resolveBinding(route), verifyTarget(route, binding), and submit(route, binding, input).
 * The caller never supplies a conversation, issue, agent, or workspace identity.
 */
export class FixedTaskRouteRegistry {
  constructor({ cfg, filePath = null, adapters } = {}) {
    if (!cfg?.dataDir && !filePath) throw new TypeError('cfg.dataDir or filePath is required');
    this.filePath = filePath || path.join(cfg.dataDir, 'task-routes.json');
    this.adapters = adapters || {};
  }

  _route(taskKey) {
    const registry = readRegistry(this.filePath);
    const route = registry.routes[taskKey];
    if (!route) fail('task_route_not_registered', `task_key=${taskKey} 没有固定路由`);
    return route;
  }

  /** Read-only normalized route snapshot for schedulers and preflight diagnostics. */
  getRoute(taskKey) {
    const route = this._route(taskKey);
    return JSON.parse(JSON.stringify(route));
  }

  _checkEnabled(route, expectedGeneration) {
    if (!route.enabled) fail('task_route_disabled', `task_key=${route.task_key} 尚未启用`);
    if (!route.authorized) fail('task_route_unauthorized', `task_key=${route.task_key} 没有本地授权记录`);
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration !== route.generation) {
      fail('task_route_generation_mismatch', `task_key=${route.task_key} 的路由代际已变化；拒绝派发`);
    }
  }

  async assertTaskCurrent(taskRoute = {}) {
    const taskKey = typeof taskRoute.task_key === 'string' ? taskRoute.task_key : '';
    if (!TASK_KEY.test(taskKey)) fail('invalid_task_key', '任务记录缺少有效 task_key');
    const route = this._route(taskKey);
    this._checkEnabled(route, taskRoute.generation);
    if (route.binding.id !== taskRoute.binding_id
      || route.binding.revision !== taskRoute.binding_revision) {
      fail('task_route_binding_generation_mismatch', '任务等待期间固定路由绑定代际已变化；拒绝派发');
    }
    if (typeof this.adapters.resolveBinding !== 'function') {
      fail('task_route_adapter_unavailable', '固定路由绑定核验器未就绪；拒绝派发');
    }
    const binding = await this.adapters.resolveBinding(route);
    assertBindingMatches(route, binding);
    return true;
  }

  async dispatch(input = {}) {
    const allowedInputs = new Set(['task_key', 'generation', 'prompt', 'idempotency_key', 'goal']);
    if (!isRecord(input) || Object.keys(input).some((key) => !allowedInputs.has(key))) {
      fail('invalid_task_route_input', '固定路由只接受 task_key、generation、prompt、idempotency_key 和 goal');
    }
    const taskKey = typeof input.task_key === 'string' ? input.task_key : '';
    if (!TASK_KEY.test(taskKey)) fail('invalid_task_key', 'task_key 格式无效');
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt || prompt.length > 200_000) fail('invalid_prompt', 'prompt 不能为空且最多 200000 字符');
    if (typeof input.idempotency_key !== 'string' || !IDEMPOTENCY_KEY.test(input.idempotency_key)) {
      fail('invalid_idempotency_key', 'idempotency_key 必须是 1–100 位安全字符');
    }

    const route = this._route(taskKey);
    this._checkEnabled(route, input.generation);
    const idempotencyKey = `fixed-route:${taskKey}:g${route.generation}:${input.idempotency_key}`;
    const existing = this.adapters.findByIdempotencyKey?.(idempotencyKey);
    if (existing) {
      return {
        ok: true,
        duplicate: true,
        task_key: taskKey,
        generation: route.generation,
        task_id: existing.task_id || existing.id,
        status: existing.status || null,
        route_status: 'idempotent_replay',
      };
    }

    if (typeof this.adapters.resolveBinding !== 'function'
      || typeof this.adapters.verifyTarget !== 'function'
      || typeof this.adapters.submit !== 'function') {
      fail('task_route_adapter_unavailable', '固定路由适配器未就绪；未派发');
    }
    const binding = await this.adapters.resolveBinding(route);
    assertBindingMatches(route, binding);
    const verified = await this.adapters.verifyTarget(route, binding);
    assertTargetMatches(route, verified);

    // A verifier may perform asynchronous reads. Re-read the route and binding immediately
    // before the synchronous submit so an intervening rebind or generation change fails closed.
    const currentRoute = this._route(taskKey);
    this._checkEnabled(currentRoute, input.generation);
    if (!sameRoute(route, currentRoute)) {
      fail('task_route_changed_during_preflight', '固定路由在核验期间发生变化；拒绝派发');
    }
    const currentBinding = await this.adapters.resolveBinding(currentRoute);
    assertBindingMatches(currentRoute, currentBinding);
    if (typeof this.adapters.findByIdempotencyKey === 'function') {
      const raced = this.adapters.findByIdempotencyKey(idempotencyKey);
      if (raced) {
        return {
          ok: true,
          duplicate: true,
          task_key: taskKey,
          generation: route.generation,
          task_id: raced.task_id || raced.id,
          status: raced.status || null,
          route_status: 'idempotent_replay',
        };
      }
    }

    const submitted = this.adapters.submit(currentRoute, currentBinding, {
      prompt,
      goal: typeof input.goal === 'string' ? input.goal.trim().slice(0, 2000) : undefined,
      idempotency_key: idempotencyKey,
    });
    const result = await submitted;
    const task = result?.task || result;
    if (!task || typeof (task.id || task.task_id) !== 'string') {
      fail('task_route_submit_unconfirmed', '执行端未返回可核验的 task_id');
    }
    return {
      ok: true,
      duplicate: result?.duplicate === true,
      task_key: taskKey,
      generation: route.generation,
      task_id: task.id || task.task_id,
      status: task.status || null,
      target_type: route.agent.type,
      agent_id: route.agent.id,
      issue_id: route.target.issue_id,
      binding_id: route.binding.id,
      binding_revision: route.binding.revision,
      route_status: 'submitted',
    };
  }
}

export function assertBindingMatches(route, binding) {
  if (!binding || binding.status !== 'active') {
    fail('task_route_binding_unavailable', '固定路由绑定不存在、已暂停或已解除；拒绝派发');
  }
  if (binding.binding_id !== route.binding.id
    || binding.binding_revision !== route.binding.revision) {
    fail('task_route_binding_generation_mismatch', 'Bridge 绑定代际与固定路由登记不一致；拒绝派发');
  }
  if (binding.target_type !== 'mika' || binding.agent_type !== 'mika') {
    fail('task_route_binding_target_mismatch', 'Bridge 绑定目标不是已核验的 Mika issue；拒绝派发');
  }
  if (binding.issue_id !== route.target.issue_id
    || binding.workspace_id !== route.target.workspace_id
    || binding.project_id !== route.target.project_id
    || path.resolve(binding.workspace || '') !== route.target.workspace) {
    fail('task_route_binding_target_mismatch', 'Bridge 绑定的 issue、工作区或项目与固定路由不一致；拒绝派发');
  }
  if (binding.agent_id && binding.agent_id !== route.agent.id) {
    fail('task_route_binding_agent_mismatch', 'Bridge 绑定记录中的 agent_id 与固定路由不一致；拒绝派发');
  }
  if (typeof binding.chatgpt_conversation_id !== 'string' || !binding.chatgpt_conversation_id) {
    fail('task_route_binding_unavailable', 'Bridge 绑定缺少内部路由标识；拒绝派发');
  }
  return true;
}

/**
 * Require current issue ownership and active agent metadata from the execution adapter.
 * `getIssue()` currently returns raw CLI JSON; missing identity fields are intentionally
 * rejected instead of treating the historical null binding.agent_id as proof.
 */
export async function verifyMikaIssueAssignment({ client, route } = {}) {
  if (!client || typeof client.getIssue !== 'function' || typeof client.listAgents !== 'function') {
    fail('execution_identity_unavailable', 'Multica 适配器缺少 issue/agent 只读核验能力；未派发');
  }
  if (client.verificationCapabilities?.issueAssigneeId !== true
    || client.verificationCapabilities?.runAgentId !== true
    || client.verificationCapabilities?.agentRuntimeId !== true) {
    fail('execution_identity_contract_unavailable', 'Multica 适配器未声明可核验 issue assignee、agent 与 runtime 身份的接口契约；未派发');
  }
  if (client.workspaceId !== route.target.workspace_id) {
    fail('execution_workspace_mismatch', 'Multica 客户端工作区与固定路由不一致；未派发');
  }
  let issue;
  let agents;
  try {
    issue = await client.getIssue(route.target.issue_id);
    agents = await client.listAgents();
  } catch (error) {
    fail('execution_identity_unavailable', `Multica issue/agent 核验失败 (${error?.code || 'read_failed'}); 未派发`);
  }
  if (!isRecord(issue) || issue.id !== route.target.issue_id) {
    fail('execution_issue_mismatch', 'Multica 返回的 issue ID 与固定路由不一致；未派发');
  }
  if (!Object.hasOwn(issue, 'workspace_id') || issue.workspace_id !== route.target.workspace_id) {
    fail('execution_workspace_mismatch', 'Multica issue 工作区缺失或不匹配；未派发');
  }
  if (!Object.hasOwn(issue, 'project_id') || issue.project_id !== route.target.project_id) {
    fail('execution_project_mismatch', 'Multica issue 项目缺失或不匹配；未派发');
  }
  if (!Object.hasOwn(issue, 'assignee_id')) {
    fail('execution_identity_unavailable', 'Multica issue 响应未提供 assignee_id；未派发');
  }
  if (issue.assignee_type !== 'agent') {
    fail('execution_identity_unavailable', 'Multica issue 响应未证明 assignee 是 agent 类型；未派发');
  }
  if (issue.assignee_id !== route.agent.id) {
    fail('execution_agent_mismatch', 'Multica issue 当前 assignee 与固定路由 agent_id 不一致；未派发');
  }
  const agent = Array.isArray(agents)
    ? agents.find((item) => item?.id === route.agent.id && item.archived !== true)
    : null;
  if (!agent || String(agent.name || '').trim().toLowerCase() !== route.agent.name.toLowerCase()) {
    fail('execution_agent_mismatch', 'Multica 未返回固定路由登记的活动 Mika agent；未派发');
  }
  if (agent.runtime_id !== route.agent.runtime_id) {
    fail('execution_runtime_mismatch', 'Multica agent runtime_id 与固定路由 pin 不一致；未派发');
  }
  return {
    verified: true,
    issue_id: issue.id,
    workspace_id: issue.workspace_id,
    project_id: issue.project_id,
    agent_id: agent.id,
    agent_name: agent.name,
    runtime_id: agent.runtime_id,
    verified_at: new Date().toISOString(),
    source: 'multica_issue_and_agent_read',
  };
}

export function verifyMikaRunIdentity({ expectedAgentId, expectedRuntimeId, run } = {}) {
  if (!UUID.test(String(expectedAgentId || ''))) {
    fail('execution_identity_unavailable', '固定路由缺少预期 Mika agent_id');
  }
  if (!run || typeof run !== 'object' || typeof run.agent_id !== 'string') {
    fail('execution_run_agent_id_missing', 'Multica run 响应没有 agent_id');
  }
  if (typeof expectedRuntimeId !== 'string' || !RUNTIME_ID.test(expectedRuntimeId)) {
    fail('execution_identity_unavailable', '固定路由缺少预期 Mika runtime_id');
  }
  if (run.agent_id.toLowerCase() !== expectedAgentId.toLowerCase()) {
    fail('execution_run_agent_mismatch', 'Multica run agent_id 与固定路由不一致');
  }
  if (typeof run.runtime_id !== 'string' || run.runtime_id !== expectedRuntimeId) {
    fail('execution_run_runtime_mismatch', 'Multica run runtime_id 与固定路由不一致');
  }
  return {
    verified: true,
    agent_id: run.agent_id.toLowerCase(),
    runtime_id: run.runtime_id,
    run_id: typeof run.id === 'string' ? run.id : null,
    source: 'multica_run_response',
  };
}

/** Bridge-specific adapter. The registry core remains host-neutral and fakeable. */
export function createBridgeTaskRouteAdapters({ broker, manager } = {}) {
  const resolveBinding = (route) => {
    const matches = Object.values(broker?.state?.bindings || {}).filter((entry) => {
      if (!entry || entry.status === 'removed') return false;
      const bindingId = entry.binding_id || bindingIdFor(
        entry.chatgpt_conversation_id,
        entry.aionui_conversation_id,
      );
      return bindingId === route.binding.id;
    });
    if (matches.length !== 1) return null;
    const entry = matches[0];
    const identity = entry.identity && typeof entry.identity === 'object' ? entry.identity : {};
    const multica = identity.multica && typeof identity.multica === 'object' ? identity.multica : {};
    return {
      binding_id: entry.binding_id || bindingIdFor(entry.chatgpt_conversation_id, entry.aionui_conversation_id),
      binding_revision: Number.isInteger(entry.binding_revision) ? entry.binding_revision : null,
      chatgpt_conversation_id: entry.chatgpt_conversation_id || null,
      status: entry.status === 'paused' ? 'paused' : entry.status === 'active' ? 'active' : null,
      target_type: identity.target_type || null,
      agent_type: identity.backend_type || null,
      agent_id: identity.agent_id || null,
      issue_id: multica.issue_id || null,
      workspace_id: multica.workspace_id || null,
      project_id: multica.project_id || null,
      workspace: identity.workspace || null,
    };
  };

  const getClient = (route) => {
    const base = manager?.multica;
    if (!base || base.configured !== true) {
      fail('execution_identity_unavailable', 'Multica profile 未配置；未派发');
    }
    const client = typeof base.forWorkspace === 'function'
      ? base.forWorkspace(route.target.workspace_id) : base;
    return client;
  };

  return {
    resolveBinding,
    verifyTarget: (route) => verifyMikaIssueAssignment({ client: getClient(route), route }),
    findByIdempotencyKey: (key) => manager?.store?.findByIdem?.(key) || null,
    submit: (route, binding, input) => manager.submit({
      prompt: input.prompt,
      goal: input.goal,
      backend: 'aionui',
      workspace: route.target.workspace,
      chatgpt_conversation_id: binding.chatgpt_conversation_id,
      idempotency_key: input.idempotency_key,
      _fixed_task_route: {
        task_key: route.task_key,
        generation: route.generation,
        expected_agent_id: route.agent.id,
        expected_runtime_id: route.agent.runtime_id,
        expected_agent_name: route.agent.name,
        expected_workspace_id: route.target.workspace_id,
        expected_project_id: route.target.project_id,
      },
    }),
  };
}

/** Local helper for explicit offline fixtures and administrative route-file updates. */
export function writeTaskRouteRegistry(filePath, routes) {
  const normalized = {};
  for (const [taskKey, route] of Object.entries(routes || {})) normalized[taskKey] = normalizeRoute(taskKey, route);
  atomicWriteJson(filePath, { version: 1, routes: normalized });
}

export const TASK_ROUTE_PATTERNS = Object.freeze({
  taskKey: TASK_KEY,
  bindingId: BINDING_ID,
  issueRef: ISSUE_REF,
  uuid: UUID,
});
