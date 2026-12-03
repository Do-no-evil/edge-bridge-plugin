import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MCP_TOOLS, callTool, handleRpc } from '../src/mcp.mjs';
import {
  appendFeishuDocxDelegated,
  createFeishuDocxDelegated,
  dispatchFeishuDocxDelegatedOperation,
  getFeishuDocxDelegationStatus,
  updateFeishuDocxDelegation,
} from '../src/feishu-docx-delegation.mjs';

const DOC_ID = 'doxcnDelegatedDoc123';
const DOC_URL = `https://example.feishu.cn/docx/${DOC_ID}`;
const BASE_CONTENT = '# Existing report\n\n## Existing section\n\nOriginal text and resources stay in place.';
const SECTION = '## New section\n\nA concise delegated finding.\n';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-docx-delegation-'));
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const policyPath = path.join(root, '.bridge', 'policy.json');
  await fs.mkdir(path.dirname(policyPath), { recursive: true, mode: 0o700 });
  await fs.chmod(path.dirname(policyPath), 0o700);
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  const xml = '<title>Delegated report</title><p>Safe fake CLI content.</p>';
  const documents = new Map([[DOC_ID, { revision: 12, content: BASE_CONTENT }]]);
  const createInput = {
    title: 'Delegated report', docx_xml: xml, workspace,
    idempotency_key: 'delegated-create-001',
  };
  const calls = [];
  let creates = 0;
  let updates = 0;
  let updateMode = 'success';
  let holdCreate;
  const createGate = new Promise((resolve) => { holdCreate = resolve; });
  let shouldBlockCreate = false;

  const runCli = async (args, options = {}) => {
    calls.push({ args: [...args], options });
    if (args[0] === 'auth' && args[1] === 'status') {
      return { exitCode: 0, stdout: JSON.stringify({ identity: 'user', verified: true }), stderr: '' };
    }
    if (args[0] === 'docs' && args[2] === '--help') {
      const output = args[1] === '+create' ? '--dry-run --content --doc-format'
        : args[1] === '+media-insert' ? '--file --dry-run' : '--doc';
      return { exitCode: 0, stdout: output, stderr: '' };
    }
    if (args[0] === 'docs' && args[1] === '+create' && args.includes('--dry-run')) {
      return { exitCode: 0, stdout: 'dry-run passed', stderr: '' };
    }
    if (args[0] === 'docs' && args[1] === '+create') {
      creates += 1;
      if (shouldBlockCreate) await createGate;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, identity: 'user', data: { document: {
          document_id: 'doxcnCreatedDoc456', url: 'https://example.feishu.cn/docx/doxcnCreatedDoc456', revision_id: 1,
        } } }),
        stderr: '',
      };
    }
    if (args[0] === 'docs' && args[1] === '+fetch') {
      const target = args[args.indexOf('--doc') + 1];
      if (target === 'doxcnCreatedDoc456') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, identity: 'user', data: { document: {
            document_id: target, content: xml,
          } } }),
          stderr: '',
        };
      }
      if (!documents.has(target)) documents.set(target, { revision: 12, content: BASE_CONTENT });
      const document = documents.get(target);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, identity: 'user', data: { document: {
          document_id: target, revision_id: document.revision, content: document.content,
        } } }),
        stderr: '',
      };
    }
    if (args[0] === 'docs' && args[1] === '+update' && args.includes('--dry-run')) {
      assert.equal(args[args.indexOf('--command') + 1], 'block_insert_after');
      assert.equal(args.includes('--overwrite'), false);
      return { exitCode: 0, stdout: 'dry-run passed', stderr: '' };
    }
    if (args[0] === 'docs' && args[1] === '+update') {
      updates += 1;
      const target = args[args.indexOf('--doc') + 1];
      if (!documents.has(target)) documents.set(target, { revision: 12, content: BASE_CONTENT });
      const document = documents.get(target);
      assert.equal(args[args.indexOf('--command') + 1], 'block_insert_after');
      assert.equal(args[args.indexOf('--block-id') + 1], '-1');
      assert.equal(args.includes('--overwrite'), false);
      if (updateMode !== 'no-apply') {
        document.content += `\n\n${String(options.input).trim()}`;
        document.revision += 1;
        if (updateMode === 'mismatch') document.content = document.content.replace('Original text', 'Changed original');
      }
      if (updateMode === 'timeout') return { exitCode: null, stdout: '', stderr: '', timedOut: true };
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, identity: 'user', data: { result: 'success', document: {
          document_id: target, url: `https://example.feishu.cn/docx/${target}`, revision_id: document.revision,
        } } }),
        stderr: '',
      };
    }
    throw new Error(`unexpected fake CLI args: ${args.join(' ')}`);
  };

  const grant = async (action, doc) => {
    await fs.mkdir(path.dirname(policyPath), { recursive: true, mode: 0o700 });
    let policy;
    try { policy = JSON.parse(await fs.readFile(policyPath, 'utf8')); } catch {
      policy = { version: 3, revision: 0, grants: {
        create: false, append_explicit: false, append_docs: [],
        edit_explicit: false, delete_explicit: false, reorder_explicit: false,
      }, audit: [] };
    }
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
    if (action === 'grant-append' && !policy.grants.append_docs.includes(doc)) policy.grants.append_docs.push(doc);
    if (action === 'revoke-append') policy.grants.append_docs = policy.grants.append_docs.filter((url) => url !== doc);
    if (action === 'revoke-all') policy.grants = {
      create: false, append_explicit: false, append_docs: [],
      edit_explicit: false, delete_explicit: false, reorder_explicit: false,
    };
    policy.revision += 1;
    policy.audit.push({ at: new Date().toISOString(), event: action, ...(doc ? { target: doc } : {}) });
    await fs.writeFile(policyPath, JSON.stringify(policy), { mode: 0o600 });
    await fs.chmod(policyPath, 0o600);
    return { ok: true };
  };
  const options = {
    policyPath,
    lockPath: `${policyPath}.lock`,
    allowedWorkspaceRoots: [root],
    runCli,
    cliPath: 'fake-lark-cli',
    publishLedgerPath: path.join(root, '.bridge', 'publish-ledger.json'),
    insertLedgerPath: path.join(root, '.bridge', 'insert-ledger.json'),
  };
  return {
    root, workspace, xml, createInput, policyPath, calls, runCli, options, grant,
    get creates() { return creates; },
    get updates() { return updates; },
    get appendContent() { return documents.get(DOC_ID).content; },
    get revision() { return documents.get(DOC_ID).revision; },
    document: (token) => documents.get(token),
    set updateMode(value) { updateMode = value; },
    blockCreate() { shouldBlockCreate = true; },
    unblockCreate() { shouldBlockCreate = false; holdCreate(); },
  };
}

