import fs from 'node:fs';
import path from 'node:path';

const WRITES_ENABLED = false;
const MAX_ID_LENGTH = 256;
const SAFE_ID = /^[A-Za-z0-9._:-]+$/u;
const SUPPORTED_AGENT_TYPES = new Set(['acp', 'aionrs']);

function result(code, extra = {}) {
  return {
    ok: false,
    status: 'blocked',
    code,
    direct_session_unverified: true,
    creation_supported: false,
    ...extra,
  };
}

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH
    && SAFE_ID.test(value);
}

function supportedAgent(agent) {
  return (agent?.agent_type === 'acp' && agent?.backend === 'claude')
    || (agent?.agent_type === 'aionrs' && agent?.backend === null);
}

function availableAgent(agent) {
  return supportedAgent(agent) && agent.installed === true && agent.enabled === true
    && agent.status === 'online' && agent.actual_availability === true;
}

function safeAgent(agent) {
  return {
    id: agent.id,
    name: agent.name,
    agent_type: agent.agent_type,
    backend: agent.backend,
    status: agent.status,
    installed: agent.installed,
    enabled: agent.enabled,
  };
}

function safeAssistant(assistant) {
  return {
    id: assistant.id,
    name: assistant.name,
    agent_id: assistant.agent_id,
    enabled: assistant.enabled,
  };
}

function resolveCatalogBinding(input, catalog) {
  if (catalog?.ok !== true || catalog.registry_complete !== true
    || catalog.scope !== 'authenticated_current_user'
    || !Array.isArray(catalog.agents) || !Array.isArray(catalog.assistants)) {
    return { error: result(catalog?.error_code || (catalog?.ok === true
      ? 'AUTHENTICATED_CATALOG_SCOPE_UNVERIFIED'
      : 'AGENT_CATALOG_UNAVAILABLE')) };
  }
  const { agent_id: requestedAgentId, assistant_id: requestedAssistantId } = input;
  if (requestedAgentId === undefined && requestedAssistantId === undefined) {
    return { error: result('AGENT_OR_ASSISTANT_ID_REQUIRED') };
  }
  if ((requestedAgentId !== undefined && !validId(requestedAgentId))
    || (requestedAssistantId !== undefined && !validId(requestedAssistantId))) {
    return { error: result('INVALID_AGENT_OR_ASSISTANT_ID') };
  }

  let agent = requestedAgentId
    ? catalog.agents.find((item) => item.id === requestedAgentId)
    : null;
  let assistant = requestedAssistantId
    ? catalog.assistants.find((item) => item.id === requestedAssistantId)
    : null;

  if (requestedAgentId && !agent) return { error: result('AGENT_ID_NOT_FOUND') };
  if (requestedAssistantId && !assistant) return { error: result('ASSISTANT_ID_NOT_FOUND') };
  if (assistant && assistant.unmatched === true) return { error: result('ASSISTANT_BINDING_UNMATCHED') };

  if (assistant) {
    if (agent && assistant.agent_id !== agent.id) {
      return { error: result('AGENT_ASSISTANT_BINDING_MISMATCH') };
    }
    if (!agent) agent = catalog.agents.find((item) => item.id === assistant.agent_id) || null;
    if (!agent) return { error: result('ASSISTANT_AGENT_NOT_FOUND') };
    if (assistant.enabled !== true) return { error: result('ASSISTANT_NOT_ENABLED') };
  } else {
    const candidates = catalog.assistants.filter((item) => item.agent_id === agent.id
      && item.enabled === true && item.unmatched !== true);
    if (candidates.length > 1) {
      return {
        error: result('ASSISTANT_SELECTION_REQUIRED', {
          agent: safeAgent(agent),
          assistant_choices: candidates.map(safeAssistant),
        }),
      };
    }
    if (candidates.length === 0) return { error: result('NO_ENABLED_BOUND_ASSISTANT') };
    [assistant] = candidates;
  }

  if (!availableAgent(agent)) {
    return {
      error: result('AGENT_NOT_AVAILABLE', {
        agent: safeAgent(agent),
        assistant: safeAssistant(assistant),
      }),
    };
  }

  return { agent, assistant };
}

