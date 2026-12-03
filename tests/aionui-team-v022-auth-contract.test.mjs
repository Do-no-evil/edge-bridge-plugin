import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// These tests inspect source text only. They do not import the adapter, invoke
// fetch, instantiate the paired-session store, or contact AionUi.
const sender = readFileSync(new URL('../src/aionui-native-team-send.mjs', import.meta.url), 'utf8');
const mcp = readFileSync(new URL('../src/mcp.mjs', import.meta.url), 'utf8');

function section(source, start, end) {
  const first = source.indexOf(start);
  assert.notEqual(first, -1, `missing source anchor: ${start}`);
  const last = source.indexOf(end, first + start.length);
  assert.notEqual(last, -1, `missing source boundary: ${end}`);
  return source.slice(first, last);
}

const writer = section(
  sender,
  'export async function sendAionUiNativeTeamMessage(',
  '/**\n * Read-only HTTP prerequisite check',
);
const preflight = section(
  sender,
  'export async function preflightAionUiNativeTeamSender(',
  '\nexport const AIONUI_NATIVE_TEAM_SEND_TARGET',
);
const requestHelper = section(sender, 'async function request(', '\nfunction httpError(');
const mcpWriterTool = section(
  mcp,
  "name: 'aionui_native_team_send_test_message'",
  "name: 'aionui_native_team_send_readiness'",
);
const mcpReadinessTool = section(
  mcp,
  "name: 'aionui_native_team_send_readiness'",
  "name: 'aionui_native_team_create_preview'",
);
const mcpWriterHandler = section(
  mcp,
  "case 'aionui_native_team_send_test_message': {",
  "case 'aionui_native_team_send_readiness': {",
);
const mcpReadinessHandler = section(
  mcp,
  "case 'aionui_native_team_send_readiness': {",
  "case 'aionui_native_team_create_preview': {",
);

test('adapter and MCP keep Team writing behind a false, early gate', () => {
  assert.match(sender, /const SERVER_WRITE_CONTRACT_VERIFIED = false;/u);
  assert.match(sender, /contract_verified: false/u);
  assert.match(writer, /if \(!SERVER_WRITE_CONTRACT_VERIFIED\) return fail\('SERVER_WRITE_CONTRACT_UNVERIFIED'\);/u);
  assert.ok(writer.indexOf('if (!SERVER_WRITE_CONTRACT_VERIFIED)') < writer.indexOf('const {'));
  assert.match(mcpWriterHandler, /AIONUI_NATIVE_TEAM_SEND_TARGET\.contract_verified !== true/u);
  assert.match(mcpWriterHandler, /SERVER_WRITE_CONTRACT_UNVERIFIED/u);
  assert.ok(mcpWriterHandler.indexOf('contract_verified !== true')
    < mcpWriterHandler.indexOf('aionuiNativeTeamSendApi'));
  assert.match(mcpWriterTool, /当前禁用/u);
  assert.match(mcpWriterTool, /不读取配对状态、不执行 GET\/POST/u);
});

test('readiness stays a separate GET-only prerequisite path', () => {
  assert.match(mcpReadinessTool, /aionui_native_team_send_readiness/u);
  assert.match(mcpReadinessTool, /绝不 POST/u);
  assert.match(mcpReadinessHandler, /preflightSend/u);
  assert.doesNotMatch(mcpReadinessHandler, /(?:\.sendMessage\s*\(|sendAionUiNativeTeamMessage\s*\()/u);
  assert.match(preflight, /status: 'read_ready'/u);
  assert.match(preflight, /team_runtime_ready: 'not_observed'/u);
  assert.match(preflight, /request_sent: false/u);
  assert.doesNotMatch(preflight, /method:\s*['"]POST['"]/u);
  assert.match(preflight, /request\(fetchImpl, ['"]\/auth\/status['"], \{ cookie: authCookie \}\)/u);
});

test('CSRF request helper defaults to GET and pairs header with cookie token', () => {
  assert.match(requestHelper, /method = 'GET'/u);
  assert.match(requestHelper, /headers\[['"]x-csrf-token['"]\] = csrf/u);
  assert.match(requestHelper, /aionui-csrf-token=\$\{encodeURIComponent\(csrf\)\}/u);
  assert.match(requestHelper, /headers\.Cookie\s*=\s*headers\.Cookie\s*\?/u);
});