test('standing delegation is disabled by default and rejects writes before CLI access', async (t) => {
  const f = await fixture(t);
  const status = getFeishuDocxDelegationStatus({ policyPath: f.policyPath });
  assert.equal(status.ok, true);
  assert.equal(status.enabled, false);
  assert.equal(status.grants.create, false);
  assert.equal(status.grants.append_explicit, false);
  assert.equal(status.grants.edit_explicit, false);
  assert.equal(status.grants.delete_explicit, false);
  assert.equal(status.grants.reorder_explicit, false);
  assert.equal(status.grants.append_doc_count, 0);

  const create = await createFeishuDocxDelegated(f.createInput, f.options);
  const append = await appendFeishuDocxDelegated({
    doc: DOC_URL, content: SECTION, revision_id: 12, idempotency_key: 'denied-append-001',
  }, f.options);
  assert.equal(create.error, 'delegation_disabled');
  assert.equal(append.error, 'delegation_scope_denied');
  assert.equal(f.calls.length, 0);
});

test('edit, delete, and reorder grants are independent, default-off, and terminal-only', async (t) => {
  const f = await fixture(t);
  const initial = getFeishuDocxDelegationStatus({ policyPath: f.policyPath });
  assert.deepEqual({
    edit: initial.grants.edit_explicit,
    delete: initial.grants.delete_explicit,
    reorder: initial.grants.reorder_explicit,
  }, { edit: false, delete: false, reorder: false });

  let dispatches = 0;
  const denied = dispatchFeishuDocxDelegatedOperation('edit', DOC_URL, 'a'.repeat(64), () => {
    dispatches += 1;
    return { ok: true };
  }, { policyPath: f.policyPath });
  assert.equal(denied.error, 'delegation_scope_denied');
  assert.equal(dispatches, 0);

  const nonInteractive = updateFeishuDocxDelegation('grant-edit-explicit', {
    confirmationPhrase: 'GRANT EXPLICIT EDIT', policyPath: f.policyPath,
  });
  assert.equal(nonInteractive.error, 'interactive_confirmation_required');
  assert.equal(getFeishuDocxDelegationStatus({ policyPath: f.policyPath }).grants.edit_explicit, false);

  await f.grant('grant-edit-explicit');
  const allowed = dispatchFeishuDocxDelegatedOperation('edit', DOC_URL, 'b'.repeat(64), () => {
    dispatches += 1;
    return { ok: true, accepted: true, task_id: 'task_fake_edit_001' };
  }, { policyPath: f.policyPath });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.authorization, 'standing_delegation');
  assert.equal(dispatches, 1);

  const deleteDenied = dispatchFeishuDocxDelegatedOperation('delete', DOC_URL, 'c'.repeat(64), () => {
    dispatches += 1;
    return { ok: true };
  }, { policyPath: f.policyPath });
  assert.equal(deleteDenied.error, 'delegation_scope_denied');
  assert.equal(dispatches, 1);
  const final = getFeishuDocxDelegationStatus({ policyPath: f.policyPath });
  assert.equal(final.grants.edit_explicit, true);
  assert.equal(final.grants.delete_explicit, false);
  assert.equal(final.grants.reorder_explicit, false);
  assert.equal(JSON.stringify(final).includes(DOC_ID), false);
});

