const MAX_TEAM_NAME_LENGTH = 80;
const MAX_AGENT_COUNT = 8;
const MAX_ASSISTANT_ID_LENGTH = 200;

const ERRORS = Object.freeze({
  TEAM_CREATE_INVALID_INPUT: 'Team 创建预览输入格式不合法。',
  TEAM_CREATE_INVALID_NAME: 'Team 名称必须是 1 到 80 个字符，且不能包含控制字符。',
  TEAM_CREATE_INVALID_LINEUP: '成员编队必须包含 2 到 8 个成员，且每个成员字段合法。',
  TEAM_CREATE_DUPLICATE_ASSISTANT_ID: '成员编队包含重复 assistant_id；请为每个槽位选择不同助手。',
  TEAM_CREATE_LEADER_REQUIRED: '成员编队必须恰有一个 Leader。',
});

export class AionUiNativeTeamCreatePreviewError extends Error {
  constructor(code) {
    super(ERRORS[code] || ERRORS.TEAM_CREATE_INVALID_INPUT);
    this.name = 'AionUiNativeTeamCreatePreviewError';
    this.code = Object.hasOwn(ERRORS, code) ? code : 'TEAM_CREATE_INVALID_INPUT';
  }
}

function fail(code) {
  throw new AionUiNativeTeamCreatePreviewError(code);
}

function safeText(value, maxLength) {
  return typeof value === 'string'
    && value.trim().length > 0
    && [...value].length <= maxLength
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validAssistantId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ASSISTANT_ID_LENGTH
    && /^[A-Za-z0-9._:-]+$/u.test(value);
}

function hasOnlyKeys(value, allowed) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every((key) => allowed.has(key));
}

/**
 * Validate a prospective native Team lineup and return a redacted, partial preview.
 * This function is intentionally offline: it never reads identity, assistant settings,
 * workspaces, pairing credentials, or sends a request.
 */
export function previewAionUiNativeTeamCreate(input = {}) {
  if (!hasOnlyKeys(input, new Set(['name', 'agents']))) fail('TEAM_CREATE_INVALID_INPUT');

  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!safeText(name, MAX_TEAM_NAME_LENGTH)) fail('TEAM_CREATE_INVALID_NAME');
  if (!Array.isArray(input.agents) || input.agents.length < 2 || input.agents.length > MAX_AGENT_COUNT) {
    fail('TEAM_CREATE_INVALID_LINEUP');
  }

  const agents = input.agents.map((agent) => {
    if (!hasOnlyKeys(agent, new Set(['assistant_id', 'assistant_name', 'role']))
      || !validAssistantId(agent.assistant_id)
      || !safeText(agent.assistant_name, 80)
      || !['leader', 'teammate'].includes(agent.role)) {
      fail('TEAM_CREATE_INVALID_LINEUP');
    }
    return {
      assistant_id: agent.assistant_id,
      assistant_name: agent.assistant_name.trim(),
      role: agent.role === 'leader' ? 'lead' : 'teammate',
    };
  });

  if (new Set(agents.map(({ assistant_id }) => assistant_id)).size !== agents.length) {
    fail('TEAM_CREATE_DUPLICATE_ASSISTANT_ID');
  }
  if (agents.filter(({ role }) => role === 'lead').length !== 1) {
    fail('TEAM_CREATE_LEADER_REQUIRED');
  }

  return {
    ok: true,
    native: true,
    operation: 'team_create_preview',
    request_sent: false,
    execution_enabled: false,
    model_call_performed: false,
    endpoint: { method: 'POST', path: '/api/teams', confirmed_in_installed_ui: true },
    identity: {
      verified: false,
      user_id_accepted: false,
      installed_ui_path: 'AionUi UI 使用登录 cookie 与 CSRF header；映射后的 POST body 不含 user_id',
    },
    preview: { name, agents },
    validation: {
      lineup_source_verified: false,
      assistant_ids_verified: false,
      model_resolved: false,
      leader_role_mapping: { input: 'leader', request: 'lead' },
      bridge_member_limit: MAX_AGENT_COUNT,
      duplicate_ids_rejected_by_bridge_preview: true,
      installed_ui_allows_repeated_assistant_slots: true,
    },
    side_effects: {
      preview_model_calls: 0,
      create_starts_agent: 'unverified',
      create_model_cost: 'unverified',
    },
    creation_gate: {
      enabled: false,
      explicit_approval_received: false,
      reasons: [
        'desktopPairing 配对会话存储不保留 AionUi UI POST 使用的 CSRF cookie',
        'AionUi UI 在 POST 前根据助手配置解析成员 model；Bridge 当前无法验证同一助手目录与模型选择',
        '尚未确认本机 Team POST 会否立即启动 Agent 或产生模型费用',
      ],
      next_step: '在 AionUi New Team UI 中核对助手与模型并完成创建；Bridge 可随后只读核验 Team。',
    },
    scope: 'offline_input_validation_only',
    aioncore_runtime_equivalent: false,
  };
}
