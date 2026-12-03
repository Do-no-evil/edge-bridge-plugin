import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { MCP_TOOLS, callTool, handleRpc } from '../src/mcp.mjs';
import {
  FEISHU_DOCX_INSERT_TARGET,
  insertFeishuDocxSection,
  preflightFeishuDocxInsert,
} from '../src/feishu-docx-insert.mjs';

const DOC_ID = 'ExampleDocxInsertToken0000000';
const BASE_CONTENT = '# Existing report\n\n## Existing section\n\nOriginal text and resources stay in place.';
const SECTION = '## New section\n\nA concise product finding.\n';
const BASE_REVISION = 7;

async function fixture(t, overrides = {}) {
  const testRoot = path.join(process.cwd(), '.bridge', 'test-fixtures');
  await fs.mkdir(testRoot, { recursive: true });
  const root = await fs.mkdtemp(path.join(testRoot, 'docx-insert-'));
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  let content = BASE_CONTENT;
  let revision = BASE_REVISION;
  let updates = 0;
  let readbacks = 0;
  const readbackSequence = [...(overrides.readbackSequence || [])];
  const calls = [];
  const runCli = async (args, options = {}) => {
    calls.push({ args: [...args], options });
    if (args[0] === 'docs' && args[1] === '+fetch') {
      if (updates > 0) {
        readbacks += 1;
        const step = readbackSequence.shift();
        if (step === 'throw') throw new Error('mock read transport failed');
        if (step === 'failure') return { exitCode: 1, stdout: '', stderr: 'mock read failure' };
        if (step === 'timeout') {
          await new Promise((resolve) => setTimeout(resolve, options.timeoutMs));
          return { exitCode: null, stdout: '', stderr: '', timedOut: true };
        }
        if (step === 'fast-timeout') return { exitCode: null, stdout: '', stderr: '', timedOut: true };
        if (step === 'stale') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, identity: overrides.identity || 'user', data: {
              document: { document_id: DOC_ID, revision_id: BASE_REVISION, content: BASE_CONTENT },
            } }),
            stderr: '',
          };
        }
        if (step && typeof step === 'object') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, identity: overrides.identity || 'user', data: {
              document: {
                document_id: DOC_ID,
                revision_id: step.revision_id ?? revision,
                content: step.content ?? content,
              },
            } }),
            stderr: '',
          };
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          identity: overrides.identity || 'user',
          data: { document: { document_id: DOC_ID, revision_id: revision, content } },
        }),
        stderr: '',
      };
    }
    if (args[0] === 'docs' && args[1] === '+update' && args.includes('--dry-run')) {
      assert.equal(args.includes('--overwrite'), false);
      assert.equal(args.includes('--as') && args[args.indexOf('--as') + 1] === 'user', true);
      assert.equal(args[args.indexOf('--revision-id') + 1], String(BASE_REVISION));
      assert.equal(options.input, SECTION.trim());
      return { exitCode: 0, stdout: 'dry-run passed', stderr: '' };
    }
    if (args[0] === 'docs' && args[1] === '+update') {
      updates += 1;
      assert.equal(args[args.indexOf('--command') + 1], 'block_insert_after');
      assert.equal(args[args.indexOf('--block-id') + 1], '-1');
      assert.equal(args[args.indexOf('--revision-id') + 1], String(BASE_REVISION));
      assert.equal(args.includes('--overwrite'), false);
      assert.equal(options.input, SECTION.trim());
      if (overrides.updateResult) {
        if (overrides.applyUpdateBeforeResult) {
          // Model a server-side append whose CLI response is lost or times out.
          content += `\n\n${options.input}\n${overrides.trailingContent || ''}`;
          revision += 1;
        }
        if (overrides.delayUpdate) {
          await new Promise((resolve) => setTimeout(resolve, options.timeoutMs));
        }
        return overrides.updateResult;
      }
      // Mirror the exact normalized stdin sent by the implementation; the CLI
      // stores one terminal newline after the appended Markdown block.
      content += `\n\n${options.input}\n${overrides.trailingContent || ''}`;
      revision += 1;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          identity: 'user',
          data: { document: { url: FEISHU_DOCX_INSERT_TARGET, revision_id: revision }, result: 'success' },
        }),
        stderr: '',
      };
    }
    throw new Error(`unexpected fake CLI args: ${args.join(' ')}`);
  };
  return {
    root, calls, runCli, get updates() { return updates; }, get readbacks() { return readbacks; },
    setDocument(nextContent, nextRevision = revision + 1) {
      content = nextContent;
      revision = nextRevision;
    },
    input: {
      doc: FEISHU_DOCX_INSERT_TARGET,
      content: SECTION,
      revision_id: BASE_REVISION,
      idempotency_key: 'test-insert-1',
    },
    options: {
      runCli,
      cliPath: 'fake-lark-cli',
      ledgerPath: path.join(root, '.bridge', 'ledger.json'),
      ...(overrides.operationBudgetMs === undefined ? {} : { operationBudgetMs: overrides.operationBudgetMs }),
      ...(overrides.readbackBudgetMs === undefined ? {} : { readbackBudgetMs: overrides.readbackBudgetMs }),
    },
  };
}

