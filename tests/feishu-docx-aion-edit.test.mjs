import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MCP_TOOLS, callTool, handleRpc } from '../src/mcp.mjs';
import {
  FEISHU_DOCX_EDIT_PROJECT_KEY,
  getFeishuDocxAionEditStatus,
  normalizeFeishuDocxAionEditInput,
  submitFeishuDocxAionEdit,
} from '../src/feishu-docx-aion-edit.mjs';

const DOC_URL = 'https://example.feishu.cn/docx/doxcnEditDoc123';
const CONVERSATION_ID = 'conversationFake123';

function input(operation, overrides = {}) {
  const common = {
    doc_url: DOC_URL,
    operation,
    expected_original: 'Original exact text',
    idempotency_key: `edit-${operation}-001`,
  };
  if (operation === 'replace_text') Object.assign(common, {
    target_block_id: 'blkcnOriginal123', replacement_text: 'Corrected text',
  });
  if (operation === 'replace_section') Object.assign(common, {
    target_heading: 'Results', replacement_markdown: '## Results\n\nCorrected prose.',
  });
  if (operation === 'delete_section') Object.assign(common, { target_heading: 'Obsolete' });
  if (operation === 'reorder_section') Object.assign(common, {
    target_heading: 'Methods', destination_heading: 'Introduction',
  });
  return { ...common, ...overrides };
}

async function fixture(t, grants = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-docx-aion-edit-'));
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const policyPath = path.join(root, '.bridge', 'policy.json');
  await fs.mkdir(path.dirname(policyPath), { recursive: true, mode: 0o700 });
  await fs.chmod(path.dirname(policyPath), 0o700);
  const policy = {
    version: 3,
    revision: 4,
    grants: {
      create: false,
      append_explicit: false,
      append_docs: [],
      edit_explicit: grants.edit === true,
      delete_explicit: grants.delete === true,
      reorder_explicit: grants.reorder === true,
    },
    audit: [],
  };
  await fs.writeFile(policyPath, JSON.stringify(policy), { mode: 0o600 });
  await fs.chmod(policyPath, 0o600);

  const sessions = grants.noSession ? [] : [{
    project_key: FEISHU_DOCX_EDIT_PROJECT_KEY,
    workspace: process.cwd(),
    agent: 'codex',
    state: 'ready',
    conversation_id: CONVERSATION_ID,
  }];
  const tasks = new Map();
  const calls = [];
  const manager = {
    store: {
      listProjectSessions: (projectKey, workspace) => sessions.filter((session) =>
        session.project_key === projectKey && session.workspace === workspace),
      get: (taskId) => tasks.get(taskId) || null,
    },
    submit(options) {
      calls.push(options);
      const previous = [...tasks.values()].find((task) => task.idempotency_key === options.idempotency_key);
      if (previous) return { task: previous, duplicate: true };
      const task = {
        id: `task_edit_${tasks.size + 1}`,
        idempotency_key: options.idempotency_key,
        status: 'queued',
        prompt: options.prompt,
        conversation_id: options.conversation_id,
        project_key: options.project_key,
        backend: options.backend,
        error: null,
        summary: null,
      };
      tasks.set(task.id, task);
      return { task, duplicate: false };
    },
    async waitForTerminal(taskId) { return tasks.get(taskId); },
  };
  return { root, policyPath, manager, tasks, calls };
}

function verifiedResult(operation, overrides = {}) {
  return JSON.stringify({
    bridge_docx_edit_result: 1,
    status: 'verified',
    operation,
    write_calls: 1,
    changed: true,
    before_revision: 10,
    after_revision: 11,
    readback_verified: true,
    non_target_preserved: true,
    resource_blocks_unchanged: true,
    error_code: null,
    ...overrides,
  });
}

test('edit protocol validates all four operations and rejects ambiguous or unsafe inputs', () => {
  for (const operation of ['replace_text', 'replace_section', 'delete_section', 'reorder_section']) {
    const checked = normalizeFeishuDocxAionEditInput(input(operation));
    assert.equal(checked.error, undefined, operation);
    assert.equal(checked.normalized.operation, operation);
    assert.match(checked.digest, /^[a-f0-9]{64}$/u);
  }

  for (const candidate of [
    input('replace_text', { doc_url: 'https://feishu.cn.evil.example/docx/doxcnEditDoc123' }),
    input('replace_text', { doc_url: 'http://example.feishu.cn/docx/doxcnEditDoc123' }),
    input('replace_text', { doc_url: undefined }),
    input('replace_text', { target_block_id: 'not valid' }),
    input('replace_section', { replacement_markdown: '## Results\n\n- resource container' }),
    input('replace_section', { replacement_markdown: '## Results\n\n| A | B |' }),
    input('replace_section', { target_occurrence: 0 }),
    input('delete_section', { replacement_markdown: 'should not be accepted' }),
    input('reorder_section', { destination_heading: 'Methods' }),
    input('reorder_section', { target_occurrence: 2, destination_heading: 'Methods', destination_occurrence: 2 }),
    { ...input('replace_text'), approval_confirmed: true },
  ]) {
    assert.equal(normalizeFeishuDocxAionEditInput(candidate).error, 'invalid_input');
  }
});

