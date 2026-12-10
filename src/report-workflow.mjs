/**
 * Independent local scheduler for Mika-authored reports.
 *
 * This service is deliberately inert unless reportWorkflow.enabled is explicitly true.
 * It does not depend on ChatGPT, a browser tab, or browser-return heartbeats. Fixed routes
 * remain the identity and authorization boundary; this module only supplies dated prompts,
 * recovers idempotent dispatches, validates Mika's structured output, and pre-fills a card.
 */

import fs from 'node:fs';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { atomicWriteJson } from './util.mjs';
import { reportPeriodFor } from './report-card.mjs';
import { ReportFactsIndex, normalizeReportFact } from './report-facts.mjs';
import { verifyMikaRunIdentity } from './task-routes.mjs';

const TZ = 'Asia/Shanghai';
const JOBS = Object.freeze({
  daily: { taskKey: 'report-daily', periodKind: 'daily', title: '日报', reportKind: 'daily' },
  weekly: { taskKey: 'report-weekly', periodKind: 'weekly', title: '周报', reportKind: 'weekly' },
  monthly: { taskKey: 'report-monthly', periodKind: 'monthly', title: '月报', reportKind: 'monthly' },
  hawWeekly: {
    taskKey: 'report-haw-weekly', periodKind: 'weekly', title: 'HAW周报', reportKind: 'haw_weekly',
  },
});
const TERMINAL = new Set(['failed', 'timeout', 'cancelled', 'interrupted', 'needs_input']);
const KNOWN_FACT_FIELDS = new Set([
  'source_period', 'fact_id', 'fact_date', 'project', 'business_line', 'deliverable_id',
  'feishu_url', 'status', 'summary', 'technical_details', 'research_key', 'plan',
]);
const SUMMARY_ITEM_FIELDS = new Set(['research_key', 'project', 'business_line', 'fact_ids', 'text']);
const FACTS_MAX = 100;
const SUMMARY_MAX = 1000;

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function fail(code, message = code) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function shanghaiParts(instant) {
  const date = instant instanceof Date ? instant : new Date(instant);
  if (!Number.isFinite(date.getTime())) fail('invalid_schedule_instant');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(date).map(({ type, value }) => [type, value]));
  const weekday = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[parts.weekday];
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    year: Number(parts.year), month: Number(parts.month), date: Number(parts.day),
    minuteOfDay: Number(parts.hour) * 60 + Number(parts.minute), weekday,
  };
}

function shiftDay(day, days) {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * 86_400_000)
    .toISOString().slice(0, 10);
}

function parseTime(value) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/u.test(value)) return null;
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
}

function calendarSets(calendar = {}) {
  return {
    holidays: new Set(Array.isArray(calendar.holidays) ? calendar.holidays : []),
    workdays: new Set(Array.isArray(calendar.workdays) ? calendar.workdays : []),
  };
}

export function isShanghaiWorkday(day, calendar = {}) {
  const { holidays, workdays } = calendarSets(calendar);
  if (workdays.has(day)) return true;
  if (holidays.has(day)) return false;
  const weekday = new Date(Date.parse(`${day}T00:00:00.000Z`)).getUTCDay();
  return weekday !== 0 && weekday !== 6;
}

function lastWorkdayInRange(start, end, calendar) {
  for (let day = end; day >= start; day = shiftDay(day, -1)) {
    if (isShanghaiWorkday(day, calendar)) return day;
  }
  return null;
}

function lastWorkdayOfWeek(day, calendar) {
  const weekday = new Date(Date.parse(`${day}T00:00:00.000Z`)).getUTCDay();
  const monday = shiftDay(day, -((weekday + 6) % 7));
  return lastWorkdayInRange(monday, shiftDay(monday, 6), calendar);
}

function lastWorkdayOfMonth(day, calendar) {
  const [year, month] = day.slice(0, 7).split('-').map(Number);
  const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return lastWorkdayInRange(`${day.slice(0, 7)}-01`, end, calendar);
}

function reportPeriod(job, localDay) {
  const baseKind = job.periodKind;
  const base = reportPeriodFor(baseKind, new Date(`${localDay}T12:00:00+08:00`));
  if (job.reportKind === 'haw_weekly') {
    return {
      ...base,
      report_key: `weekly-haw-${base.start_date}`,
      title: job.title,
      kind: 'haw_weekly',
    };
  }
  return { ...base, kind: job.reportKind };
}

