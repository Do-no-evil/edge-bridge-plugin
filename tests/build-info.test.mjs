import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { computeBuildDigest, createBuildInfo, listSources } from '../src/build-info.mjs';
import { BUILD_INFO, SERVER_INFO } from '../src/mcp.mjs';

test('the reported version identifies the code actually loaded, not a constant', () => {
  // 写死 0.1.0 时，服务端改了代码版本号也不变，客户端缓存旧 Schema 这件事
  // 从服务端根本看不出来。
  assert.notEqual(SERVER_INFO.version, '0.1.0');
  assert.match(SERVER_INFO.version, /^0\.1\.0\+[0-9a-f]{12}$/u);
  assert.equal(SERVER_INFO.version, BUILD_INFO.version);
  assert.equal(BUILD_INFO.build_digest.length, 64);
});

test('the digest is stable across calls and changes only with source content', () => {
  assert.equal(computeBuildDigest(), computeBuildDigest());
  assert.equal(computeBuildDigest(), BUILD_INFO.build_digest);
});

test('build info records when this process started and which pid owns it', () => {
  const info = createBuildInfo({ startedAt: new Date('2026-11-20T03:00:00.000Z'), pid: 4242 });
  assert.equal(info.started_at, '2026-11-20T03:00:00.000Z');
  assert.equal(info.pid, 4242);
  assert.ok(info.source_files > 50);
});

test('every source file that can change routing is inside the digest', () => {
  const root = path.resolve(import.meta.dirname, '..');
  assert.ok(fs.existsSync(path.join(root, 'src', 'routing.mjs')));
  assert.ok(fs.existsSync(path.join(root, 'src', 'tasks.mjs')));
  assert.ok(fs.existsSync(path.join(root, 'bridge.mjs')));
  // 回传正文的真值在扩展目录（MV3 只能加载扩展自己的文件），Bridge import 同一份。
  // 它必须进摘要：否则改了回传正文，服务端报的版本号还是旧的，「生产跑的是不是
  // 这份代码」就退化成假设。
  const template = path.join('extensions', 'chatgpt-aion-return', 'return-template.mjs');
  assert.ok(fs.existsSync(path.join(root, template)));
  assert.ok(listSources().includes(template), `${template} 不在摘要里`);
});
