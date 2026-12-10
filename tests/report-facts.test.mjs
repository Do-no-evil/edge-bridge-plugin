import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  ReportFactsError,
  ReportFactsIndex,
  aggregateReportFacts,
  normalizeReportFact,
  reportWindowFor,
  toReportCardFields,
} from '../src/report-facts.mjs';

const URL_A = 'https://example.feishu.cn/docx/AbCdEf123456';
const URL_B = 'https://example.feishu.cn/docx/ZyXwVu654321';

function tempRoot(t) {
  const base = path.join(process.cwd(), '.bridge', 'round3-tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'report-facts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFact(options = {}) {
  const factId = options.fact_id || 'fact-1';
  const factDate = options.fact_date || '2026-12-01';
  const periodKind = options.period_kind || 'daily';
  const { period_kind: _periodKind, ...overrides } = options;
  return {
    task_id: options.task_id || 'task-report-daily',
    run_id: options.run_id || ('run-' + factId + '-' + periodKind),
    report_period: options.report_period || reportWindowFor(periodKind, factDate),
    fact_id: factId,
    fact_date: factDate,
    project: options.project || 'Bridge',
    business_line: options.business_line || '内部工具',
    deliverable_id: options.deliverable_id || ('delivery-' + factId),
    feishu_url: options.feishu_url ?? null,
    status: options.status || 'completed',
    summary: options.summary || '完成一项工作',
    technical_details: options.technical_details || '',
    research_key: options.research_key || null,
    plan: options.plan || { text: null, source: '本次 Mika 结果明确说明无计划' },
    source: options.source || 'Mika run 输出：任务结果正文',
    ...overrides,
  };
}

function ingestProcess(moduleUrl, ledgerPath, input, startAt) {
  const childCode = [
    'const { ReportFactsIndex } = await import(process.env.REPORT_FACTS_MODULE_URL);',
    'while (Date.now() < Number(process.env.REPORT_FACTS_START_AT)) {',
    '  await new Promise((resolve) => setTimeout(resolve, 5));',
    '}',
    'const index = new ReportFactsIndex({ ledgerPath: process.env.REPORT_FACTS_LEDGER });',
    'const result = await index.ingest(JSON.parse(process.env.REPORT_FACTS_INPUT));',
    'process.stdout.write(JSON.stringify(result));',
  ].join('\n');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        REPORT_FACTS_MODULE_URL: moduleUrl,
        REPORT_FACTS_LEDGER: ledgerPath,
        REPORT_FACTS_INPUT: JSON.stringify(input),
        REPORT_FACTS_START_AT: String(startAt),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error('report fact child exited ' + code + ': ' + stderr));
      else resolve(JSON.parse(stdout));
    });
  });
}

test('input contract validates reporting dates, explicit plans, source, status and Feishu URL', () => {
  const input = makeFact({ feishu_url: URL_A });
  const normalized = normalizeReportFact(input);
  assert.equal(normalized.feishu_url, URL_A, 'store the raw URL as supplied');
  assert.equal(normalized.plan.source, input.plan.source);
  assert.throws(() => normalizeReportFact({ ...input, plan: undefined }),
    (error) => error instanceof ReportFactsError && error.code === 'invalid_report_fact');
  assert.throws(() => normalizeReportFact({ ...input, status: 'unknown' }),
    (error) => error.code === 'invalid_report_fact');
  assert.throws(() => normalizeReportFact({ ...input, fact_id: '__proto__' }),
    (error) => error.code === 'invalid_report_fact');
  assert.throws(() => normalizeReportFact({ ...input, fact_date: '2026-12-07' }),
    (error) => error.code === 'invalid_report_period');
  assert.throws(() => normalizeReportFact({ ...input, report_period: {
    kind: 'weekly', start_date: '2026-11-29', end_date: '2026-12-05',
  } }), (error) => error.code === 'invalid_report_period');
  assert.throws(() => normalizeReportFact({ ...input, feishu_url: 'https://feishu-example.cn/docx/AbCdEf123456' }),
    (error) => error.code === 'invalid_report_fact_url');
});