/** Resolve whether a configured report job is due at this instant, using Shanghai dates. */
export function reportScheduleOccurrence(jobName, instant, schedule, calendar = {}) {
  const job = JOBS[jobName];
  if (!job || !isRecord(schedule) || schedule.enabled !== true) return null;
  const scheduledMinute = parseTime(schedule.time);
  if (scheduledMinute === null) return null;
  const local = shanghaiParts(instant);
  let dueDay = false;
  if (jobName === 'daily') {
    dueDay = isShanghaiWorkday(local.day, calendar);
  } else if (jobName === 'monthly') {
    dueDay = local.day === lastWorkdayOfMonth(local.day, calendar);
  } else {
    dueDay = local.day === lastWorkdayOfWeek(local.day, calendar);
  }
  if (!dueDay || local.minuteOfDay < scheduledMinute) return null;

  const period = reportPeriod(job, local.day);
  return {
    occurrence_id: `${jobName}:${period.report_key}`,
    job: jobName,
    task_key: job.taskKey,
    report_key: period.report_key,
    title: period.title,
    period: period.period,
    start_date: period.start_date,
    end_date: period.end_date,
    period_kind: job.reportKind,
    fact_period_kind: job.periodKind,
    timezone: TZ,
    due_at: `${local.day} ${schedule.time}`,
  };
}

function cleanText(value, label, max, { optional = false, multiline = true } = {}) {
  if (optional && (value === null || value === '')) return '';
  if (typeof value !== 'string' || !value.trim() || value.length > max
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)
    || (!multiline && /[\r\n]/u.test(value))) {
    fail('mika_report_result_invalid', `${label} 为空、过长或格式无效`);
  }
  return value.trim();
}

function exactKeys(value, allowed, label) {
  if (!isRecord(value) || Object.keys(value).some((key) => !allowed.has(key))) {
    fail('mika_report_result_invalid', `${label} 含未知字段或不是对象`);
  }
}