test('preflight restricts target, revision, title, and a single Markdown insert', async (t) => {
  const f = await fixture(t);
  const preview = await preflightFeishuDocxInsert(f.input, f.options);
  assert.equal(preview.ok, true);
  assert.equal(preview.identity, 'user');
  assert.equal(preview.current_revision_id, BASE_REVISION);
  assert.equal(preview.insertion, 'append_markdown_section');
  assert.equal(preview.writes_performed, false);
  assert.equal(preview.dry_run, 'passed');
  assert.equal(f.updates, 0);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(({ options }) => options.timeoutMs <= 25_000));

  const wrongTarget = await preflightFeishuDocxInsert({ ...f.input, doc: 'https://example.com/docx/other' }, f.options);
  assert.equal(wrongTarget.error, 'target_not_allowed');
  const stale = await preflightFeishuDocxInsert({ ...f.input, revision_id: BASE_REVISION - 1 }, f.options);
  assert.equal(stale.error, 'revision_conflict');
  assert.equal(f.calls.filter(({ args }) => args[1] === '+update' && args.includes('--dry-run')).length, 1);
});

test('insert requires explicit authorization and exact preflight digest, then verifies one update and deduplicates', async (t) => {
  const f = await fixture(t);
  const denied = await insertFeishuDocxSection({ ...f.input }, f.options);
  assert.equal(denied.error, 'approval_required');
  assert.equal(f.calls.length, 0);

  const preview = await preflightFeishuDocxInsert(f.input, f.options);
  const wrongDigest = await insertFeishuDocxSection({
    ...f.input,
    preflight_scope_digest: '0'.repeat(64),
    approval_confirmed: true,
  }, f.options);
  assert.equal(wrongDigest.error, 'scope_mismatch');
  assert.equal(f.updates, 0);

  const approved = {
    ...f.input,
    preflight_scope_digest: preview.scope_digest,
    approval_confirmed: true,
  };
  const result = await insertFeishuDocxSection(approved, f.options);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.base_revision_id, BASE_REVISION);
  assert.equal(result.revision_id, BASE_REVISION + 1);
  assert.equal(result.readback, 'verified');
  assert.equal(f.updates, 1);
  const writeCall = f.calls.find(({ args }) => args[1] === '+update' && !args.includes('--dry-run'));
  assert.ok(writeCall);
  assert.deepEqual(writeCall.args.slice(0, 5), ['docs', '+update', '--as', 'user', '--doc']);

  const duplicate = await insertFeishuDocxSection(approved, f.options);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.status, 'already_inserted');
  assert.equal(f.updates, 1);
});

test('readback rejects content beyond the exact inserted section', async (t) => {
  const f = await fixture(t, { trailingContent: '\nUnexpected external content.' });
  const preview = await preflightFeishuDocxInsert(f.input, f.options);
  const result = await insertFeishuDocxSection({
    ...f.input,
    preflight_scope_digest: preview.scope_digest,
    approval_confirmed: true,
  }, f.options);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'inserted_readback_unavailable');
  assert.equal(f.updates, 1);
});

