import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LARK_CLI_PATH, executeLarkCli } from './feishu-read.mjs';
import { atomicWriteJson, sleep } from './util.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_LEDGER = path.join(ROOT, '.bridge', 'feishu-docx-insert.json');
export const FEISHU_DOCX_INSERT_TARGET = 'https://example.feishu.cn/docx/ExampleDocxInsertToken0000000';
const MAX_CONTENT_CHARS = 20_000;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/u;
const READBACK_TIMEOUT_MS = 12_000;
const READBACK_RETRY_DELAYS_MS = [250, 750];
const MAX_READBACK_ATTEMPTS = READBACK_RETRY_DELAYS_MS.length + 1;
const MAX_PREFLIGHT_OPERATION_BUDGET_MS = 25_000;
const MAX_INSERT_OPERATION_BUDGET_MS = 28_000;
const MAX_POSTWRITE_READBACK_BUDGET_MS = 18_000;
const MIN_POSTWRITE_RESERVE_MS = 2_000;
const LEDGER_WRITE_MARGIN_MS = 25;

const ERRORS = Object.freeze({
  invalid_input: ['增量插入参数无效；未执行写入。', '检查固定文档 URL、Markdown 章节、revision 和幂等键。'],
  target_not_allowed: ['此工具只允许增补指定的现有飞书文档。', '使用白名单文档 URL。'],
  approval_required: ['增量插入尚未获得明确授权，或预检摘要不匹配；未执行写入。', '先预检并核对文档、revision 与章节内容，再由用户明确授权后调用插入。'],
  revision_conflict: ['预检 revision 与文档当前 revision 不一致；未执行写入。', '重新读取文档最新 revision，再重新预检。'],
  duplicate_section: ['文档已包含同名二级标题；未执行写入。', '回读现有章节并决定是否需要调整标题或内容。'],
  document_read_failed: ['无法读取白名单文档；未执行写入。', '检查 Bridge 的 lark-cli 用户身份与文档访问权限。'],
  identity_mismatch: ['飞书 CLI 未以当前用户身份读取文档；未执行写入。', '在已登录的 Bridge 用户上下文检查官方 lark-cli 身份。'],
  dry_run_failed: ['飞书拒绝或无法预检增量插入；未执行写入。', '检查官方 CLI 对该 Markdown 章节和 revision 的诊断后重新预检。'],
  scope_mismatch: ['预检摘要与当前目标、revision 或章节内容不一致；未执行写入。', '重新预检并核对返回的摘要。'],
  idempotency_conflict: ['该幂等键已绑定到不同的插入请求；未执行写入。', '同一操作复用原幂等键；新操作使用新键。'],
  insert_in_progress: ['另一个文档插入事务正在执行。', '等待当前事务结束后重试同一请求。'],
  operation_deadline_exceeded: ['本次调用的时间预算已耗尽；未发送新增写入。', '重新发起同一幂等请求前，先确认是否存在已记录的写入尝试。'],
  result_uncertain: ['插入请求已发出但结果无法安全确认；不会自动重复写入。', '复用原幂等键只会进行有限次只读核验；仍无法确认时先通过 Bridge 只读读取目标文档并核对章节与 revision。'],
  cli_unavailable: ['无法执行 Bridge 配置的 lark-cli。', '检查本机 Bridge 安装与 CLI 路径。'],
  keychain_unavailable: ['Bridge 运行上下文无法读取 lark-cli 的用户凭据。', '由已登录的交互式 Bridge 服务执行；不要导出凭据或放宽 Keychain ACL。'],
  cli_error: ['lark-cli 操作失败；原始 CLI 输出已隐藏。', '在 Bridge 主机检查官方 CLI 诊断。'],
  ledger_error: ['本地增量插入幂等账本不可用；未执行新写入。', '检查 Bridge 工作区 .bridge 目录的可读写状态。'],
});