/** Validate Mika-authored items and facts without inventing or rephrasing report content. */
export function validateMikaReportResult({ raw, occurrence, taskId, runId } = {}) {
  let result;
  try { result = JSON.parse(String(raw || '')); } catch {
    fail('mika_report_result_invalid', 'Mika 结果不是合法 JSON');
  }
  const allowedTop = new Set(['schema', 'summary_items', 'no_new_fact_note', 'plan', 'help', 'facts']);
  exactKeys(result, allowedTop, 'result');
  if (result.schema !== 'mika-report-v1' || !Array.isArray(result.summary_items)
    || !Array.isArray(result.facts) || result.facts.length > FACTS_MAX) {
    fail('mika_report_result_invalid', 'Mika 结果版本或 summary_items/facts 结构无效');
  }

  const factsById = new Map();
  for (const fact of result.facts) {
    exactKeys(fact, KNOWN_FACT_FIELDS, 'fact');
    const sourcePeriod = fact.source_period;
    exactKeys(sourcePeriod, new Set(['kind', 'start_date', 'end_date']), 'source_period');
    if (!isRecord(sourcePeriod) || !['daily', 'weekly'].includes(sourcePeriod.kind)) {
      fail('mika_report_result_invalid', '每条事实必须标明原始 daily/weekly report_period');
    }
    const normalizedPeriod = {
      kind: sourcePeriod.kind,
      start_date: sourcePeriod.start_date,
      end_date: sourcePeriod.end_date,
    };
    const normalized = normalizeReportFact({
      task_id: taskId,
      run_id: runId,
      report_period: normalizedPeriod,
      fact_id: fact.fact_id,
      fact_date: fact.fact_date,
      project: fact.project,
      business_line: fact.business_line,
      deliverable_id: fact.deliverable_id,
      feishu_url: fact.feishu_url ?? null,
      status: fact.status,
      summary: fact.summary,
      technical_details: fact.technical_details ?? '',
      research_key: fact.research_key ?? '',
      plan: fact.plan,
      source: 'mika_report_workflow',
    });
    if (normalized.fact_date < occurrence.start_date || normalized.fact_date > occurrence.end_date) {
      fail('mika_report_result_invalid', `fact_date=${normalized.fact_date} 不在本次报告周期内`);
    }
    if (occurrence.period_kind === 'haw_weekly'
      && !/^haw(?:$|[-_\s])/iu.test(normalized.project)
      && !/^haw(?:$|[-_\s])/iu.test(normalized.business_line)) {
      fail('mika_report_result_invalid', 'HAW 周报包含了非 HAW 事实');
    }
    if (factsById.has(normalized.fact_id)) fail('mika_report_result_invalid', 'fact_id 重复');
    factsById.set(normalized.fact_id, normalized);
  }

  const items = [];
  const keys = new Set();
  const referenced = new Set();
  for (const item of result.summary_items) {
    exactKeys(item, SUMMARY_ITEM_FIELDS, 'summary_item');
    const researchKey = cleanText(item.research_key, 'research_key', 160, { multiline: false });
    const project = cleanText(item.project, 'project', 120, { multiline: false });
    const businessLine = cleanText(item.business_line, 'business_line', 120, { multiline: false });
    const text = cleanText(item.text, 'summary_item.text', SUMMARY_MAX, { multiline: false });
    if (!Array.isArray(item.fact_ids) || item.fact_ids.length < 1) {
      fail('mika_report_result_invalid', 'summary_item.fact_ids 必须关联已核验事实');
    }
    const key = `${project}\u0000${businessLine}\u0000${researchKey}`;
    if (keys.has(key)) fail('mika_report_result_invalid', '同一业务主线的研究项重复');
    keys.add(key);
    for (const factId of item.fact_ids) {
      const fact = factsById.get(factId);
      if (!fact || referenced.has(factId) || fact.project !== project
        || fact.business_line !== businessLine || fact.research_key !== researchKey) {
        fail('mika_report_result_invalid', 'summary_item 与事实的项目、业务线或 research_key 不匹配');
      }
      referenced.add(factId);
    }
    items.push({ research_key: researchKey, project, business_line: businessLine, text });
  }

  const noNewFactNote = result.no_new_fact_note == null
    ? '' : cleanText(result.no_new_fact_note, 'no_new_fact_note', SUMMARY_MAX, { multiline: false });
  if (items.length === 0 && (!noNewFactNote || factsById.size > 0)) {
    fail('mika_report_result_invalid', '无 summary_items 时必须给出 no_new_fact_note 且 facts 为空');
  }
  if (items.length > 0 && noNewFactNote) {
    fail('mika_report_result_invalid', '有 summary_items 时 no_new_fact_note 必须为空');
  }
  if (referenced.size !== factsById.size) {
    fail('mika_report_result_invalid', '存在未归入业务主线的事实');
  }
  const summary = items.length ? items.map((item) => item.text).join('\n') : noNewFactNote;
  if (summary.length > SUMMARY_MAX) fail('mika_report_result_invalid', 'summary 合计超过飞书卡片 1000 字上限');
  const plan = result.plan === '' ? '' : cleanText(result.plan, 'plan', SUMMARY_MAX);
  const help = result.help === '' ? '' : cleanText(result.help, 'help', SUMMARY_MAX);
  return {
    fields: { summary, plan, help },
    facts: [...factsById.values()],
    research_items: items,
  };
}