test('readback retries a transient fetch exception, then verifies without another insert', async (t) => {
  const f = await fixture(t, { readbackSequence: ['throw'] });
  const preview = await preflightFeishuDocxInsert(f.input, f.options);
  const result = await insertFeishuDocxSection({
    ...f.input,
    preflight_scope_digest: preview.scope_digest,
    approval_confirmed: true,
  }, f.options);
  assert.equal(result.ok, true);
  assert.equal(result.readback, 'verified');
  assert.equal(result.readback_attempts, 2);
  assert.equal(f.updates, 1);
  assert.equal(f.readbacks, 2);
});

test('readback retries a stale revision and accepts only the later matching revision', async (t) => {
  const f = await fixture(t, { readbackSequence: ['stale'] });
  const preview = await preflightFeishuDocxInsert(f.input, f.options);
  const result = await insertFeishuDocxSection({
    ...f.input,
    preflight_scope_digest: preview.scope_digest,
    approval_confirmed: true,
  }, f.options);
  assert.equal(result.ok, true);
  assert.equal(result.revision_id, BASE_REVISION + 1);
  assert.equal(result.readback_attempts, 2);
  assert.equal(f.updates, 1);
});

test('bounded failed readbacks stay unknown and a later same-key call is read-only', async (t) => {
  const f = await fixture(t, { readbackSequence: ['failure', 'failure', 'failure'] });
  const preview = await preflightFeishuDocxInsert(f.input, f.options);
  const approved = { ...f.input, preflight_scope_digest: preview.scope_digest, approval_confirmed: true };
  const first = await insertFeishuDocxSection(approved, f.options);
  assert.equal(first.ok, false);
  assert.equal(first.status, 'inserted_readback_unavailable');
  assert.equal(first.error, 'result_uncertain');
  assert.equal(first.readback_attempts, 3);
  assert.equal(f.updates, 1);
  assert.equal(f.readbacks, 3);

  const later = await insertFeishuDocxSection(approved, f.options);
  assert.equal(later.ok, true);
  assert.equal(later.status, 'already_inserted');
  assert.equal(later.writes_performed, false);
  assert.equal(f.updates, 1);
});

test('readback never accepts mismatched Markdown or duplicate section headings', async (t) => {
  for (const [name, content] of [
    ['mismatched Markdown', `${BASE_CONTENT}\n\n## New section\n\nDifferent body.`],
    ['duplicate heading', `${BASE_CONTENT}\n\n${SECTION.trim()}\n\n${SECTION.trim()}`],
  ]) {
    await t.test(name, async (subtest) => {
      const f = await fixture(subtest, {
        readbackSequence: [content, content, content].map((value) => ({
          content: value,
          revision_id: BASE_REVISION + 1,
        })),
      });
      const preview = await preflightFeishuDocxInsert(f.input, f.options);
      const result = await insertFeishuDocxSection({
        ...f.input,
        preflight_scope_digest: preview.scope_digest,
        approval_confirmed: true,
      }, f.options);
      assert.equal(result.ok, false);
      assert.equal(result.status, 'inserted_readback_unavailable');
      assert.equal(result.error, 'result_uncertain');
      assert.equal(result.readback_attempts, 3);
      assert.equal(f.readbacks, 3);
      assert.equal(f.updates, 1);
    });
  }
});

test('completed idempotency retry verifies the exact inserted section before reporting success', async (t) => {
  const f = await fixture(t);
  const preview = await preflightFeishuDocxInsert(f.input, f.options);
  const approved = { ...f.input, preflight_scope_digest: preview.scope_digest, approval_confirmed: true };
  const first = await insertFeishuDocxSection(approved, f.options);
  assert.equal(first.ok, true);

  f.setDocument(`${BASE_CONTENT}\n\n## New section\n\nEdited after insertion.`, BASE_REVISION + 2);
  const duplicate = await insertFeishuDocxSection(approved, f.options);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.status, 'inserted_readback_unavailable');
  assert.equal(f.updates, 1);
});

