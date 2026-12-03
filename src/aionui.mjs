import { spawn } from 'node:child_process';
import fs from 'node:fs';

export class AionUiError extends Error {
  constructor(code, message) {
    super(message || code || 'AionCore 请求失败');
    this.name = 'AionUiError';
    this.code = code || 'aioncore_error';
  }
}

export const AIONUI_RUNTIME_VARIABLES = Object.freeze([
  'AIONUI_BASE_URL',
  'AIONUI_USER_ID',
  'AIONUI_CONVERSATION_ID',
  'AIONUI_RUNTIME_TOKEN',
]);

function helperPath(cfg) {
  if (process.env.AIONUI_HELPER_BIN) return process.env.AIONUI_HELPER_BIN;
  if (cfg.aionui?.helperCommand) return cfg.aionui.helperCommand;
  if (process.platform === 'darwin') {
    const arch = process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64';
    return `/Applications/AionUi.app/Contents/Resources/bundled-aioncore/${arch}/aioncore`;
  }
  return 'aioncore';
}

export function aionuiRuntimeReady(cfg, env = process.env) {
  const missing = AIONUI_RUNTIME_VARIABLES.filter((key) => (
    typeof env[key] !== 'string' || env[key].trim().length === 0
  ));
  const helper = helperPath(cfg);
  const helperExists = helper.includes('/') ? fs.existsSync(helper) : true;
  return {
    ready: missing.length === 0 && helperExists,
    missing,
    helper_exists: helperExists,
  };
}