test('all edit actions are denied before Aion dispatch until their independent grant is enabled', async (t) => {
  const f = await fixture(t);
  for (const operation of ['replace_text', 'replace_section', 'delete_section', 'reorder_section']) {
    const denied = submitFeishuDocxAionEdit(input(operation), {
      manager: f.manager, policyPath: f.policyPath,
    });
    assert.equal(denied.error, 'delegation_scope_denied', operation);
    assert.equal(denied.source, 'bridge');
  }
  assert.equal(f.calls.length, 0);

  const disabled = submitFeishuDocxAionEdit(input('replace_text'), {
    manager: f.manager, policyPath: f.policyPath,
  });
  assert.equal(disabled.error, 'delegation_scope_denied');
});

test('edit, delete, and reorder grants stay separate and dispatch only to the existing bound Aion session', async (t) => {
  const f = await fixture(t, { edit: true });
  const replace = submitFeishuDocxAionEdit(input('replace_text'), {
    manager: f.manager, policyPath: f.policyPath,
  });
  const section = submitFeishuDocxAionEdit(input('replace_section'), {
    manager: f.manager, policyPath: f.policyPath,
  });
  const deletion = submitFeishuDocxAionEdit(input('delete_section'), {
    manager: f.manager, policyPath: f.policyPath,
  });
  const reorder = submitFeishuDocxAionEdit(input('reorder_section'), {
    manager: f.manager, policyPath: f.policyPath,
  });

  assert.equal(replace.ok, true);
  assert.equal(section.ok, true);
  assert.equal(replace.accepted, true);
  assert.equal(replace.verification, 'pending');
  assert.equal(replace.aionui_approval_may_be_required, true);
  assert.equal(deletion.error, 'delegation_scope_denied');
  assert.equal(reorder.error, 'delegation_scope_denied');
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].project_key, FEISHU_DOCX_EDIT_PROJECT_KEY);
  assert.equal(f.calls[0].conversation_id, CONVERSATION_ID);
  assert.equal(f.calls[0].workspace, process.cwd());
  assert.equal(f.calls[0].backend, 'aionui');
  assert.equal(f.calls[0].agent, 'codex');
  assert.match(f.calls[0].prompt, /REQUEST_JSON=/u);
  assert.match(f.calls[0].prompt, /block_replace/u);
  assert.match(f.calls[0].prompt, /禁止 overwrite/u);
  assert.doesNotMatch(f.calls[0].prompt, /"doc_token"/u);
  assert.equal([...f.tasks.values()][0].prompt, f.calls[0].prompt);
  const audit = JSON.parse(await fs.readFile(f.policyPath, 'utf8')).audit;
  assert.equal(audit.filter(({ event }) => event === 'operation_dispatch_started').length, 2);
  assert.equal(audit.filter(({ event }) => event === 'operation_dispatch_accepted').length, 2);
  assert.equal(JSON.stringify(audit).includes('Corrected text'), false);

  const unbound = await fixture(t, { edit: true, noSession: true });
  t.after(async () => fs.rm(unbound.root, { recursive: true, force: true }));
  const missing = submitFeishuDocxAionEdit(input('replace_text'), {
    manager: unbound.manager, policyPath: unbound.policyPath,
  });
  assert.equal(missing.error, 'aion_session_unavailable');
  assert.equal(unbound.calls.length, 0);
  assert.equal(unbound.tasks.size, 0);
});

test('delete and reorder are separately grantable but still reject malformed requests before enqueue', async (t) => {
  const f = await fixture(t, { delete: true, reorder: true });
  assert.equal(submitFeishuDocxAionEdit(input('delete_section'), {
    manager: f.manager, policyPath: f.policyPath,
  }).ok, true);
  assert.equal(submitFeishuDocxAionEdit(input('reorder_section'), {
    manager: f.manager, policyPath: f.policyPath,
  }).ok, true);
  const before = f.calls.length;
  const malformed = submitFeishuDocxAionEdit(input('delete_section', { target_heading: '' }), {
    manager: f.manager, policyPath: f.policyPath,
  });
  assert.equal(malformed.error, 'invalid_input');
  assert.equal(f.calls.length, before);
  assert.match(f.calls[0].prompt, /block_delete/u);
  assert.match(f.calls[1].prompt, /block_move_after/u);
});

