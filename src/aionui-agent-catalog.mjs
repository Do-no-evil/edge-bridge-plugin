import { PairError, getPairedAionUiAgentCatalog } from '../scripts/aionui-pair.mjs';

const NEGATIVE_AGENT_STATES = new Set(['offline', 'unavailable', 'missing', 'error', 'failed', 'disabled']);
const OPTIONAL_AGENT_FIELDS = ['backend', 'agent_source', 'team_capable'];

const SAFE_ERRORS = new Set([
  'AGENT_CATALOG_SESSION_UNAVAILABLE',
  'AGENT_CATALOG_AUTH_REQUIRED',
  'AGENT_CATALOG_PERMISSION_DENIED',
  'AGENT_CATALOG_IDENTITY_UNAVAILABLE',
  'AGENT_CATALOG_INVALID_RESPONSE',
  'AGENT_CATALOG_UNAVAILABLE',
  'AGENT_CATALOG_HTTP_ERROR',
  'AGENT_CATALOG_ENDPOINT_UNAVAILABLE',
  'REDIRECT_REJECTED',
]);

function validText(value, max = 256) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= max
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validNullableText(value, max = 256) {
  return value === null || validText(value, max);
}

function validId(value) {
  return validText(value, 256);
}

function fail(code = 'AGENT_CATALOG_INVALID_RESPONSE') {
  const error = new Error('AionUi Agent catalog could not be validated');
  error.code = code;
  return error;
}

function validateAgentRows(rows) {
  if (!Array.isArray(rows) || rows.length > 500) throw fail();
  const seen = new Set();
  const missingFields = Object.fromEntries(OPTIONAL_AGENT_FIELDS.map((field) => [field, 0]));
  const agents = rows.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)
      || !validId(row.id)
      || !validText(row.name)
      || (Object.hasOwn(row, 'backend') && !validNullableText(row.backend))
      || !validText(row.agent_type, 128)
      || (Object.hasOwn(row, 'agent_source') && !validText(row.agent_source, 128))
      || typeof row.installed !== 'boolean'
      || typeof row.enabled !== 'boolean'
      || !validText(row.status, 128)
      || (Object.hasOwn(row, 'team_capable') && typeof row.team_capable !== 'boolean')
      || seen.has(row.id)) {
      throw fail();
    }
    seen.add(row.id);
    for (const field of OPTIONAL_AGENT_FIELDS) {
      if (!Object.hasOwn(row, field)) missingFields[field] += 1;
    }
    return {
      id: row.id,
      name: row.name,
      backend: row.backend ?? null,
      agent_type: row.agent_type,
      agent_source: row.agent_source ?? null,
      installed: row.installed,
      enabled: row.enabled,
      status: row.status,
      team_capable: row.team_capable ?? null,
    };
  });
  return { agents, missingFields };
}

function validateAssistantRows(rows, agentIds) {
  if (!Array.isArray(rows) || rows.length > 1000) throw fail();
  const seen = new Set();
  return rows.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)
      || !validId(row.id)
      || !validText(row.name)
      || !validId(row.agent_id)
      || typeof row.enabled !== 'boolean'
      || seen.has(row.id)) {
      throw fail();
    }
    seen.add(row.id);
    const unmatched = !agentIds.has(row.agent_id);
    return {
      id: row.id,
      name: row.name,
      agent_id: row.agent_id,
      enabled: row.enabled,
      unmatched,
    };
  });
}

function availabilityFor(agent, assistants) {
  const state = agent.status.toLowerCase();
  if (NEGATIVE_AGENT_STATES.has(state)) return { actual_availability: false, availability_reason: state };
  if (state !== 'online') return { actual_availability: null, availability_reason: 'status_unknown' };
  if (!agent.installed || !agent.enabled) {
    return { actual_availability: false, availability_reason: 'agent_not_enabled_or_installed' };
  }
  const enabledAssistant = assistants.find((assistant) => !assistant.unmatched
    && assistant.agent_id === agent.id && assistant.enabled);
  if (!enabledAssistant) return { actual_availability: false, availability_reason: 'no_enabled_bound_assistant' };
  return { actual_availability: true, availability_reason: null };
}

function safeErrorCode(error) {
  if (SAFE_ERRORS.has(error?.code)) return error.code;
  if (error instanceof PairError && SAFE_ERRORS.has(error.code)) return error.code;
  return 'AGENT_CATALOG_UNAVAILABLE';
}

/** Read and strictly whitelist the paired user's official management catalogs. */
export async function getAionUiNativeAgentCatalog(options = {}) {
  let raw;
  try {
    const read = options.getCatalog || getPairedAionUiAgentCatalog;
    raw = await read(options);
  } catch (error) {
    return {
      ok: false,
      registry_complete: false,
      source: 'desktopPairing_agent_management',
      scope: 'authenticated_current_user',
      error_code: safeErrorCode(error),
      agents: [],
      assistants: [],
    };
  }

  try {
    const { agents, missingFields } = validateAgentRows(raw?.agents);
    const assistants = validateAssistantRows(raw?.assistants, new Set(agents.map((agent) => agent.id)));
    const warnings = [];
    const missingFieldCount = Object.values(missingFields).reduce((sum, count) => sum + count, 0);
    if (missingFieldCount > 0) {
      warnings.push({ code: 'AGENT_OPTIONAL_FIELDS_MISSING', fields: missingFields });
    }
    const unmatchedAssistantCount = assistants.filter((assistant) => assistant.unmatched).length;
    if (unmatchedAssistantCount > 0) {
      warnings.push({ code: 'UNMATCHED_ASSISTANTS', count: unmatchedAssistantCount });
    }
    return {
      ok: true,
      registry_complete: true,
      source: 'desktopPairing_agent_management',
      scope: 'authenticated_current_user',
      direct_session_support: 'unverified',
      agents: agents.map((agent) => ({
        ...agent,
        ...availabilityFor(agent, assistants),
      })),
      assistants,
      warnings,
      note: '目录来自管理 API；只有 online、已安装启用且绑定启用 Assistant 的 Agent 标记为可用；此状态不代表模型健康或 direct-session 已联调。',
    };
  } catch (error) {
    return {
      ok: false,
      registry_complete: false,
      source: 'desktopPairing_agent_management',
      scope: 'authenticated_current_user',
      error_code: safeErrorCode(error),
      agents: [],
      assistants: [],
    };
  }
}

export function toListAgentsFromCatalog(catalog) {
  const assistantsByAgent = new Map();
  for (const assistant of catalog.assistants || []) {
    const items = assistantsByAgent.get(assistant.agent_id) || [];
    items.push(assistant);
    assistantsByAgent.set(assistant.agent_id, items);
  }
  return (catalog.agents || []).map((entry) => {
    const assistants = assistantsByAgent.get(entry.id) || [];
    const assistant = assistants.find((item) => item.enabled) || assistants[0] || null;
    return {
      agent: entry.id,
      agent_id: entry.id,
      type: entry.agent_type,
      backend: entry.backend,
      name: entry.name,
      source: entry.agent_source,
      status: entry.status,
      installed: entry.installed,
      enabled: entry.enabled,
      team_capable: entry.team_capable,
      actual_availability: entry.actual_availability,
      availability_reason: entry.availability_reason,
      assistant_id: assistant?.id || null,
      assistant_name: assistant?.name || null,
      assistant_enabled: assistant?.enabled === true,
      direct_session_support: false,
    };
  });
}