function fail(error, extra = {}) {
  const [diagnostic, next_step] = ERRORS[error] || ERRORS.cli_error;
  return { ok: false, source: 'lark-cli', error, diagnostic, next_step, ...extra };
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function canonicalHash(value) {
  return sha256(JSON.stringify(value));
}

function parseJsonOutput(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch {}
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

export function parseFeishuDocxUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.toLowerCase();
  const safeHost = ['feishu.cn', 'larksuite.com', 'larkoffice.com']
    .some((root) => host === root || host.endsWith(`.${root}`));
  const match = /^\/docx\/([A-Za-z0-9_-]{6,200})$/u.exec(url.pathname);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
    || !safeHost || !match) return null;
  const canonical = url.toString();
  return { url: canonical, token: match[1] };
}

function normalizedDocTarget(value, allowedDocumentUrls) {
  const parsed = parseFeishuDocxUrl(value);
  return parsed && allowedDocumentUrls.includes(parsed.url) ? parsed : null;
}

function normalizeInput(input, phase, allowedDocumentUrls = [FEISHU_DOCX_INSERT_TARGET]) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'invalid_input' };
  const preflightKeys = ['doc', 'content', 'revision_id', 'idempotency_key'];
  const insertKeys = [...preflightKeys, 'preflight_scope_digest', 'approval_confirmed'];
  const allowedKeys = phase === 'insert' ? insertKeys : preflightKeys;
  if (Object.keys(input).some((key) => !allowedKeys.includes(key))) return { error: 'invalid_input' };
  const target = normalizedDocTarget(input.doc, allowedDocumentUrls);
  if (!target) return { error: 'target_not_allowed' };
  if (typeof input.content !== 'string' || !input.content.trim() || input.content.length > MAX_CONTENT_CHARS
    || input.content.includes('\0') || /<\/?[A-Za-z][^>]*>/u.test(input.content)) return { error: 'invalid_input' };
  const content = input.content.trim();
  const heading = /^##\s+(.+?)\s*$/u.exec(content.split(/\r?\n/u, 1)[0]);
  if (!heading || heading[1].length > 200) return { error: 'invalid_input' };
  if (!Number.isSafeInteger(input.revision_id) || input.revision_id < 1
    || typeof input.idempotency_key !== 'string' || !ID_PATTERN.test(input.idempotency_key)) {
    return { error: 'invalid_input' };
  }
  if (phase === 'insert' && (input.approval_confirmed !== true
    || typeof input.preflight_scope_digest !== 'string'
    || !/^[a-f0-9]{64}$/u.test(input.preflight_scope_digest))) {
    return { error: 'approval_required' };
  }
  const sectionTitle = heading[1].trim();
  const contentHash = sha256(content);
  const requestHash = canonicalHash({
    action: 'append_markdown_section',
    target: target.url,
    revision_id: input.revision_id,
    idempotency_key: input.idempotency_key,
    section_title: sectionTitle,
    content_sha256: contentHash,
    doc_format: 'markdown',
    anchor: 'document_end',
  });
  return {
    target: target.url,
    targetToken: target.token,
    content,
    contentHash,
    sectionTitle,
    revisionId: input.revision_id,
    idempotencyKey: input.idempotency_key,
    requestHash,
    preflightScopeDigest: phase === 'insert' ? input.preflight_scope_digest : null,
    approvalConfirmed: phase === 'insert' && input.approval_confirmed === true,
  };
}

function fetchArgs(targetToken) {
  return [
    'docs', '+fetch', '--as', 'user', '--doc', targetToken,
    '--scope', 'full', '--detail', 'simple', '--doc-format', 'markdown',
  ];
}

function remainingBudgetMs(deadlineAt, now) {
  return deadlineAt === Number.POSITIVE_INFINITY
    ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(deadlineAt - now()));
}

function stageTimeoutMs(deadlineAt, now, stageMaxMs) {
  return Math.min(stageMaxMs, remainingBudgetMs(deadlineAt, now));
}

function boundedBudget(value, fallback, maximum, allowZero = false) {
  const minimum = allowZero ? 0 : 1;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.floor(value)));
}

