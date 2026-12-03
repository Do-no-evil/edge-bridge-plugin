import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';
import { preflightFeishuDocxPublish, publishFeishuDocx } from '../src/feishu-docx-publish.mjs';

const DOC_ID = 'doxcnMockDocx123456';
const DOC_URL = `https://example.feishu.cn/docx/${DOC_ID}`;

async function fixture(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-docx-publish-test-'));
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(path.join(workspace, 'assets'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'assets', 'chart.png'), Buffer.from('mock-image-bytes'));
  const realWorkspace = await fs.realpath(workspace);
  const xml = '<title>Mock report</title><p>Safe test content.</p><img path="@./assets/chart.png"/>';
  const input = {
    title: 'Mock report',
    docx_xml: xml,
    workspace,
    idempotency_key: 'mock-docx-publish-1',
    ...overrides,
  };
  const calls = [];
  let creates = 0;
  const runCli = async (args, options = {}) => {
    calls.push({ args: [...args], options });
    if (args[0] === 'auth') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, identity: 'user', verified: true, identities: { user: { status: 'active', tokenStatus: 'valid' } } }),
        stderr: '',
      };
    }
    if (args[0] === 'docs' && args[2] === '--help') {
      const help = args[1] === '+create' ? 'Risk: write\n--dry-run --content --doc-format'
        : args[1] === '+media-insert' ? 'Risk: write\n--file --dry-run'
          : 'Risk: read\n--doc';
      return { exitCode: 0, stdout: help, stderr: '' };
    }
    if (args[0] === 'docs' && args[1] === '+create' && args.includes('--dry-run')) {
      assert.equal(options.cwd, realWorkspace);
      assert.equal(options.input, xml);
      return { exitCode: 0, stdout: 'dry-run passed', stderr: '' };
    }
    if (args[0] === 'docs' && args[1] === '+create') {
      creates += 1;
      assert.equal(args.includes('--dry-run'), false);
      assert.equal(args.includes('--as') && args[args.indexOf('--as') + 1] === 'user', true);
      assert.equal(options.cwd, realWorkspace);
      assert.equal(options.input, xml);
      if (overrides.createResult) return overrides.createResult;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, identity: 'user', data: { document: { document_id: DOC_ID, url: DOC_URL, revision_id: 1 }, warnings: [] } }),
        stderr: '',
      };
    }
    if (args[0] === 'docs' && args[1] === '+fetch') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, identity: 'user', data: { document: { document_id: DOC_ID, content: '<title>Mock report</title><p>Safe test content.</p>' } } }),
        stderr: '',
      };
    }
    throw new Error(`unexpected fake CLI args: ${args.join(' ')}`);
  };
  return {
    root, workspace, xml, input, calls, runCli, get creates() { return creates; },
    options: { runCli, cliPath: 'fake-lark-cli', allowedWorkspaceRoots: [root], ledgerPath: path.join(root, '.bridge', 'ledger.json') },
  };
}

test('preflight verifies CLI user auth and one write dry-run without publishing', async (t) => {
  const f = await fixture(t);
  const result = await preflightFeishuDocxPublish(f.input, f.options);
  assert.equal(result.ok, true);
  assert.equal(result.authentication, 'verified');
  assert.equal(result.required_write_scope_status, 'unavailable');
  assert.equal(result.writes_performed, false);
  assert.equal(result.dry_run, 'passed');
  assert.equal(result.operation.write_calls, 1);
  assert.deepEqual(result.operation.local_images, [{ name: 'chart.png', size: Buffer.byteLength('mock-image-bytes') }]);
  assert.equal(f.creates, 0);
  assert.equal(f.calls.filter((call) => call.args[0] === 'docs' && call.args[1] === '+create'
    && !call.args.includes('--help')).length, 1);
  assert.equal(f.calls.at(-1).args.includes('--dry-run'), true);
});

test('MCP exposes separate preflight and explicitly invoked publish transactions', async () => {
  const preflightTool = MCP_TOOLS.find(({ name }) => name === 'feishu_docx_preflight');
  const publishTool = MCP_TOOLS.find(({ name }) => name === 'feishu_docx_publish');
  assert.ok(preflightTool);
  assert.ok(publishTool);

  const input = {
    title: 'Isolated test',
    docx_xml: '<title>Isolated test</title><p>safe test content</p>',
    workspace: '/tmp/feishu-docx-test',
    idempotency_key: 'isolated-test-1',
  };
  const roots = ['/tmp/approved-workspace'];
  const calls = [];
  const api = {
    preflight: async (args, options) => {
      calls.push({ action: 'preflight', args, options });
      return { ok: true, writes_performed: false, scope_digest: 'a'.repeat(64) };
    },
    publish: async (args, options) => {
      calls.push({ action: 'publish', args, options });
      return { ok: true, writes_performed: true, readback: 'verified' };
    },
  };
  const ctx = { manager: {}, cfg: { allowedWorkspaceRoots: roots }, feishuDocxPublishApi: api };

  const preview = await callTool('feishu_docx_preflight', input, ctx);
  assert.equal(preview.isError, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'preflight');
  assert.deepEqual(calls[0].args, input);
  assert.deepEqual(calls[0].options.allowedWorkspaceRoots, roots);

  const published = await callTool('feishu_docx_publish', {
    ...input,
    preflight_scope_digest: 'a'.repeat(64),
  }, ctx);
  assert.equal(published.isError, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].action, 'publish');
  assert.equal(calls[1].args.preflight_scope_digest, 'a'.repeat(64));
  assert.equal(published.structuredContent.readback, 'verified');
});