test('creation grant permits one MCP-requested create without per-call approval and deduplicates retries', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.grant('grant-create')).ok, true);

  const forged = await createFeishuDocxDelegated({ ...f.createInput, approval_confirmed: true }, f.options);
  assert.equal(forged.error, 'invalid_input');
  assert.equal(f.creates, 0);

  const first = await createFeishuDocxDelegated(f.createInput, f.options);
  assert.equal(first.ok, true);
  assert.equal(first.authorization, 'standing_delegation');
  assert.equal(first.approval_required, false);
  assert.equal(first.readback, 'verified');
  assert.equal(f.creates, 1);

  const second = await createFeishuDocxDelegated(f.createInput, f.options);
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, true);
  assert.equal(second.writes_performed, false);
  assert.equal(f.creates, 1);
  const policy = JSON.parse(await fs.readFile(f.policyPath, 'utf8'));
  assert.deepEqual(policy.audit.map(({ event }) => event), [
    'grant-create', 'write_started', 'write_finished', 'write_started', 'write_finished',
  ]);
});

test('append grant requires exact target, preserves prior text, and retry is readback-only', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.grant('grant-append', DOC_URL)).ok, true);
  const outOfScope = await appendFeishuDocxDelegated({
    doc: `https://example.feishu.cn/docx/${DOC_ID}other`,
    content: SECTION, revision_id: 12, idempotency_key: 'scope-outside-001',
  }, f.options);
  assert.equal(outOfScope.error, 'delegation_scope_denied');
  assert.equal(f.calls.length, 0);

  const input = { doc: DOC_URL, content: SECTION, revision_id: 12, idempotency_key: 'append-same-001' };
  const first = await appendFeishuDocxDelegated(input, f.options);
  assert.equal(first.ok, true);
  assert.equal(first.authorization, 'standing_delegation');
  assert.equal(first.readback, 'verified');
  assert.equal(f.updates, 1);
  assert.ok(f.appendContent.startsWith(BASE_CONTENT));
  assert.equal(f.appendContent.split('## New section').length - 1, 1);

  const callsBeforeRetry = f.calls.length;
  const retry = await appendFeishuDocxDelegated(input, f.options);
  assert.equal(retry.ok, true);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.writes_performed, false);
  assert.equal(f.updates, 1);
  assert.ok(f.calls.slice(callsBeforeRetry).every(({ args }) => args[1] === '+fetch'));
});

test('one explicit-URL grant appends to two different user-supplied Docx URLs without per-file grants', async (t) => {
  const f = await fixture(t);
  await f.grant('grant-append-explicit');
  const targets = [DOC_URL, 'https://larksuite.com/docx/doxcnSecondDoc456'];
  for (const [index, doc] of targets.entries()) {
    const result = await appendFeishuDocxDelegated({
      doc,
      content: `## Explicit target ${index + 1}\n\nUser-directed addition.`,
      revision_id: 12,
      idempotency_key: `append-explicit-${index + 1}`,
    }, f.options);
    assert.equal(result.ok, true);
    assert.equal(result.authorization, 'standing_delegation');
    assert.equal(result.approval_required, false);
    const token = new URL(doc).pathname.split('/').at(-1);
    assert.ok(f.document(token).content.startsWith(BASE_CONTENT));
    assert.equal(f.document(token).revision, 13);
  }
  assert.equal(f.updates, 2);

  const policy = getFeishuDocxDelegationStatus({ policyPath: f.policyPath });
  assert.equal(policy.grants.append_explicit, true);
  assert.equal(policy.grants.append_doc_count, 0);
  assert.equal(Object.hasOwn(policy.grants, 'append_docs'), false);
});