function parseDocument(result, targetToken) {
  const payload = parseJsonOutput(result?.stdout);
  const document = payload?.data?.document || payload?.document;
  if (result?.exitCode !== 0 || payload?.ok !== true || !document
    || typeof document.content !== 'string'
    || document.document_id !== targetToken
    || !Number.isSafeInteger(document.revision_id)) {
    return { error: result?.timedOut ? 'result_uncertain' : 'document_read_failed' };
  }
  if (payload.identity !== 'user') return { error: 'identity_mismatch' };
  return { document, payload };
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

function classifyFailure(result) {
  if (result?.timedOut) return 'result_uncertain';
  if (result?.spawnErrorCode === 'ENOENT') return 'cli_unavailable';
  const text = `${result?.stderr || ''}\n${result?.stdout || ''}`.toLowerCase();
  if (text.includes('keychain')) return 'keychain_unavailable';
  if (/(user_access_token|access_token|access token|credential|login|authenticated)/u.test(text)
    && /(invalid|expired|missing|required|unauthorized|not logged|not authenticated|unavailable)/u.test(text)) return 'identity_mismatch';
  return 'cli_error';
}

function computeScopeDigest(normalized, document) {
  return canonicalHash({
    request_sha256: normalized.requestHash,
    observed_revision_id: document.revision_id,
    observed_document_sha256: sha256(document.content),
  });
}

function buildPreflightInput(normalized) {
  // Approval metadata belongs only to insert. Keep the read-only validator's
  // strict input shape by passing an explicit allowlisted preflight payload.
  return {
    doc: normalized.target,
    content: normalized.content,
    revision_id: normalized.revisionId,
    idempotency_key: normalized.idempotencyKey,
  };
}

function hasSectionHeading(content, sectionTitle) {
  return content.split(/\r?\n/u).some((line) => line.trim() === `## ${sectionTitle}`);
}

function countSectionHeadings(content, sectionTitle) {
  const expected = `## ${sectionTitle}`;
  return content.split(/\r?\n/u).filter((line) => line.trim() === expected).length;
}

function countOccurrences(content, value) {
  if (!value) return 0;
  let count = 0;
  let offset = 0;
  while ((offset = content.indexOf(value, offset)) >= 0) {
    count += 1;
    offset += value.length;
  }
  return count;
}

/** Read the one whitelisted Docx, compare its revision, and dry-run one end insertion. */
export async function preflightFeishuDocxInsert(input, {
  runCli = executeLarkCli,
  cliPath = DEFAULT_LARK_CLI_PATH,
  deadlineAt = Number.POSITIVE_INFINITY,
  now = () => performance.now(),
  allowedDocumentUrls = [FEISHU_DOCX_INSERT_TARGET],
} = {}) {
  const normalized = normalizeInput(input, 'preflight', allowedDocumentUrls);
  if (normalized.error) return fail(normalized.error);
  const preflightDeadlineAt = Math.min(deadlineAt, now() + MAX_PREFLIGHT_OPERATION_BUDGET_MS);

  const fetchTimeout = stageTimeoutMs(preflightDeadlineAt, now, 30_000);
  if (fetchTimeout < 1) return fail('operation_deadline_exceeded', { phase: 'preflight', writes_performed: false });
  const fetched = await runSafe(runCli, fetchArgs(normalized.targetToken), {
    cliPath, timeoutMs: fetchTimeout, maxOutputChars: 1_500_000,
  });
  const parsed = parseDocument(fetched, normalized.targetToken);
  if (parsed.error) return fail(parsed.error === 'result_uncertain' ? 'document_read_failed' : parsed.error);
  const { document } = parsed;
  if (document.revision_id !== normalized.revisionId) {
    return fail('revision_conflict', { expected_revision_id: normalized.revisionId, current_revision_id: document.revision_id });
  }
  if (hasSectionHeading(document.content, normalized.sectionTitle)) return fail('duplicate_section');

  const dryRunTimeout = stageTimeoutMs(preflightDeadlineAt, now, 30_000);
  if (dryRunTimeout < 1) return fail('operation_deadline_exceeded', { phase: 'dry_run', writes_performed: false });
  const dryRun = await runSafe(runCli, [
    'docs', '+update', '--as', 'user', '--doc', normalized.targetToken,
    '--command', 'block_insert_after', '--block-id', '-1',
    '--revision-id', String(normalized.revisionId), '--doc-format', 'markdown',
    '--content', '-', '--dry-run',
  ], {
    cliPath, input: normalized.content, timeoutMs: dryRunTimeout, maxOutputChars: 24_000,
  });
  if (dryRun.exitCode !== 0 || dryRun.timedOut || dryRun.spawnErrorCode) {
    const error = classifyFailure(dryRun);
    return fail(error === 'cli_error' || error === 'result_uncertain' ? 'dry_run_failed' : error, {
      phase: 'dry_run', writes_performed: false,
    });
  }

  const contentDigest = sha256(normalized.content);
  return {
    ok: true,
    source: 'lark-cli',
    identity: 'user',
    target: normalized.target,
    current_revision_id: document.revision_id,
    expected_revision_id: normalized.revisionId,
    section_title: normalized.sectionTitle,
    content_sha256: contentDigest,
    existing_document_sha256: sha256(document.content),
    insertion: 'append_markdown_section',
    anchor: 'document_end',
    dry_run: 'passed',
    writes_performed: false,
    approval_required: true,
    approval_location: 'the explicit feishu_docx_insert call after the user reviews this exact scope',
    idempotency_key: normalized.idempotencyKey,
    scope_digest: computeScopeDigest(normalized, document),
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

function normalizedContentMatches(documentContent, baselineContent, insertedContent) {
  if (!documentContent.startsWith(baselineContent)) return false;
  const appended = documentContent.slice(baselineContent.length);
  const expected = `\n\n${insertedContent}`;
  // The CLI may persist one terminal newline after the submitted Markdown.
  // Require the complete inserted section and exact append boundary either way.
  return appended === expected || appended === `${expected}\n`;
}

async function readback(runCli, cliPath, targetToken, timeoutMs) {
  const result = await runSafe(runCli, fetchArgs(targetToken), {
    cliPath, timeoutMs, maxOutputChars: 1_500_000,
  });
  const parsed = parseDocument(result, targetToken);
  return parsed.error ? { error: parsed.error } : { document: parsed.document };
}

function verifyAppendReadback(document, {
  baselineContent,
  baselineContentLength,
  baselineContentSha256,
  baseRevisionId,
  minRevisionId,
  sectionTitle,
  insertedContent,
  allowLaterAppend = false,
}) {
  if (document.revision_id <= baseRevisionId || document.revision_id < minRevisionId) {
    return { ok: false, reason: 'stale_revision' };
  }
  const prefixLength = typeof baselineContent === 'string'
    ? baselineContent.length : baselineContentLength;
  const prefixMatches = typeof baselineContent === 'string'
    ? document.content.startsWith(baselineContent)
    : Number.isSafeInteger(prefixLength) && prefixLength >= 0
      && /^[a-f0-9]{64}$/u.test(baselineContentSha256 || '')
      && document.content.length >= prefixLength
      && sha256(document.content.slice(0, prefixLength)) === baselineContentSha256;
  if (!prefixMatches
    || countSectionHeadings(document.content, sectionTitle) !== 1
    || countOccurrences(document.content, insertedContent) !== 1) {
    return { ok: false, reason: 'content_mismatch' };
  }

  const appended = document.content.slice(prefixLength);
  const expected = `\n\n${insertedContent}`;
  const contentMatches = allowLaterAppend
    ? appended.startsWith(expected)
      && (appended.length === expected.length || /^[\r\n]/u.test(appended.slice(expected.length)))
    : normalizedContentMatches(document.content, baselineContent, insertedContent);
  return contentMatches ? { ok: true } : { ok: false, reason: 'content_mismatch' };
}

async function verifyWithReadbackRetries(runCli, cliPath, targetToken, verify, {
  sleepImpl = sleep,
  deadlineAt = Number.POSITIVE_INFINITY,
  budgetMs = MAX_POSTWRITE_READBACK_BUDGET_MS,
  now = () => performance.now(),
} = {}) {
  const readbackDeadlineAt = Math.min(deadlineAt, now() + budgetMs);
  let last = { error: 'time_budget_exhausted' };
  let attempts = 0;
  for (let attempt = 0; attempt < MAX_READBACK_ATTEMPTS; attempt += 1) {
    let remaining = remainingBudgetMs(readbackDeadlineAt, now);
    if (remaining < 1) break;
    if (attempt > 0) {
      const delayMs = READBACK_RETRY_DELAYS_MS[attempt - 1];
      if (remaining <= delayMs) break;
      await sleepImpl(delayMs);
      remaining = remainingBudgetMs(readbackDeadlineAt, now);
      if (remaining < 1) break;
    }
    const futureDelays = READBACK_RETRY_DELAYS_MS.slice(attempt).reduce((sum, value) => sum + value, 0);
    const futureAttempts = MAX_READBACK_ATTEMPTS - attempt - 1;
    const timeoutMs = Math.min(
      READBACK_TIMEOUT_MS,
      Math.max(1, remaining - futureDelays - futureAttempts),
    );
    const checked = await readback(runCli, cliPath, targetToken, timeoutMs);
    attempts += 1;
    if (checked.error) {
      last = { ...checked, attempts };
      continue;
    }
    const verdict = verify(checked.document);
    if (verdict.ok) return { ...checked, verified: true, attempts };
    last = { ...checked, error: verdict.reason, attempts };
  }
  return { ...last, verified: false, attempts };
}

/** One approved, idempotent append to the fixed existing Docx through the Bridge user CLI. */
async function insertFeishuDocxSectionInternal(input, {
  runCli = executeLarkCli,
  cliPath = DEFAULT_LARK_CLI_PATH,
  ledgerPath = DEFAULT_LEDGER,
  operationBudgetMs: requestedOperationBudgetMs = MAX_INSERT_OPERATION_BUDGET_MS,
  readbackBudgetMs: requestedReadbackBudgetMs = MAX_POSTWRITE_READBACK_BUDGET_MS,
  allowedDocumentUrls = [FEISHU_DOCX_INSERT_TARGET],
  delegatedAuthorization = false,
} = {}) {
  const now = () => performance.now();
  const operationBudgetMs = boundedBudget(
    requestedOperationBudgetMs, MAX_INSERT_OPERATION_BUDGET_MS, MAX_INSERT_OPERATION_BUDGET_MS,
  );
  const readbackBudgetMs = boundedBudget(
    requestedReadbackBudgetMs, MAX_POSTWRITE_READBACK_BUDGET_MS, MAX_POSTWRITE_READBACK_BUDGET_MS, true,
  );
  const deadlineAt = now() + operationBudgetMs;
  const normalized = normalizeInput(input, delegatedAuthorization ? 'preflight' : 'insert', allowedDocumentUrls);
  if (normalized.error) return fail(normalized.error);

  let ledgerDir;
  try {
    ledgerDir = path.dirname(ledgerPath);
    fs.mkdirSync(ledgerDir, { recursive: true });
  } catch {
    return fail('ledger_error');
  }
  const lock = withLock(`${ledgerPath}.lock`);
  if (!lock.ok) return fail('insert_in_progress');

  try {
    let ledger;
    try { ledger = readLedger(ledgerPath); } catch { return fail('ledger_error'); }

    const existing = ledger.requests[normalized.idempotencyKey];
    if (existing) {
      if (existing.request_sha256 !== normalized.requestHash
        || (!delegatedAuthorization && existing.scope_digest !== normalized.preflightScopeDigest)) {
        return fail('idempotency_conflict');
      }
      const hasBaselineProof = Number.isSafeInteger(existing.baseline_content_length)
        && /^[a-f0-9]{64}$/u.test(existing.baseline_content_sha256 || '');
      const canReadbackOnly = hasBaselineProof
        && ['completed', 'inserting', 'inserted_unverified', 'uncertain'].includes(existing.status);
      if (!canReadbackOnly) {
        return fail('result_uncertain', {
          idempotency_status: existing.status,
          writes_performed: existing.write_started === true,
          readback: 'unavailable',
          ...(!hasBaselineProof ? { verification_reason: 'baseline_proof_missing' } : {}),
        });
      }
      const baseRevisionId = Number.isSafeInteger(existing.base_revision_id)
        ? existing.base_revision_id : Math.max(0, (existing.revision_id || 1) - 1);
      const minRevisionId = existing.write_revision_id || existing.revision_id || baseRevisionId + 1;
      const checked = await verifyWithReadbackRetries(runCli, cliPath, normalized.targetToken, (document) => {
        return verifyAppendReadback(document, {
          baselineContentLength: existing.baseline_content_length,
          baselineContentSha256: existing.baseline_content_sha256,
          baseRevisionId,
          minRevisionId,
          sectionTitle: normalized.sectionTitle,
          insertedContent: normalized.content,
          allowLaterAppend: true,
        });
      }, { deadlineAt, budgetMs: readbackBudgetMs, now });
      const verified = checked.verified === true;
      if (existing.status !== 'completed' || !verified) {
        if (verified) {
          existing.status = 'completed';
          existing.readback_status = 'verified';
          existing.revision_id = checked.document.revision_id;
        } else {
          existing.readback_status = 'unavailable';
          existing.last_readback_attempts = checked.attempts;
          if (checked.document) existing.observed_revision_id = checked.document.revision_id;
        }
        existing.updated_at = new Date().toISOString();
        try { atomicWriteJson(ledgerPath, ledger); } catch {
          return fail('result_uncertain', { writes_performed: false, idempotency_status: existing.status });
        }
      }
      return {
        ok: verified,
        duplicate: true,
        status: verified ? 'already_inserted' : 'inserted_readback_unavailable',
        error: verified ? undefined : 'result_uncertain',
        document_url: normalized.target,
        revision_id: checked.document?.revision_id || existing.revision_id || null,
        idempotency_key: normalized.idempotencyKey,
        readback: verified ? 'verified' : 'unavailable',
        writes_performed: false,
        readback_attempts: checked.attempts,
      };
    }

    const preview = await preflightFeishuDocxInsert(buildPreflightInput(normalized), {
      runCli, cliPath, deadlineAt, now, allowedDocumentUrls,
    });
    if (preview.ok !== true) return preview;
    if (preview.target !== normalized.target
      || preview.expected_revision_id !== normalized.revisionId
      || preview.current_revision_id !== normalized.revisionId
      || (!delegatedAuthorization && preview.scope_digest !== normalized.preflightScopeDigest)) return fail('scope_mismatch');

    const baselineTimeout = stageTimeoutMs(deadlineAt, now, 30_000);
    if (baselineTimeout < 1) return fail('operation_deadline_exceeded', { phase: 'baseline', writes_performed: false });
    const baselineResult = await runSafe(runCli, fetchArgs(normalized.targetToken), {
      cliPath, timeoutMs: baselineTimeout, maxOutputChars: 1_500_000,
    });
    const baselineParsed = parseDocument(baselineResult, normalized.targetToken);
    if (baselineParsed.error) {
      return fail(baselineParsed.error === 'result_uncertain' ? 'document_read_failed' : baselineParsed.error, {
        phase: 'baseline', writes_performed: false,
      });
    }
    const baselineDocument = baselineParsed.document;
    if (baselineDocument.revision_id !== normalized.revisionId
      || sha256(baselineDocument.content) !== preview.existing_document_sha256) {
      return fail('revision_conflict', {
        expected_revision_id: normalized.revisionId,
        current_revision_id: baselineDocument.revision_id,
      });
    }

    const postwriteReserveMs = Math.min(MIN_POSTWRITE_RESERVE_MS, readbackBudgetMs);
    const writeTimeout = Math.min(
      60_000,
      remainingBudgetMs(deadlineAt, now) - postwriteReserveMs - LEDGER_WRITE_MARGIN_MS,
    );
    if (writeTimeout < 1) {
      return fail('operation_deadline_exceeded', { phase: 'write', writes_performed: false });
    }

    ledger.requests[normalized.idempotencyKey] = {
      status: 'inserting',
      request_sha256: normalized.requestHash,
      scope_digest: preview.scope_digest,
      section_title: normalized.sectionTitle,
      base_revision_id: normalized.revisionId,
      baseline_content_length: baselineDocument.content.length,
      baseline_content_sha256: sha256(baselineDocument.content),
      write_started: false,
      created_at: new Date().toISOString(),
    };
    try { atomicWriteJson(ledgerPath, ledger); } catch { return fail('ledger_error'); }

    const update = await runSafe(runCli, [
      'docs', '+update', '--as', 'user', '--doc', normalized.targetToken,
      '--command', 'block_insert_after', '--block-id', '-1',
      '--revision-id', String(normalized.revisionId), '--doc-format', 'markdown',
      '--content', '-',
    ], {
      cliPath, input: normalized.content, timeoutMs: writeTimeout, maxOutputChars: 24_000,
    });
    const updatedPayload = parseJsonOutput(update.stdout);
    const updatedDocument = updatedPayload?.data?.document || updatedPayload?.document;
    const updateTargetMatches = updatedDocument?.document_id === normalized.targetToken
      || updatedDocument?.url === normalized.target;
    const updateSucceeded = update.exitCode === 0 && updatedPayload?.ok === true
      && updatedPayload?.identity === 'user'
      && updatedPayload?.data?.result === 'success'
      && updateTargetMatches
      && Number.isSafeInteger(updatedDocument?.revision_id);
    const entry = ledger.requests[normalized.idempotencyKey];
    entry.write_started = true;
    entry.updated_at = new Date().toISOString();
    entry.status = updateSucceeded ? 'inserted_unverified' : 'uncertain';
    entry.revision_id = Number.isSafeInteger(updatedDocument?.revision_id) ? updatedDocument.revision_id : null;
    entry.write_revision_id = Number.isSafeInteger(updatedDocument?.revision_id)
      ? updatedDocument.revision_id : normalized.revisionId + 1;
    try { atomicWriteJson(ledgerPath, ledger); } catch {
      return fail('result_uncertain', { writes_performed: true, idempotency_status: entry.status });
    }
    const checked = await verifyWithReadbackRetries(runCli, cliPath, normalized.targetToken, (document) => verifyAppendReadback(document, {
      baselineContent: baselineDocument.content,
      baselineContentLength: baselineDocument.content.length,
      baselineContentSha256: sha256(baselineDocument.content),
      baseRevisionId: normalized.revisionId,
      minRevisionId: entry.write_revision_id,
      sectionTitle: normalized.sectionTitle,
      insertedContent: normalized.content,
    }), { deadlineAt, budgetMs: readbackBudgetMs, now });
    const verified = checked.verified === true;
    if (verified) entry.status = 'completed';
    else entry.status = updateSucceeded ? 'inserted_unverified' : 'uncertain';
    entry.readback_status = verified ? 'verified' : 'unavailable';
    entry.last_readback_attempts = checked.attempts;
    if (checked.document) entry.observed_revision_id = checked.document.revision_id;
    if (verified) entry.revision_id = checked.document.revision_id;
    else if (!Number.isSafeInteger(entry.revision_id)) entry.revision_id = entry.write_revision_id;
    entry.updated_at = new Date().toISOString();
    try { atomicWriteJson(ledgerPath, ledger); } catch {
      return fail('result_uncertain', { writes_performed: true, idempotency_status: entry.status });
    }

    if (!verified && !updateSucceeded) {
      return fail('result_uncertain', {
        idempotency_status: entry.status,
        writes_performed: true,
        readback: 'unavailable',
        readback_attempts: checked.attempts,
      });
    }

    return {
      ok: verified,
      duplicate: false,
      status: verified ? 'completed' : 'inserted_readback_unavailable',
      ...(verified ? {} : { error: 'result_uncertain' }),
      document_url: normalized.target,
      base_revision_id: normalized.revisionId,
      revision_id: checked.document?.revision_id || updatedDocument.revision_id,
      section_title: normalized.sectionTitle,
      idempotency_key: normalized.idempotencyKey,
      readback: verified ? 'verified' : 'unavailable',
      readback_attempts: checked.attempts,
      writes_performed: true,
    };
  } finally {
    lock.release();
  }
}

/** Legacy write contract: callers must pass explicit per-operation approval and preflight digest. */
export function insertFeishuDocxSection(input, options = {}) {
  return insertFeishuDocxSectionInternal(input, options);
}

/** New write contract used only after the Bridge validates its persistent delegation policy. */
export function insertFeishuDocxSectionDelegated(input, options = {}) {
  return insertFeishuDocxSectionInternal(input, { ...options, delegatedAuthorization: true });
}