test('Asia/Shanghai date windows handle UTC+8 Sunday, Monday, and month boundaries', () => {
  assert.deepEqual(reportWindowFor('weekly', '2026-11-29'), {
    kind: 'weekly', start_date: '2026-11-23', end_date: '2026-11-29',
  });
  assert.deepEqual(reportWindowFor('weekly', '2026-11-30'), {
    kind: 'weekly', start_date: '2026-11-30', end_date: '2026-12-06',
  });
  assert.deepEqual(reportWindowFor('monthly', '2026-11-30'), {
    kind: 'monthly', start_date: '2026-11-01', end_date: '2026-11-30',
  });
  assert.deepEqual(reportWindowFor('monthly', '2026-12-01'), {
    kind: 'monthly', start_date: '2026-12-01', end_date: '2026-12-31',
  });
});

test('daily, weekly, monthly and HAW weekly aggregates select intended facts and deduplicate rollups', async (t) => {
  const index = new ReportFactsIndex({ ledgerPath: path.join(tempRoot(t), 'facts.json') });
  await index.ingest(makeFact({
    fact_id: 'nov-sunday', fact_date: '2026-11-29', project: 'HAW', summary: '周日事实',
  }));
  await index.ingest(makeFact({
    fact_id: 'nov-monday', fact_date: '2026-11-30', project: 'Bridge', summary: '跨月周一事实',
  }));
  const dualDaily = makeFact({
    fact_id: 'dual-origin', fact_date: '2026-12-01', project: 'HAW-Patent',
    deliverable_id: 'delivery-dual-origin', summary: '跨日同一事实',
  });
  const dualWeekly = makeFact({
    ...dualDaily,
    run_id: 'run-dual-origin-weekly',
    report_period: reportWindowFor('weekly', '2026-12-01'),
    source: 'Mika weekly result：引用同一事实',
  });
  await index.ingest(dualDaily);
  await index.ingest(dualWeekly);
  await index.ingest(makeFact({
    fact_id: 'weekly-only', fact_date: '2026-12-02', project: 'HAW',
    period_kind: 'weekly', summary: '周报汇总记录',
  }));
  await index.ingest(makeFact({
    fact_id: 'other-december', fact_date: '2026-12-03', project: 'Bridge',
    period_kind: 'weekly', summary: '月内周报事实',
  }));

  const daily = await index.aggregate({ kind: 'daily', period: '2026-12-01' });
  assert.deepEqual(daily.facts.map((row) => row.fact_id), ['dual-origin']);
  const sundayWeek = await index.aggregate({ kind: 'weekly', period: '2026-11-23' });
  assert.deepEqual(sundayWeek.facts.map((row) => row.fact_id), ['nov-sunday']);
  const mondayWeek = await index.aggregate({ kind: 'weekly', period: '2026-11-30' });
  assert.deepEqual(mondayWeek.facts.map((row) => row.fact_id), ['nov-monday', 'dual-origin']);
  const november = await index.aggregate({ kind: 'monthly', period: '2026-11' });
  assert.deepEqual(november.facts.map((row) => row.fact_id), ['nov-sunday', 'nov-monday']);
  const december = await index.aggregate({ kind: 'monthly', period: '2026-12' });
  assert.deepEqual(december.facts.map((row) => row.fact_id), [
    'dual-origin', 'weekly-only', 'other-december',
  ]);
  const haw = await index.aggregate({ kind: 'haw_weekly', period: '2026-11-30' });
  assert.deepEqual(haw.facts.map((row) => row.fact_id), ['dual-origin', 'weekly-only']);
  assert.equal(haw.facts.length, 2, 'HAW weekly includes HAW facts from daily and weekly sources only');
});