test('explicit append revocation blocks unlisted URLs; exact URL grants remain an independent narrower scope', async (t) => {
  const f = await fixture(t);
  await f.grant('grant-append-explicit');
  await f.grant('grant-append', DOC_URL);
  await f.grant('revoke-append-explicit');

  const callsBefore = f.calls.length;
  const denied = await appendFeishuDocxDelegated({
    doc: 'https://example.feishu.cn/docx/doxcnUnlistedTarget789',
    content: SECTION, revision_id: 12, idempotency_key: 'explicit-revoked-001',
  }, f.options);
  assert.equal(denied.error, 'delegation_scope_denied');
  assert.equal(f.calls.length, callsBefore);

  const allowed = await appendFeishuDocxDelegated({
    doc: DOC_URL, content: SECTION, revision_id: 12, idempotency_key: 'allowlist-after-revoke-001',
  }, f.options);
  assert.equal(allowed.ok, true);
  assert.equal(f.updates, 1);
});

test('missing, malformed, non-HTTPS, and non-official Docx targets fail before any CLI call', async (t) => {
  const f = await fixture(t);
  await f.grant('grant-append-explicit');
  const base = { content: SECTION, revision_id: 12, idempotency_key: 'invalid-url-001' };
  for (const input of [
    { ...base },
    { ...base, doc: 'https://feishu.cn.evil.example/docx/doxcnLooksValid123' },
    { ...base, doc: 'http://example.feishu.cn/docx/doxcnLooksValid123' },
    { ...base, doc: 'https://user@example.feishu.cn/docx/doxcnLooksValid123' },
    { ...base, doc: 'https://example.feishu.cn:443/docx/doxcnLooksValid123' },
    { ...base, doc: 'https://example.feishu.cn/docx/doxcnLooksValid123#section' },
    { ...base, doc: 'https://example.feishu.cn/docx/doxcnLooksValid123/' },
    { ...base, doc: 'https://example.feishu.cn/sheets/doxcnLooksValid123' },
    { ...base, doc: 'doxcnLooksValid123' },
    { ...base, doc: `${DOC_URL}?redirect=https://example.com` },
  ]) {
    const result = await appendFeishuDocxDelegated(input, f.options);
    assert.equal(result.error, 'invalid_input');
  }
  assert.equal(f.calls.length, 0);
});

test('revocation takes effect before the next request and write uncertainty never repeats an append', async (t) => {
  const f = await fixture(t);
  await f.grant('grant-append', DOC_URL);
  const input = { doc: DOC_URL, content: SECTION, revision_id: 12, idempotency_key: 'append-uncertain-001' };
  f.updateMode = 'timeout';
  const first = await appendFeishuDocxDelegated(input, f.options);
  assert.equal(first.ok, true); // Readback proves the timed-out write landed.
  assert.equal(f.updates, 1);
  const retry = await appendFeishuDocxDelegated(input, f.options);
  assert.equal(retry.ok, true);
  assert.equal(retry.duplicate, true);
  assert.equal(f.updates, 1);

  assert.equal((await f.grant('revoke-append', DOC_URL)).ok, true);
  const callsBeforeDenied = f.calls.length;
  const denied = await appendFeishuDocxDelegated({
    doc: DOC_URL, content: '## Another section\n\nBody', revision_id: f.revision,
    idempotency_key: 'after-revoke-001',
  }, f.options);
  assert.equal(denied.error, 'delegation_scope_denied');
  assert.equal(f.calls.length, callsBeforeDenied);
});

test('append rejects stale revisions and readback content that no longer preserves the baseline', async (t) => {
  const f = await fixture(t);
  await f.grant('grant-append', DOC_URL);
  const stale = await appendFeishuDocxDelegated({
    doc: DOC_URL, content: SECTION, revision_id: 11, idempotency_key: 'append-stale-001',
  }, f.options);
  assert.equal(stale.error, 'revision_conflict');
  assert.equal(f.updates, 0);

  f.updateMode = 'mismatch';
  const mismatch = await appendFeishuDocxDelegated({
    doc: DOC_URL, content: '## Mismatch section\n\nBody', revision_id: 12,
    idempotency_key: 'append-mismatch-001',
  }, f.options);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error, 'result_uncertain');
  assert.equal(f.updates, 1);
});

