import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LARK_CLI_PATH, executeLarkCli } from './feishu-read.mjs';
import { atomicWriteJson, isInside } from './util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_LEDGER = path.join(ROOT, '.bridge', 'feishu-docx-publish.json');
const MAX_XML_CHARS = 1_000_000;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/u;
const DOC_ID_PATTERN = /^[A-Za-z0-9_-]{6,200}$/u;
const SAFE_HOSTS = ['feishu.cn', 'larksuite.com', 'larkoffice.com'];
const IMAGE_PATH_PATTERN = /<img\b[^>]*\bpath\s*=\s*(["'])@\.\/([^"']+)\1/giu;

function xmlTitle(docxXml) {
  const match = docxXml.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/iu);
  if (!match) return null;
  return match[1].replace(/<[^>]*>/gu, '').trim()
    .replace(/&lt;/giu, '<').replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"').replace(/&apos;/giu, "'").replace(/&amp;/giu, '&');
}

const ERROR_DETAILS = Object.freeze({
  keychain_unavailable: {
    diagnostic: '当前运行上下文无法读取 lark-cli 的系统 Keychain 认证信息；这不等同于登录失效。',
    next_step: '让已登录的交互式 Bridge 服务执行该操作；若交互式终端也失败，再检查官方 lark-cli 登录状态。不要导出凭据或主密钥到普通文件。',
  },
  auth_required: {
    diagnostic: 'lark-cli 的用户身份未通过登录态验证。',
    next_step: '由用户按 lark-cli 官方 auth login 流程完成用户身份授权后重试。',
  },
  permission_scope_missing: {
    diagnostic: 'lark-cli 用户身份缺少创建或读取 Docx 所需的权限。',
    next_step: '按 CLI 返回的 missing_scopes 在飞书授权页完成最小范围授权；Bridge 不会代替授权。',
  },
  approval_required: {
    diagnostic: '发布缺少与成功预检内容一致的 scope digest；该摘要只用于绑定输入，不是用户授权凭证，未执行写入。',
    next_step: '先运行只读 preflight 并检查标题、工作目录、内容摘要和图片清单；仅在用户明确授权后调用 publish。digest 只绑定输入，不代表授权。',
  },
  cli_unavailable: {
    diagnostic: '无法执行本机 lark-cli。',
    next_step: '确认 lark-cli 已安装并位于当前进程 PATH。',
  },
  timeout: {
    diagnostic: 'lark-cli 操作超时。写入阶段超时会保留为结果未知，不能用新幂等键直接重试。',
    next_step: '先在飞书中按标题核对是否已创建，再决定如何恢复。',
  },
  cli_error: {
    diagnostic: 'lark-cli 操作失败；原始 CLI 输出已隐藏，避免泄露凭据或文档内容。',
    next_step: '在本机检查 lark-cli 官方诊断信息后重试。',
  },
  invalid_input: {
    diagnostic: 'Docx 发布输入不符合受限工作流要求；未执行写入。',
    next_step: '检查 XML、幂等键、工作目录和本地图片路径。',
  },
  unsafe_workspace: {
    diagnostic: '工作目录不在 Bridge 允许范围内。',
    next_step: '将素材放入已批准的工作目录后重试。',
  },
  idempotency_conflict: {
    diagnostic: '同一幂等键已绑定到不同的 Docx 内容或图片。',
    next_step: '核对原任务；不要复用该幂等键提交不同内容。',
  },
  result_uncertain: {
    diagnostic: '创建请求已发出，但 CLI 未返回可核验的文档标识；未自动重试。',
    next_step: '先在飞书中按标题核对是否已创建，再由用户决定后续操作。',
  },
  publish_in_progress: {
    diagnostic: '另一个 Docx 发布事务正在执行。',
    next_step: '等待当前事务完成后用相同幂等键查询结果。',
  },
});

function fail(code, extra = {}) {
  const details = ERROR_DETAILS[code] || ERROR_DETAILS.cli_error;
  return { ok: false, error: code, ...details, ...extra };
}

function parseJsonOutput(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {}
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function classifyFailure(result) {
  if (result?.timedOut) return 'timeout';
  if (result?.spawnErrorCode) return result.spawnErrorCode === 'ENOENT' ? 'cli_unavailable' : 'cli_error';
  const message = `${result?.stderr || ''}\n${result?.stdout || ''}`.toLowerCase();
  if (message.includes('keychain') && /(initializ|unlock|locked|denied|unavailable|not found|failed|error)/u.test(message)) {
    return 'keychain_unavailable';
  }
  if (/(missing_scope|missing scopes|scope.*required|permission.*scope)/u.test(message)) {
    return 'permission_scope_missing';
  }
  if (/(unauthorized|not authenticated|auth required|token.*expired|not logged in)/u.test(message)) {
    return 'auth_required';
  }
  return 'cli_error';
}

function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'invalid_input' };
  if (Object.keys(input).some((key) => ![
    'title', 'docx_xml', 'workspace', 'idempotency_key', 'preflight_scope_digest',
  ].includes(key))) {
    return { error: 'invalid_input' };
  }
  const { title, docx_xml: docxXml, workspace, idempotency_key: idempotencyKey } = input;
  if (typeof title !== 'string' || !title.trim() || title.length > 300
    || typeof docxXml !== 'string' || !docxXml.trim() || docxXml.length > MAX_XML_CHARS
    || docxXml.includes('\0') || typeof workspace !== 'string' || !path.isAbsolute(workspace)
    || typeof idempotencyKey !== 'string' || !ID_PATTERN.test(idempotencyKey)) {
    return { error: 'invalid_input' };
  }
  if (input.preflight_scope_digest !== undefined
    && (typeof input.preflight_scope_digest !== 'string' || !/^[a-f0-9]{64}$/u.test(input.preflight_scope_digest))) {
    return { error: 'invalid_input' };
  }
  if (xmlTitle(docxXml) !== title.trim()) return { error: 'invalid_input' };
  return {
    title: title.trim(),
    docxXml,
    workspace: path.resolve(workspace),
    idempotencyKey,
    preflightScopeDigest: input.preflight_scope_digest || null,
  };
}

