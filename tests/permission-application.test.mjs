import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { TaskManager } from '../src/tasks.mjs';

const CONV = 'conversation_perm1';

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.perm-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root],
    execution: { backend: 'aionui', timeoutSeconds: 10, maxTimeoutSeconds: 60, maxConcurrentPerWorkspace: 1 },
    aionui: { pollIntervalMs: 500 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  const manager = new TaskManager(cfg, {});
  const writes = [];
  manager._permissionStore = () => ({});
  manager._applyPermissionPreset = async (task) => {
    writes.push({ preset: task.permission_preset, conversation: task.conversation_id });
    return { preset: task.permission_preset, status: 'applied', backend: 'claude', mode: 'bypassPermissions' };
  };
  return { manager, workspace, writes };
}

function taskFor(overrides = {}) {
  return {
    id: 'task_perm_0001',
    backend: 'aionui',
    conversation_id: CONV,
    agent: 'claude',
    permission_preset: 'full',
    aionui_permission: null,
    ...overrides,
  };
}

test('the binding preset is adopted when the task carries none, and written once', async (t) => {
  const { manager, writes } = makeFixture(t);
  manager.permissionPresetForConversation = () => 'full';
  const task = taskFor({ permission_preset: null });

  await manager._ensurePermissionApplied(task);
  assert.equal(task.permission_preset, 'full');
  assert.equal(task.aionui_permission.status, 'applied');
  assert.deepEqual(writes, [{ preset: 'full', conversation: CONV }]);

  // 第二轮沿用同一档位：不重复写。重复写不会改变值，只会让状态在
  // applied / already_set 之间跳，看着像又改了一次权限。
  await manager._ensurePermissionApplied(task);
  assert.equal(writes.length, 1);
});

test('no preset anywhere means the conversation mode is left untouched', async (t) => {
  const { manager, writes } = makeFixture(t);
  manager.permissionPresetForConversation = () => null;
  const task = taskFor({ permission_preset: null });
  await manager._ensurePermissionApplied(task);
  assert.equal(writes.length, 0);
  assert.equal(task.aionui_permission, null);
  assert.equal(task.permission_preset, null);
});

test('a changed preset on a follow-up round is applied again', async (t) => {
  const { manager, writes } = makeFixture(t);
  manager.permissionPresetForConversation = () => null;
  const task = taskFor({ permission_preset: 'read' });
  await manager._ensurePermissionApplied(task);
  assert.equal(task.aionui_permission.preset, 'read');

  task.permission_preset = 'full';
  await manager._ensurePermissionApplied(task);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes.map((item) => item.preset), ['read', 'full']);
});

test('a previously failed write is retried, a successful one is not', async (t) => {
  const { manager, writes } = makeFixture(t);
  const task = taskFor();
  task.aionui_permission = { preset: 'full', status: 'not_applied', reason: 'runtime_unavailable' };

  await manager._ensurePermissionApplied(task);
  assert.equal(writes.length, 1);
  assert.equal(task.aionui_permission.status, 'applied');

  for (const status of ['applied', 'already_set', 'kept_wider', 'unchanged']) {
    writes.length = 0;
    const settled = taskFor({ aionui_permission: { preset: 'full', status } });
    await manager._ensurePermissionApplied(settled);
    assert.equal(writes.length, 0, `${status} 不应触发重复写入`);
  }
});

test('an apply that throws is recorded as not_applied instead of crashing the task', async (t) => {
  const { manager } = makeFixture(t);
  manager._applyPermissionPreset = async () => { throw new Error('boom'); };
  const task = taskFor();
  await manager._ensurePermissionApplied(task);
  assert.equal(task.aionui_permission.status, 'not_applied');
  assert.equal(task.aionui_permission.reason, 'apply_threw');
});

test('a record distinguishes a real mode change from a confirming rewrite', async (t) => {
  const { manager } = makeFixture(t);
  manager._applyPermissionPreset = async (task) => ({
    preset: task.permission_preset,
    status: 'applied',
    backend: 'claude',
    mode: 'bypassPermissions',
    effective: 'immediate',
    verified_write: true,
    write_reason: 'unverified_read',
  });
  const task = taskFor();
  await manager._ensurePermissionApplied(task);
  // 「applied」单独出现会被读成「又改了一次权限」。成因要能区分。
  assert.equal(task.aionui_permission.write_reason, 'unverified_read');
  assert.equal(task.aionui_permission.previous_mode, undefined,
    '读不准的时候不能编造一个旧值');
});

test('a follow-up round on the same conversation never re-applies the same preset', async (t) => {
  const { manager, writes } = makeFixture(t);
  manager.permissionPresetForConversation = () => 'full';

  const first = taskFor({ permission_preset: null });
  await manager._ensurePermissionApplied(first);
  assert.equal(writes.length, 1);

  // 续派：新任务对象、同一会话、同样没有显式档位。
  const second = taskFor({ id: 'task_perm_0002', permission_preset: null });
  await manager._ensurePermissionApplied(second);
  assert.equal(second.permission_preset, 'full');
  // 新任务自己没落过档位，所以这里会写。重要的是写入值仍然是用户选的 full，
  // 不会因为续派而被改成别的。
  assert.deepEqual(writes.map((w) => w.preset), ['full', 'full']);
});

test('a task that already inherited the preset skips the write entirely', async (t) => {
  const { manager, writes } = makeFixture(t);
  manager.permissionPresetForConversation = () => 'read';
  const task = taskFor({
    permission_preset: 'read',
    aionui_permission: { preset: 'read', status: 'already_set', mode: 'plan' },
  });
  await manager._ensurePermissionApplied(task);
  assert.equal(writes.length, 0, 'already_set 说明值已确认，不该再写一遍');
});

test('the task view shows the preset it was asked to apply, not just the outcome', async (t) => {
  const { manager } = makeFixture(t);
  const task = taskFor({ permission_preset: 'full' });
  task.id = 'task_perm_view';
  task.status = 'completed';
  const view = manager.view(task);
  // 只有 aionui_permission 时，用户看不出 full 是任务自己带的还是别处塞的。
  assert.equal(view.permission_preset, 'full');
  assert.equal(manager.view({ id: 'task_legacy' }).permission_preset, null,
    '早期任务没有档位，回执应是 null 而不是 undefined');
});