export function buildMikaReportPrompt(occurrence, context = {}) {
  const contextJson = JSON.stringify(context.facts || []);
  const lead = occurrence.period_kind === 'haw_weekly'
    ? '本次只写 HAW 业务主线的周报。' : `本次写${occurrence.title}。`;
  return [
    '你是被固定路由到的 Mika 执行 Agent。本任务由本机独立调度器派发；请亲自核实材料并撰写报告，不要引用 ChatGPT 草稿。',
    lead,
    `报告周期（Asia/Shanghai）：${occurrence.start_date} 至 ${occurrence.end_date}。`,
    '直接检查你实际可访问的项目材料、任务与交付记录。事实按真实发生日期归属；只保留能指向实际材料的成果、技术细节和 URL。没有可核实来源的内容写入 no_new_fact_note 或 help，绝不补造项目进度、数字、文档标题或链接。',
    '按 project + business_line + research_key 聚合：同一业务主线的一项研究只写一条 summary_item；多个证据放在该项关联的 facts 中。历史候选事实仅作核对线索，需回到原材料复核，不能直接照抄成已核实事实。',
    '只返回一个 JSON 对象，不要 Markdown 围栏或 JSON 之外的解释。格式：',
    JSON.stringify({
      schema: 'mika-report-v1',
      summary_items: [{
        research_key: '稳定研究项标识', project: '项目', business_line: '业务主线',
        fact_ids: ['fact_id'], text: '由你撰写的一条完整报告内容（单行）',
      }],
      no_new_fact_note: null,
      plan: '下周期计划；无则空字符串',
      help: '需要协调事项；无则空字符串',
      facts: [{
        source_period: { kind: 'daily', start_date: 'YYYY-MM-DD', end_date: 'YYYY-MM-DD' },
        fact_id: '稳定 fact_id', fact_date: 'YYYY-MM-DD', project: '项目',
        business_line: '业务主线', deliverable_id: '实际交付标识', feishu_url: null,
        status: 'completed|in_progress|planned|blocked', summary: '可核实事实',
        technical_details: '', research_key: '与 summary_item 一致',
        plan: { text: null, source: '计划来源或明确说明' },
      }],
    }, null, 2),
    'facts[].source_period 表示这条事实最初被记录的日报或周报周期，不是本次汇总周期。fact_date 必须落在报告周期内。只有已经核实的原文飞书文档才填写 feishu_url；没有就用 null。',
    '以下本机事实台账仅用于定位历史来源，不能替代本轮原材料核验：',
    contextJson.length <= 40_000 ? contextJson : contextJson.slice(0, 40_000),
  ].join('\n\n');
}

function blankLedger() {
  return { version: 1, occurrences: {}, task_index: {} };
}

function readLedger(file) {
  if (!fs.existsSync(file)) return blankLedger();
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2_000_000) {
    fail('report_workflow_ledger_invalid');
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.occurrences) || !isRecord(raw.task_index)) {
    fail('report_workflow_ledger_invalid');
  }
  return raw;
}

export class ReportWorkflowScheduler {
  constructor({ cfg, manager, registry, facts, cards, filePath = null, now = () => Date.now(),
    setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
    if (!cfg?.dataDir && !filePath) throw new TypeError('cfg.dataDir or filePath is required');
    this.cfg = cfg;
    this.manager = manager;
    this.registry = registry;
    this.facts = facts || (cfg?.dataDir
      ? new ReportFactsIndex({ ledgerPath: path.join(cfg.dataDir, 'report-facts.json') }) : null);
    this.cards = cards;
    this.file = path.resolve(filePath || path.join(cfg.dataDir, 'report-workflow-runs.json'));
    this.now = now;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.timer = null;
    this.tickInFlight = null;
    this.eventInFlight = new Set();
    this.closed = false;
    this.enabled = cfg?.reportWorkflow?.enabled === true;
    this.health = { enabled: this.enabled, state: this.enabled ? 'starting' : 'disabled' };
    this.onTask = (view) => { void this._onTask(view); };
    this.manager?.on?.('task', this.onTask);
  }

  start() {
    if (this.closed || !this.enabled) return false;
    this.health = { enabled: true, state: 'running' };
    void this.tick();
    this._scheduleTick();
    return true;
  }

  close() {
    this.closed = true;
    if (this.timer) this.clearTimeoutFn(this.timer);
    this.timer = null;
    this.manager?.off?.('task', this.onTask);
  }

  _scheduleTick() {
    if (this.closed || !this.enabled) return;
    const ms = Math.max(5_000, Number(this.cfg.reportWorkflow?.pollIntervalMs) || 30_000);
    this.timer = this.setTimeoutFn(() => {
      this.timer = null;
      void this.tick().finally(() => this._scheduleTick());
    }, ms);
    this.timer?.unref?.();
  }

  async _withLedger(change) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const release = await lockfile.lock(this.file, {
      realpath: false, stale: 60_000, update: 20_000,
      retries: { retries: 180, factor: 1.15, minTimeout: 10, maxTimeout: 100, randomize: true },
    });
    try {
      const ledger = readLedger(this.file);
      const output = await change(ledger);
      if (output?.save !== false) atomicWriteJson(this.file, ledger);
      return output?.value;
    } finally { await release(); }
  }

  _schedules() {
    return this.cfg?.reportWorkflow?.schedules || {};
  }