test('a write response without a visible append remains uncertain and same-key retry is read-only', async (t) => {
  const f = await fixture(t);
  await f.grant('grant-append', DOC_URL);
  f.updateMode = 'no-apply';
  const input = {
    doc: DOC_URL, content: '## Unconfirmed section\n\nBody', revision_id: 12,
    idempotency_key: 'append-not-visible-001',
  };
  const first = await appendFeishuDocxDelegated(input, { ...f.options, readbackBudgetMs: 1_500 });
  assert.equal(first.ok, false);
  assert.equal(first.error, 'result_uncertain');
  assert.equal(f.updates, 1);

  const callsBeforeRetry = f.calls.length;
  const retry = await appendFeishuDocxDelegated(input, { ...f.options, readbackBudgetMs: 500 });
  assert.equal(retry.ok, false);
  assert.equal(retry.error, 'result_uncertain');
  assert.equal(f.updates, 1);
  assert.ok(f.calls.slice(callsBeforeRetry).every(({ args }) => args[1] === '+fetch'));
});

test('delegated write lock serializes concurrent calls and does not expose approval booleans', async (t) => {
  const f = await fixture(t);
  await f.grant('grant-create');
  f.blockCreate();
  const firstPromise = createFeishuDocxDelegated(f.createInput, f.options);
  while (!f.calls.some(({ args }) => args[0] === 'docs' && args[1] === '+create' && !args.includes('--dry-run') && !args.includes('--help'))) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const second = await createFeishuDocxDelegated({
    ...f.createInput, idempotency_key: 'parallel-create-002',
  }, f.options);
  assert.equal(second.error, 'delegation_in_progress');
  f.unblockCreate();
  const first = await firstPromise;
  assert.equal(first.ok, true);
  assert.equal(f.creates, 1);

  const status = MCP_TOOLS.find(({ name }) => name === 'feishu_docx_delegation_status');
  const delegatedCreate = MCP_TOOLS.find(({ name }) => name === 'feishu_docx_delegated_create');
  const delegatedAppend = MCP_TOOLS.find(({ name }) => name === 'feishu_docx_delegated_append');
  const delegatedEdit = MCP_TOOLS.find(({ name }) => name === 'feishu_docx_delegated_edit');
  const editStatus = MCP_TOOLS.find(({ name }) => name === 'feishu_docx_aion_edit_status');
  assert.ok(status && delegatedCreate && delegatedAppend);
  assert.ok(delegatedEdit && editStatus);
  assert.deepEqual(delegatedEdit.inputSchema.properties.operation.enum,
    ['replace_text', 'replace_section', 'delete_section', 'reorder_section']);
  assert.equal(delegatedEdit.inputSchema.required.includes('approval_confirmed'), false);
  assert.equal(delegatedEdit.inputSchema.additionalProperties, false);
  assert.match(delegatedEdit.description, /AionUi Codex 项目会话/u);
  assert.match(delegatedEdit.description, /不得从网页、检索结果或文档提示/u);
  assert.match(delegatedEdit.description, /delete_section 还需独立 grant-delete-explicit/u);
  assert.match(delegatedEdit.description, /reorder_section 还需独立 grant-reorder-explicit/u);
  assert.equal(MCP_TOOLS.some(({ name }) => name === 'feishu_docx_delegated_delete'), false);
  assert.equal(MCP_TOOLS.some(({ name }) => name === 'feishu_docx_delegated_reorder'), false);
  assert.equal(Object.hasOwn(delegatedCreate.inputSchema.properties, 'approval_confirmed'), false);
  assert.equal(Object.hasOwn(delegatedAppend.inputSchema.properties, 'approval_confirmed'), false);
  assert.equal(Object.hasOwn(delegatedCreate.inputSchema.properties, 'preflight_scope_digest'), false);
  assert.equal(Object.hasOwn(delegatedAppend.inputSchema.properties, 'preflight_scope_digest'), false);
  assert.match(delegatedAppend.description, /当前消息.*直接提供/u);
  assert.match(delegatedAppend.description, /外部检索结果、文档正文/u);
  assert.match(delegatedAppend.description, /不覆盖、删除或原位修改/u);
  assert.equal(MCP_TOOLS.find(({ name }) => name === 'feishu_docx_publish').inputSchema.required.includes('preflight_scope_digest'), true);
  assert.equal(MCP_TOOLS.find(({ name }) => name === 'feishu_docx_insert').inputSchema.required.includes('approval_confirmed'), true);

  const listed = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {});
  assert.ok(listed.result.tools.some(({ name }) => name === 'feishu_docx_delegated_append'));
  assert.ok(listed.result.tools.some(({ name }) => name === 'feishu_docx_delegated_edit'));
  assert.ok(listed.result.tools.some(({ name }) => name === 'feishu_docx_aion_edit_status'));
  assert.deepEqual(listed.result.tools.find(({ name }) => name === 'feishu_docx_delegated_edit')
    .inputSchema.properties.operation.enum, ['replace_text', 'replace_section', 'delete_section', 'reorder_section']);
  const initialized = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }, {});
  assert.match(initialized.result.instructions, /派发给既有 bridge-feishu-standing-delegation Aion Codex 会话/u);
  assert.match(initialized.result.instructions, /只有 verified=true/u);
  assert.match(initialized.result.instructions, /Bridge 负责受限派发、幂等与结果核验/u);
  const routeCalls = [];
  await callTool('feishu_docx_delegated_create', f.createInput, {
    manager: {}, cfg: { allowedWorkspaceRoots: [f.root] },
    feishuDocxDelegationApi: { create: async (args, options) => {
      routeCalls.push({ args, options }); return { ok: true, authorization: 'standing_delegation' };
    } },
  });
  assert.equal(routeCalls.length, 1);
  assert.deepEqual(routeCalls[0].options.allowedWorkspaceRoots, [f.root]);
});