test('legacy completed ledger without baseline proof stays uncertain and never writes again', async (t) => {
  const f = await fixture(t);
  const preview = await preflightFeishuDocxInsert(f.input, f.options);
  const approved = { ...f.input, preflight_scope_digest: preview.scope_digest, approval_confirmed: true };
  const first = await insertFeishuDocxSection(approved, f.options);
  assert.equal(first.ok, true);

  const ledger = JSON.parse(await fs.readFile(f.options.ledgerPath, 'utf8'));
  delete ledger.requests[f.input.idempotency_key].baseline_content_length;
  delete ledger.requests[f.input.idempotency_key].baseline_content_sha256;
  await fs.writeFile(f.options.ledgerPath, JSON.stringify(ledger));
  const callsBeforeRetry = f.calls.length;

  const retry = await insertFeishuDocxSection(approved, f.options);
  assert.equal(retry.ok, false);
  assert.equal(retry.error, 'result_uncertain');
  assert.equal(retry.verification_reason, 'baseline_proof_missing');
  assert.equal(f.calls.length, callsBeforeRetry);
  assert.equal(f.updates, 1);
});

test('existing heading and non-user identity fail closed before an insert', async (t) => {
  const f = await fixture(t);
  const duplicateTitle = '## Existing section\n\nNew body';
  const duplicate = await preflightFeishuDocxInsert({ ...f.input, content: duplicateTitle }, f.options);
  assert.equal(duplicate.error, 'duplicate_section');
  assert.equal(f.calls.some(({ args }) => args[1] === '+update'), false);

  const wrongIdentity = await fixture(t, { identity: 'bot' });
  const identity = await preflightFeishuDocxInsert(wrongIdentity.input, wrongIdentity.options);
  assert.equal(identity.error, 'identity_mismatch');
  assert.equal(wrongIdentity.calls.length, 1);
});

test('an ambiguous write is recorded and the same idempotency key cannot repeat it', async (t) => {
  const f = await fixture(t, { updateResult: { exitCode: null, stdout: '', stderr: '', timedOut: true } });
  const preview = await preflightFeishuDocxInsert(f.input, f.options);
  const approved = { ...f.input, preflight_scope_digest: preview.scope_digest, approval_confirmed: true };
  const first = await insertFeishuDocxSection(approved, f.options);
  assert.equal(first.error, 'result_uncertain');
  assert.equal(first.writes_performed, true);
  assert.equal(first.readback_attempts, 3);
  const writesBeforeRetry = f.updates;
  const second = await insertFeishuDocxSection(approved, f.options);
  assert.equal(second.error, 'result_uncertain');
  assert.equal(f.updates, writesBeforeRetry);
  assert.equal(f.readbacks, 6);
});

test('an ambiguous timeout is reported successful only when read-only evidence verifies the append', async (t) => {
  const f = await fixture(t, {
    updateResult: { exitCode: null, stdout: '', stderr: '', timedOut: true },
    applyUpdateBeforeResult: true,
  });
  const preview = await preflightFeishuDocxInsert(f.input, f.options);
  const approved = { ...f.input, preflight_scope_digest: preview.scope_digest, approval_confirmed: true };
  const first = await insertFeishuDocxSection(approved, f.options);
  assert.equal(first.ok, true);
  assert.equal(first.status, 'completed');
  assert.equal(first.readback, 'verified');
  assert.equal(first.writes_performed, true);
  assert.equal(f.updates, 1);

  const duplicate = await insertFeishuDocxSection(approved, f.options);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.writes_performed, false);
  assert.equal(f.updates, 1);
});

