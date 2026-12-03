import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';

function createFixture(files, listedPaths = Object.keys(files)) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-artifacts-test-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  for (const [rel, contents] of Object.entries(files)) {
    const file = path.join(workspace, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  const task = {
    workspace,
    artifacts: listedPaths.map((artifactPath) => ({ path: artifactPath, sha256: `sha-${artifactPath}` })),
  };
  const ctx = { manager: { store: { get: (id) => (id === 'task-test' ? task : null) } }, cfg: {} };
  return { root, workspace, task, ctx, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('get_artifact_binary is registered with bounded chunk schema', () => {
  const tool = MCP_TOOLS.find((item) => item.name === 'get_artifact_binary');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ['task_id', 'path']);
  assert.equal(tool.inputSchema.properties.offset_bytes.minimum, 0);
  assert.equal(tool.inputSchema.properties.max_bytes.minimum, 1);
  assert.equal(tool.inputSchema.properties.max_bytes.maximum, 49_152);
  assert.match(tool.description, /Base64/);
});

test('get_artifact_binary returns the requested Base64 chunk', async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x80, 0x11]);
  const fixture = createFixture({ 'image.png': bytes });
  try {
    const result = await callTool(
      'get_artifact_binary',
      { task_id: 'task-test', path: 'image.png', offset_bytes: 2, max_bytes: 4 },
      fixture.ctx
    );
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.offset_bytes, 2);
    assert.equal(result.structuredContent.bytes_read, 4);
    assert.deepEqual(Buffer.from(result.structuredContent.data_base64, 'base64'), bytes.subarray(2, 6));
    assert.equal(result.structuredContent.encoding, 'base64');
  } finally {
    fixture.cleanup();
  }
});

test('get_artifact_binary reads and verifies the 69-byte PNG, beyond task metadata', async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQMgkDAAD4AJ3MaiF4AAAAAElFTkSuQmCC',
    'base64'
  );
  const expectedSha256 = '4258699ba0181027db1c32e7d9360339ccf87658015a24cd1424a0a5bd1b329c';
  const fixture = createFixture({ 'bridge-binary-e2e-20261113.png': png });
  fixture.task.artifacts[0].size = png.length;
  fixture.task.artifacts[0].sha256 = expectedSha256;
  try {
    // get_task-style metadata is not binary proof: it contains no file bytes.
    const metadataOnly = fixture.task.artifacts[0];
    assert.equal(metadataOnly.size, 69);
    assert.equal(metadataOnly.sha256, expectedSha256);
    assert.equal(Object.hasOwn(metadataOnly, 'data_base64'), false);

    const result = await callTool('get_artifact_binary', {
      task_id: 'task-test',
      path: 'bridge-binary-e2e-20261113.png',
    }, fixture.ctx);
    assert.equal(result.isError, false);
    const actualBytes = Buffer.from(result.structuredContent.data_base64, 'base64');
    assert.equal(result.structuredContent.total_size, 69);
    assert.equal(actualBytes.length, 69);
    assert.deepEqual(actualBytes, png);
    assert.equal(createHash('sha256').update(actualBytes).digest('hex'), expectedSha256);
    assert.deepEqual(actualBytes.subarray(0, 8), Buffer.from('89504e470d0a1a0a', 'hex'));
    assert.equal(result.structuredContent.eof, true);
  } finally {
    fixture.cleanup();
  }
});

test('get_artifact continues to return listed text artifacts', async () => {
  const contents = '本轮文本成果：完成\n';
  const fixture = createFixture({ 'notes.txt': Buffer.from(contents, 'utf8') });
  try {
    const result = await callTool(
      'get_artifact',
      { task_id: 'task-test', path: 'notes.txt' },
      fixture.ctx
    );
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.path, 'notes.txt');
    assert.equal(result.structuredContent.content, contents);
    assert.equal(result.structuredContent.sha256, 'sha-notes.txt');
  } finally {
    fixture.cleanup();
  }
});

test('text and binary tools reject external symlinks without exposing absolute paths', async () => {
  const fixture = createFixture({});
  try {
    const outside = path.join(fixture.root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'outside.bin'), Buffer.from([1, 2, 3]));
    fs.symlinkSync(outside, path.join(fixture.workspace, 'linked'), 'dir');
    fixture.task.artifacts.push({ path: 'linked/outside.bin', sha256: 'fixture' });

    for (const toolName of ['get_artifact', 'get_artifact_binary']) {
      const result = await callTool(toolName, { task_id: 'task-test', path: 'linked/outside.bin' }, fixture.ctx);
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.ok, false);
      assert.ok(!JSON.stringify(result).includes(fixture.root));
    }
  } finally {
    fixture.cleanup();
  }
});

test('text and binary tools reject files absent from task artifacts', async () => {
  const fixture = createFixture(
    { 'listed.bin': Buffer.from([1]), 'unlisted.bin': Buffer.from([2]) },
    ['listed.bin']
  );
  try {
    for (const toolName of ['get_artifact', 'get_artifact_binary']) {
      const result = await callTool(toolName, { task_id: 'task-test', path: 'unlisted.bin' }, fixture.ctx);
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.ok, false);
    }
  } finally {
    fixture.cleanup();
  }
});