test('shared research details merge while separate deliveries and unfinished status remain visible', async (t) => {
  const index = new ReportFactsIndex({ ledgerPath: path.join(tempRoot(t), 'facts.json') });
  await index.ingest(makeFact({
    fact_id: 'haw-claim-a', fact_date: '2026-12-01', project: 'HAW',
    business_line: '专利研究', deliverable_id: 'haw-report-a', feishu_url: URL_A,
    summary: '完成第一组权利要求对照', technical_details: '独立权利要求 1 的技术特征',
    research_key: 'claim-feature-map',
  }));
  await index.ingest(makeFact({
    fact_id: 'haw-claim-b', fact_date: '2026-12-02', project: 'HAW',
    business_line: '专利研究', deliverable_id: 'haw-report-b',
    summary: '继续第二组权利要求对照', technical_details: '从属权利要求的限定关系',
    research_key: 'claim-feature-map', status: 'in_progress',
    plan: { text: '核对剩余从属项', source: 'run-haw-02 明确计划段' },
  }));
  const fields = toReportCardFields(await index.aggregate({
    kind: 'weekly', period: '2026-11-30',
  }));
  assert.match(fields.summary, /HAW \/ 专利研究 \[进行中\]/u);
  assert.match(fields.summary, /独立权利要求 1 的技术特征/u);
  assert.match(fields.summary, /从属权利要求的限定关系/u);
  assert.match(fields.summary, /haw-report-a \[已完成\]/u);
  assert.match(fields.summary, /haw-report-b \[进行中\]/u);
  assert.ok(fields.summary.includes(URL_A));
  assert.match(fields.plan, /核对剩余从属项/u);
  assert.match(fields.plan, /run-haw-02 明确计划段/u);
  assert.match(fields.help, /haw-report-b：进行中/u);
  assert.doesNotMatch(fields.help, /haw-report-a/u);
});

test('idempotent replay succeeds; reused fact and task/run keys with conflicting content are rejected', async (t) => {
  const index = new ReportFactsIndex({ ledgerPath: path.join(tempRoot(t), 'facts.json') });
  const original = makeFact({ fact_id: 'stable-fact', summary: '原始事实' });
  assert.equal((await index.ingest(original)).duplicate, false);
  assert.equal((await index.ingest(original)).duplicate, true);
  await assert.rejects(index.ingest({ ...original, summary: '同一 run 的冲突版本' }),
    (error) => error.code === 'report_fact_conflict');
  await assert.rejects(index.ingest({
    ...original, run_id: 'run-retransmitted', summary: '不同 run 的冲突版本',
  }), (error) => error.code === 'report_fact_conflict');
  assert.equal((await index.listFacts()).length, 1);
});

test('a conflicting batch cannot leave a partial set of report facts', async (t) => {
  const index = new ReportFactsIndex({ ledgerPath: path.join(tempRoot(t), 'facts-batch.json') });
  const first = makeFact({ fact_id: 'batch-a', run_id: 'run-batch-a' });
  const conflicting = makeFact({
    fact_id: 'batch-a', run_id: 'run-batch-b', summary: '冲突版本',
  });
  await assert.rejects(index.ingestBatch([first, conflicting]),
    (error) => error.code === 'report_fact_conflict');
  assert.deepEqual(await index.listFacts(), [], 'the failed batch is not written in part');
});

test('optional links are retained, while mismatched delivery and URL associations fail closed', async (t) => {
  const index = new ReportFactsIndex({ ledgerPath: path.join(tempRoot(t), 'facts.json') });
  await index.ingest(makeFact({ fact_id: 'no-link', feishu_url: null }));
  await index.ingest(makeFact({
    fact_id: 'linked-a', deliverable_id: 'delivery-a', feishu_url: URL_A,
  }));
  const facts = await index.listFacts();
  assert.equal(facts.find((row) => row.fact_id === 'no-link').feishu_url, null);
  assert.equal(facts.find((row) => row.fact_id === 'linked-a').feishu_url, URL_A);
  await assert.rejects(index.ingest(makeFact({
    fact_id: 'linked-a-conflict', deliverable_id: 'delivery-a', feishu_url: URL_B,
  })), (error) => error.code === 'report_fact_url_mismatch');
  await assert.rejects(index.ingest(makeFact({
    fact_id: 'linked-url-conflict', deliverable_id: 'another-delivery', feishu_url: URL_A,
  })), (error) => error.code === 'report_fact_url_mismatch');
  assert.equal((await index.listFacts()).length, 2);
});