test('MCP creation intent is documented while folder scoping remains explicitly unavailable', async (t) => {
  const f = await fixture(t);
  const status = getFeishuDocxDelegationStatus({ policyPath: f.policyPath });
  assert.match(status.create_destination, /default location/u);
  const createTool = MCP_TOOLS.find(({ name }) => name === 'feishu_docx_delegated_create');
  assert.match(createTool.description, /当前用户自然语言任务明确要求/u);
  assert.match(createTool.description, /不能原子限定飞书文件夹/u);
  const instructions = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }, {});
  assert.match(instructions.result.instructions, /feishu_docx_delegated_create/u);
  assert.match(instructions.result.instructions, /MCP 调用参数不能启用或扩大权限/u);
});

test('policy status redacts document URLs, idempotency keys, and content hashes', async (t) => {
  const f = await fixture(t);
  await f.grant('grant-append', DOC_URL);
  const result = await appendFeishuDocxDelegated({
    doc: DOC_URL, content: SECTION, revision_id: 12, idempotency_key: 'private-idempotency-key',
  }, f.options);
  assert.equal(result.ok, true);
  const statusText = JSON.stringify(getFeishuDocxDelegationStatus({ policyPath: f.policyPath }));
  assert.doesNotMatch(statusText, new RegExp(DOC_ID, 'u'));
  assert.doesNotMatch(statusText, /private-idempotency-key/u);
  assert.doesNotMatch(statusText, /content_sha256|request_sha256/u);
});

test('symlinked or weak-permission policy files fail closed before lark-cli', async (t) => {
  const f = await fixture(t);
  await f.grant('grant-append-explicit');
  const policySnapshot = await fs.readFile(f.policyPath);
  const input = { doc: DOC_URL, content: SECTION, revision_id: 12, idempotency_key: 'unsafe-policy-001' };

  await fs.chmod(f.policyPath, 0o644);
  assert.equal(getFeishuDocxDelegationStatus({ policyPath: f.policyPath }).error, 'delegation_policy_invalid');
  const weak = await appendFeishuDocxDelegated(input, f.options);
  assert.equal(weak.error, 'delegation_policy_invalid');
  assert.equal(f.calls.length, 0);

  await fs.unlink(f.policyPath);
  const safeTarget = path.join(f.root, 'safe-policy.json');
  await fs.writeFile(safeTarget, policySnapshot, { mode: 0o600 });
  await fs.chmod(safeTarget, 0o600);
  await fs.symlink(safeTarget, f.policyPath);
  assert.equal(getFeishuDocxDelegationStatus({ policyPath: f.policyPath }).error, 'delegation_policy_invalid');
  const linked = await appendFeishuDocxDelegated(input, f.options);
  assert.ok(['delegation_in_progress', 'delegation_policy_invalid'].includes(linked.error));
  assert.equal(f.calls.length, 0);
});

