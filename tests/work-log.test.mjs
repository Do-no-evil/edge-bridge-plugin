import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';
import { WorkLogService, shanghaiDate } from '../src/work-log.mjs';

function tmpLog(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'work-log-'));
  const service = new WorkLogService({
    ledgerPath: path.join(dir, 'work-log.json'),
    now: () => Date.parse('2026-12-04T02:00:00.000Z'),
    ...overrides,
  });
  return { service, dir };
}

test('shanghaiDate is anchored to Asia/Shanghai, not the host timezone', () => {
  // 2026-12-04T16:30Z = 2026-12-05 00:30 北京时间：已经算第二天。
  assert.equal(shanghaiDate('2026-12-04T16:30:00.000Z'), '2026-12-05');
  assert.equal(shanghaiDate('2026-12-04T15:59:59.999Z'), '2026-12-04');
  assert.equal(shanghaiDate('2026-12-04T02:00:00.000Z'), '2026-12-04');
});

test('one call records many entries, defaulting each to today in Shanghai', async () => {
  const { service } = tmpLog();
  const result = await service.log({
    entries: [
      { project: 'ISFAI', summary: '补完知识库分类脚本', outcome: '已合入', url: 'https://example.com/a' },
      { project: 'Bridge', summary: '报告卡片重发逻辑', conversation: '6a1b2c3d4e5f' },
      { project: 'ISFAI', summary: '与客户对齐字段口径' },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.recorded, 3);
  assert.equal(result.duplicates, 0);
  assert.equal(result.push_date, '2026-12-04');
  assert.equal(result.total_today, 3);
  const listed = service.list({ date_from: '2026-12-04', date_to: '2026-12-04' });
  assert.equal(listed.count, 3);
  assert.deepEqual(listed.entries.map((entry) => entry.project), ['ISFAI', 'Bridge', 'ISFAI']);
  assert.equal(listed.entries[0].url, 'https://example.com/a');
  assert.equal(listed.entries[1].conversation, '6a1b2c3d4e5f');
  assert.equal(listed.entries[0].source, 'chatgpt');
});

test('an empty list is valid and still counts as a push', async () => {
  const { service } = tmpLog();
  const result = await service.log({ entries: [] });
  assert.equal(result.ok, true);
  assert.equal(result.recorded, 0);
  assert.equal(result.total_today, 0);
  // 空推送与「没推送」是两件事：日报卡片据此显示「已收到推送（0 条）」。
  assert.deepEqual(service.pushStatus('2026-12-04').pushed, true);
  assert.equal(service.pushStatus('2026-12-04').count, 0);
  assert.equal(service.pushStatus('2026-12-03').pushed, false);
});

test('re-pushing the same entries is idempotent', async () => {
  const { service } = tmpLog();
  const entries = [{ project: 'ISFAI', summary: '同一件事' }];
  assert.equal((await service.log({ entries })).recorded, 1);
  const again = await service.log({ entries });
  assert.equal(again.ok, true);
  assert.equal(again.recorded, 0);
  assert.equal(again.updated, 0);
  assert.equal(again.duplicates, 1);
  assert.equal(service.list({}).count, 1);
});

test('re-pushing a changed outcome updates the entry in place instead of dropping it', async () => {
  const { service } = tmpLog();
  const base = { project: 'ISFAI', summary: '同一件事', outcome: '旧结论' };
  const first = await service.log({ entries: [base] });
  assert.equal(first.updated, 0);
  const before = service.list({}).entries[0];

  const corrected = await service.log({ entries: [{ ...base, outcome: '新结论' }] });
  assert.equal(corrected.ok, true);
  assert.equal(corrected.recorded, 0);
  assert.equal(corrected.updated, 1);
  assert.equal(corrected.duplicates, 0);

  const after = service.list({}).entries;
  assert.equal(after.length, 1, '同一指纹只留一条，修正不是新增');
  assert.equal(after[0].id, before.id);
  assert.equal(after[0].fingerprint, before.fingerprint);
  assert.equal(after[0].recorded_at, before.recorded_at, '首次记录时间不动');
  assert.equal(after[0].outcome, '新结论');
  assert.match(after[0].updated_at, /^\d{4}-\d{2}-\d{2}T.*Z$/u);
});

test('a correction that omits the url keeps the previous link', async () => {
  const { service } = tmpLog();
  const base = { project: 'Bridge', summary: '带链接的事', url: 'https://example.com/keep' };
  await service.log({ entries: [base] });
  // 重推时 url 为空：不能把原来的链接冲掉。
  const corrected = await service.log({ entries: [{ ...base, url: '', outcome: '补了结论' }] });
  assert.equal(corrected.updated, 1);
  const entry = service.list({}).entries[0];
  assert.equal(entry.url, 'https://example.com/keep');
  assert.equal(entry.outcome, '补了结论');

  // 不带 url 字段的重推同理。
  const withoutUrl = await service.log({ entries: [{ project: 'Bridge', summary: '带链接的事', outcome: '再改一次' }] });
  assert.equal(withoutUrl.updated, 1);
  assert.equal(service.list({}).entries[0].url, 'https://example.com/keep');
});

test('a second push the same day accumulates rather than overwrites', async () => {
  const { service } = tmpLog();
  await service.log({ entries: [{ project: 'A', summary: '第一条' }] });
  const second = await service.log({ entries: [{ project: 'A', summary: '第二条' }] });
  assert.equal(second.recorded, 1);
  assert.equal(second.total_today, 2);
  assert.equal(service.pushStatus('2026-12-04').count, 2);
  assert.equal(service.list({}).count, 2);
});

test('bad entries are rejected without writing anything', async () => {
  const { service } = tmpLog();
  assert.equal((await service.log({})).error, 'invalid_entries');
  assert.equal((await service.log({ entries: 'nope' })).error, 'invalid_entries');
  assert.equal((await service.log({ entries: [{ summary: '缺项目' }] })).error, 'invalid_entry');
  assert.equal((await service.log({ entries: [{ project: 'A' }] })).error, 'invalid_entry');
  assert.equal((await service.log({ entries: [{ project: 'A', summary: 'x', url: 'javascript:alert(1)' }] }))
    .error, 'invalid_entry');
  assert.equal((await service.log({ entries: [{ project: 'A', summary: 'x', date: '2026-02-30' }] }))
    .error, 'invalid_date');
  assert.equal((await service.log({ entries: Array.from({ length: 51 }, (_, i) => ({
    project: 'A', summary: `第 ${i} 条`,
  })) })).error, 'too_many_entries');
  assert.equal((await service.log({ entries: [], extra: true })).error, 'invalid_input');
  assert.equal(service.list({}).count, 0);
});

test('entries may be dated earlier in the same batch (backfill)', async () => {
  const { service } = tmpLog();
  await service.log({ entries: [
    { date: '2026-12-02', project: 'ISFAI', summary: '周一的事' },
    { date: '2026-12-03', project: 'ISFAI', summary: '周二的事' },
  ] });
  const ranged = service.list({ date_from: '2026-12-02', date_to: '2026-12-02' });
  assert.equal(ranged.count, 1);
  assert.equal(ranged.entries[0].summary, '周一的事');
  // 推送日期默认是「今天」，与条目自身日期无关。
  assert.equal(service.pushStatus('2026-12-04').pushed, true);
});

test('an unreadable ledger fails closed instead of silently starting empty', async () => {
  const { service, dir } = tmpLog();
  await service.log({ entries: [{ project: 'A', summary: '有效记录' }] });
  fs.writeFileSync(path.join(dir, 'work-log.json'), 'not json');
  const reloaded = new WorkLogService({ ledgerPath: path.join(dir, 'work-log.json') });
  assert.equal(reloaded.ledgerHealthy, false);
  assert.equal((await reloaded.log({ entries: [] })).ok, false);
  assert.equal(reloaded.list({}).error, 'work_log_ledger_unavailable');
});

test('MCP exposes log_work for batches and empty pushes, and list_work_log to read back', async () => {
  const tool = MCP_TOOLS.find(({ name }) => name === 'log_work');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ['entries']);
  assert.equal(tool.inputSchema.properties.entries.type, 'array');
  assert.equal(tool.inputSchema.properties.entries.maxItems, 50);
  assert.deepEqual(tool.inputSchema.properties.entries.items.required, ['project', 'summary']);
  const read = MCP_TOOLS.find(({ name }) => name === 'list_work_log');
  assert.ok(read);

  const { service } = tmpLog();
  const ctx = { manager: {}, cfg: { dataDir: '/' }, workLog: service, mcpCredentialed: true };
  const logged = await callTool('log_work', {
    entries: [
      { project: 'ISFAI', summary: 'MCP 批量第一条' },
      { project: 'Bridge', summary: 'MCP 批量第二条' },
    ],
  }, ctx);
  assert.notEqual(logged.isError, true);
  const payload = JSON.parse(logged.content[0].text);
  assert.equal(payload.recorded, 2);

  const empty = await callTool('log_work', { entries: [] }, ctx);
  assert.notEqual(empty.isError, true);

  const listed = await callTool('list_work_log', { date_from: '2026-12-04', date_to: '2026-12-04' }, ctx);
  const readBack = JSON.parse(listed.content[0].text);
  assert.equal(readBack.count, 2);
  assert.equal(readBack.pushes['2026-12-04'].count, 2);
});

test('log_work does not require a Bridge credential; reading the ledger does', async () => {
  const { service } = tmpLog();
  const uncredentialed = { manager: {}, cfg: { dataDir: '/' }, workLog: service, mcpCredentialed: false };
  const logged = await callTool('log_work', { entries: [{ project: 'A', summary: '只记账' }] }, uncredentialed);
  assert.notEqual(logged.isError, true, '只追加记账、不碰飞书和模型，不需要显式凭据');
  const listed = await callTool('list_work_log', {}, uncredentialed);
  assert.equal(listed.isError, true);
  assert.equal(JSON.parse(listed.content[0].text).error, 'credential_required');
});
