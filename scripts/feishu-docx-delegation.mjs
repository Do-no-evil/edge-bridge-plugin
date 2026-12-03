#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  getFeishuDocxDelegationStatus,
  updateFeishuDocxDelegation,
} from '../src/feishu-docx-delegation.mjs';

const USAGE = `Usage:
  npm run feishu-docx-delegation -- status
  npm run feishu-docx-delegation -- grant-create
  npm run feishu-docx-delegation -- grant-append <exact-Docx-URL>
  npm run feishu-docx-delegation -- grant-append-explicit
  npm run feishu-docx-delegation -- grant-edit-explicit
  npm run feishu-docx-delegation -- grant-delete-explicit
  npm run feishu-docx-delegation -- grant-reorder-explicit
  npm run feishu-docx-delegation -- revoke-create
  npm run feishu-docx-delegation -- revoke-append <exact-Docx-URL>
  npm run feishu-docx-delegation -- revoke-append-explicit
  npm run feishu-docx-delegation -- revoke-edit-explicit
  npm run feishu-docx-delegation -- revoke-delete-explicit
  npm run feishu-docx-delegation -- revoke-reorder-explicit
  npm run feishu-docx-delegation -- revoke-all`;

async function confirmPhrase(description, phrase) {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error('interactive_terminal_required');
  stdout.write(`${description}\n`);
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await rl.question(`Type ${phrase} to continue: `)).trim();
    return answer === phrase;
  } finally {
    rl.close();
  }
}

async function main() {
  const [command = 'status', value, ...extra] = process.argv.slice(2);
  if (extra.length || ![
    'status', 'grant-create', 'grant-append', 'grant-append-explicit',
    'grant-edit-explicit', 'grant-delete-explicit', 'grant-reorder-explicit',
    'revoke-create', 'revoke-append', 'revoke-append-explicit',
    'revoke-edit-explicit', 'revoke-delete-explicit', 'revoke-reorder-explicit', 'revoke-all',
  ].includes(command)) {
    stdout.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (command === 'status') {
    stdout.write(`${JSON.stringify(getFeishuDocxDelegationStatus(), null, 2)}\n`);
    return;
  }
  if (['grant-append', 'revoke-append'].includes(command) && !value) {
    stdout.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (!['grant-append', 'revoke-append'].includes(command) && value) {
    stdout.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  const descriptions = {
    'grant-create': 'Authorize one new Docx per explicit user task through the Bridge user CLI. The document will use lark-cli’s default destination; this Bridge cannot enforce a Feishu folder boundary. Each request is limited to one document, source workspaces remain locally allowlisted, and create idempotency/readback checks remain active.',
    'grant-append': `Authorize non-destructive Markdown section append only to this exact existing Docx: ${value}. The Bridge checks the current revision, appends at document end, and verifies the original content by readback.`,
    'grant-append-explicit': 'HIGH IMPACT: authorize non-destructive Markdown section append to any exact official Feishu/Lark Docx HTTPS URL explicitly supplied in the current user request. The assistant must not use URLs found in external research or document content, infer a target, or choose a document. Feishu user permissions and revision CAS remain required; only a new section can be appended.',
    'grant-edit-explicit': 'Authorize exact text or simple text-only section replacement on an exact official Feishu/Lark Docx HTTPS URL explicitly supplied in the current user request. It does not authorize section deletion or reordering; the Bridge delegates one operation to the existing Aion project session, which must read the latest document and verify the target and full readback.',
    'grant-delete-explicit': 'HIGH IMPACT: authorize deletion of one exact text-only section on an exact official Feishu/Lark Docx HTTPS URL explicitly supplied in the current user request. It does not authorize replacement or reordering; ambiguous targets and sections containing resources are refused.',
    'grant-reorder-explicit': 'Authorize moving one exact text-only section after another exact section on an official Docx URL explicitly supplied in the current user request. It does not authorize replacement or deletion; ambiguous targets and sections containing resources are refused.',
    'revoke-create': 'Disable standing authorization for new Docx creation.',
    'revoke-append': `Disable standing append authorization for this exact Docx: ${value}.`,
    'revoke-append-explicit': 'Disable standing append authorization for user-supplied Docx URLs. Exact URL allowlist grants remain active until separately revoked.',
    'revoke-edit-explicit': 'Disable standing authorization for exact text or text-only section replacement.',
    'revoke-delete-explicit': 'Disable standing authorization for text-only section deletion.',
    'revoke-reorder-explicit': 'Disable standing authorization for moving text-only sections.',
    'revoke-all': 'Disable all standing Feishu Docx creation, append, edit, delete, and reorder authorizations.',
  };
  const phrases = {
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
  };
  if (!await confirmPhrase(descriptions[command], phrases[command])) {
    stdout.write('No policy change was made.\n');
    process.exitCode = 1;
    return;
  }
  const result = updateFeishuDocxDelegation(command, { doc: value, confirmationPhrase: phrases[command] });
  stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.ok !== true) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    stdout.write(`${JSON.stringify({ ok: false, error: error?.message || 'cli_error' })}\n`);
    process.exitCode = 1;
  });
}