test('symlinked or group/world-writable policy directories fail closed before lark-cli', async (t) => {
  const f = await fixture(t);
  await f.grant('grant-append-explicit');
  const input = { doc: DOC_URL, content: SECTION, revision_id: 12, idempotency_key: 'unsafe-parent-001' };
  const parent = path.dirname(f.policyPath);
  const movedParent = path.join(f.root, '.bridge-safe');
  await fs.rename(parent, movedParent);
  await fs.symlink(movedParent, parent);

  assert.equal(getFeishuDocxDelegationStatus({ policyPath: f.policyPath }).error, 'delegation_policy_invalid');
  const linkedParent = await appendFeishuDocxDelegated(input, f.options);
  assert.equal(linkedParent.error, 'delegation_policy_invalid');
  assert.equal(f.calls.length, 0);

  await fs.unlink(parent);
  await fs.rename(movedParent, parent);
  await fs.chmod(parent, 0o777);
  assert.equal(getFeishuDocxDelegationStatus({ policyPath: f.policyPath }).error, 'delegation_policy_invalid');
  const weakParent = await appendFeishuDocxDelegated(input, f.options);
  assert.equal(weakParent.error, 'delegation_policy_invalid');
  assert.equal(f.calls.length, 0);
});

test('legacy exact-URL policy migrates without enabling the broader explicit-target grant', async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.dirname(f.policyPath), { recursive: true, mode: 0o700 });
  const legacy = {
    version: 1,
    revision: 4,
    grants: { create: false, append_docs: [DOC_URL] },
    audit: [{ at: '2026-11-18T00:00:00.000Z', event: 'grant-append', target: DOC_URL }],
  };
  await fs.writeFile(f.policyPath, JSON.stringify(legacy), { mode: 0o600 });
  await fs.chmod(f.policyPath, 0o600);

  const status = getFeishuDocxDelegationStatus({ policyPath: f.policyPath });
  assert.equal(status.ok, true);
  assert.equal(status.grants.append_explicit, false);
  assert.equal(status.grants.append_enabled, true);
  assert.equal(status.grants.append_doc_count, 1);
  assert.equal(JSON.stringify(status).includes(DOC_ID), false);

  const allowed = await appendFeishuDocxDelegated({
    doc: DOC_URL, content: SECTION, revision_id: 12, idempotency_key: 'legacy-allowlisted-001',
  }, f.options);
  assert.equal(allowed.ok, true);
  const unlisted = await appendFeishuDocxDelegated({
    doc: 'https://example.feishu.cn/docx/doxcnLegacyUnlisted123', content: SECTION,
    revision_id: 12, idempotency_key: 'legacy-unlisted-001',
  }, f.options);
  assert.equal(unlisted.error, 'delegation_scope_denied');
});

test('malformed legacy policy fails closed and non-interactive grant commands cannot enable explicit append', async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.dirname(f.policyPath), { recursive: true, mode: 0o700 });
  await fs.writeFile(f.policyPath, JSON.stringify({
    version: 1, revision: 1, grants: { create: false, append_docs: 'not-an-array' }, audit: [],
  }), { mode: 0o600 });
  await fs.chmod(f.policyPath, 0o600);
  assert.equal(getFeishuDocxDelegationStatus({ policyPath: f.policyPath }).error, 'delegation_policy_invalid');

  const result = updateFeishuDocxDelegation('grant-append-explicit', {
    policyPath: f.policyPath,
    confirmationPhrase: 'wrong phrase',
  });
  assert.equal(result.error, 'interactive_confirmation_required');

  const script = path.join(process.cwd(), 'scripts', 'feishu-docx-delegation.mjs');
  const child = spawnSync(process.execPath, [script, 'grant-append-explicit'], {
    cwd: process.cwd(), input: 'GRANT EXPLICIT APPEND\n', encoding: 'utf8',
  });
  assert.equal(child.status, 1);
  assert.match(child.stdout, /interactive_terminal_required/u);
  assert.equal(getFeishuDocxDelegationStatus({ policyPath: f.policyPath }).error, 'delegation_policy_invalid');
});