test('same idempotency request reuses the task, conflicting reuse is rejected, and revoke blocks future dispatch', async (t) => {
  const f = await fixture(t, { edit: true });
  const request = input('replace_text');
  const first = submitFeishuDocxAionEdit(request, { manager: f.manager, policyPath: f.policyPath });
  const duplicate = submitFeishuDocxAionEdit(request, { manager: f.manager, policyPath: f.policyPath });
  assert.equal(first.ok, true);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.task_id, first.task_id);
  assert.equal(f.calls.length, 2); // Bridge checks the same idempotent task through TaskManager.

  const conflict = submitFeishuDocxAionEdit({ ...request, replacement_text: 'different content' }, {
    manager: f.manager, policyPath: f.policyPath,
  });
  assert.equal(conflict.error, 'idempotency_conflict');
  assert.equal(f.calls.length, 3);

  const policy = JSON.parse(await fs.readFile(f.policyPath, 'utf8'));
  policy.grants.edit_explicit = false;
  policy.revision += 1;
  await fs.writeFile(f.policyPath, JSON.stringify(policy), { mode: 0o600 });
  await fs.chmod(f.policyPath, 0o600);
  const afterRevoke = submitFeishuDocxAionEdit({ ...request, idempotency_key: 'new-after-revoke' }, {
    manager: f.manager, policyPath: f.policyPath,
  });
  assert.equal(afterRevoke.error, 'delegation_scope_denied');
  assert.equal(f.calls.length, 3);
});

test('only a matching Aion completion contract with full readback and preservation verifies success', async (t) => {
  const f = await fixture(t, { edit: true });
  const submitted = submitFeishuDocxAionEdit(input('replace_section'), {
    manager: f.manager, policyPath: f.policyPath,
  });
  const task = f.tasks.get(submitted.task_id);
  task.status = 'completed';
  task.summary = verifiedResult('replace_section');
  const verified = await getFeishuDocxAionEditStatus(task.id, { manager: f.manager });
  assert.equal(verified.verified, true);
  assert.equal(verified.readback_verified, true);
  assert.equal(verified.non_target_preserved, true);
  assert.equal(verified.resource_blocks_unchanged, true);
  assert.equal(verified.after_revision, 11);

  task.summary = verifiedResult('delete_section');
  const mismatchedOperation = await getFeishuDocxAionEditStatus(task.id, { manager: f.manager });
  assert.equal(mismatchedOperation.verified, false);
  assert.equal(mismatchedOperation.error_code, 'edit_result_unverified');

  task.summary = verifiedResult('replace_section', { resource_blocks_unchanged: false });
  const resourceMismatch = await getFeishuDocxAionEditStatus(task.id, { manager: f.manager });
  assert.equal(resourceMismatch.verified, false);

  task.summary = 'Aion returned an unstructured completion message';
  const missingContract = await getFeishuDocxAionEditStatus(task.id, { manager: f.manager });
  assert.equal(missingContract.verified, false);
  assert.equal(missingContract.summary_contract_valid, false);
});

test('failed, timed-out, unknown, and non-contract results are never reported as changed successfully', async (t) => {
  const f = await fixture(t, { edit: true });
  const submitted = submitFeishuDocxAionEdit(input('replace_text'), {
    manager: f.manager, policyPath: f.policyPath,
  });
  const task = f.tasks.get(submitted.task_id);
  task.status = 'failed';
  task.error = 'fake failure';
  const failed = await getFeishuDocxAionEditStatus(task.id, { manager: f.manager });
  assert.equal(failed.terminal, true);
  assert.equal(failed.verified, false);
  assert.equal(failed.error_code, 'aion_task_failed');

  task.status = 'timeout';
  const timedOut = await getFeishuDocxAionEditStatus(task.id, { manager: f.manager });
  assert.equal(timedOut.terminal, true);
  assert.equal(timedOut.verified, false);
});

test('MCP registers the dispatch/status pair and routes them without enabling grants from tool arguments', async (t) => {
  const f = await fixture(t, { edit: true });
  const editTool = MCP_TOOLS.find(({ name }) => name === 'feishu_docx_delegated_edit');
  const statusTool = MCP_TOOLS.find(({ name }) => name === 'feishu_docx_aion_edit_status');
  assert.ok(editTool && statusTool);
  assert.equal(editTool.inputSchema.additionalProperties, false);
  assert.match(statusTool.description, /Bridge.*不独立读取飞书/u);
  assert.equal(Object.hasOwn(editTool.inputSchema.properties, 'grant'), false);
  assert.equal(Object.hasOwn(editTool.inputSchema.properties, 'approval_confirmed'), false);
  const listed = await handleRpc({ jsonrpc: '2.0', id: 7, method: 'tools/list' }, {});
  assert.ok(listed.result.tools.some(({ name }) => name === 'feishu_docx_delegated_edit'));
  assert.ok(listed.result.tools.some(({ name }) => name === 'feishu_docx_aion_edit_status'));

  const submit = await callTool('feishu_docx_delegated_edit', input('replace_text'), {
    manager: f.manager,
    feishuDocxAionEditApi: { policyPath: f.policyPath },
  });
  assert.equal(submit.structuredContent.ok, true);
  const task = f.tasks.get(submit.structuredContent.task_id);
  task.status = 'completed';
  task.summary = verifiedResult('replace_text');
  const status = await callTool('feishu_docx_aion_edit_status', { task_id: task.id }, { manager: f.manager });
  assert.equal(status.structuredContent.verified, true);

  const initialize = await handleRpc({ jsonrpc: '2.0', id: 8, method: 'initialize', params: {} }, {});
  assert.match(initialize.result.instructions, /Aion 会话调用本机 lark-doc skill/u);
  assert.match(initialize.result.instructions, /不绕过 AionUi\/macOS\/Keychain/u);
});