/** Invoke the installed AionCore agent-facing CLI; JSON business input goes only through stdin. */
export function runAionCore(cfg, command, input = {}, { timeoutMs = 30_000 } = {}) {
  const helper = helperPath(cfg);
  return new Promise((resolve, reject) => {
    const child = spawn(helper, command, {
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > 8_000_000) {
        child.kill('SIGKILL');
        finish(new AionUiError('output_too_large', 'AionCore 返回内容超过限制'));
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 16_000) stderr = stderr.slice(-16_000);
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new AionUiError('aioncore_timeout', `AionCore 命令超时（${command.join(' ')}）`));
    }, timeoutMs);
    child.on('error', (err) => {
      finish(new AionUiError('aioncore_unavailable', `无法启动 AionCore CLI: ${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      let envelope;
      try {
        envelope = JSON.parse(stdout);
      } catch {
        finish(new AionUiError(
          'aioncore_invalid_response',
          `AionCore 返回了无效响应${stderr.trim() ? `: ${stderr.trim().slice(-1000)}` : ''}`
        ));
        return;
      }
      if (code !== 0 || envelope?.success !== true) {
        const error = envelope?.error || {};
        finish(new AionUiError(
          error.code || 'aioncore_error',
          error.message || stderr.trim() || `AionCore 退出码 ${code}`
        ));
        return;
      }
      finish(null, envelope.data);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

export function getAionUiConversation(cfg, conversationId) {
  return runAionCore(cfg, ['diagnose', 'conversations', 'get'], {
    conversation_id: conversationId,
  });
}

export function getAionUiMessages(cfg, conversationId, limit = 100) {
  return runAionCore(cfg, ['diagnose', 'conversations', 'messages'], {
    conversation_id: conversationId,
    limit,
  });
}

function listData(value, key) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.[key])) return value[key];
  if (Array.isArray(value?.items)) return value.items;
  return [];
}

/** Join AionUi's live agent registry with enabled assistants that can start conversations. */
export async function listAionUiAgents(cfg) {
  const readiness = aionuiRuntimeReady(cfg);
  if (!readiness.ready) {
    throw new AionUiError(
      'runtime_context_unavailable',
      '缺少 AionUi 注入的 AionCore 运行时上下文或 bundled aioncore。'
    );
  }

  const [catalogData, assistantData] = await Promise.all([
    runAionCore(cfg, ['config', 'agents', 'list']),
    runAionCore(cfg, ['config', 'assistants', 'list']),
  ]);
  const catalog = listData(catalogData, 'agents');
  const assistants = listData(assistantData, 'assistants');

  return catalog.map((entry) => {
    const candidates = assistants.filter((item) => item.agent_id === entry.id);
    const assistant = candidates.find((item) => item.id === `bare:${entry.id}` && item.enabled) ||
      candidates.find((item) => item.enabled) || candidates[0] || null;
    const status = String(entry.status || (entry.installed ? 'unknown' : 'missing')).toLowerCase();
    const installed = entry.installed === true;
    const enabled = entry.enabled !== false;
    const assistantEnabled = assistant?.enabled === true;
    const assistantOnline = !assistant?.agent_status ||
      ['online', 'available', 'ready'].includes(String(assistant.agent_status).toLowerCase());
    const available = installed && enabled && assistantEnabled && assistantOnline &&
      ['online', 'available', 'ready'].includes(status);
    let reason = null;
    if (!enabled) reason = 'Agent 已在 AionUi 中禁用';
    else if (!installed || !['online', 'available', 'ready'].includes(status)) {
      reason = entry.last_check_error_message || `Agent 状态为 ${status}`;
    } else if (!assistantEnabled) reason = '没有已启用的 AionUi 助手';
    else if (!assistantOnline) reason = `助手状态为 ${assistant.agent_status}`;

    return {
      agent: entry.backend || entry.agent_type || entry.id,
      agent_id: entry.id,
      type: entry.agent_type || null,
      backend: entry.backend || null,
      name: entry.name || entry.backend || entry.id,
      source: entry.agent_source || entry.source || null,
      status,
      installed,
      enabled,
      actual_availability: available,
      availability_reason: reason,
      assistant_id: assistant?.id || null,
      assistant_name: assistant?.name || null,
      assistant_enabled: assistantEnabled,
    };
  });
}

export async function resolveAionUiAgent(cfg, selector) {
  const wanted = String(selector || '');
  if (!wanted) throw new AionUiError('agent_required', 'agent 不能为空。');
  const agents = await listAionUiAgents(cfg);
  const agent = agents.find((item) => item.agent === wanted);
  if (!agent) {
    throw new AionUiError('agent_not_found', `AionUi Agent 未注册: ${selector}。请先调用 list_agents 查看当前清单。`);
  }
  if (!agent.actual_availability) {
    throw new AionUiError(
      'agent_unavailable',
      `AionUi Agent ${agent.name} 当前不可用：${agent.availability_reason || agent.status}。`
    );
  }
  if (!agent.assistant_id) {
    throw new AionUiError('assistant_unavailable', `AionUi Agent ${agent.name} 没有可用的会话助手。`);
  }
  return agent;
}

/** Map an actual conversation to its registered AionUi agent without guessing aliases. */
export async function getAionUiConversationAgent(cfg, conversation) {
  const agents = await listAionUiAgents(cfg);
  const assistantId = conversation?.assistant?.id || conversation?.assistant_id || null;
  const assistantAgentId = conversation?.assistant?.agent_id || conversation?.agent_id || null;
  const registeredId = assistantAgentId || (assistantId
    ? assistantId.replace(/^bare:/, '')
    : null);
  if (registeredId) {
    const byId = agents.find((item) => item.agent_id === registeredId);
    if (byId) return byId;
  }

  const backend = conversation?.assistant?.backend || conversation?.extra?.backend || null;
  if (backend) {
    const byBackend = agents.find((item) => item.backend === backend || item.agent === backend);
    if (byBackend) return byBackend;
  }
  return null;
}

export function sendAionUiMessage(cfg, conversationId, message) {
  return runAionCore(cfg, ['session', 'send-message'], {
    to: conversationId,
    message,
  });
}

export function createAionUiConversation(cfg, { name, workspace, assistantId }) {
  return runAionCore(cfg, ['conversation', 'create'], {
    name,
    workspace,
    ...(assistantId ? { assistant_id: assistantId } : {}),
  });
}

export function extractAionUiText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (typeof content?.content === 'string') return content.content;
  if (Array.isArray(content)) {
    return content.map((part) => part?.text || part?.content || '').filter(Boolean).join('\n');
  }
  return '';
}
