import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import test from 'node:test';
import { collectArtifacts, collectArtifactsWithStatus, getArtifactBinaryChunk, openArtifactFile, snapshotWorkspaceFiles } from '../src/artifacts.mjs';

function createTaskFixture(files, listedPaths = Object.keys(files)) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-binary-test-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  for (const [rel, contents] of Object.entries(files)) {
    const file = path.join(workspace, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  return {
    root,
    task: { workspace, artifacts: listedPaths.map((artifactPath) => ({ path: artifactPath })) },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('collectArtifacts excludes old declared files and keeps current files', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'artifacts-test-'));
  const sinceMs = Date.now() - 10_000;
  const oldTime = (sinceMs - 3_000) / 1_000;

  try {
    const bridgeDir = path.join(workspace, '.bridge');
    fs.mkdirSync(bridgeDir);

    fs.writeFileSync(path.join(workspace, 'old.txt'), 'old');
    fs.utimesSync(path.join(workspace, 'old.txt'), oldTime, oldTime);

    fs.writeFileSync(path.join(workspace, 'updated.txt'), 'before');

    const declarationFile = path.join(bridgeDir, 'ARTIFACTS.json');
    fs.writeFileSync(declarationFile, JSON.stringify(['old.txt', 'updated.txt', '.bridge/leak.md']));
    const cfg = { artifacts: { ignoreDirs: [], maxFiles: 200, maxBytesPerFile: 100_000 } };
    const baseline = snapshotWorkspaceFiles({ workspace, cfg });
    assert.equal(baseline.status, 'complete');

    fs.writeFileSync(path.join(workspace, 'updated.txt'), 'updated');
    fs.writeFileSync(path.join(workspace, '.bridge', 'leak.md'), 'must not be listed');
    fs.writeFileSync(path.join(workspace, 'new.txt'), 'new');

    const items = collectArtifacts({
      workspace,
      sinceMs,
      taskId: 'task_declared_files',
      taskStatus: 'completed',
      baseline,
      hints: ['.bridge/leak.md'],
      cfg,
    });
    const byPath = new Map(items.map((item) => [item.path, item]));

    assert.equal(byPath.has('old.txt'), false);
    assert.equal(byPath.get('updated.txt')?.declared, true);
    assert.equal(byPath.get('new.txt')?.declared, false);
    assert.equal(byPath.has('.bridge/leak.md'), false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('collectArtifacts binds fresh and modified workspace files to a completed task with safe metadata', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-collect-test-'));
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside.txt');
  fs.mkdirSync(workspace);
  try {
    const cfg = { artifacts: { ignoreDirs: [] } };
    fs.writeFileSync(path.join(workspace, 'preexisting-recent.md'), 'existing before task');
    fs.writeFileSync(path.join(workspace, 'existing.md'), 'old\n');
    const baseline = snapshotWorkspaceFiles({ workspace, cfg });
    const sinceMs = Date.now();
    fs.writeFileSync(path.join(workspace, 'a.md'), '# A\n');
    fs.writeFileSync(path.join(workspace, 'b.csv'), 'x,y\n1,2\n');
    fs.writeFileSync(path.join(workspace, 'c.txt'), 'C\n');
    fs.writeFileSync(path.join(workspace, 'existing.md'), 'modified\n');
    fs.writeFileSync(outside, 'outside');
    fs.mkdirSync(path.join(workspace, '.bridge', 'data'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.bridge', 'data', 'private.txt'), 'private');
    fs.writeFileSync(path.join(workspace, '.bridge', 'output.md'), 'also private');
    fs.writeFileSync(path.join(workspace, '.bridge', 'ARTIFACTS.json'), JSON.stringify(['.bridge/output.md', 'a.md']));
    fs.mkdirSync(path.join(workspace, 'secrets'));
    fs.writeFileSync(path.join(workspace, 'secrets', 'notes.txt'), 'secret directory');
    fs.mkdirSync(path.join(workspace, 'private-data'));
    fs.writeFileSync(path.join(workspace, 'private-data', 'report.md'), 'private directory');
    fs.writeFileSync(path.join(workspace, '.env.local'), 'secret');
    fs.writeFileSync(path.join(workspace, 'service-token.txt'), 'secret');
    fs.writeFileSync(path.join(workspace, 'api_key.json'), '{"token":"private"}');
    fs.symlinkSync(outside, path.join(workspace, 'linked.txt'));

    const items = collectArtifacts({
      workspace,
      sinceMs,
      taskId: 'task_artifact_test',
      hints: [outside, 'linked.txt', '.bridge/output.md'],
      taskStatus: 'completed',
      baseline,
      cfg,
    });
    const byPath = new Map(items.map((item) => [item.path, item]));
    assert.deepEqual([...byPath.keys()].sort(), ['a.md', 'b.csv', 'c.txt', 'existing.md']);
    for (const item of byPath.values()) {
      assert.equal(item.task_id, 'task_artifact_test');
      assert.equal(item.sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(workspace, item.path))).digest('hex'));
      assert.ok(Number.isFinite(Date.parse(item.mtime)));
      const expectedSource = item.path === 'existing.md' ? 'modified_since_task_start'
        : item.path === 'a.md' ? 'declared' : 'new_since_task_start';
      assert.equal(item.source, expectedSource);
    }
    assert.equal(byPath.get('a.md').format, 'md');
    assert.equal(byPath.get('b.csv').format, 'csv');
    assert.equal(byPath.get('c.txt').format, 'txt');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot limit exhaustion marks attribution unknown and collection fails closed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-baseline-limit-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(workspace, `file-${i}.txt`), String(i));
  try {
    const cfg = { artifacts: { ignoreDirs: [], maxScanEntries: 2, maxFiles: 2 } };
    const baseline = snapshotWorkspaceFiles({ workspace, cfg });
    assert.equal(baseline.status, 'incomplete');
    fs.writeFileSync(path.join(workspace, 'new-output.txt'), 'new');
    assert.deepEqual(collectArtifacts({
      workspace, taskId: 'task_unknown_baseline', taskStatus: 'completed', baseline,
      sinceMs: Date.now() - 1000, cfg,
    }), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('collectArtifacts never lists unfinished task output and enforces workspace allowlist', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-scope-test-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'result.md'), 'partial');
  try {
    const cfg = { artifacts: {} };
    const common = { workspace, sinceMs: Date.now() - 1000, taskId: 'task_scope', cfg, baseline: snapshotWorkspaceFiles({ workspace, cfg }) };
    assert.deepEqual(collectArtifacts({ ...common }), []);
    assert.deepEqual(collectArtifacts({ ...common, taskStatus: 'running' }), []);
    assert.deepEqual(collectArtifacts({ ...common, taskStatus: 'completed', baseline: null }), []);
    assert.deepEqual(collectArtifacts({ ...common, taskStatus: 'completed', cfg: { ...cfg, allowedWorkspaceRoots: [path.join(root, 'elsewhere')] } }), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('artifact reader rejects secret paths even if a task record lists them', () => {
  const fixture = createTaskFixture({
    '.env': 'token',
    'private.txt': 'private',
    '.bridge/data/secret.txt': 'private data',
    '.bridge/output.md': 'bridge private',
    'api_key.json': '{"token":"private"}',
    '.git/config': 'git config',
    'node_modules/lib/index.js': 'dependency',
    'private-data/report.md': 'private directory',
    'safe.txt': 'safe',
  }, ['.env', 'private.txt', '.bridge/data/secret.txt', '.bridge/output.md', '.git/config', 'node_modules/lib/index.js', 'private-data/report.md', 'api_key.json', 'safe.txt']);
  try {
    for (const artifactPath of ['.env', 'private.txt', '.bridge/data/secret.txt', '.bridge/output.md', '.git/config', 'node_modules/lib/index.js', 'private-data/report.md', 'api_key.json']) {
      assert.throws(() => getArtifactBinaryChunk({ task: fixture.task, path: artifactPath }));
    }
    assert.equal(Buffer.from(getArtifactBinaryChunk({ task: fixture.task, path: 'safe.txt' }).data_base64, 'base64').toString(), 'safe');
    assert.throws(() => getArtifactBinaryChunk({
      task: fixture.task, path: 'safe.txt', cfg: { allowedWorkspaceRoots: [path.join(fixture.root, 'other')] },
    }));
    fixture.task.id = 'task_current';
    fixture.task.artifacts.find((item) => item.path === 'safe.txt').task_id = 'task_other';
    assert.throws(() => getArtifactBinaryChunk({ task: fixture.task, path: 'safe.txt' }));
  } finally {
    fixture.cleanup();
  }
});

test('getArtifactBinaryChunk returns fixed PNG bytes exactly', () => {
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
      '0000000b49444154789c636000020000050001a5f645400000000049454e44ae426082',
    'hex'
  );
  const fixture = createTaskFixture({ 'pixel.png': png });
  try {
    const result = getArtifactBinaryChunk({ task: fixture.task, path: 'pixel.png' });
    assert.deepEqual(Buffer.from(result.data_base64, 'base64'), png);
    assert.equal(result.encoding, 'base64');
    assert.equal(result.total_size, png.length);
    assert.equal(result.eof, true);
  } finally {
    fixture.cleanup();
  }
});

test('getArtifactBinaryChunk chunks concatenate to the original bytes', () => {
  const bytes = Buffer.from(Array.from({ length: 113 }, (_, i) => (i * 37) % 256));
  const fixture = createTaskFixture({ 'data.bin': bytes });
  try {
    const chunks = [];
    let offset = 0;
    let eof = false;
    while (!eof) {
      const result = getArtifactBinaryChunk({
        task: fixture.task,
        path: 'data.bin',
        offset_bytes: offset,
        max_bytes: 17,
      });
      assert.ok(result.bytes_read <= 17);
      chunks.push(Buffer.from(result.data_base64, 'base64'));
      offset = result.next_offset_bytes;
      eof = result.eof;
    }
    assert.deepEqual(Buffer.concat(chunks), bytes);
  } finally {
    fixture.cleanup();
  }
});

test('getArtifactBinaryChunk validates offsets and chunk lengths', () => {
  const fixture = createTaskFixture({ 'data.bin': Buffer.from([1, 2, 3]) });
  try {
    for (const offset_bytes of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, 4]) {
      assert.throws(() => getArtifactBinaryChunk({ task: fixture.task, path: 'data.bin', offset_bytes }));
    }
    for (const max_bytes of [0, -1, 1.5, 49_153, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => getArtifactBinaryChunk({ task: fixture.task, path: 'data.bin', max_bytes }));
    }
  } finally {
    fixture.cleanup();
  }
});

test('getArtifactBinaryChunk rejects paths absent from task artifacts', () => {
  const fixture = createTaskFixture({ 'present.bin': Buffer.from([1]), 'unlisted.bin': Buffer.from([2]) }, ['present.bin']);
  try {
    assert.throws(() => getArtifactBinaryChunk({ task: fixture.task, path: 'unlisted.bin' }));
  } finally {
    fixture.cleanup();
  }
});

test('getArtifactBinaryChunk rejects a directory symlink escaping the workspace', () => {
  const fixture = createTaskFixture({});
  try {
    const outside = path.join(fixture.root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.bin'), Buffer.from([1, 2, 3]));
    fs.symlinkSync(outside, path.join(fixture.task.workspace, 'linked'), 'dir');
    fixture.task.artifacts.push({ path: 'linked/secret.bin' });
    assert.throws(() => getArtifactBinaryChunk({ task: fixture.task, path: 'linked/secret.bin' }));
  } finally {
    fixture.cleanup();
  }
});

test('getArtifactBinaryChunk preserves UTF-8 text bytes', () => {
  const text = '成果内容：已完成🙂\n';
  const fixture = createTaskFixture({ 'notes.txt': Buffer.from(text, 'utf8') });
  try {
    const result = getArtifactBinaryChunk({ task: fixture.task, path: 'notes.txt' });
    assert.equal(Buffer.from(result.data_base64, 'base64').toString('utf8'), text);
  } finally {
    fixture.cleanup();
  }
});

// ---- 工作目录 = Bridge 仓库根：自身运行数据不能吃掉扫描预算 ------------------
// 2026-11-26 实测：task_20261126011434_2ed26a 写入 5 个文件、
// task_20261126013842_429df1 写入 r1.txt，两条都报 artifacts=[] 且
// artifact_collection_status=unknown。工作目录就是仓库根，`data/` 下 2566 个
// 文件、`tmpdata-cand` 下 2450 个，基线扫描撞上 maxScanEntries=5000，
// 基线 status=incomplete，收集直接返回 unknown。下面用同样形状的 fixture 复现。

function repoLikeWorkspace({ dataFiles = 6000, sourceFiles = 20 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-repo-root-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'tasks'), { recursive: true });
  for (let i = 0; i < dataFiles; i += 1) fs.writeFileSync(path.join(dataDir, 'tasks', `t${i}.json`), String(i));
  for (let i = 0; i < sourceFiles; i += 1) fs.writeFileSync(path.join(root, `src-${i}.mjs`), 'export {};\n');
  return { root, dataDir };
}

test('a repo-root workspace keeps its own dataDir out of the scan, so a nested new file is collected', () => {
  const { root, dataDir } = repoLikeWorkspace();
  try {
    const cfg = { dataDir, allowedWorkspaceRoots: [root], artifacts: { ignoreDirs: ['.git', 'node_modules', '.bridge'] } };
    const baseline = snapshotWorkspaceFiles({ workspace: root, cfg });
    assert.equal(baseline.status, 'complete', 'Bridge 的运行数据目录不该把基线顶成 incomplete');
    assert.equal(baseline.reason, null);
    assert.equal(baseline.files.some((file) => file.path.startsWith('data/')), false,
      '任务台账与配对凭据不是本任务的产出，不能进基线');

    fs.mkdirSync(path.join(root, 'reply-correlation-retest-20261126'));
    fs.writeFileSync(path.join(root, 'reply-correlation-retest-20261126', 'r1.txt'), 'REPLY-CORRELATION-20261126\n47\n2209\n');
    const collected = collectArtifactsWithStatus({
      workspace: root, sinceMs: Date.now() - 1000, cfg, taskId: 'task_repo_root', taskStatus: 'completed', baseline,
    });
    assert.equal(collected.status, 'ready', JSON.stringify(collected));
    assert.deepEqual(collected.artifacts.map((item) => item.path), ['reply-correlation-retest-20261126/r1.txt']);
    assert.equal(collected.artifacts[0].sha256,
      crypto.createHash('sha256').update('REPLY-CORRELATION-20261126\n47\n2209\n').digest('hex'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a dataDir outside the workspace changes nothing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-external-data-'));
  const workspace = path.join(root, 'workspace');
  const dataDir = path.join(root, 'bridge-data');
  fs.mkdirSync(workspace);
  fs.mkdirSync(dataDir);
  try {
    fs.writeFileSync(path.join(workspace, 'src.mjs'), 'x');
    fs.writeFileSync(path.join(dataDir, 'task.json'), '{}');
    const cfg = { dataDir, allowedWorkspaceRoots: [workspace], artifacts: { ignoreDirs: [] } };
    const baseline = snapshotWorkspaceFiles({ workspace, cfg });
    assert.equal(baseline.status, 'complete');
    assert.deepEqual(baseline.files.map((file) => file.path), ['src.mjs']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an incomplete baseline reports why, and collection surfaces that reason instead of a bare unknown', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-reason-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(workspace, `file-${i}.txt`), String(i));
  try {
    const cfg = { allowedWorkspaceRoots: [workspace], artifacts: { ignoreDirs: [], maxScanEntries: 2, maxFiles: 2 } };
    const baseline = snapshotWorkspaceFiles({ workspace, cfg });
    assert.equal(baseline.status, 'incomplete');
    assert.equal(baseline.reason, 'scan_entry_budget_exceeded', '必须说清是哪一条上限被顶到');

    const collected = collectArtifactsWithStatus({
      workspace, sinceMs: Date.now() - 1000, cfg, taskId: 'task_reason', taskStatus: 'completed', baseline,
    });
    assert.equal(collected.status, 'unknown');
    assert.equal(collected.reason, 'baseline_incomplete');
    assert.equal(collected.baseline_reason, 'scan_entry_budget_exceeded');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a task-start time that was never recorded is a named failure, not an anonymous unknown', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-since-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  try {
    const cfg = { allowedWorkspaceRoots: [workspace], artifacts: { ignoreDirs: [] } };
    const baseline = snapshotWorkspaceFiles({ workspace, cfg });
    assert.equal(collectArtifactsWithStatus({
      workspace, sinceMs: Number.NaN, cfg, taskId: 'task_no_start', taskStatus: 'completed', baseline,
    }).reason, 'task_start_time_missing');
    assert.equal(collectArtifactsWithStatus({
      workspace, sinceMs: Date.now(), cfg, taskId: '', taskStatus: 'completed', baseline,
    }).reason, 'task_id_missing');
    assert.equal(collectArtifactsWithStatus({
      workspace, sinceMs: Date.now(), cfg, taskId: 'task_x', taskStatus: 'completed', baseline: null,
    }).reason, 'baseline_missing');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('files that predate the task are never reported as this task\'s output', () => {
  const { root, dataDir } = repoLikeWorkspace({ dataFiles: 10, sourceFiles: 3 });
  try {
    const cfg = { dataDir, allowedWorkspaceRoots: [root], artifacts: { ignoreDirs: [] } };
    fs.mkdirSync(path.join(root, 'history'));
    fs.writeFileSync(path.join(root, 'history', 'old-result.md'), 'from a previous round');
    const baseline = snapshotWorkspaceFiles({ workspace: root, cfg });
    assert.equal(baseline.status, 'complete');

    const collected = collectArtifactsWithStatus({
      workspace: root, sinceMs: Date.now() - 1000, cfg, taskId: 'task_history', taskStatus: 'completed', baseline,
    });
    assert.equal(collected.status, 'ready');
    assert.deepEqual(collected.artifacts, [], '同目录的历史文件不能被算成本轮新成果');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a large repository under the default budget still completes once its own dataDir is excluded', () => {
  // 现实规模：工作目录 5500+ 个安全文件，默认 maxBaselineFiles 是 5000。
  // 排除 dataDir 后必须留出余量，否则换个更大的仓库又会撞同一堵墙。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-large-repo-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  try {
    for (let i = 0; i < 5600; i += 1) fs.writeFileSync(path.join(dataDir, `n${i}.json`), '{}');
    for (let i = 0; i < 120; i += 1) fs.writeFileSync(path.join(root, `mod-${i}.mjs`), 'x');
    const cfg = { dataDir, allowedWorkspaceRoots: [root], artifacts: { ignoreDirs: [] } };
    const baseline = snapshotWorkspaceFiles({ workspace: root, cfg });
    assert.equal(baseline.status, 'complete');
    assert.equal(baseline.files.length, 120);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a configured but not-yet-created dataDir does not throw or change the snapshot', () => {
  // dataDir 默认是相对路径 `data`，首次启动时目录可能还没建出来。排除逻辑不能
  // 因为 realpath 失败就把快照打坏。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-missing-datadir-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  try {
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'a');
    const cfg = { dataDir: path.join(workspace, 'data'), allowedWorkspaceRoots: [workspace], artifacts: { ignoreDirs: [] } };
    const snapshot = snapshotWorkspaceFiles({ workspace, cfg });
    assert.equal(snapshot.status, 'complete');
    assert.deepEqual(snapshot.files.map((file) => file.path), ['a.txt']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a dataDir symlinked into the workspace is still excluded by its real path', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-linked-datadir-'));
  const workspace = path.join(root, 'workspace');
  const actual = path.join(workspace, 'real-data');
  const link = path.join(root, 'data-link');
  fs.mkdirSync(actual, { recursive: true });
  fs.symlinkSync(actual, link);
  try {
    fs.writeFileSync(path.join(actual, 'ledger.json'), '{}');
    fs.writeFileSync(path.join(workspace, 'out.txt'), 'output');
    const cfg = { dataDir: link, allowedWorkspaceRoots: [workspace], artifacts: { ignoreDirs: [] } };
    const snapshot = snapshotWorkspaceFiles({ workspace, cfg });
    assert.equal(snapshot.status, 'complete');
    assert.deepEqual(snapshot.files.map((file) => file.path), ['out.txt']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the dataDir exclusion cannot be bypassed by a hint or a .bridge/ARTIFACTS.json declaration', () => {
  // 快照跳过 dataDir，但 hint 和声明是两条独立入口。只挡常规扫描不够：
  // 任务只要声明 data/browser-return/pairing.json，或让 agent 报一次该路径的
  // 变更，内部台账与凭据就会重新回到交付物清单里。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-bypass-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'browser-return'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'browser-return', 'pairing.json'), '{"fixture":true}');
  fs.mkdirSync(path.join(root, '.bridge'));
  fs.writeFileSync(path.join(root, '.bridge', 'ARTIFACTS.json'),
    JSON.stringify(['data/browser-return/pairing.json', 'report/result.md']));
  try {
    const cfg = { dataDir, allowedWorkspaceRoots: [root], artifacts: { ignoreDirs: [] } };
    const baseline = snapshotWorkspaceFiles({ workspace: root, cfg });
    assert.equal(baseline.status, 'complete');
    // 基线之后再写：这份普通文件必须是本任务的新产出。
    fs.mkdirSync(path.join(root, 'report'));
    fs.writeFileSync(path.join(root, 'report', 'result.md'), 'legit output');
    // 内部数据目录里的文件同样在基线之后被改动过，但不该出现在结果里。
    fs.writeFileSync(path.join(dataDir, 'browser-return', 'pairing.json'), '{"fixture":true,"v":2}');

    const declared = collectArtifactsWithStatus({
      workspace: root, sinceMs: Date.now() - 1000, cfg, taskId: 'task_decl', taskStatus: 'completed', baseline,
    });
    assert.equal(declared.status, 'ready');
    assert.deepEqual(declared.artifacts.map((item) => item.path), ['report/result.md'],
      '声明里的内部数据目录路径必须被跳过，普通文件仍然照常收集');

    const hinted = collectArtifactsWithStatus({
      workspace: root, sinceMs: Date.now() - 1000, cfg, taskId: 'task_hint', taskStatus: 'completed', baseline,
      hints: ['data/browser-return/pairing.json', 'report/result.md'],
    });
    assert.equal(hinted.status, 'ready');
    assert.deepEqual(hinted.artifacts.map((item) => item.path), ['report/result.md']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a dataDir sibling with a shared prefix is not excluded', () => {
  // `data` 与 `data-archive` 是不同目录。按字符串前缀判断会把后者误伤成内部数据。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-prefix-'));
  const workspace = path.join(root, 'workspace');
  const dataDir = path.join(workspace, 'data');
  const sibling = path.join(workspace, 'data-archive');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(sibling);
  try {
    fs.writeFileSync(path.join(dataDir, 'ledger.json'), '{}');
    const cfg = { dataDir, allowedWorkspaceRoots: [workspace], artifacts: { ignoreDirs: [] } };
    const baseline = snapshotWorkspaceFiles({ workspace, cfg });
    assert.equal(baseline.status, 'complete');
    assert.deepEqual(baseline.files.map((file) => file.path), []);
    fs.writeFileSync(path.join(sibling, 'kept.md'), 'keep me');

    const collected = collectArtifactsWithStatus({
      workspace, sinceMs: Date.now() - 1000, cfg, taskId: 'task_prefix', taskStatus: 'completed', baseline,
    });
    assert.equal(collected.status, 'ready');
    assert.deepEqual(collected.artifacts.map((item) => item.path), ['data-archive/kept.md']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a dataDir that is a single file inside the workspace does not break collection', () => {
  // dataDir 等于工作区本身的情形已经改为直接拒绝（见后面「工作区本身就是内部
  // 数据目录」两条）；dataDir 是工作区里一个普通文件时行为不变。
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-degenerate-'));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace);
  try {
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'a');
    const dataDir = path.join(workspace, 'ledger.json');
    fs.writeFileSync(dataDir, '{}');
    const cfg = { dataDir, allowedWorkspaceRoots: [workspace], artifacts: { ignoreDirs: [] } };
    const snapshot = snapshotWorkspaceFiles({ workspace, cfg });
    assert.equal(snapshot.status, 'complete');
    const collected = collectArtifactsWithStatus({
      workspace, sinceMs: Date.now() - 1000, cfg, taskId: 'task_degenerate', taskStatus: 'completed', baseline: snapshot,
    });
    assert.equal(collected.status, 'ready');
    assert.deepEqual(collected.artifacts, []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---- 读取侧：历史登记的内部运行数据路径也不能读 ------------------------------
// 2026-11-26：收集侧已排除 dataDir，但读取侧只看「任务记录里登记过」。历史台账
// 里 858 条 `data/...` 就是这样还能被 get_artifact 取出来的。用假文件验证。

test('text and binary readers reject paths inside the configured dataDir', () => {
  const fixture = createTaskFixture({
    'data/browser-return/pairing.json': '{"fixture":true}',
    'data/tasks/task_old/events_1.jsonl': '{"fixture":true}',
    'data-archive/kept.txt': 'keep',
    'out.txt': 'output',
  });
  const cfg = {
    dataDir: path.join(fixture.task.workspace, 'data'),
    allowedWorkspaceRoots: [fixture.task.workspace],
    artifacts: { ignoreDirs: [] },
  };
  try {
    for (const artifactPath of ['data/browser-return/pairing.json', 'data/tasks/task_old/events_1.jsonl']) {
      assert.throws(() => openArtifactFile(fixture.task, artifactPath, cfg),
        /bridge runtime data/u, `文本读取必须拒绝 ${artifactPath}`);
      assert.throws(() => getArtifactBinaryChunk({ task: fixture.task, path: artifactPath, cfg }),
        /bridge runtime data/u, `二进制读取必须拒绝 ${artifactPath}`);
    }
    // 相似前缀与普通文件不受影响。
    const kept = getArtifactBinaryChunk({ task: fixture.task, path: 'data-archive/kept.txt', cfg });
    assert.equal(Buffer.from(kept.data_base64, 'base64').toString(), 'keep');
    const opened = openArtifactFile(fixture.task, 'out.txt', cfg);
    try { assert.equal(opened.stat.size, 6); } finally { fs.closeSync(opened.fd); }
    // 没有传 cfg 时保持原有契约：只按登记路径与工作区约束判定。
    assert.equal(getArtifactBinaryChunk({ task: fixture.task, path: 'data-archive/kept.txt' }).bytes_read, 4);
  } finally {
    fixture.cleanup();
  }
});

test('a symlink or alias into the dataDir is rejected by real path', () => {
  const fixture = createTaskFixture({
    'data/ledger.json': '{"fixture":true}',
    'shortcut.json': '{"fixture":true}',
  });
  const workspace = fixture.task.workspace;
  const cfg = { dataDir: path.join(workspace, 'data'), allowedWorkspaceRoots: [workspace], artifacts: { ignoreDirs: [] } };
  try {
    // 指向内部数据目录的目录符号链接：工作区内、登记路径合法，但真实路径在 dataDir。
    fs.symlinkSync(path.join(workspace, 'data'), path.join(workspace, 'alias-dir'));
    fixture.task.artifacts.push({ path: 'alias-dir/ledger.json' });
    assert.throws(() => openArtifactFile(fixture.task, 'alias-dir/ledger.json', cfg));
    assert.throws(() => getArtifactBinaryChunk({ task: fixture.task, path: 'alias-dir/ledger.json', cfg }));

    // dataDir 本身以符号链接形式配置：按真实路径同样拒绝。
    const linkedData = path.join(fixture.root, 'data-link');
    fs.symlinkSync(path.join(workspace, 'data'), linkedData);
    const linkedCfg = { dataDir: linkedData, allowedWorkspaceRoots: [workspace], artifacts: { ignoreDirs: [] } };
    assert.throws(() => openArtifactFile(fixture.task, 'data/ledger.json', linkedCfg));
    // 普通文件用同一份 cfg 仍然可读。
    const opened = openArtifactFile(fixture.task, 'shortcut.json', linkedCfg);
    try { assert.equal(opened.stat.size, '{"fixture":true}'.length); } finally { fs.closeSync(opened.fd); }
  } finally {
    fixture.cleanup();
  }
});

test('a dataDir outside the workspace does not block reads', () => {
  const fixture = createTaskFixture({ 'data/report.md': 'user data, not bridge runtime' });
  const cfg = {
    dataDir: path.join(fixture.root, 'bridge-data-outside'),
    allowedWorkspaceRoots: [fixture.task.workspace],
    artifacts: { ignoreDirs: [] },
  };
  try {
    const opened = openArtifactFile(fixture.task, 'data/report.md', cfg);
    try { assert.equal(opened.stat.size, 'user data, not bridge runtime'.length); } finally { fs.closeSync(opened.fd); }
  } finally {
    fixture.cleanup();
  }
});

// ---- 工作区本身就是内部数据目录：收集与读取都必须拒绝 ------------------------
// 2026-11-26 收口：submit_task 的 workspace 参数只校验白名单，不排除 dataDir。
// 工作区设成 dataDir（或它里面的子目录）时，bridgeDataRoot 返回 null，整条
// 排除失效，任务台账与配对凭据会被当成产出并可通过 get_artifact 读出。

test('a workspace that is the dataDir itself yields no artifacts and cannot be read', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-ws-is-data-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'browser-return'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'browser-return', 'pairing.json'), '{"fixture":true}');
  try {
    const cfg = { dataDir, allowedWorkspaceRoots: [root], artifacts: { ignoreDirs: [] } };
    const snapshot = snapshotWorkspaceFiles({ workspace: dataDir, cfg });
    assert.equal(snapshot.status, 'unavailable');
    assert.equal(snapshot.reason, 'workspace_inside_bridge_data_dir');
    assert.deepEqual(snapshot.files, []);

    const collected = collectArtifactsWithStatus({
      workspace: dataDir, sinceMs: Date.now() - 1000, cfg, taskId: 'task_ws_data', taskStatus: 'completed', baseline: snapshot,
    });
    assert.equal(collected.status, 'unknown');
    assert.equal(collected.reason, 'baseline_workspace_unavailable');
    assert.equal(collected.baseline_reason, 'workspace_inside_bridge_data_dir');

    // 即便记录里登记过，读取也拒绝。
    const task = {
      id: 'task_ws_data', workspace: dataDir,
      artifacts: [{ path: 'browser-return/pairing.json', task_id: 'task_ws_data' }],
    };
    assert.equal(openArtifactFile(task, 'browser-return/pairing.json', cfg), undefined);
  } catch (error) {
    assert.match(String(error?.message || ''), /bridge runtime data/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a workspace nested inside the dataDir is refused the same way', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-ws-in-data-'));
  const dataDir = path.join(root, 'data');
  const nested = path.join(dataDir, 'tasks', 'some-workspace');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'out.txt'), 'x');
  try {
    const cfg = { dataDir, allowedWorkspaceRoots: [root], artifacts: { ignoreDirs: [] } };
    const snapshot = snapshotWorkspaceFiles({ workspace: nested, cfg });
    assert.equal(snapshot.status, 'unavailable');
    assert.equal(snapshot.reason, 'workspace_inside_bridge_data_dir');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a normal workspace beside the dataDir is unaffected by the refusal', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-ws-beside-'));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'work');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(workspace);
  try {
    const cfg = { dataDir, allowedWorkspaceRoots: [root], artifacts: { ignoreDirs: [] } };
    const baseline = snapshotWorkspaceFiles({ workspace, cfg });
    assert.equal(baseline.status, 'complete');
    fs.writeFileSync(path.join(workspace, 'out.txt'), 'ok');
    const collected = collectArtifactsWithStatus({
      workspace, sinceMs: Date.now() - 1000, cfg, taskId: 'task_beside', taskStatus: 'completed', baseline,
    });
    assert.equal(collected.status, 'ready');
    assert.deepEqual(collected.artifacts.map((item) => item.path), ['out.txt']);
    const opened = openArtifactFile({ id: 'task_beside', workspace, artifacts: [{ path: 'out.txt', task_id: 'task_beside' }] }, 'out.txt', cfg);
    try { assert.equal(opened.stat.size, 2); } finally { fs.closeSync(opened.fd); }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
