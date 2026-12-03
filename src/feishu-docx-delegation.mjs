import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseFeishuDocxUrl, insertFeishuDocxSectionDelegated } from './feishu-docx-insert.mjs';
import { preflightFeishuDocxPublish, publishFeishuDocx, publishInputError } from './feishu-docx-publish.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FEISHU_DOCX_DELEGATION_POLICY_PATH = path.join(ROOT, '.bridge', 'feishu-docx-delegation.json');
export const FEISHU_DOCX_DELEGATION_LOCK_PATH = `${FEISHU_DOCX_DELEGATION_POLICY_PATH}.lock`;
const MAX_AUDIT_ENTRIES = 500;
const MAX_POLICY_BYTES = 1_000_000;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/u;
const CREATE_KEYS = ['title', 'docx_xml', 'workspace', 'idempotency_key'];
const APPEND_KEYS = ['doc', 'content', 'revision_id', 'idempotency_key'];
const CONFIRMATION_PHRASES = Object.freeze({
  'grant-create': 'GRANT CREATE',
  'grant-append': 'GRANT APPEND',
  'grant-append-explicit': 'GRANT EXPLICIT APPEND',
  'grant-edit-explicit': 'GRANT EXPLICIT EDIT',
  'grant-delete-explicit': 'GRANT EXPLICIT DELETE',
  'grant-reorder-explicit': 'GRANT EXPLICIT REORDER',
  'revoke-create': 'REVOKE CREATE',
  'revoke-append': 'REVOKE APPEND',
  'revoke-append-explicit': 'REVOKE EXPLICIT APPEND',
  'revoke-edit-explicit': 'REVOKE EXPLICIT EDIT',
  'revoke-delete-explicit': 'REVOKE EXPLICIT DELETE',
  'revoke-reorder-explicit': 'REVOKE EXPLICIT REORDER',
  'revoke-all': 'REVOKE ALL',
});

const ERROR_DETAILS = Object.freeze({
  delegation_disabled: '此写入类型尚未获得本地交互式委托授权；未访问飞书。',
  delegation_scope_denied: '目标超出本地委托策略范围；未访问飞书。',
  delegation_policy_invalid: '本地委托策略缺失以外的格式错误；已拒绝写入。',
  interactive_confirmation_required: '授权变更必须由本机交互终端确认；未更改策略。',
  delegation_in_progress: '另一个委托事务正在执行；请稍后复用相同幂等键查询。',
  delegation_audit_failed: '无法写入本地委托审计记录；未执行新的飞书写入。',
  delegation_dispatch_failed: '无法向已绑定的 Aion 会话提交编辑任务；未确认发生文档写入。',
  invalid_input: '委托写入参数无效；未执行写入。',
});

function fail(error, extra = {}) {
  return { ok: false, source: 'lark-cli', error, diagnostic: ERROR_DETAILS[error] || error, ...extra };
}

function defaultPolicy() {
  return {
    version: 3,
    revision: 0,
    grants: {
      create: false,
      append_explicit: false,
      append_docs: [],
      edit_explicit: false,
      delete_explicit: false,
      reorder_explicit: false,
    },
    audit: [],
  };
}