async function resolveWorkspaceAndImages(workspace, docxXml, allowedWorkspaceRoots) {
  let realWorkspace;
  try {
    realWorkspace = await fs.promises.realpath(workspace);
    const info = await fs.promises.stat(realWorkspace);
    if (!info.isDirectory()) return { error: 'unsafe_workspace' };
  } catch {
    return { error: 'unsafe_workspace' };
  }
  const realAllowedRoots = await Promise.all(allowedWorkspaceRoots.map(async (root) => {
    try { return await fs.promises.realpath(root); } catch { return path.resolve(root); }
  }));
  const insideAllowedRoot = realAllowedRoots.some((root) => (
    realWorkspace === root || isInside(root, realWorkspace)
  ));
  if (!insideAllowedRoot) return { error: 'unsafe_workspace' };

  const images = [];
  for (const match of docxXml.matchAll(IMAGE_PATH_PATTERN)) {
    const relativePath = match[2];
    const normalized = path.normalize(relativePath);
    if (path.isAbsolute(normalized) || normalized === '..' || normalized.startsWith(`..${path.sep}`)) {
      return { error: 'invalid_input' };
    }
    const imagePath = path.resolve(realWorkspace, normalized);
    try {
      const realImage = await fs.promises.realpath(imagePath);
      if (!isInside(realWorkspace, realImage)) return { error: 'invalid_input' };
      const imageInfo = await fs.promises.stat(realImage);
      if (!imageInfo.isFile()) return { error: 'invalid_input' };
      images.push({ path: realImage, name: path.basename(realImage), size: imageInfo.size });
    } catch {
      return { error: 'invalid_input' };
    }
  }
  return { workspace: realWorkspace, images };
}