test('pure aggregation also rejects URL to delivery ID mismatches', () => {
  const withOrigin = (row) => ({
    ...row,
    origins: [{
      task_id: row.task_id,
      run_id: row.run_id,
      source: row.source,
      report_period: row.report_period,
    }],
  });
  const first = makeFact({
    fact_id: 'pure-link-a', deliverable_id: 'pure-delivery-a', feishu_url: URL_A,
  });
  const second = makeFact({
    fact_id: 'pure-link-b', deliverable_id: 'pure-delivery-b', feishu_url: URL_A,
  });
  assert.throws(() => aggregateReportFacts({
    kind: 'weekly',
    period: '2026-11-30',
    facts: [withOrigin(first), withOrigin(second)],
  }), (error) => error.code === 'report_fact_url_mismatch');
});

test('late facts are assigned by occurrence date rather than ingestion date', async (t) => {
  const index = new ReportFactsIndex({
    ledgerPath: path.join(tempRoot(t), 'facts.json'),
    now: () => Date.parse('2026-12-10T04:00:00.000Z'),
  });
  await index.ingest(makeFact({
    fact_id: 'late-november', fact_date: '2026-11-30', summary: '迟到的十一月事实',
  }));
  const novemberDay = await index.aggregate({ kind: 'daily', period: '2026-11-30' });
  assert.deepEqual(novemberDay.facts.map((row) => row.fact_id), ['late-november']);
  assert.equal(novemberDay.facts[0].first_recorded_at, '2026-12-10T04:00:00.000Z');
});

test('concurrent processes preserve independent facts and make duplicate writes idempotent', async (t) => {
  const dir = tempRoot(t);
  const ledgerPath = path.join(dir, 'facts.json');
  const startAt = Date.now() + 500;
  const duplicate = makeFact({ fact_id: 'race-duplicate' });
  const uniqueA = makeFact({ fact_id: 'race-a' });
  const uniqueB = makeFact({ fact_id: 'race-b' });
  const moduleUrl = new URL('../src/report-facts.mjs', import.meta.url).href;
  const results = await Promise.all([
    ingestProcess(moduleUrl, ledgerPath, duplicate, startAt),
    ingestProcess(moduleUrl, ledgerPath, duplicate, startAt),
    ingestProcess(moduleUrl, ledgerPath, uniqueA, startAt),
    ingestProcess(moduleUrl, ledgerPath, uniqueB, startAt),
  ]);
  assert.equal(results.filter((row) => row.duplicate === true).length, 1);
  assert.equal(results.filter((row) => row.duplicate === false).length, 3);
  const reopened = new ReportFactsIndex({ ledgerPath });
  const facts = await reopened.listFacts();
  assert.deepEqual(facts.map((row) => row.fact_id).sort(), ['race-a', 'race-b', 'race-duplicate']);
  assert.equal(facts.find((row) => row.fact_id === 'race-duplicate').origins.length, 1);
});

test('month aggregation accepts only daily and weekly source reports and avoids repeated fact IDs', () => {
  const daily = makeFact({ fact_id: 'month-daily', fact_date: '2026-12-10' });
  const weekly = makeFact({ fact_id: 'month-weekly', fact_date: '2026-12-10', period_kind: 'weekly' });
  const monthly = makeFact({ fact_id: 'month-source', fact_date: '2026-12-10', period_kind: 'monthly' });
  const addOrigin = (row) => ({
    ...row,
    origins: [{
      task_id: row.task_id,
      run_id: row.run_id,
      source: row.source,
      report_period: row.report_period,
    }],
  });
  const aggregate = aggregateReportFacts({
    kind: 'monthly',
    period: '2026-12',
    facts: [addOrigin(daily), addOrigin(weekly), addOrigin(monthly)],
  });
  assert.deepEqual(aggregate.facts.map((row) => row.fact_id), ['month-daily', 'month-weekly']);
});
