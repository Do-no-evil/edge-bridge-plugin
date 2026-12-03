import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// Source-only regression checks: read the two requested modules as text. Do not
// import Bridge modules, paired-session data, or perform network/model calls.
const writerSource = readFileSync(
  fileURLToPath(new URL('../src/aionui-native-team-send.mjs', import.meta.url)),
  'utf8',
);
const mcpSource = readFileSync(
  fileURLToPath(new URL('../src/mcp.mjs', import.meta.url)),
  'utf8',
);

function sectionBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing source marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `missing source marker: ${endMarker}`);
  return source.slice(start, end);
}

test('writer remains statically fail-closed before reading inputs or dependencies', () => {
  assert.match(writerSource, /const SERVER_WRITE_CONTRACT_VERIFIED = false;/u);
  assert.match(writerSource, /contract_verified: false,/u);

  const writer = sectionBetween(
    writerSource,
    'export async function sendAionUiNativeTeamMessage(',
    '\n}\n\n/**\n * Read-only HTTP prerequisite check',
  );
  const gate = writer.indexOf("if (!SERVER_WRITE_CONTRACT_VERIFIED) return fail('SERVER_WRITE_CONTRACT_UNVERIFIED');");
  assert.notEqual(gate, -1);
  assert.ok(gate < writer.indexOf('const {'), 'gate must precede options and paired-store access');
  assert.ok(gate < writer.indexOf('input.approval_confirmed'), 'gate must precede input inspection');
});

test('MCP writer dispatch blocks before resolving an injected sender', () => {
  const dispatch = sectionBetween(
    mcpSource,
    "case 'aionui_native_team_send_test_message': {",
    "case 'aionui_native_team_send_readiness': {",
  );
  const gate = dispatch.indexOf('AIONUI_NATIVE_TEAM_SEND_TARGET.contract_verified !== true');
  const blocked = dispatch.indexOf("code: 'SERVER_WRITE_CONTRACT_UNVERIFIED'");
  const sender = dispatch.indexOf('const sendMessage =');
  assert.notEqual(gate, -1);
  assert.notEqual(blocked, -1);
  assert.notEqual(sender, -1);
  assert.ok(gate < blocked && blocked < sender, 'blocked return must precede injectable sender resolution');
});

test('readiness remains an independent read-only MCP path', () => {
  const dispatch = sectionBetween(
    mcpSource,
    "case 'aionui_native_team_send_readiness': {",
    "case 'aionui_native_team_create_preview': {",
  );
  assert.match(dispatch, /preflightAionUiNativeTeamSender/u);
  assert.match(dispatch, /preflightSend\(args\)/u);
  assert.doesNotMatch(dispatch, /sendAionUiNativeTeamMessage|sendMessage\(/u);

  const tool = sectionBetween(
    mcpSource,
    "name: 'aionui_native_team_send_readiness',",
    "name: 'aionui_native_team_create_preview',",
  );
  assert.match(tool, /只读/u);
  assert.match(tool, /不证明 Team runtime ready/u);
  assert.match(tool, /绝不 POST/u);
  assert.match(writerSource, /team_runtime_ready: 'not_observed'/u);
});

test('writer exposes an enqueue acknowledgement without claiming work completion', () => {
  const ack = sectionBetween(
    writerSource,
    'function validAck(payload) {',
    '\n}\n\n/**\n * Internal-only, single-attempt Team message adapter',
  );
  assert.match(ack, /return \{\s*enqueue_status: data\.enqueue_status,\s*message_id: data\.message_id,\s*team_run_id: run\.team_run_id,\s*\};/u);
  assert.doesNotMatch(ack, /(?:^|\n)\s*(?:status|completed|succeeded|completion)\s*:/mu);

  const writer = sectionBetween(
    writerSource,
    'export async function sendAionUiNativeTeamMessage(',
    '\n}\n\n/**\n * Read-only HTTP prerequisite check',
  );
  assert.match(writer, /return \{ ok: true, \.\.\.ack \};/u);
  assert.doesNotMatch(writer, /status:\s*['"](?:completed|succeeded)['"]/u);
});