test('operation deadline bounds post-write read timeouts and same-key recovery stays read-only', async (t) => {
  const operationBudgetMs = 320;
  const readbackBudgetMs = 90;
  const f = await fixture(t, {
    operationBudgetMs,
    readbackBudgetMs,
    readbackSequence: ['timeout', 'timeout', 'timeout'],
    updateResult: { exitCode: null, stdout: '', stderr: '', timedOut: true },
    delayUpdate: true,
  });
  const preview = await preflightFeishuDocxInsert(f.input, f.options);
  const approved = { ...f.input, preflight_scope_digest: preview.scope_digest, approval_confirmed: true };
  const start = performance.now();
  const first = await insertFeishuDocxSection(approved, f.options);
  const elapsedMs = performance.now() - start;

  assert.equal(first.error, 'result_uncertain');
  assert.equal(first.idempotency_status, 'uncertain');
  assert.equal(first.readback_attempts, 1);
  assert.equal(f.updates, 1);
  assert.ok(elapsedMs < operationBudgetMs + 250, `elapsed ${elapsedMs.toFixed(1)}ms exceeded the bounded test window`);
  const writeCall = f.calls.find(({ args }) => args[1] === '+update' && !args.includes('--dry-run'));
  assert.ok(writeCall.options.timeoutMs <= operationBudgetMs - readbackBudgetMs);
  const readbackCall = f.calls.filter(({ args }) => args[1] === '+fetch').at(-1);
  assert.ok(readbackCall.options.timeoutMs <= readbackBudgetMs);

  const retry = await insertFeishuDocxSection(approved, f.options);
  assert.equal(retry.error, 'result_uncertain');
  assert.equal(retry.writes_performed, false);
  assert.equal(retry.readback_attempts, 1);
  assert.equal(f.updates, 1);
  assert.equal(f.readbacks, 2);
});

test('three consecutive read timeouts exhaust only the read budget and never repeat the write', async (t) => {
  const readbackBudgetMs = 1_500;
  const f = await fixture(t, {
    readbackBudgetMs,
    readbackSequence: ['fast-timeout', 'fast-timeout', 'fast-timeout'],
    updateResult: { exitCode: null, stdout: '', stderr: '', timedOut: true },
  });
  const preview = await preflightFeishuDocxInsert(f.input, f.options);
  const approved = { ...f.input, preflight_scope_digest: preview.scope_digest, approval_confirmed: true };
  const startedAt = performance.now();
  const first = await insertFeishuDocxSection(approved, f.options);
  const elapsedMs = performance.now() - startedAt;

  assert.equal(first.error, 'result_uncertain');
  assert.equal(first.readback_attempts, 3);
  assert.equal(f.readbacks, 3);
  assert.equal(f.updates, 1);
  assert.ok(elapsedMs < readbackBudgetMs + 400, `elapsed ${elapsedMs.toFixed(1)}ms exceeded the readback budget`);

  const retry = await insertFeishuDocxSection(approved, f.options);
  assert.equal(retry.error, 'result_uncertain');
  assert.equal(retry.writes_performed, false);
  assert.equal(f.updates, 1);
});

test('MCP publishes only the fixed-target preflight and explicitly approved insert tools', async () => {
  const listed = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {});
  const listedTools = listed.result.tools;
  assert.ok(listedTools.some(({ name }) => name === 'feishu_docx_insert_preflight'));
  assert.ok(listedTools.some(({ name }) => name === 'feishu_docx_insert'));

  const preflightTool = MCP_TOOLS.find(({ name }) => name === 'feishu_docx_insert_preflight');
  const insertTool = MCP_TOOLS.find(({ name }) => name === 'feishu_docx_insert');
  assert.ok(preflightTool);
  assert.ok(insertTool);
  assert.equal(preflightTool.inputSchema.properties.doc.const, FEISHU_DOCX_INSERT_TARGET);
  assert.equal(insertTool.inputSchema.properties.approval_confirmed.const, true);

  const calls = [];
  const api = {
    preflight: async (args) => { calls.push(['preflight', args]); return { ok: true, scope_digest: 'a'.repeat(64) }; },
    insert: async (args) => { calls.push(['insert', args]); return { ok: true, readback: 'verified' }; },
  };
  const input = {
    doc: FEISHU_DOCX_INSERT_TARGET,
    content: SECTION,
    revision_id: BASE_REVISION,
    idempotency_key: 'mcp-insert-test',
  };
  const preflight = await callTool('feishu_docx_insert_preflight', input, { manager: {}, feishuDocxInsertApi: api });
  assert.equal(preflight.isError, false);
  const inserted = await callTool('feishu_docx_insert', {
    ...input,
    preflight_scope_digest: 'a'.repeat(64),
    approval_confirmed: true,
  }, { manager: {}, feishuDocxInsertApi: api });
  assert.equal(inserted.isError, false);
  assert.deepEqual(calls.map(([action]) => action), ['preflight', 'insert']);
});

