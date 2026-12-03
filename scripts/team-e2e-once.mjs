#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  AIONUI_NATIVE_TEAM_E2E_APPROVAL_TARGET as TARGET,
} from '../src/aionui-native-team-e2e-approval.mjs';
import { runAionUiNativeTeamE2EOnce } from '../src/aionui-native-team-send.mjs';

function parseArgs(argv) {
  const known = new Set([
    '--dry-run', '--execute', '--approve-exact-message', '--approve-model-costs',
    '--approve-one-post-only',
  ]);
  if (argv.some((arg) => !known.has(arg)) || (argv.includes('--dry-run') && argv.includes('--execute'))) {
    return null;
  }
  return {
    mode: argv.includes('--execute') ? 'execute' : 'dry-run',
    exact_message_approved: argv.includes('--approve-exact-message'),
    model_costs_approved: argv.includes('--approve-model-costs'),
    one_post_only_approved: argv.includes('--approve-one-post-only'),
  };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (!args) {
    return { ok: false, status: 'blocked', code: 'INVALID_ARGUMENTS', request_sent: false, writer_enabled: false };
  }

  const input = {
    team_id: TARGET.team_id,
    leader_slot_id: TARGET.leader_slot_id,
    content: TARGET.content,
    exact_message_approved: args.exact_message_approved,
    model_costs_approved: args.model_costs_approved,
    one_post_only_approved: args.one_post_only_approved,
    approval_token: `team-e2e_${randomBytes(16).toString('hex')}`,
  };

  if (args.mode === 'dry-run'
    && !args.exact_message_approved && !args.model_costs_approved
    && !args.one_post_only_approved) {
    return {
      ok: true,
      status: 'dry_run_preview',
      team_id: TARGET.team_id,
      leader_slot_id: TARGET.leader_slot_id,
      content: TARGET.content,
      approvals_present: false,
      request_sent: false,
      writer_enabled: false,
    };
  }

  return runAionUiNativeTeamE2EOnce(input, { mode: args.mode });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await main();
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.ok !== true) process.exitCode = 2;
}