function scopeDigest({ title, docxXml, workspace, images }) {
  const canonical = JSON.stringify({
    action: 'create_one_docx',
    title,
    workspace,
    content_sha256: crypto.createHash('sha256').update(docxXml).digest('hex'),
    images: images.map(({ path: imagePath, size }) => ({
      path: path.relative(workspace, imagePath),
      size,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(imagePath)).digest('hex'),
    })),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

async function runSafe(runCli, args, options) {
  try {
    return await runCli(args, options);
  } catch (error) {
    return {
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: error?.code === 'ETIMEDOUT' || error?.code === 'TIMEOUT',
      spawnErrorCode: error?.code === 'ENOENT' ? 'ENOENT' : null,
    };
  }
}

/** Read-only checks: user login verification, CLI capabilities and one create dry-run. */
export async function preflightFeishuDocxPublish(input, {
  runCli = executeLarkCli,
  cliPath = DEFAULT_LARK_CLI_PATH,
  allowedWorkspaceRoots = [path.join(ROOT, 'workspaces')],
} = {}) {
  const normalized = validateInput(input);
  if (normalized.error) return fail(normalized.error);
  const location = await resolveWorkspaceAndImages(
    normalized.workspace, normalized.docxXml, allowedWorkspaceRoots
  );
  if (location.error) return fail(location.error);

  const auth = await runSafe(runCli, ['auth', 'status', '--json', '--verify'], {
    cliPath, timeoutMs: 15_000, maxOutputChars: 12_000,
  });
  const authPayload = parseJsonOutput(auth.stdout) || parseJsonOutput(auth.stderr);
  if (auth.spawnErrorCode || auth.timedOut || auth.exitCode !== 0) {
    return fail(classifyFailure(auth));
  }
  if (authPayload?.ok === false || authPayload?.identity !== 'user' || authPayload?.verified !== true) {
    return fail('auth_required');
  }

  const createHelp = await runSafe(runCli, ['docs', '+create', '--help'], {
    cliPath, timeoutMs: 10_000, maxOutputChars: 12_000,
  });
  const mediaHelp = await runSafe(runCli, ['docs', '+media-insert', '--help'], {
    cliPath, timeoutMs: 10_000, maxOutputChars: 12_000,
  });
  const fetchHelp = await runSafe(runCli, ['docs', '+fetch', '--help'], {
    cliPath, timeoutMs: 10_000, maxOutputChars: 12_000,
  });
  if ([createHelp, mediaHelp, fetchHelp].some((result) => result.exitCode !== 0 || result.spawnErrorCode || result.timedOut)) {
    const failed = [createHelp, mediaHelp, fetchHelp].find((result) => result.exitCode !== 0 || result.spawnErrorCode || result.timedOut);
    return fail(classifyFailure(failed));
  }
  const createHelpText = String(createHelp.stdout || '');
  const mediaHelpText = String(mediaHelp.stdout || '');
  const fetchHelpText = String(fetchHelp.stdout || '');
  if (!createHelpText.includes('--dry-run') || !createHelpText.includes('--content')
    || !createHelpText.includes('--doc-format') || !mediaHelpText.includes('--file')
    || !fetchHelpText.includes('--doc')) {
    return fail('cli_error');
  }

  const dryRun = await runSafe(runCli, [
    'docs', '+create', '--as', 'user', '--doc-format', 'xml', '--content', '-', '--dry-run',
  ], {
    cliPath,
    cwd: location.workspace,
    input: normalized.docxXml,
    timeoutMs: 30_000,
    maxOutputChars: 24_000,
  });
  if (dryRun.spawnErrorCode || dryRun.timedOut || dryRun.exitCode !== 0) {
    return fail(classifyFailure(dryRun));
  }

  const contentDigest = crypto.createHash('sha256').update(normalized.docxXml).digest('hex');
  return {
    ok: true,
    source: 'lark-cli',
    identity: 'user',
    authentication: 'verified',
    required_write_scope_status: 'unavailable',
    dry_run: 'passed',
    writes_performed: false,
    approval_required: true,
    approval_location: 'the explicit publish call; the MCP/AionUi caller must enforce user authorization',
    operation: {
      action: 'create_one_docx',
      title: normalized.title,
      workspace: location.workspace,
      content_sha256: contentDigest,
      local_images: location.images.map(({ name, size }) => ({ name, size })),
      write_calls: 1,
      image_strategy: 'embed local image references in DocxXML and submit them with docs +create',
      readback: 'docs +fetch',
    },
    capabilities: {
      docx_create: 'available',
      image_insert: location.images.length ? 'validated_by_create_dry_run' : 'not_requested',
      standalone_media_insert: 'available',
      readback: 'available',
    },
    idempotency_key: normalized.idempotencyKey,
    scope_digest: scopeDigest({
      title: normalized.title,
      docxXml: normalized.docxXml,
      workspace: location.workspace,
      images: location.images,
    }),
  };
}

function readLedger(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value?.version !== 1 || !value.requests || typeof value.requests !== 'object') throw new Error('invalid');
    return value;
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, requests: {} };
    throw new Error('LEDGER_UNREADABLE');
  }
}

function safeDocUrl(value, docId) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const allowed = SAFE_HOSTS.some((root) => host === root || host.endsWith(`.${root}`));
    if (url.protocol !== 'https:' || url.username || url.password || !allowed
      || url.pathname !== `/docx/${docId}` || url.search || url.hash) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function documentFrom(payload) {
  const doc = payload?.data?.document || payload?.document;
  const id = doc?.document_id || doc?.document_token;
  if (typeof id !== 'string' || !DOC_ID_PATTERN.test(id)) return null;
  return { id, url: safeDocUrl(doc?.url, id), revisionId: Number.isSafeInteger(doc?.revision_id) ? doc.revision_id : null };
}

function withLock(lockPath) {
  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }));
    return { ok: true, release: () => {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(lockPath); } catch {}
    } };
  } catch {
    return { ok: false };
  }
}

