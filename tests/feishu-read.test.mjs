import assert from 'node:assert/strict';
import test from 'node:test';
import { MCP_TOOLS, callTool, handleRpc } from '../src/mcp.mjs';
import {
  DEFAULT_LARK_CLI_PATH,
  parseFeishuDocInput,
  readFeishuDocument,
  resolveLarkCliPath,
  sanitizeCliDiagnostic,
} from '../src/feishu-read.mjs';

const DOC_URL = 'https://example.feishu.cn/docx/ExampleDocxReadToken000000000';
const DOC_TOKEN = 'ExampleDocxReadToken000000000';

function cliResult(overrides = {}) {
  return {
    exitCode: 0,
    stdout: '# Project notes\nRead-only content',
    stderr: '',
    stdoutTruncated: false,
    timedOut: false,
    ...overrides,
  };
}

test('Bridge exposes controlled Feishu read and publish tools', async () => {
  const tool = MCP_TOOLS.find((item) => item.name === 'feishu_read_doc');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ['doc']);
  assert.deepEqual(tool.inputSchema.properties.scope.enum, ['full', 'outline']);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.match(tool.description, /只读/u);
  assert.match(tool.description, /不调用 Computer Use/u);
  assert.match(tool.description, /不修改正文/u);

  const preflight = MCP_TOOLS.find((item) => item.name === 'feishu_docx_preflight');
  const publish = MCP_TOOLS.find((item) => item.name === 'feishu_docx_publish');
  assert.ok(preflight);
  assert.ok(publish);
  assert.deepEqual(preflight.inputSchema.required, ['title', 'docx_xml', 'workspace', 'idempotency_key']);
  assert.equal(preflight.inputSchema.additionalProperties, false);
  assert.deepEqual(publish.inputSchema.required, [
    'title', 'docx_xml', 'workspace', 'idempotency_key', 'preflight_scope_digest',
  ]);
  assert.equal(publish.inputSchema.additionalProperties, false);
  assert.match(publish.description, /幂等账本/u);
  assert.match(publish.description, /scope_digest 仅用于绑定/u);
  const initialized = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, {});
  assert.match(initialized.result.instructions, /feishu_docx_preflight/u);
  assert.match(initialized.result.instructions, /既有 Aion 会话调用本机 lark-doc skill/u);
  assert.match(initialized.result.instructions, /不绕过 AionUi\/macOS\/Keychain/u);
});

test('Lark CLI resolves to a fixed real executable path once', () => {
  const resolved = resolveLarkCliPath({
    env: { PATH: '/first:/second' },
    platform: 'darwin',
    accessSync(candidate) {
      if (candidate !== '/second/lark-cli') throw new Error('not executable');
    },
    realpathSync: () => '/opt/trusted/lark-cli',
  });
  assert.equal(resolved, '/opt/trusted/lark-cli');

  const explicit = resolveLarkCliPath({
    env: { LARK_CLI_PATH: '/fixed/lark-cli', PATH: '/other' },
    platform: 'darwin',
    accessSync: () => {},
    realpathSync: (candidate) => candidate,
  });
  assert.equal(explicit, '/fixed/lark-cli');
  assert.equal(typeof DEFAULT_LARK_CLI_PATH, 'string');
  assert.ok(DEFAULT_LARK_CLI_PATH.length > 0);
});

test('Feishu URL and opaque Docx token are safely parsed', () => {
  assert.deepEqual(parseFeishuDocInput(DOC_URL), { ok: true, token: DOC_TOKEN });
  assert.deepEqual(parseFeishuDocInput(`${DOC_URL}?from=copy`), { ok: true, token: DOC_TOKEN });
  assert.deepEqual(parseFeishuDocInput(DOC_TOKEN), { ok: true, token: DOC_TOKEN });
  assert.equal(parseFeishuDocInput('https://example.com/docx/abcdef123456').error, 'disallowed_domain');
  assert.equal(parseFeishuDocInput('http://example.feishu.cn/docx/abcdef123456').error, 'invalid_url');
  assert.equal(parseFeishuDocInput('https://user:pass@example.feishu.cn/docx/abcdef123456').error, 'invalid_url');
  assert.equal(parseFeishuDocInput('https://example.feishu.cn/sheets/abcdef123456').error, 'invalid_url');
});