  _candidateOccurrences(at = this.now()) {
    const calendar = this.cfg?.reportWorkflow?.workdayCalendar || {};
    return Object.keys(JOBS).map((name) => reportScheduleOccurrence(
      name, at, this._schedules()[name], calendar,
    )).filter(Boolean);
  }

  async tick(at = this.now()) {
    if (!this.enabled || this.closed) return { ok: true, disabled: true };
    if (this.tickInFlight) return this.tickInFlight;
    this.tickInFlight = (async () => {
      const outcomes = [];
      for (const occurrence of this._candidateOccurrences(at)) {
        outcomes.push(await this._dispatchOccurrence(occurrence));
      }
      // Reconcile every persisted task after restart; duplicates are suppressed by task_index.
      for (const task of this.manager?.store?.all?.() || []) {
        const view = this.manager?.view ? this.manager.view(task) : task;
        if (view?.task_id) await this._onTask(view);
      }
      await this._reconcileCards(at);
      return { ok: true, outcomes };
    })().catch((error) => {
      this.health = { enabled: true, state: 'degraded', error: error?.code || 'workflow_tick_failed' };
      return { ok: false, error: error?.code || 'workflow_tick_failed' };
    }).finally(() => { this.tickInFlight = null; });
    return this.tickInFlight;
  }

  async _dispatchOccurrence(occurrence) {
    const job = JOBS[occurrence.job];
    let route;
    try {
      route = this.registry?.getRoute?.(occurrence.task_key);
      if (!route || route.enabled !== true || route.authorized !== true) {
        fail('task_route_disabled', `固定路由 ${occurrence.task_key} 未启用且授权`);
      }
    } catch (error) {
      await this._recordBlocked(occurrence, error?.code || 'task_route_unavailable');
      return { occurrence_id: occurrence.occurrence_id, status: 'blocked', error: error?.code || 'task_route_unavailable' };
    }

    const existing = await this._occurrence(occurrence.occurrence_id);
    if (existing && !['dispatching', 'dispatch_blocked', 'dispatch_uncertain'].includes(existing.state)) {
      return { occurrence_id: occurrence.occurrence_id, status: existing.state, duplicate: true };
    }
    if (existing?.generation && existing.generation !== route.generation) {
      await this._recordState(occurrence.occurrence_id, {
        state: 'route_generation_changed', error: 'task_route_generation_changed',
      });
      return { occurrence_id: occurrence.occurrence_id, status: 'route_generation_changed' };
    }

    let knownFacts = [];
    try {
      const aggregate = await this.facts.aggregate({
        kind: occurrence.period_kind,
        period: occurrence.period_kind === 'monthly' ? occurrence.start_date.slice(0, 7) : occurrence.start_date,
      });
      knownFacts = aggregate.facts.slice(-100);
    } catch (error) {
      await this._recordBlocked(occurrence, error?.code || 'report_facts_unavailable');
      return { occurrence_id: occurrence.occurrence_id, status: 'blocked', error: error?.code || 'report_facts_unavailable' };
    }
    const prompt = buildMikaReportPrompt(occurrence, { facts: knownFacts });
    const idempotencyKey = `report:${occurrence.occurrence_id}`;
    await this._withLedger((ledger) => {
      const prior = ledger.occurrences[occurrence.occurrence_id] || {};
      ledger.occurrences[occurrence.occurrence_id] = {
        ...prior, ...occurrence, generation: route.generation,
        expected_agent_id: route.agent.id, expected_runtime_id: route.agent.runtime_id,
        state: 'dispatching', idempotency_key: idempotencyKey,
        attempts: (prior.attempts || 0) + 1, updated_at: new Date(this.now()).toISOString(),
      };
    });
    try {
      const response = await this.registry.dispatch({
        task_key: occurrence.task_key,
        generation: route.generation,
        prompt,
        goal: `Mika 独立核实并编写${occurrence.title}，完成后预填本人可编辑报告卡片。`,
        idempotency_key: idempotencyKey,
      });
      if (response?.ok !== true || typeof response.task_id !== 'string') {
        fail('fixed_task_dispatch_unconfirmed');
      }
      await this._withLedger((ledger) => {
        const row = ledger.occurrences[occurrence.occurrence_id];
        row.task_id = response.task_id;
        row.state = 'dispatched';
        row.dispatch_status = response.status || null;
        row.updated_at = new Date(this.now()).toISOString();
        ledger.task_index[response.task_id] = occurrence.occurrence_id;
      });
      const rawTask = this.manager?.store?.get?.(response.task_id);
      if (rawTask) await this._onTask(this.manager.view(rawTask));
      return { occurrence_id: occurrence.occurrence_id, task_id: response.task_id, status: 'dispatched' };
    } catch (error) {
      await this._recordState(occurrence.occurrence_id, {
        state: 'dispatch_uncertain', error: error?.code || 'dispatch_result_uncertain',
        updated_at: new Date(this.now()).toISOString(),
      });
      return { occurrence_id: occurrence.occurrence_id, status: 'dispatch_uncertain', error: error?.code || 'dispatch_result_uncertain' };
    }
  }