test('publisher requires the exact preflight scope before its single create call', async (t) => {
  const f = await fixture(t);
  const denied = await publishFeishuDocx(f.input, f.options);
  assert.equal(denied.error, 'approval_required');
  assert.equal(f.calls.length, 0);

  const preview = await preflightFeishuDocxPublish(f.input, f.options);
  const wrongScope = await publishFeishuDocx({ ...f.input, preflight_scope_digest: '0'.repeat(64) }, f.options);
  assert.equal(wrongScope.error, 'approval_required');
  assert.equal(f.creates, 0);

  const result = await publishFeishuDocx({ ...f.input, preflight_scope_digest: preview.scope_digest }, f.options);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.readback, 'verified');
  assert.equal(result.document_id, DOC_ID);
  assert.equal(f.creates, 1);
  const createCall = f.calls.find((call) => call.args[0] === 'docs' && call.args[1] === '+create'
    && !call.args.includes('--dry-run') && !call.args.includes('--help'));
  assert.ok(createCall);
  assert.deepEqual(createCall.args, ['docs', '+create', '--as', 'user', '--doc-format', 'xml', '--content', '-']);
  assert.equal(f.calls.some((call) => call.args[1] === '+media-insert' && !call.args.includes('--help')), false);

  const duplicate = await publishFeishuDocx({ ...f.input, preflight_scope_digest: preview.scope_digest }, f.options);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.writes_performed, false);
  assert.equal(f.creates, 1);
});

test('Keychain and CLI errors are classified without echoing secrets', async (t) => {
  const f = await fixture(t);
  const secret = 'access_token=DO_NOT_LEAK_TEST_VALUE';
  const runCli = async (args) => args[0] === 'auth'
    ? { exitCode: 1, stdout: '', stderr: `Keychain not initialized; ${secret}` }
    : f.runCli(args);
  const result = await preflightFeishuDocxPublish(f.input, { ...f.options, runCli });
  assert.equal(result.error, 'keychain_unavailable');
  assert.equal(JSON.stringify(result).includes('DO_NOT_LEAK_TEST_VALUE'), false);
  assert.equal(f.creates, 0);
});

test('missing lark-cli fails closed without exposing subprocess details', async (t) => {
  const f = await fixture(t);
  const runCli = async () => ({
    exitCode: null,
    stdout: '',
    stderr: 'internal path /Users/private-user/bin/lark-cli; token=NEVER_PRINT_THIS',
    spawnErrorCode: 'ENOENT',
  });
  const result = await preflightFeishuDocxPublish(f.input, { ...f.options, runCli });
  assert.equal(result.error, 'cli_unavailable');
  assert.equal(JSON.stringify(result).includes('NEVER_PRINT_THIS'), false);
  assert.equal(JSON.stringify(result).includes('/Users/private-user'), false);
  assert.equal(f.creates, 0);
});

test('rejects an image path escaping the approved workspace before running CLI', async (t) => {
  const f = await fixture(t);
  const result = await preflightFeishuDocxPublish({
    ...f.input,
    docx_xml: '<title>Mock report</title><img path="@./../../outside.png"/>',
  }, f.options);
  assert.equal(result.error, 'invalid_input');
  assert.equal(f.calls.length, 0);
});

test('an ambiguous create timeout is recorded and never retried with the same key', async (t) => {
  const f = await fixture(t);
  const preview = await preflightFeishuDocxPublish(f.input, f.options);
  const timeoutOptions = {
    ...f.options,
    runCli: async (args, options) => {
      if (args[0] === 'docs' && args[1] === '+create' && args.includes('--content')
        && !args.includes('--dry-run')) {
        f.calls.push({ args: [...args], options });
        return { exitCode: null, stdout: '', stderr: '', timedOut: true };
      }
      return f.runCli(args, options);
    },
  };
  const input = { ...f.input, preflight_scope_digest: preview.scope_digest };
  const first = await publishFeishuDocx(input, timeoutOptions);
  assert.equal(first.error, 'timeout');
  assert.equal(first.idempotency_status, 'uncertain');
  const second = await publishFeishuDocx(input, f.options);
  assert.equal(second.error, 'result_uncertain');
  assert.equal(f.creates, 0);
  assert.equal(f.calls.filter((call) => call.args[1] === '+create'
    && !call.args.includes('--dry-run') && !call.args.includes('--help')).length, 1);
});