/** Resolve only exact IDs from the authenticated user's live management catalog. */
export async function preflightAionUiNativeAgentSession(input = {}, {
  getCatalog,
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return result('INVALID_INPUT');
  }
  const catalogReader = getCatalog;
  if (typeof catalogReader !== 'function') return result('AGENT_CATALOG_UNAVAILABLE');

  let catalog;
  try {
    catalog = await catalogReader();
  } catch (error) {
    const safeCodes = new Set([
      'AGENT_CATALOG_AUTH_REQUIRED', 'AGENT_CATALOG_PERMISSION_DENIED',
      'AGENT_CATALOG_IDENTITY_UNAVAILABLE', 'AGENT_CATALOG_INVALID_RESPONSE',
      'AGENT_CATALOG_ENDPOINT_UNAVAILABLE', 'AGENT_CATALOG_SESSION_UNAVAILABLE',
    ]);
    return result(safeCodes.has(error?.code) ? error.code : 'AGENT_CATALOG_UNAVAILABLE');
  }

  const resolved = resolveCatalogBinding(input, catalog);
  if (resolved.error) return resolved.error;
  const { agent, assistant } = resolved;
  return {
    ok: true,
    status: 'management_available',
    source: 'authenticated_current_user_agent_management',
    agent: safeAgent(agent),
    assistant: safeAssistant(assistant),
    assistant_ids: catalog.assistants
      .filter((item) => item.agent_id === agent.id && item.enabled === true && item.unmatched !== true)
      .map((item) => item.id),
    creation_supported: false,
    direct_session_unverified: true,
    request_sent: false,
    blocked_reasons: ['agent_session_create_contract_unverified', 'direct_session_unverified'],
  };
}

function realpathAllowedWorkspace(workspace, cfg) {
  if (typeof workspace !== 'string' || workspace.length === 0 || !path.isAbsolute(workspace)
    || /[\u0000-\u001f\u007f]/u.test(workspace)) return null;
  let candidate;
  try {
    const stat = fs.lstatSync(workspace);
    const real = fs.realpathSync(workspace);
    if (stat.isSymbolicLink() || !fs.statSync(real).isDirectory()) return null;
    candidate = path.resolve(real);
  } catch {
    return null;
  }
  for (const root of cfg?.allowedWorkspaceRoots || []) {
    let realRoot;
    try {
      realRoot = path.resolve(fs.realpathSync(root));
      const relative = path.relative(realRoot, candidate);
      if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
        return { workspace: candidate, root: realRoot };
      }
    } catch {
      // An unavailable configured root cannot authorize a workspace.
    }
  }
  return null;
}

