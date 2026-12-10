import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ReportFactsIndex } from '../src/report-facts.mjs';
import {
  ReportWorkflowScheduler,
  buildMikaReportPrompt,
  reportScheduleOccurrence,
  validateMikaReportResult,
} from '../src/report-workflow.mjs';

const AGENT_ID = '00000000-0000-4000-8000-000000000012';
const RUNTIME_ID = 'runtime_report_mika_01';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-workflow-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function dailyOccurrence() {
  return reportScheduleOccurrence('daily', '2026-12-04T09:30:00.000Z', {
    enabled: true, time: '17:00',
  });
}

function resultJson({ factDate = '2026-12-04', summaryText = 'Bridge / 日报自动化：完成事实核验并输出报告。' } = {}) {
  return JSON.stringify({
    schema: 'mika-report-v1',
    summary_items: [{
      research_key: 'bridge-report-workflow', project: 'Bridge', business_line: '日报自动化',
      fact_ids: ['fact_2026-12-04_bridge'], text: summaryText,
    }],
    no_new_fact_note: null,
    plan: '核对回调与重启恢复。',
    help: '',
    facts: [{
      source_period: { kind: 'daily', start_date: factDate, end_date: factDate },
      fact_id: 'fact_2026-12-04_bridge', fact_date: factDate,
      project: 'Bridge', business_line: '日报自动化', deliverable_id: 'delivery_bridge_report',
      feishu_url: null, status: 'in_progress', summary: '完成事实核验并输出报告。',
      technical_details: '来源：项目内源码与测试。', research_key: 'bridge-report-workflow',
      plan: { text: null, source: 'Mika 本轮核验' },
    }],
  });
}

function completedView({ taskId = 'mika_report_task_1', output = resultJson(), identityAgent = AGENT_ID } = {}) {
  return {
    task_id: taskId,
    status: 'completed',
    effective_status: 'completed',
    target_type: 'mika',
    summary: output,
    error: null,
    finished_at: '2026-12-04T09:31:00.000Z',
    multica_run_id: 'run_report_1',
    fixed_task_route: {
      task_key: 'report-daily', generation: 1, verification_state: 'run_identity_verified',
    },
    multica_execution_identity: {
      verified: true,
      expected_agent_id: AGENT_ID,
      expected_runtime_id: RUNTIME_ID,
      reported_agent_id: identityAgent,
      reported_runtime_id: RUNTIME_ID,
      run_id: 'run_report_1',
    },
  };
}

function mockManager() {
  const manager = new EventEmitter();
  const tasks = new Map();
  manager.store = { get: (id) => tasks.get(id) || null, all: () => [...tasks.values()] };
  manager.view = (task) => task.view || task;
  manager.put = (task) => tasks.set(task.task_id || task.id, task);
  return manager;
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('timed out waiting for workflow state');
}

test('daily, HAW weekly, weekly and monthly schedules use Shanghai business-day boundaries', () => {
  const daily = reportScheduleOccurrence('daily', '2026-12-04T09:00:00.000Z', {
    enabled: true, time: '17:00',
  });
  assert.equal(daily.report_key, 'daily-2026-12-04');
  assert.equal(reportScheduleOccurrence('daily', '2026-12-04T08:59:00.000Z', {
    enabled: true, time: '17:00',
  }), null);
  assert.equal(reportScheduleOccurrence('daily', '2026-12-05T09:00:00.000Z', {
    enabled: true, time: '17:00',
  }), null);

  const hawFriday = reportScheduleOccurrence('hawWeekly', '2026-12-04T07:50:00.000Z', {
    enabled: true, time: '15:50',
  });
  assert.equal(hawFriday.report_key, 'weekly-haw-2026-11-30');
  assert.equal(hawFriday.period, '2026-11-30 至 2026-12-06');
  const holidayAdjusted = reportScheduleOccurrence('hawWeekly', '2026-12-03T07:50:00.000Z', {
    enabled: true, time: '15:50',
  }, { holidays: ['2026-12-04'] });
  assert.equal(holidayAdjusted.report_key, 'weekly-haw-2026-11-30');
  assert.equal(reportScheduleOccurrence('hawWeekly', '2026-12-04T07:50:00.000Z', {
    enabled: true, time: '15:50',
  }, { holidays: ['2026-12-04'] }), null);

  const monthEnd = reportScheduleOccurrence('monthly', '2026-01-30T09:00:00.000Z', {
    enabled: true, time: '17:00',
  });
  assert.equal(monthEnd.report_key, 'monthly-2026-01');
  assert.equal(reportScheduleOccurrence('weekly', '2026-12-04T09:00:00.000Z', {
    enabled: true, time: null,
  }), null, 'unknown original weekly time remains disabled');
  assert.equal(reportScheduleOccurrence('monthly', '2026-01-30T09:00:00.000Z', {
    enabled: true, time: null,
  }), null, 'unknown original monthly time remains disabled');
});