/** One local publish transaction: repeated preflight, one Docx create (including local images), then readback. */
export async function publishFeishuDocx(input, {
  runCli = executeLarkCli,
  cliPath = DEFAULT_LARK_CLI_PATH,
  allowedWorkspaceRoots = [path.join(ROOT, 'workspaces')],
  ledgerPath = DEFAULT_LEDGER,
} = {}) {
  const validatedInput = validateInput(input);
  if (validatedInput.error) return fail(validatedInput.error);
  if (!validatedInput.preflightScopeDigest) return fail('approval_required');
  const preflight = await preflightFeishuDocxPublish(input, { runCli, cliPath, allowedWorkspaceRoots });
  if (preflight.ok !== true) return preflight;
  if (validatedInput.preflightScopeDigest !== preflight.scope_digest) return fail('approval_required');

  const ledgerDir = path.dirname(ledgerPath);
  try {
    fs.mkdirSync(ledgerDir, { recursive: true });
  } catch {
    return fail('cli_error');
  }
  const lock = withLock(`${ledgerPath}.lock`);
  if (!lock.ok) return fail('publish_in_progress');

  try {
    let ledger;
    try {
      ledger = readLedger(ledgerPath);
    } catch {
      return fail('cli_error');
    }
    const existing = ledger.requests[preflight.idempotency_key];
    if (existing) {
      if (existing.scope_digest !== preflight.scope_digest) return fail('idempotency_conflict');
      if (existing.status !== 'created') return fail('result_uncertain', { idempotency_status: existing.status });
      const repeatedReadback = await runSafe(runCli, [
        'docs', '+fetch', '--as', 'user', '--doc', existing.document_id, '--detail', 'simple',
      ], { cliPath, timeoutMs: 30_000, maxOutputChars: 24_000 });
      const fetched = parseJsonOutput(repeatedReadback.stdout);
      return {
        ok: true,
        duplicate: true,
        status: repeatedReadback.exitCode === 0 && fetched?.ok === true ? 'created_readback_checked' : 'created_readback_unavailable',
        document_id: existing.document_id,
        document_url: existing.document_url,
        idempotency_key: preflight.idempotency_key,
        readback: repeatedReadback.exitCode === 0 && fetched?.ok === true ? 'available' : 'unavailable',
        writes_performed: false,
      };
    }

    ledger.requests[preflight.idempotency_key] = {
      status: 'creating',
      scope_digest: preflight.scope_digest,
      created_at: new Date().toISOString(),
      document_id: null,
      document_url: null,
    };
    try {
      atomicWriteJson(ledgerPath, ledger);
    } catch {
      return fail('cli_error');
    }

    const normalized = validateInput(input);
    const created = await runSafe(runCli, [
      'docs', '+create', '--as', 'user', '--doc-format', 'xml', '--content', '-',
    ], {
      cliPath,
      cwd: preflight.operation.workspace,
      input: normalized.docxXml,
      timeoutMs: 120_000,
      maxOutputChars: 24_000,
    });
    const createdPayload = parseJsonOutput(created.stdout) || parseJsonOutput(created.stderr);
    const document = documentFrom(createdPayload);
    if (!document || createdPayload?.ok !== true) {
      ledger.requests[preflight.idempotency_key].status = 'uncertain';
      ledger.requests[preflight.idempotency_key].updated_at = new Date().toISOString();
      atomicWriteJson(ledgerPath, ledger);
      return fail(document ? 'result_uncertain' : classifyFailure(created), {
        idempotency_status: 'uncertain',
        ...(document ? { document_id: document.id, document_url: document.url } : {}),
        writes_performed: true,
      });
    }

    const entry = ledger.requests[preflight.idempotency_key];
    entry.status = 'created';
    entry.document_id = document.id;
    entry.document_url = document.url;
    entry.revision_id = document.revisionId;
    entry.created_confirmed_at = new Date().toISOString();
    atomicWriteJson(ledgerPath, ledger);

    const readback = await runSafe(runCli, [
      'docs', '+fetch', '--as', 'user', '--doc', document.id, '--detail', 'simple',
    ], { cliPath, timeoutMs: 30_000, maxOutputChars: 24_000 });
    const fetched = parseJsonOutput(readback.stdout);
    const readbackDocument = fetched?.data?.document || fetched?.document;
    const readbackOk = readback.exitCode === 0 && fetched?.ok === true
      && (!readbackDocument?.document_id || readbackDocument.document_id === document.id)
      && typeof readbackDocument?.content === 'string';
    entry.readback_status = readbackOk ? 'verified' : 'unavailable';
    entry.updated_at = new Date().toISOString();
    atomicWriteJson(ledgerPath, ledger);
    const warnings = Array.isArray(createdPayload?.data?.warnings) ? createdPayload.data.warnings.length : 0;
    return {
      ok: true,
      duplicate: false,
      status: readbackOk ? (warnings ? 'created_with_warnings' : 'completed') : 'created_readback_unavailable',
      document_id: document.id,
      document_url: document.url,
      revision_id: document.revisionId,
      readback: readbackOk ? 'verified' : 'unavailable',
      warning_count: warnings,
      idempotency_key: preflight.idempotency_key,
      writes_performed: true,
      approval_location: preflight.approval_location,
    };
  } finally {
    lock.release();
  }
}

export function publishInputError(input) {
  const validated = validateInput(input);
  return validated.error ? fail(validated.error) : null;
}