  async _recordBlocked(occurrence, reason) {
    await this._withLedger((ledger) => {
      const prior = ledger.occurrences[occurrence.occurrence_id] || {};
      ledger.occurrences[occurrence.occurrence_id] = {
        ...prior, ...occurrence,
        state: 'dispatch_blocked', error: reason,
        updated_at: new Date(this.now()).toISOString(),
      };
    });
  }

  async _recordState(id, patch) {
    return this._withLedger((ledger) => {
      const prior = ledger.occurrences[id];
      if (!prior) return { save: false, value: null };
      ledger.occurrences[id] = { ...prior, ...patch };
    });
  }

  async _occurrence(id) {
    return this._withLedger((ledger) => ({
      save: false, value: ledger.occurrences[id] ? { ...ledger.occurrences[id] } : null,
    }));
  }

  async _onTask(view) {
    const taskId = view?.task_id;
    if (!taskId || this.eventInFlight.has(taskId)) return;
    this.eventInFlight.add(taskId);
    try {
      const occurrenceId = await this._withLedger((ledger) => ({
        save: false, value: ledger.task_index[taskId] || null,
      }));
      if (!occurrenceId) return;
      const record = await this._occurrence(occurrenceId);
      if (!record || ['card_sent', 'card_failed', 'card_blocked', 'result_rejected', 'task_failed']
        .includes(record.state)) return;
      if (view.status !== 'completed') {
        if (TERMINAL.has(view.status)) {
          await this._recordState(occurrenceId, {
            state: 'task_failed', error: view.error || view.status,
            finished_at: view.finished_at || new Date(this.now()).toISOString(),
          });
        }
        return;
      }
      if (view.effective_status === 'late_completed') {
        await this._recordState(occurrenceId, { state: 'result_rejected', error: 'late_result_requires_new_identity_review' });
        return;
      }
      const route = view.fixed_task_route;
      const identity = view.multica_execution_identity;
      if (view.target_type !== 'mika' || route?.task_key !== record.task_key
        || route?.generation !== record.generation || route?.verification_state !== 'run_identity_verified'
        || identity?.verified !== true || identity.expected_agent_id !== record.expected_agent_id
        || identity.expected_runtime_id !== record.expected_runtime_id
        || identity.reported_agent_id !== record.expected_agent_id
        || identity.reported_runtime_id !== record.expected_runtime_id
        || identity.run_id !== view.multica_run_id) {
        await this._recordState(occurrenceId, { state: 'result_rejected', error: 'execution_identity_unverified' });
        return;
      }
      try {
        verifyMikaRunIdentity({
          expectedAgentId: record.expected_agent_id,
          expectedRuntimeId: record.expected_runtime_id,
          run: { agent_id: identity.reported_agent_id, runtime_id: identity.reported_runtime_id, id: identity.run_id },
        });
        const occurrence = record;
        const validated = validateMikaReportResult({
          raw: view.summary,
          occurrence,
          taskId,
          runId: identity.run_id,
        });
        await this.facts.ingestBatch(validated.facts);
        const aggregate = await this.facts.aggregate({
          kind: occurrence.period_kind,
          period: occurrence.period_kind === 'monthly' ? occurrence.start_date.slice(0, 7) : occurrence.start_date,
        });
        await this._recordState(occurrenceId, {
          state: 'result_verified',
          fields: validated.fields,
          fact_ids: validated.facts.map((fact) => fact.fact_id),
          aggregate_fact_count: aggregate.facts.length,
          result_verified_at: new Date(this.now()).toISOString(),
        });
        await this._sendCard(occurrenceId, occurrence, validated.fields);
      } catch (error) {
        await this._recordState(occurrenceId, {
          state: 'result_rejected', error: error?.code || 'mika_report_result_invalid',
          result_rejected_at: new Date(this.now()).toISOString(),
        });
      }
    } finally { this.eventInFlight.delete(taskId); }
  }