function currentUid() {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

function assertSecureParent(policyPath, create = false) {
  const parent = path.dirname(path.resolve(policyPath));
  let info;
  try { info = fs.lstatSync(parent); } catch (error) {
    if (error?.code === 'ENOENT' && !create) return false;
    throw new Error('DELEGATION_POLICY_INVALID');
  }
  if (info.isSymbolicLink() || !info.isDirectory()
    || (currentUid() !== null && info.uid !== currentUid())
    || (info.mode & 0o022) !== 0) throw new Error('DELEGATION_POLICY_INVALID');
  return true;
}

function inspectPolicyFile(policyPath) {
  let info;
  try { info = fs.lstatSync(policyPath); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error('DELEGATION_POLICY_INVALID');
  }
  if (info.isSymbolicLink() || !info.isFile()
    || (currentUid() !== null && info.uid !== currentUid())
    || (info.mode & 0o077) !== 0
    || (info.mode & 0o600) !== 0o600
    || info.size > MAX_POLICY_BYTES) throw new Error('DELEGATION_POLICY_INVALID');
  return info;
}

function validAudit(audit) {
  return Array.isArray(audit) && audit.length <= MAX_AUDIT_ENTRIES
    && audit.every((entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
      && typeof entry.event === 'string' && entry.event.length <= 80
      && typeof entry.at === 'string' && entry.at.length <= 40);
}

function normalizePolicy(value) {
  if (!value || !Number.isSafeInteger(value.revision) || value.revision < 0
    || !value.grants || !validAudit(value.audit)) throw new Error('invalid policy');
  const appendDocs = value.grants.append_docs;
  if (!Array.isArray(appendDocs) || appendDocs.some((entry) => parseFeishuDocxUrl(entry)?.url !== entry)) {
    throw new Error('invalid policy');
  }
  if (value.version === 1 && typeof value.grants.create === 'boolean') {
    // Preserve existing create/append grants. New edit and destructive grants stay disabled.
    return {
      version: 3,
      revision: value.revision,
      grants: {
        create: value.grants.create,
        append_explicit: false,
        append_docs: [...new Set(appendDocs)],
        edit_explicit: false,
        delete_explicit: false,
        reorder_explicit: false,
      },
      audit: value.audit.slice(-MAX_AUDIT_ENTRIES),
    };
  }
  if (value.version === 2 && typeof value.grants.create === 'boolean'
    && typeof value.grants.append_explicit === 'boolean'
    && Object.keys(value.grants).every((key) => ['create', 'append_explicit', 'append_docs'].includes(key))) {
    return {
      version: 3,
      revision: value.revision,
      grants: {
        create: value.grants.create,
        append_explicit: value.grants.append_explicit,
        append_docs: [...new Set(appendDocs)],
        edit_explicit: false,
        delete_explicit: false,
        reorder_explicit: false,
      },
      audit: value.audit.slice(-MAX_AUDIT_ENTRIES),
    };
  }
  if (value.version !== 3 || typeof value.grants.create !== 'boolean'
    || typeof value.grants.append_explicit !== 'boolean'
    || typeof value.grants.edit_explicit !== 'boolean'
    || typeof value.grants.delete_explicit !== 'boolean'
    || typeof value.grants.reorder_explicit !== 'boolean'
    || Object.keys(value.grants).some((key) => ![
      'create', 'append_explicit', 'append_docs', 'edit_explicit', 'delete_explicit', 'reorder_explicit',
    ].includes(key))) {
    throw new Error('invalid policy');
  }
  return {
    version: 3,
    revision: value.revision,
    grants: {
      create: value.grants.create,
      append_explicit: value.grants.append_explicit,
      append_docs: [...new Set(appendDocs)],
      edit_explicit: value.grants.edit_explicit,
      delete_explicit: value.grants.delete_explicit,
      reorder_explicit: value.grants.reorder_explicit,
    },
    audit: value.audit.slice(-MAX_AUDIT_ENTRIES),
  };
}

function readPolicy(policyPath) {
  try {
    if (!assertSecureParent(policyPath)) return defaultPolicy();
    const info = inspectPolicyFile(policyPath);
    if (!info) return defaultPolicy();
    const noFollow = fs.constants.O_NOFOLLOW;
    if (!Number.isInteger(noFollow)) throw new Error('O_NOFOLLOW is required');
    const fd = fs.openSync(policyPath, fs.constants.O_RDONLY | noFollow);
    let raw;
    try {
      const opened = fs.fstatSync(fd);
      if (opened.dev !== info.dev || opened.ino !== info.ino) throw new Error('policy changed while opening');
      raw = fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    const value = JSON.parse(raw);
    return normalizePolicy(value);
  } catch {
    throw new Error('DELEGATION_POLICY_INVALID');
  }
}

function writePolicy(policyPath, policy) {
  assertSecureParent(policyPath, true);
  inspectPolicyFile(policyPath);
  const tempPath = `${policyPath}.${process.pid}.${crypto.randomBytes(12).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(policy, null, 2));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, policyPath);
    fs.chmodSync(policyPath, 0o600);
    inspectPolicyFile(policyPath);
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tempPath); } catch {}
    throw error;
  }
}

function createPolicyLock(lockPath) {
  let fd;
  try { assertSecureParent(lockPath, true); } catch {
    return { ok: false, error: 'delegation_policy_invalid' };
  }
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }));
    return {
      ok: true,
      release: () => {
        try { fs.closeSync(fd); } catch {}
        try { fs.unlinkSync(lockPath); } catch {}
      },
    };
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    return { ok: false, error: error?.code === 'EEXIST' ? 'lock_exists' : 'delegation_policy_invalid' };
  }
}

function readSecureLock(lockPath, expectedInfo = null) {
  const before = fs.lstatSync(lockPath);
  if (before.isSymbolicLink() || !before.isFile()
    || (currentUid() !== null && before.uid !== currentUid())
    || (before.mode & 0o077) !== 0 || (before.mode & 0o600) !== 0o600
    || before.size > 4096
    || (expectedInfo && (before.dev !== expectedInfo.dev || before.ino !== expectedInfo.ino))) {
    throw new Error('invalid lock file');
  }
  const noFollow = fs.constants.O_NOFOLLOW;
  if (!Number.isInteger(noFollow)) throw new Error('O_NOFOLLOW is required');
  const fd = fs.openSync(lockPath, fs.constants.O_RDONLY | noFollow);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino
      || (currentUid() !== null && opened.uid !== currentUid())
      || (opened.mode & 0o077) !== 0 || (opened.mode & 0o600) !== 0o600
      || opened.size > 4096) throw new Error('lock changed while opening');
    return { info: before, raw: fs.readFileSync(fd, 'utf8') };
  } finally {
    fs.closeSync(fd);
  }
}

function withPolicyLock(lockPath) {
  let lock = createPolicyLock(lockPath);
  if (lock.ok) return lock;
  if (lock.error !== 'lock_exists') return lock;
  try {
    const before = readSecureLock(lockPath);
    const owner = JSON.parse(before.raw);
    if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) return { ok: false, error: 'delegation_policy_invalid' };
    try {
      process.kill(owner.pid, 0);
      return { ok: false, error: 'delegation_in_progress' };
    } catch (error) {
      if (error?.code !== 'ESRCH') return { ok: false, error: 'delegation_in_progress' };
    }
    const after = readSecureLock(lockPath, before.info);
    if (after.raw !== before.raw) return { ok: false, error: 'delegation_in_progress' };
    fs.unlinkSync(lockPath);
  } catch {
    return { ok: false, error: 'delegation_policy_invalid' };
  }
  lock = createPolicyLock(lockPath);
  return lock.error === 'lock_exists' ? { ok: false, error: 'delegation_in_progress' } : lock;
}

function appendAudit(policy, entry) {
  policy.audit.push({ at: new Date().toISOString(), ...entry });
  if (policy.audit.length > MAX_AUDIT_ENTRIES) policy.audit.splice(0, policy.audit.length - MAX_AUDIT_ENTRIES);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function validShape(input, expectedKeys) {
  return input && typeof input === 'object' && !Array.isArray(input)
    && Object.keys(input).length === expectedKeys.length
    && expectedKeys.every((key) => Object.hasOwn(input, key));
}

function requestDigest(action, input) {
  const scope = action === 'create'
    ? {
      action,
      title: input.title,
      workspace: input.workspace,
      content_sha256: sha256(input.docx_xml),
      idempotency_key: input.idempotency_key,
    }
    : {
      action,
      doc: input.doc,
      content_sha256: sha256(input.content),
      revision_id: input.revision_id,
      idempotency_key: input.idempotency_key,
    };
  return sha256(JSON.stringify(scope));
}

function authorized(policy, action, input) {
  if (action === 'create') return policy.grants.create;
  if (action === 'edit') return policy.grants.edit_explicit;
  if (action === 'delete') return policy.grants.delete_explicit;
  if (action === 'reorder') return policy.grants.reorder_explicit;
  const doc = parseFeishuDocxUrl(input.doc);
  return Boolean(doc && (policy.grants.append_explicit || policy.grants.append_docs.includes(doc.url)));
}

function withDelegationMetadata(result, policy, request_sha256) {
  return {
    ...result,
    authorization: 'standing_delegation',
    approval_required: false,
    policy_revision: policy.revision,
    request_sha256,
  };
}

async function executeDelegated(action, input, options = {}) {
  const expectedKeys = action === 'create' ? CREATE_KEYS : APPEND_KEYS;
  if (!validShape(input, expectedKeys)
    || typeof input.idempotency_key !== 'string' || !ID_PATTERN.test(input.idempotency_key)) {
    return fail('invalid_input');
  }
  if (action === 'create' && publishInputError(input)) return fail('invalid_input');
  const requestedDoc = action === 'append' ? parseFeishuDocxUrl(input.doc) : null;
  if (action === 'append' && (!requestedDoc || requestedDoc.url !== input.doc
    || typeof input.content !== 'string' || !input.content.trim() || input.content.length > 20_000
    || input.content.includes('\0') || /<\/?[A-Za-z][^>]*>/u.test(input.content)
    || !/^##\s+.+/u.test(input.content.split(/\r?\n/u, 1)[0])
    || !Number.isSafeInteger(input.revision_id) || input.revision_id < 1)) return fail('invalid_input');

  const policyPath = options.policyPath || FEISHU_DOCX_DELEGATION_POLICY_PATH;
  const lockPath = options.lockPath || (policyPath === FEISHU_DOCX_DELEGATION_POLICY_PATH
    ? FEISHU_DOCX_DELEGATION_LOCK_PATH : `${policyPath}.lock`);
  const lock = withPolicyLock(lockPath);
  if (!lock.ok) return fail(lock.error || 'delegation_in_progress');

  try {
    let policy;
    try { policy = readPolicy(policyPath); } catch { return fail('delegation_policy_invalid'); }
    if (!authorized(policy, action, input)) {
      return fail(action === 'create' ? 'delegation_disabled' : 'delegation_scope_denied');
    }

    const request_sha256 = requestDigest(action, input);
    appendAudit(policy, {
      event: 'write_started', action, target: action === 'append' ? input.doc : null,
      idempotency_key: input.idempotency_key, request_sha256,
    });
    try { writePolicy(policyPath, policy); } catch { return fail('delegation_audit_failed'); }

    let result;
    try {
      if (action === 'create') {
        const preview = await (options.preflightCreate || preflightFeishuDocxPublish)(input, {
          runCli: options.runCli,
          cliPath: options.cliPath,
          allowedWorkspaceRoots: options.allowedWorkspaceRoots,
        });
        if (preview?.ok !== true) result = preview;
        else result = await (options.publishCreate || publishFeishuDocx)(
          { ...input, preflight_scope_digest: preview.scope_digest },
          {
            runCli: options.runCli,
            cliPath: options.cliPath,
            ledgerPath: options.publishLedgerPath,
            allowedWorkspaceRoots: options.allowedWorkspaceRoots,
          },
        );
      } else {
        const urls = [...policy.grants.append_docs];
        if (policy.grants.append_explicit && requestedDoc && !urls.includes(requestedDoc.url)) {
          urls.push(requestedDoc.url);
        }
        result = await (options.appendSection || insertFeishuDocxSectionDelegated)(input, {
          runCli: options.runCli,
          cliPath: options.cliPath,
          ledgerPath: options.insertLedgerPath,
          allowedDocumentUrls: urls,
          operationBudgetMs: options.operationBudgetMs,
          readbackBudgetMs: options.readbackBudgetMs,
        });
      }
    } catch {
      result = fail('delegation_audit_failed', { writes_performed: false });
    }

    const latest = readPolicy(policyPath);
    appendAudit(latest, {
      event: 'write_finished', action, target: action === 'append' ? input.doc : null,
      idempotency_key: input.idempotency_key, request_sha256,
      outcome: result?.ok === true ? 'ok' : (result?.error || 'failed'),
      writes_performed: result?.writes_performed === true,
    });
    try { writePolicy(policyPath, latest); } catch {
      return withDelegationMetadata({
        ...(result || fail('delegation_audit_failed')),
        audit_status: 'completion_record_failed',
      }, policy, request_sha256);
    }
    return withDelegationMetadata(result || fail('delegation_audit_failed'), latest, request_sha256);
  } finally {
    lock.release();
  }
}

/** Read-only status for the standing authorization. Missing policy is disabled. */
export function getFeishuDocxDelegationStatus({ policyPath = FEISHU_DOCX_DELEGATION_POLICY_PATH } = {}) {
  let policy;
  try { policy = readPolicy(policyPath); } catch { return fail('delegation_policy_invalid'); }
  const recentAudit = policy.audit.slice(-10).map((entry) => ({
    at: entry.at,
    event: entry.event,
    ...(typeof entry.action === 'string' ? { action: entry.action } : {}),
    ...(typeof entry.outcome === 'string' ? { outcome: entry.outcome } : {}),
    ...(typeof entry.writes_performed === 'boolean' ? { writes_performed: entry.writes_performed } : {}),
  }));
  const appendEnabled = policy.grants.append_explicit || policy.grants.append_docs.length > 0;
  const editEnabled = policy.grants.edit_explicit;
  const deleteEnabled = policy.grants.delete_explicit;
  const reorderEnabled = policy.grants.reorder_explicit;
  return {
    ok: true,
    enabled: policy.grants.create || appendEnabled || editEnabled || deleteEnabled || reorderEnabled,
    revision: policy.revision,
    grants: {
      create: policy.grants.create,
      append_explicit: policy.grants.append_explicit,
      append_enabled: appendEnabled,
      append_doc_count: policy.grants.append_docs.length,
      edit_explicit: editEnabled,
      delete_explicit: deleteEnabled,
      reorder_explicit: reorderEnabled,
    },
    create_destination: 'lark-cli default location; folder-level placement is not enforced by this bridge policy',
    audit_entries: policy.audit.length,
    recent_audit: recentAudit,
  };
}

/** Authorize and synchronously enqueue one task under the same local policy lock. */
export function dispatchFeishuDocxDelegatedOperation(action, doc, requestDigest, dispatch, {
  policyPath = FEISHU_DOCX_DELEGATION_POLICY_PATH,
  lockPath = policyPath === FEISHU_DOCX_DELEGATION_POLICY_PATH
    ? FEISHU_DOCX_DELEGATION_LOCK_PATH : `${policyPath}.lock`,
} = {}) {
  if (!['edit', 'delete', 'reorder'].includes(action)
    || typeof requestDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(requestDigest)
    || typeof dispatch !== 'function') return fail('invalid_input');
  const parsedDoc = parseFeishuDocxUrl(doc);
  if (!parsedDoc || parsedDoc.url !== doc) return fail('invalid_input');
  const lock = withPolicyLock(lockPath);
  if (!lock.ok) return fail(lock.error || 'delegation_in_progress');
  try {
    let policy;
    try { policy = readPolicy(policyPath); } catch { return fail('delegation_policy_invalid'); }
    if (!authorized(policy, action, { doc })) return fail('delegation_scope_denied');

    appendAudit(policy, {
      event: 'operation_dispatch_started', action, target: parsedDoc.url, request_sha256: requestDigest,
    });
    try { writePolicy(policyPath, policy); } catch { return fail('delegation_audit_failed'); }

    let result;
    try { result = dispatch({ policy_revision: policy.revision }); } catch {
      appendAudit(policy, {
        event: 'operation_dispatch_failed', action, target: parsedDoc.url, request_sha256: requestDigest,
      });
      try { writePolicy(policyPath, policy); } catch {}
      return fail('delegation_dispatch_failed');
    }
    const response = {
      ...result,
      authorization: 'standing_delegation',
      feishu_approval_required: false,
      policy_revision: policy.revision,
      request_sha256: requestDigest,
    };
    appendAudit(policy, {
      event: result?.ok === true ? 'operation_dispatch_accepted' : 'operation_dispatch_rejected',
      action,
      target: parsedDoc.url,
      request_sha256: requestDigest,
      ...(typeof result?.task_id === 'string' ? { task_id: result.task_id } : {}),
      outcome: result?.ok === true ? 'accepted' : (result?.error || 'rejected'),
    });
    try { writePolicy(policyPath, policy); } catch {
      // The task may already be queued. Preserve that fact and report the audit gap
      // instead of implying the dispatch was rolled back.
      return { ...response, audit_status: 'dispatch_record_failed' };
    }
    return response;
  } finally {
    lock.release();
  }
}

/** Policy management is used by the local interactive CLI only, never by MCP tools. */
export function updateFeishuDocxDelegation(action, {
  doc,
  confirmationPhrase,
  policyPath = FEISHU_DOCX_DELEGATION_POLICY_PATH,
  lockPath = policyPath === FEISHU_DOCX_DELEGATION_POLICY_PATH
    ? FEISHU_DOCX_DELEGATION_LOCK_PATH : `${policyPath}.lock`,
} = {}) {
  const allowed = Object.keys(CONFIRMATION_PHRASES);
  if (!allowed.includes(action)) return fail('invalid_input');
  if (!stdin.isTTY || !stdout.isTTY || confirmationPhrase !== CONFIRMATION_PHRASES[action]) {
    return fail('interactive_confirmation_required');
  }
  const parsedDoc = action.endsWith('append') && doc ? parseFeishuDocxUrl(doc) : null;
  if (action.endsWith('append') && !parsedDoc) return fail('invalid_input');
  const lock = withPolicyLock(lockPath);
  if (!lock.ok) return fail(lock.error || 'delegation_in_progress');
  try {
    let policy;
    try { policy = readPolicy(policyPath); } catch { return fail('delegation_policy_invalid'); }
    if (action === 'grant-create') policy.grants.create = true;
    if (action === 'revoke-create') policy.grants.create = false;
    if (action === 'grant-append-explicit') policy.grants.append_explicit = true;
    if (action === 'revoke-append-explicit') policy.grants.append_explicit = false;
    if (action === 'grant-edit-explicit') policy.grants.edit_explicit = true;
    if (action === 'revoke-edit-explicit') policy.grants.edit_explicit = false;
    if (action === 'grant-delete-explicit') policy.grants.delete_explicit = true;
    if (action === 'revoke-delete-explicit') policy.grants.delete_explicit = false;
    if (action === 'grant-reorder-explicit') policy.grants.reorder_explicit = true;
    if (action === 'revoke-reorder-explicit') policy.grants.reorder_explicit = false;
    if (action === 'grant-append' && !policy.grants.append_docs.includes(parsedDoc.url)) {
      policy.grants.append_docs.push(parsedDoc.url);
      policy.grants.append_docs.sort();
    }
    if (action === 'revoke-append') policy.grants.append_docs = policy.grants.append_docs.filter((url) => url !== parsedDoc.url);
    if (action === 'revoke-all') policy.grants = {
      create: false, append_explicit: false, append_docs: [],
      edit_explicit: false, delete_explicit: false, reorder_explicit: false,
    };
    policy.revision += 1;
    appendAudit(policy, { event: action, target: parsedDoc?.url || null });
    try { writePolicy(policyPath, policy); } catch { return fail('delegation_audit_failed'); }
    return getFeishuDocxDelegationStatus({ policyPath });
  } finally {
    lock.release();
  }
}

export function createFeishuDocxDelegated(input, options = {}) {
  return executeDelegated('create', input, options);
}

export function appendFeishuDocxDelegated(input, options = {}) {
  return executeDelegated('append', input, options);
}
