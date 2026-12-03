import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { grantWorkspaceRoot, inspectWorkspaceGrant, revokeWorkspaceRoot } from '../src/workspace-allowlist.mjs';

// 工作目录授权的边界：授权是用户显式做的一次动作，不是自动放宽。这里钉住
// 三件事——预检不写盘、只认绝对路径、绝不接受根目录。

function scratch(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-allowlist-')));
  const workspace = path.join(root, 'HAW');
  fs.mkdirSync(workspace);
  const configFile = path.join(root, 'bridge.config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    host: '127.0.0.1',
    allowedWorkspaceRoots: [path.join(root, 'existing')],
    auth: { token: 'keep-me' },
  }, null, 2));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = { allowedWorkspaceRoots: [path.join(root, 'existing')] };
  return { root, workspace, configFile, cfg };
}

test('inspection reports the effective state without touching the config file', (t) => {
  const s = scratch(t);
  const before = fs.readFileSync(s.configFile, 'utf8');
  const report = inspectWorkspaceGrant(s.cfg, s.workspace, { configFile: s.configFile });
  assert.equal(report.path, s.workspace);
  assert.equal(report.exists, true);
  assert.equal(report.already_allowed, false);
  assert.equal(report.covered_by, null);
  assert.deepEqual(report.allowed_workspace_roots, [path.join(s.root, 'existing')]);
  assert.equal(fs.readFileSync(s.configFile, 'utf8'), before, '预检只读，不写盘');
});

test('granting appends exactly one root and leaves every other config key untouched', (t) => {
  const s = scratch(t);
  const result = grantWorkspaceRoot(s.cfg, s.workspace, { configFile: s.configFile });
  assert.equal(result.changed, true);
  const written = JSON.parse(fs.readFileSync(s.configFile, 'utf8'));
  assert.deepEqual(written.allowedWorkspaceRoots, [path.join(s.root, 'existing'), s.workspace]);
  assert.deepEqual(written.auth, { token: 'keep-me' });
  assert.equal(written.host, '127.0.0.1');

  // 再授权一次不重复写入，也不谎称改过。
  const again = grantWorkspaceRoot({ allowedWorkspaceRoots: written.allowedWorkspaceRoots }, s.workspace, {
    configFile: s.configFile,
  });
  assert.equal(again.changed, false);
  assert.equal(again.already_allowed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.configFile, 'utf8')).allowedWorkspaceRoots.length, 2);
});

test('a directory already under an allowed root is reported as covered, not granted again', (t) => {
  const s = scratch(t);
  const nested = path.join(s.workspace, 'sub');
  fs.mkdirSync(nested);
  const cfg = { allowedWorkspaceRoots: [s.workspace] };
  const report = inspectWorkspaceGrant(cfg, nested, { configFile: s.configFile });
  assert.equal(report.already_allowed, true);
  assert.equal(report.covered_by, s.workspace);
});

test('relative paths, the filesystem root, and missing directories are refused', (t) => {
  const s = scratch(t);
  assert.throws(() => inspectWorkspaceGrant(s.cfg, 'Documents/HAW', { configFile: s.configFile }),
    /directory_must_be_absolute/u);
  assert.throws(() => inspectWorkspaceGrant(s.cfg, '/', { configFile: s.configFile }),
    /refusing_filesystem_root/u);
  assert.throws(() => grantWorkspaceRoot(s.cfg, path.join(s.root, 'nope'), { configFile: s.configFile }),
    /directory_missing/u);
  // 被拒之后配置原样不动。
  assert.deepEqual(JSON.parse(fs.readFileSync(s.configFile, 'utf8')).allowedWorkspaceRoots,
    [path.join(s.root, 'existing')]);
});

test('revoking removes only the exact path and never a parent that covers it', (t) => {
  const s = scratch(t);
  grantWorkspaceRoot(s.cfg, s.workspace, { configFile: s.configFile });
  const cfgAfter = { allowedWorkspaceRoots: [path.join(s.root, 'existing'), s.workspace] };

  // 撤销一个只是「被覆盖」的父目录条目时不删：那会影响别的会话。
  const unrelated = revokeWorkspaceRoot(cfgAfter, s.root, { configFile: s.configFile });
  assert.equal(unrelated.removed, false);

  const removed = revokeWorkspaceRoot(cfgAfter, s.workspace, { configFile: s.configFile });
  assert.equal(removed.removed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.configFile, 'utf8')).allowedWorkspaceRoots,
    [path.join(s.root, 'existing')]);
});