  async _sendCard(id, occurrence, fields) {
    if (!this.cards || typeof this.cards.send !== 'function') {
      await this._recordState(id, { state: 'card_blocked', error: 'report_card_service_unavailable' });
      return;
    }
    const existing = this.cards.get?.(occurrence.report_key);
    if (existing?.ok && existing.delivery_state === 'sent' && existing.message_id) {
      await this._recordState(id, {
        state: 'card_sent', card_generation: existing.generation,
        message_id: existing.message_id, message_app_link: existing.message_app_link || null,
      });
      return;
    }
    if (existing?.ok && ['sending', 'uncertain'].includes(existing.delivery_state)) {
      await this._recordState(id, { state: 'card_delivery_unknown', card_generation: existing.generation });
      return;
    }
    await this._recordState(id, { state: 'card_sending', card_attempted_at: new Date(this.now()).toISOString() });
    const result = await this.cards.send({
      report_key: occurrence.report_key,
      title: occurrence.title,
      period: occurrence.period,
      ...fields,
    });
    if (result?.ok === true && result.ledger_saved === true) {
      await this._recordState(id, {
        state: 'card_sent', card_generation: result.generation,
        message_id: result.message_id || null, message_app_link: result.message_app_link || null,
      });
    } else if (result?.send_status === 'unknown' || result?.error === 'send_result_uncertain'
      || result?.error === 'send_receipt_not_persisted') {
      await this._recordState(id, {
        state: 'card_delivery_unknown', card_generation: result.generation || null,
        error: result.error || 'send_result_uncertain',
      });
    } else {
      await this._recordState(id, { state: 'card_failed', error: result?.error || 'report_card_send_failed' });
    }
  }

  async _reconcileCards(at) {
    const ledger = await this._withLedger((state) => ({
      save: false,
      value: Object.values(state.occurrences).filter((row) =>
        ['card_delivery_unknown', 'card_sending'].includes(row.state)),
    }));
    for (const row of ledger) {
      if (row.last_card_probe_at && Number(at) - Date.parse(row.last_card_probe_at) < 60_000) continue;
      const card = this.cards?.get?.(row.report_key);
      if (card?.ok && card.delivery_state === 'sent' && card.message_id) {
        await this._recordState(row.occurrence_id, {
          state: 'card_sent', card_generation: card.generation,
          message_id: card.message_id, message_app_link: card.message_app_link || null,
          reconciled_at: new Date(Number(at)).toISOString(),
        });
        continue;
      }
      if (card?.ok && ['sending', 'uncertain'].includes(card.delivery_state)
        && typeof this.cards.reconcileDelivery === 'function') {
        const result = await this.cards.reconcileDelivery(row.report_key);
        if (result?.delivered === true) {
          await this._recordState(row.occurrence_id, {
            state: 'card_sent', card_generation: result.generation,
            message_id: result.message_id, message_app_link: result.message_app_link || null,
            reconciled_at: new Date(Number(at)).toISOString(),
          });
          continue;
        }
      }
      if (row.state === 'card_sending' && card?.error === 'report_card_not_found' && row.fields) {
        await this._sendCard(row.occurrence_id, row, row.fields);
        continue;
      }
      await this._recordState(row.occurrence_id, { last_card_probe_at: new Date(Number(at)).toISOString() });
    }
  }

  async status() {
    const ledger = await this._withLedger((state) => ({
      save: false,
      value: Object.values(state.occurrences).map((row) => ({
        occurrence_id: row.occurrence_id,
        job: row.job,
        report_key: row.report_key,
        state: row.state,
        task_id: row.task_id || null,
        error: row.error || null,
        updated_at: row.updated_at || null,
      })).sort((a, b) => String(a.occurrence_id).localeCompare(String(b.occurrence_id))),
    }));
    return { ...this.health, occurrences: ledger };
  }
}