test('Mika structured report output is checked for date, grouping and card limits', () => {
  const accepted = validateMikaReportResult({
    raw: resultJson(), occurrence: dailyOccurrence(), taskId: 'mika_report_task_1', runId: 'run_report_1',
  });
  assert.equal(accepted.fields.summary, 'Bridge / 日报自动化：完成事实核验并输出报告。');
  assert.equal(accepted.facts[0].task_id, 'mika_report_task_1');
  assert.equal(accepted.facts[0].run_id, 'run_report_1');
  assert.equal(accepted.facts[0].source, 'mika_report_workflow');

  assert.throws(() => validateMikaReportResult({
    raw: resultJson({ factDate: '2026-12-03' }), occurrence: dailyOccurrence(),
    taskId: 'mika_report_task_1', runId: 'run_report_1',
  }), (error) => error.code === 'mika_report_result_invalid');
  assert.throws(() => validateMikaReportResult({
    raw: resultJson({ summaryText: 'x'.repeat(1001) }), occurrence: dailyOccurrence(),
    taskId: 'mika_report_task_1', runId: 'run_report_1',
  }), (error) => error.code === 'mika_report_result_invalid');

  const noFacts = JSON.stringify({
    schema: 'mika-report-v1', summary_items: [], no_new_fact_note: '本日未找到可核实的新事实。',
    plan: '', help: '', facts: [],
  });
  assert.equal(validateMikaReportResult({
    raw: noFacts, occurrence: dailyOccurrence(), taskId: 'mika_report_task_1', runId: 'run_report_1',
  }).fields.summary, '本日未找到可核实的新事实。');
});

test('Mika prompt asks for independent source verification and explicit source periods', () => {
  const prompt = buildMikaReportPrompt(dailyOccurrence(), { facts: [{ fact_id: 'known' }] });
  assert.match(prompt, /亲自核实材料并撰写报告/u);
  assert.match(prompt, /ChatGPT 草稿/u);
  assert.match(prompt, /source_period/u);
  assert.match(prompt, /feishu_url/u);
  assert.match(prompt, /known/u);
});

test('fixed-route task completion atomically records facts and prefills a card with Mika text', async (t) => {
  const dir = tempDir(t);
  const manager = mockManager();
  const facts = new ReportFactsIndex({ ledgerPath: path.join(dir, 'report-facts.json') });
  const dispatches = [];
  const cardsSent = [];
  const route = {
    task_key: 'report-daily', enabled: true, authorized: true, generation: 1,
    agent: { id: AGENT_ID, runtime_id: RUNTIME_ID },
  };
  const registry = {
    getRoute: () => route,
    dispatch: async (input) => {
      dispatches.push(input);
      return { ok: true, task_id: 'mika_report_task_1', status: 'queued' };
    },
  };
  const cards = {
    get: () => null,
    send: async (input) => {
      cardsSent.push(input);
      return { ok: true, ledger_saved: true, generation: 1, message_id: 'om_report_workflow' };
    },
  };
  const cfg = {
    dataDir: dir,
    reportWorkflow: {
      enabled: true,
      pollIntervalMs: 30_000,
      schedules: { daily: { enabled: true, time: '17:00' } },
      workdayCalendar: {},
    },
  };
  const workflow = new ReportWorkflowScheduler({
    cfg, manager, registry, facts, cards,
    filePath: path.join(dir, 'report-workflow-runs.json'),
    now: () => Date.parse('2026-12-04T09:30:00.000Z'),
  });
  t.after(() => workflow.close());
  const tick = await workflow.tick();
  assert.equal(tick.outcomes[0].status, 'dispatched');
  assert.equal(dispatches.length, 1);
  assert.match(dispatches[0].prompt, /Mika.*亲自核实/u);
  assert.equal(dispatches[0].idempotency_key, 'report:daily:daily-2026-12-04');

  const view = completedView();
  manager.put({ ...view });
  manager.emit('task', view);
  await waitFor(() => cardsSent.length === 1);
  assert.equal(cardsSent[0].report_key, 'daily-2026-12-04');
  assert.equal(cardsSent[0].summary, 'Bridge / 日报自动化：完成事实核验并输出报告。');
  assert.equal(cardsSent[0].plan, '核对回调与重启恢复。');
  assert.equal(cardsSent[0].help, '');
  const storedFacts = await facts.listFacts();
  assert.equal(storedFacts.length, 1);
  assert.equal(storedFacts[0].fact_date, '2026-12-04');
  assert.equal(storedFacts[0].origins[0].run_id, 'run_report_1');
  assert.equal(storedFacts[0].feishu_url, null);

  const after = await workflow.status();
  assert.equal(after.occurrences[0].state, 'card_sent');
  await workflow.tick();
  assert.equal(dispatches.length, 1, 'same occurrence never creates a second Mika task');
  assert.equal(cardsSent.length, 1, 'same occurrence never creates a second card');

  const recovered = new ReportWorkflowScheduler({
    cfg, manager, registry, facts, cards,
    filePath: path.join(dir, 'report-workflow-runs.json'),
    now: () => Date.parse('2026-12-04T09:31:00.000Z'),
  });
  t.after(() => recovered.close());
  await recovered.tick();
  assert.equal(dispatches.length, 1, 'restart replay resolves from the persisted occurrence ledger');
  assert.equal(cardsSent.length, 1);
});

