import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_TIMEOUT_MS = 20_000;
const DEFAULT_OUTPUT_CHARS = 24_000;
const MAX_STDERR_CHARS = 4_000;
const ALLOWED_DOMAIN_ROOTS = ['feishu.cn', 'larksuite.com', 'larkoffice.com'];

/** Resolve the CLI once so every Bridge operation uses the same signed executable. */
export function resolveLarkCliPath({
  env = process.env,
  platform = process.platform,
  accessSync = fs.accessSync,
  realpathSync = fs.realpathSync,
} = {}) {
  const explicitPath = env.LARK_CLI_PATH;
  if (explicitPath) {
    const candidate = path.isAbsolute(explicitPath) ? explicitPath : path.resolve(explicitPath);
    try {
      accessSync(candidate, fs.constants.X_OK);
      return realpathSync(candidate);
    } catch {
      // Keep the configured identity fixed on failure; do not silently fall back to PATH.
      return candidate;
    }
  }

  const executableName = platform === 'win32' ? 'lark-cli.exe' : 'lark-cli';
  const pathEntries = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    const candidate = path.join(entry, executableName);
    try {
      accessSync(candidate, fs.constants.X_OK);
      return realpathSync(candidate);
    } catch {
      // Continue through PATH once, during module initialization.
    }
  }
  return 'lark-cli';
}

export const DEFAULT_LARK_CLI_PATH = resolveLarkCliPath();

const FAILURE_DETAILS = Object.freeze({
  keychain_unavailable: {
    diagnostic: '当前运行上下文无法读取 lark-cli 的系统 Keychain 认证信息；这不等同于登录失效。',
    next_step: '让已登录的交互式 Bridge 服务执行该操作；若交互式终端也失败，再检查官方 lark-cli 登录状态。不要导出凭据或主密钥到普通文件。',
  },
  auth_required: {
    diagnostic: 'lark-cli 用户凭据无效、已过期或尚未登录。',
    next_step: '在终端使用 lark-cli auth login 完成官方登录授权，然后重试。',
  },
  permission_denied: {
    diagnostic: '当前 lark-cli 身份没有读取此文档的权限。',
    next_step: '请确认当前登录账号已获得该文档的查看权限。',
  },
  timeout: {
    diagnostic: 'lark-cli 文档读取超过短超时限制。',
    next_step: '稍后重试；Bridge 不会改用 Computer Use。',
  },
  cli_unavailable: {
    diagnostic: '无法执行本机 lark-cli。',
    next_step: '确认 lark-cli 已安装并可从 Bridge 进程的 PATH 找到。',
  },
  cli_error: {
    diagnostic: 'lark-cli 读取失败。',
    next_step: '检查 lark-cli 官方诊断信息和文档访问权限后重试。',
  },
});

function isAllowedHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return ALLOWED_DOMAIN_ROOTS.some((root) => host === root || host.endsWith(`.${root}`));
}

/** Accept an opaque Docx token or a URL on an official Feishu/Lark domain. */
export function parseFeishuDocInput(input) {
  if (typeof input !== 'string' || input.trim().length === 0 || input.length > 4096) {
    return { ok: false, error: 'invalid_input' };
  }
  const value = input.trim();
  if (/^[A-Za-z0-9_-]{6,200}$/u.test(value)) return { ok: true, token: value };

  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: 'invalid_url' };
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) {
    return { ok: false, error: 'invalid_url' };
  }
  if (!isAllowedHost(url.hostname)) return { ok: false, error: 'disallowed_domain' };

  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length !== 2 || parts[0] !== 'docx' || !/^[A-Za-z0-9_-]{6,200}$/u.test(parts[1])) {
    return { ok: false, error: 'invalid_url' };
  }
  return { ok: true, token: parts[1] };
}

function appendHead(current, value, maxChars) {
  const chunk = Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
  const remaining = Math.max(0, maxChars - current.length);
  return {
    value: current + chunk.slice(0, remaining),
    truncated: chunk.length > remaining,
  };
}

function appendTail(current, value, maxChars) {
  const chunk = Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
  return (current + chunk).slice(-maxChars);
}

/** Execute lark-cli without a shell, retaining only bounded output. */
export function executeLarkCli(args, {
  cliPath = DEFAULT_LARK_CLI_PATH,
  cwd,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputChars = DEFAULT_OUTPUT_CHARS,
  input,
  spawnImpl = spawn,
} = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(cliPath, args, {
        shell: false,
        windowsHide: true,
        ...(typeof cwd === 'string' && cwd ? { cwd } : {}),
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ exitCode: null, stdout: '', stderr: '', spawnErrorCode: error?.code || 'SPAWN_ERROR' });
      return;
    }

    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let timedOut = false;
    let settled = false;
    let timer;
    let killTimer;

    const finish = (exitCode, signal, spawnErrorCode = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({ exitCode, signal, stdout, stderr, stdoutTruncated, timedOut, spawnErrorCode });
    };

    child.stdout?.on('data', (chunk) => {
      const next = appendHead(stdout, chunk, maxOutputChars);
      stdout = next.value;
      stdoutTruncated ||= next.truncated;
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendTail(stderr, chunk, MAX_STDERR_CHARS);
    });
    child.once('error', (error) => {
      finish(null, null, error?.code || 'SPAWN_ERROR');
    });
    child.once('close', (exitCode, signal) => finish(exitCode, signal));

    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(input, 'utf8');
    }

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        finish(null, 'SIGKILL');
      }, 750);
    }, timeoutMs);
  });
}