test('normal read invokes only official lark-cli docs +fetch and bounds returned content', async () => {
  let calls = 0;
  let receivedArgs;
  const result = await readFeishuDocument({ doc: DOC_URL, scope: 'outline' }, {
    maxOutputChars: 12,
    runCli: async (args) => {
      calls += 1;
      receivedArgs = args;
      return cliResult({ stdout: '0123456789abcdefgh' });
    },
  });

  assert.equal(calls, 1);
  assert.deepEqual(receivedArgs, [
    'docs', '+fetch', '--doc', DOC_TOKEN,
    '--scope', 'outline', '--doc-format', 'markdown', '--detail', 'simple',
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.source, 'lark-cli');
  assert.equal(result.content, '0123456789ab');
  assert.equal(result.truncated, true);
  assert.equal(JSON.stringify(result).includes(DOC_TOKEN), false);
});

test('consecutive reads reuse the same pinned CLI path without retries', async () => {
  const paths = [];
  let calls = 0;
  for (let i = 0; i < 3; i += 1) {
    const result = await readFeishuDocument({ doc: DOC_URL, scope: 'outline' }, {
      runCli: async (_args, options) => {
        calls += 1;
        paths.push(options.cliPath);
        return cliResult();
      },
    });
    assert.equal(result.ok, true);
  }
  assert.equal(calls, 3);
  assert.deepEqual(paths, [DEFAULT_LARK_CLI_PATH, DEFAULT_LARK_CLI_PATH, DEFAULT_LARK_CLI_PATH]);
});

test('invalid URL and non-allowed domain are rejected before executing lark-cli', async () => {
  let calls = 0;
  const runCli = async () => { calls += 1; return cliResult(); };
  const invalid = await readFeishuDocument({ doc: 'https://evil.example/docx/abcdef123456' }, { runCli });
  const malformed = await readFeishuDocument({ doc: 'not a document link' }, { runCli });
  assert.equal(invalid.error, 'disallowed_domain');
  assert.equal(malformed.error, 'invalid_url');
  assert.equal(calls, 0);
});

test('expired or invalid credentials are returned as auth_required with redacted diagnostics', async () => {
  const secret = 'private-access-value';
  const result = await readFeishuDocument({ doc: DOC_URL }, {
    runCli: async () => cliResult({
      exitCode: 1,
      stderr: `user_access_token=${secret} invalid or expired; doc=${DOC_TOKEN}`,
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'auth_required');
  assert.equal(result.diagnostic.includes(secret), false);
  assert.equal(result.diagnostic.includes(DOC_TOKEN), false);
  assert.match(result.next_step, /lark-cli auth login/u);
});

test('CLI diagnostics redact common raw credential fields', () => {
  const diagnostic = sanitizeCliDiagnostic(
    'password=synthetic-pass token=synthetic-token refresh_token=synthetic-refresh client_secret="synthetic secret"',
  );
  for (const secret of ['synthetic-pass', 'synthetic-token', 'synthetic-refresh', 'synthetic secret']) {
    assert.equal(diagnostic.includes(secret), false);
  }
});

test('uninitialized Keychain is returned as keychain_unavailable without initializing it', async () => {
  const result = await readFeishuDocument({ doc: DOC_URL }, {
    runCli: async () => cliResult({ exitCode: 1, stderr: 'Keychain not initialized' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'keychain_unavailable');
  assert.match(result.next_step, /已登录的交互式 Bridge 服务/u);
  assert.match(result.next_step, /不要导出凭据/u);
});

test('timeout and an unexecutable lark-cli have distinct safe diagnostics', async () => {
  const timedOut = await readFeishuDocument({ doc: DOC_URL }, {
    runCli: async () => cliResult({ exitCode: null, timedOut: true }),
  });
  const unavailable = await readFeishuDocument({ doc: DOC_URL }, {
    runCli: async () => cliResult({ exitCode: null, spawnErrorCode: 'ENOENT' }),
  });
  assert.equal(timedOut.error, 'timeout');
  assert.equal(unavailable.error, 'cli_unavailable');
});

test('permission failures are classified without exposing raw CLI secrets', async () => {
  const result = await readFeishuDocument({ doc: DOC_URL }, {
    runCli: async () => cliResult({ exitCode: 1, stderr: '403 permission denied' }),
  });
  assert.equal(result.error, 'permission_denied');
});

test('MCP dispatch does not retry or fall back after a read failure', async () => {
  let calls = 0;
  const result = await callTool('feishu_read_doc', { doc: DOC_URL }, {
    manager: {},
    cfg: {},
    feishuReadApi: {
      readDocument: async () => {
        calls += 1;
        return { ok: false, source: 'lark-cli', error: 'keychain_unavailable' };
      },
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.source, 'lark-cli');
  assert.equal(result.structuredContent.error, 'keychain_unavailable');
});

test('MCP call exposes document content from the read-only adapter', async () => {
  const result = await callTool('feishu_read_doc', { doc: DOC_URL }, {
    manager: {},
    cfg: {},
    feishuReadApi: {
      readDocument: async () => ({ ok: true, source: 'lark-cli', scope: 'full', content: 'Read safely', truncated: false }),
    },
  });
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.content, 'Read safely');
});
