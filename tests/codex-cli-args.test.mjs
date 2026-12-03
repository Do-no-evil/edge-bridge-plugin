import assert from 'node:assert/strict';
import test from 'node:test';
import { buildArgs } from '../src/codex.mjs';

const task = {
  workspace: '/tmp/bridge-workspace',
  thread_id: 'thread-123',
};

function args({ cfg = {}, isResume = false, taskOverrides = {} } = {}) {
  return buildArgs({
    cfg: { codex: {}, ...cfg },
    task: { ...task, ...taskOverrides },
    summaryFile: '/tmp/last-message.md',
    isResume,
  });
}

test('codex_cli defaults to danger-full-access with automatic approval for new tasks', () => {
  const argv = args();
  assert.deepEqual(argv.slice(0, 5), ['-s', 'danger-full-access', '-a', 'never', 'exec']);
  assert.deepEqual(argv.slice(-3), ['-C', task.workspace, '-']);
});

test('codex_cli applies the same policy to resumed threads', () => {
  const argv = args({ isResume: true });
  assert.deepEqual(argv.slice(0, 4), ['-a', 'never', 'exec', 'resume']);
  assert.ok(argv.includes('-c'));
  assert.ok(argv.includes('sandbox_mode="danger-full-access"'));
  assert.deepEqual(argv.slice(-2), [task.thread_id, '-']);
});

test('sandbox and approval configuration overrides are preserved', () => {
  const restricted = args({ taskOverrides: { sandbox: 'workspace-write' } });
  assert.ok(restricted.includes('workspace-write'));
  assert.ok(restricted.includes('-a'));
  assert.ok(restricted.includes('never'));

  const approvalPrompt = args({
    cfg: { codex: { sandbox: 'danger-full-access', autoApprove: false } },
  });
  assert.ok(approvalPrompt.includes('danger-full-access'));
  assert.equal(approvalPrompt.includes('-a'), false);
});

test('Codex model, network, and extra CLI config remain available', () => {
  const argv = args({
    cfg: {
      codex: {
        sandbox: 'workspace-write',
        autoApprove: true,
        networkAccess: true,
        model: 'configured-model',
        extraArgs: ['--color', 'never'],
        env: { EXAMPLE: 'preserved' },
      },
    },
  });
  assert.ok(argv.includes('--model'));
  assert.ok(argv.includes('configured-model'));
  assert.ok(argv.includes('sandbox_workspace_write.network_access=true'));
  assert.ok(argv.includes('--color'));
  assert.ok(argv.includes('never'));
});