/** Build the verified part of a create preview; no request is constructed or sent. */
export async function previewAionUiNativeAgentSessionCreate(input = {}, {
  getCatalog,
  cfg,
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return result('INVALID_INPUT', { request_sent: false });
  const resolvedWorkspace = realpathAllowedWorkspace(input.workspace || cfg?.defaultWorkspace, cfg);
  if (!resolvedWorkspace) return result('WORKSPACE_NOT_ALLOWED', { request_sent: false });

  const preflight = await preflightAionUiNativeAgentSession(input, { getCatalog });
  if (preflight.ok !== true) return { ...preflight, request_sent: false };
  return {
    ...preflight,
    operation: 'create_preview',
    request_sent: false,
    workspace: resolvedWorkspace.workspace,
    known_request_fields: {
      assistant: { id: preflight.assistant.id },
    },
    workspace_request_field: 'unverified_for_claude_and_aionrs',
    payload_preview: null,
    blocked_reasons: [
      'workspace_extra_contract_verified_for_codex_only',
      'agent_session_create_contract_unverified',
      'direct_session_unverified',
    ],
  };
}

/** Internal write gate: deliberately immutable and closed for this release. */
export async function createAionUiNativeAgentSession(input = {}, options = {}) {
  const preview = await previewAionUiNativeAgentSessionCreate(input, options);
  if (!WRITES_ENABLED) {
    return {
      ...preview,
      ok: false,
      status: 'blocked',
      code: preview.ok ? 'CREATE_DISABLED_UNVERIFIED_CONTRACT' : preview.code,
      created: false,
      request_sent: false,
    };
  }
  return result('CREATE_DISABLED');
}

/** Never sends content. All approvals are rechecked before the fixed disabled gate. */
export function sendAionUiNativeAgentSessionMessage(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return result('INVALID_INPUT', { sent: false });
  if (input.approval_confirmed !== true) return result('APPROVAL_REQUIRED', { sent: false });
  if (typeof input.content !== 'string' || input.content.trim().length === 0
    || input.content.length > 200000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(input.content)
    || input.approved_content !== input.content) {
    return result('EXPLICIT_CONTENT_AND_APPROVAL_REQUIRED', { sent: false });
  }
  if (input.model_cost_acknowledged !== true) return result('MODEL_COST_ACKNOWLEDGEMENT_REQUIRED', { sent: false });
  if (input.current_user_authorized !== true || input.conversation_owned_by_current_user !== true) {
    return result('CONVERSATION_OWNERSHIP_UNVERIFIED', { sent: false });
  }
  if (input.conversation_type === 'team' || input.team_conversation === true) {
    return result('TEAM_CONVERSATION_FORBIDDEN', { sent: false });
  }
  if (!validId(input.conversation_id)) return result('INVALID_CONVERSATION_ID', { sent: false });
  return result(WRITES_ENABLED ? 'SEND_DISABLED' : 'SEND_DISABLED_UNVERIFIED_CONTRACT', {
    sent: false,
    request_sent: false,
  });
}

/** Metadata GET stays fail-closed until a production ownership verifier is supplied. */
export async function getAionUiNativeAgentSession(input = {}, {
  currentUserAuthorized = false,
  ownershipVerified = false,
  teamConversation = false,
  getConversation,
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return result('INVALID_INPUT');
  if (!validId(input.conversation_id)) return result('INVALID_CONVERSATION_ID');
  if (!currentUserAuthorized) return result('AUTH_REQUIRED');
  if (teamConversation) return result('TEAM_CONVERSATION_FORBIDDEN');
  if (!ownershipVerified) return result('CONVERSATION_OWNERSHIP_UNVERIFIED');
  if (typeof getConversation !== 'function') return result('CONVERSATION_GET_CONTRACT_UNAVAILABLE');

  let conversation;
  try {
    conversation = await getConversation(input.conversation_id);
  } catch (error) {
    if (error?.status === 401 || error?.code === 'AUTH_REQUIRED') return result('AUTH_REQUIRED');
    if (error?.status === 403 || error?.code === 'PERMISSION_DENIED') return result('PERMISSION_DENIED');
    if (error?.code === 'TIMEOUT') return result('GET_OUTCOME_UNKNOWN');
    return result('CONVERSATION_GET_UNAVAILABLE');
  }
  if (!conversation || typeof conversation !== 'object' || Array.isArray(conversation)
    || conversation.id !== input.conversation_id || conversation.type === 'team'
    || conversation.team_id !== undefined || conversation.extra?.team_id !== undefined) {
    return result('CONVERSATION_RESPONSE_UNVERIFIED');
  }
  const assistantId = validId(conversation.assistant?.id) ? conversation.assistant.id
    : validId(conversation.assistant_id) ? conversation.assistant_id : null;
  const backend = conversation.extra?.backend;
  const type = ['acp', 'aionrs', 'codex'].includes(conversation.type) ? conversation.type : null;
  return {
    ok: true,
    status: 'metadata_read',
    conversation_id: input.conversation_id,
    type,
    ...(assistantId ? { assistant_id: assistantId } : {}),
    backend: ['claude', 'codex'].includes(backend) ? backend : null,
    direct_session_unverified: true,
    message_content_read: false,
  };
}

export const AIONUI_AGENT_SESSION_WRITES_ENABLED = WRITES_ENABLED;