test('unverified Mika identity blocks facts and cards', async (t) => {
  const dir = tempDir(t);
  const manager = mockManager();
  const facts = new ReportFactsIndex({ ledgerPath: path.join(dir, 'report-facts.json') });
  const route = {
    task_key: 'report-daily', enabled: true, authorized: true, generation: 1,
    agent: { id: AGENT_ID, runtime_id: RUNTIME_ID },
  };
  let sends = 0;
  const cards = {
    get: () => null,
    send: async () => { sends += 1; return { ok: true, ledger_saved: true, generation: 1, message_id: 'om_never' }; },
  };
  const cfg = {
    dataDir: dir,
    reportWorkflow: { enabled: true, schedules: { daily: { enabled: true, time: '17:00' } } },
  };
  const workflow = new ReportWorkflowScheduler({
    cfg, manager, facts,
    registry: { getRoute: () => route, dispatch: async () => ({ ok: true, task_id: 'mika_report_task_1' }) },
    cards, filePath: path.join(dir, 'runs.json'),
    now: () => Date.parse('2026-12-04T09:30:00.000Z'),
  });
  t.after(() => workflow.close());
  await workflow.tick();
  const unverified = completedView({ identityAgent: '00000000-0000-4000-8000-000000000099' });
  manager.emit('task', unverified);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal((await facts.listFacts()).length, 0);
  assert.equal(sends, 0);
  const status = await workflow.status();
  assert.equal(status.occurrences[0].state, 'result_rejected');
});

test('unknown card send is probed asynchronously without a second send', async (t) => {
  const dir = tempDir(t);
  const manager = mockManager();
  const facts = new ReportFactsIndex({ ledgerPath: path.join(dir, 'report-facts.json') });
  const route = {
    task_key: 'report-daily', enabled: true, authorized: true, generation: 1,
    agent: { id: AGENT_ID, runtime_id: RUNTIME_ID },
  };
  let sends = 0;
  let probes = 0;
  const cards = {
    get: () => sends > 0 ? ({ ok: true, delivery_state: 'uncertain', generation: 1 }) : null,
    send: async () => { sends += 1; return { ok: false, error: 'send_result_uncertain', send_status: 'unknown' }; },
    reconcileDelivery: async () => { probes += 1; return { ok: true, delivered: false }; },
  };
  const cfg = {
    dataDir: dir,
    reportWorkflow: { enabled: true, schedules: { daily: { enabled: true, time: '17:00' } } },
  };
  const workflow = new ReportWorkflowScheduler({
    cfg, manager, facts,
    registry: { getRoute: () => route, dispatch: async () => ({ ok: true, task_id: 'mika_report_task_1' }) },
    cards, filePath: path.join(dir, 'runs.json'),
    now: () => Date.parse('2026-12-04T09:30:00.000Z'),
  });
  t.after(() => workflow.close());
  await workflow.tick();
  const valid = completedView();
  manager.emit('task', valid);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(sends, 1);
  await workflow.tick();
  assert.equal(probes, 1);
  assert.equal(sends, 1);
});