/** Redact credentials, document identifiers, URLs, and email addresses in CLI diagnostics. */
export function sanitizeCliDiagnostic(value, knownToken = '') {
  let text = String(value || '');
  if (knownToken) text = text.split(knownToken).join('[REDACTED]');
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, 'Bearer [REDACTED]')
    .replace(/\b([A-Za-z0-9_-]*(?:token|secret|password|passwd|pwd|credential|credentials|authorization|cookie|api[_-]?key|session)[A-Za-z0-9_-]*)\s*([:=])\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/giu, '$1$2[REDACTED]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, '[EMAIL]')
    .replace(/https?:\/\/[^\s"'<>]+/giu, '[URL]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/gu, '[REDACTED]')
    .slice(0, 600);
}

function classifyFailure(result) {
  if (result?.timedOut) return 'timeout';
  if (result?.spawnErrorCode) {
    return result.spawnErrorCode === 'ENOENT' ? 'cli_unavailable' : 'cli_error';
  }
  const text = `${result?.stderr || ''}\n${result?.stdout || ''}`.toLowerCase();
  if (text.includes('keychain') && /(initializ|unlock|locked|denied|unavailable|not found|not initialized|failed|error)/u.test(text)) {
    return 'keychain_unavailable';
  }
  if (/(user_access_token|access_token|access token|credential|login|logged in|authenticated)/u.test(text)
    && /(invalid|expired|missing|required|unauthorized|not logged|not authenticated|unavailable)/u.test(text)) {
    return 'auth_required';
  }
  if (/(permission denied|forbidden|insufficient permission|scope.*required|403)/u.test(text)) {
    return 'permission_denied';
  }
  return 'cli_error';
}

function safeFailure(result, category, token) {
  const detail = FAILURE_DETAILS[category] || FAILURE_DETAILS.cli_error;
  const diagnostic = sanitizeCliDiagnostic(result?.stderr, token);
  return {
    ok: false,
    source: 'lark-cli',
    error: category,
    diagnostic: diagnostic || detail.diagnostic,
    next_step: detail.next_step,
  };
}

/** Read a Feishu Docx through the official lark-cli docs +fetch command only. */
export async function readFeishuDocument({ doc, scope = 'full' } = {}, {
  runCli = executeLarkCli,
  cliPath = DEFAULT_LARK_CLI_PATH,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputChars = DEFAULT_OUTPUT_CHARS,
} = {}) {
  const parsed = parseFeishuDocInput(doc);
  if (!parsed.ok) {
    const diagnostic = parsed.error === 'disallowed_domain'
      ? '仅接受 feishu.cn、larksuite.com 或 larkoffice.com 的 Docx 链接。'
      : '请提供 Docx 文档 URL 或文档 token。';
    return { ok: false, source: 'lark-cli', error: parsed.error, diagnostic };
  }
  if (!['full', 'outline'].includes(scope)) {
    return { ok: false, source: 'lark-cli', error: 'invalid_input', diagnostic: 'scope 仅支持 full 或 outline。' };
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    return { ok: false, source: 'lark-cli', error: 'invalid_input', diagnostic: '读取超时必须在 1 到 20 秒之间。' };
  }

  const args = [
    'docs', '+fetch', '--doc', parsed.token,
    '--scope', scope,
    '--doc-format', 'markdown',
    '--detail', 'simple',
  ];
  let result;
  try {
    result = await runCli(args, { cliPath, timeoutMs, maxOutputChars });
  } catch (error) {
    result = {
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: error?.code === 'ETIMEDOUT' || error?.code === 'TIMEOUT',
      spawnErrorCode: error?.code === 'ENOENT' ? 'ENOENT' : null,
    };
  }
  if (result?.timedOut || result?.spawnErrorCode || result?.exitCode !== 0) {
    const category = classifyFailure(result);
    return safeFailure(result, category, parsed.token);
  }

  const rawContent = String(result.stdout || '');
  const content = rawContent.slice(0, maxOutputChars);
  return {
    ok: true,
    source: 'lark-cli',
    scope,
    content,
    truncated: Boolean(result.stdoutTruncated) || rawContent.length > content.length,
  };
}
