import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// CLI 的参数解析是纯函数，单独测；真正走 HTTP 的部分在 http-submit.test.mjs
// 里验证过接口契约，这里只保证「参数 → 请求体」这一层不错。
const { main } = await import('../scripts/report-card.mjs');

test('CLI sends a card through the Bridge HTTP API, never touching the ledger file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-report-card-'));
  const seen = [];
  // 用一个最小假 Bridge 顶替真实进程：只验请求形态与退出码。
  const server = await import('node:http').then(({ default: http }) => http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, generation: 1, message_id: 'om_cli_1' }));
    });
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const cfg = {
    host: '127.0.0.1', port, basePath: '', auth: { token: 'cli-token-000000000000' }, dataDir: dir,
  };
  try {
    const code = await main(['send', '--report-key', 'daily-2026-12-04', '--title', '日报',
      '--summary', '第一行\\n第二行'], { cfg });
    assert.equal(code, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].url, '/api/report-cards');
  assert.equal(seen[0].auth, 'Bearer cli-token-000000000000');
  const body = JSON.parse(seen[0].body);
  assert.equal(body.report_key, 'daily-2026-12-04');
  assert.equal(body.summary, '第一行\n第二行', '--summary 里的 \\n 要还原成换行');
});

test('CLI reports a finalized card as a distinct exit code instead of a failure', async () => {
  const server = await import('node:http').then(({ default: http }) => http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: false, error: 'report_card_finalized', final_text: '日报（2026-12-04）\n\n今日总结\nA',
      }));
    });
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-report-card-'));
  const cfg = {
    host: '127.0.0.1', port: server.address().port, basePath: '',
    auth: { token: 'cli-token-000000000000' }, dataDir: dir,
  };
  try {
    const code = await main(['send', '--report-key', 'daily-2026-12-04', '--title', '日报'], { cfg });
    assert.equal(code, 3, '已定稿是预期结果，用单独的退出码区分');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI rejects bad arguments before making any request', async () => {
  assert.equal(await main(['bogus']), 2);
  assert.equal(await main(['send', '--title', '日报']), 2, '缺 --report-key 要在本地就拒绝');
  assert.equal(await main(['send', '--report-key', 'daily', '--title']), 2, '少了值也要拒绝');
  assert.equal(await main(['get']), 2);
  assert.equal(await main(['--help']), 0);
});
