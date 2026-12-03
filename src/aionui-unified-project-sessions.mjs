import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWorkspaceAllowed } from './config.mjs';
import { normalizeProjectKey } from './project-sessions.mjs';
import { inspectNativeConversation } from './aionui-native-messages.mjs';
import { readAionUiNativeClaudeProgress } from './aionui-native-claude-progress.mjs';
import { readAionUiNativeAionrsDiagnostics } from './aionui-native-aionrs-diagnostics.mjs';
import { AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS } from './aionui-unified-agent-send.mjs';

export const AIONUI_UNIFIED_PROJECT_SESSION_WORKSPACE =
  path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'workspaces', 'demo-research');

const AGENTS = new Set(['codex', 'claude', 'aionrs']);
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9_-]{4,100}$/u;

function failure(error_code) {
  return { ok: false, bound: false, error_code };
}

function validInput(input, keys) {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    && Object.keys(input).every((key) => keys.includes(key));
}

function normalizeKey(value) {
  try {
    const key = normalizeProjectKey(value);
    return typeof key === 'string' && key.length > 0 ? key : null;
  } catch {
    return null;
  }
}

function validAgentConversation(agent, conversationId) {
  if (!AGENTS.has(agent) || typeof conversationId !== 'string'
    || !SAFE_CONVERSATION_ID.test(conversationId)) return false;
  if (agent === 'claude') {
    return conversationId === AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.claude;
  }
  if (agent === 'aionrs') {
    return conversationId === AIONUI_UNIFIED_AGENT_SEND_CONVERSATIONS.aionrs;
  }
  return true;
}

async function isSafeFixedWorkspace(cfg, workspace) {
  if (workspace !== AIONUI_UNIFIED_PROJECT_SESSION_WORKSPACE
    || !Array.isArray(cfg?.allowedWorkspaceRoots)
    || !isWorkspaceAllowed(cfg, workspace)) return false;
  try {
    const info = await lstat(workspace);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    const actualWorkspace = await realpath(workspace);
    if (actualWorkspace !== workspace) return false;
    for (const root of cfg.allowedWorkspaceRoots) {
      if (typeof root !== 'string') continue;
      try {
        const resolvedRoot = path.resolve(root);
        if (await realpath(root) !== resolvedRoot) continue;
        if (actualWorkspace === resolvedRoot
          || actualWorkspace.startsWith(`${resolvedRoot}${path.sep}`)) return true;
      } catch {
        // An unavailable or symlinked allow-list root cannot authorize a bind.
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Create the bind/resolve service with injectable read-only validators. */
export function createAionUiUnifiedProjectSessions({
  inspectCodex = inspectNativeConversation,
  readClaude = readAionUiNativeClaudeProgress,
  readAionrs = readAionUiNativeAionrsDiagnostics,
  checkWorkspace = isSafeFixedWorkspace,
} = {}) {
  async function verifyIdentity(agent, conversationId) {
    if (!validAgentConversation(agent, conversationId)) return false;
    try {
      if (agent === 'codex') {
        const inspected = await inspectCodex({ conversationId });
        return inspected?.ok === true
          && inspected.conversation_id === conversationId
          && inspected.agent === 'codex'
          && inspected.type === 'acp'
          && inspected.team === false
          && inspected.test_conversation === true
          && inspected.workspace === AIONUI_UNIFIED_PROJECT_SESSION_WORKSPACE;
      }
      if (agent === 'claude') {
        const checked = await readClaude({ conversation_id: conversationId });
        // The native progress reader returns ok only after ownership, Agent,
        // Assistant, non-Team, and fixed-workspace checks all succeed.
        return checked?.ok === true && checked.conversation_id === conversationId;
      }
      const checked = await readAionrs({ conversation_id: conversationId });
      return checked?.ok === true
        && checked.conversation_id === conversationId
        && checked.assistant_binding_verified === true;
    } catch {
      return false;
    }
  }

  async function bind(input, { cfg, store } = {}) {
    if (!validInput(input, [
      'project_key', 'agent', 'conversation_id', 'workspace', 'approval_confirmed',
    ])) return failure('invalid_input');
    const projectKey = normalizeKey(input.project_key);
    if (!projectKey || !AGENTS.has(input.agent)
      || input.workspace !== AIONUI_UNIFIED_PROJECT_SESSION_WORKSPACE
      || input.approval_confirmed !== true
      || !validAgentConversation(input.agent, input.conversation_id)) {
      return failure(input.approval_confirmed === true ? 'invalid_input' : 'approval_required');
    }
    if (!await checkWorkspace(cfg, input.workspace)) return failure('workspace_not_allowed');
    if (!await verifyIdentity(input.agent, input.conversation_id)) {
      return failure('scope_unverified');
    }
    if (typeof store?.bindExplicitProjectSession !== 'function') {
      return failure('storage_unavailable');
    }

    let result;
    try {
      result = await store.bindExplicitProjectSession({
        projectKey,
        agent: input.agent,
        workspace: input.workspace,
        conversationId: input.conversation_id,
        // 这个接口的语义就是「项目默认用哪个会话」，resolve() 也只读默认位。
        // 登记成功但默认位仍是别的会话，会让 bind 与 resolve 给出不同答案。
        requireSlot: true,
      });
    } catch {
      return failure('storage_unavailable');
    }
    if (result?.ok !== true || typeof result.created !== 'boolean'
      || !result.session || result.session.state !== 'ready'
      || result.session.project_key !== projectKey
      || result.session.agent !== input.agent
      || result.session.workspace !== input.workspace
      || result.session.conversation_id !== input.conversation_id) {
      if (result?.reason === 'project_already_bound') return failure('project_conflict');
      if (result?.reason === 'conversation_bound_to_other_project') return failure('conversation_conflict');
      return failure('binding_conflict');
    }
    return {
      ok: true,
      bound: true,
      created: result.created === true,
      project_key: projectKey,
      agent: input.agent,
      conversation_id: input.conversation_id,
      workspace: input.workspace,
    };
  }

  async function resolve(input, { cfg, store } = {}) {
    if (!validInput(input, ['project_key', 'agent', 'workspace'])) return failure('invalid_input');
    const projectKey = normalizeKey(input.project_key);
    if (!projectKey || !AGENTS.has(input.agent)
      || input.workspace !== AIONUI_UNIFIED_PROJECT_SESSION_WORKSPACE) {
      return failure('invalid_input');
    }
    if (!await checkWorkspace(cfg, input.workspace)) return failure('scope_unverified');
    if (typeof store?.getProjectSession !== 'function') return failure('not_bound');

    let session;
    try {
      session = await store.getProjectSession(projectKey, input.workspace, input.agent);
    } catch {
      return failure('not_bound');
    }
    if (!session || session.state !== 'ready'
      || session.project_key !== projectKey
      || session.workspace !== input.workspace
      || session.agent !== input.agent
      || !validAgentConversation(input.agent, session.conversation_id)) {
      return failure('not_bound');
    }
    if (!await verifyIdentity(input.agent, session.conversation_id)) {
      return failure('scope_unverified');
    }
    return {
      ok: true,
      agent: input.agent,
      project_key: projectKey,
      conversation_id: session.conversation_id,
      workspace: input.workspace,
      reusable: true,
    };
  }

  return Object.freeze({ bind, resolve });
}
