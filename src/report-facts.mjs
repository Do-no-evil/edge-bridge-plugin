/**
 * Isolated index and aggregation helpers for trusted report facts.
 * Callers establish Mika identity and result provenance before ingesting.
 * This module validates structured facts but is not an identity verifier and
 * is not connected to production routing.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { atomicWriteJson } from './util.mjs';

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,160}$/u;
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const STATUSES = new Set(['completed', 'in_progress', 'planned', 'blocked']);
const MAX_LEDGER_BYTES = 10_000_000;
const MAX_FACTS = 20_000;
const MAX_RECEIPTS = 50_000;
const FEISHU_HOSTS = ['feishu.cn', 'larksuite.com', 'larkoffice.com'];
const FEISHU_DOC_PATH = /^\/(?:docx|docs|wiki|sheets|base)\/([A-Za-z0-9_-]{6,200})\/?$/u;

export class ReportFactsError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'ReportFactsError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new ReportFactsError(code, message);
}

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validId(value) {
  return typeof value === 'string' && SAFE_ID.test(value) && !RESERVED_IDS.has(value);
}

function validDate(value, field) {
  if (typeof value !== 'string' || !DATE.test(value)) {
    fail('invalid_report_fact', field + ' 必须是 YYYY-MM-DD');
  }
  const millis = Date.parse(value + 'T00:00:00.000Z');
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 10) !== value) {
    fail('invalid_report_fact', field + ' 不是合法日期');
  }
  return value;
}

function addDays(day, count) {
  const date = new Date(Date.parse(day + 'T00:00:00.000Z') + count * 86_400_000);
  return date.toISOString().slice(0, 10);
}

function cleanText(value, field, max, { optional = false } = {}) {
  if (optional && (value === undefined || value === null || value === '')) return '';
  if (typeof value !== 'string') fail('invalid_report_fact', field + ' 必须是字符串');
  const text = value.trim();
  if (!text || text.length > max || /[\u0000-\u001f\u007f-\u009f]/u.test(text)) {
    fail('invalid_report_fact', field + ' 为空、过长或包含控制字符');
  }
  return text;
}

function periodFromStart(kind, startDate) {
  const start = validDate(startDate, 'report_period.start_date');
  if (kind === 'daily') return { kind, start_date: start, end_date: start };
  if (kind === 'weekly') {
    const weekday = new Date(Date.parse(start + 'T00:00:00.000Z')).getUTCDay();
    if (weekday !== 1) fail('invalid_report_period', 'weekly 周期必须从周一开始');
    return { kind, start_date: start, end_date: addDays(start, 6) };
  }
  if (kind === 'monthly') {
    if (start.slice(8) !== '01') fail('invalid_report_period', 'monthly 周期必须从每月 1 日开始');
    const [year, month] = start.slice(0, 7).split('-').map(Number);
    return { kind, start_date: start, end_date: new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10) };
  }
  fail('invalid_report_period', 'report_period.kind 只支持 daily、weekly、monthly');
}

function normalizePeriod(value) {
  if (!isRecord(value) || Object.keys(value).some((key) => !['kind', 'start_date', 'end_date'].includes(key))) {
    fail('invalid_report_period', 'report_period 必须包含 kind、start_date 和 end_date');
  }
  const expected = periodFromStart(value.kind, value.start_date);
  if (value.end_date !== expected.end_date) {
    fail('invalid_report_period', 'report_period.end_date 与 Asia/Shanghai 周期不匹配');
  }
  return expected;
}

function validateFeishuUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > 4096 || raw.trim() !== raw) {
    fail('invalid_report_fact_url', 'feishu_url 必须是完整、未加空格的原始链接');
  }
  let parsed;
  try { parsed = new URL(raw); } catch {
    fail('invalid_report_fact_url', 'feishu_url 格式不合法');
  }
  const hostname = parsed.hostname.toLowerCase();
  const allowedHost = FEISHU_HOSTS.some((domain) => hostname === domain || hostname.endsWith('.' + domain));
  if (parsed.protocol !== 'https:' || !allowedHost || parsed.username || parsed.password
    || (parsed.port && parsed.port !== '443') || !FEISHU_DOC_PATH.test(parsed.pathname)) {
    fail('invalid_report_fact_url', 'feishu_url 必须是受信任域名下的 HTTPS 飞书文档链接');
  }
  return raw;
}

function normalizePlan(value) {
  if (!isRecord(value) || Object.keys(value).some((key) => !['text', 'source'].includes(key))
    || !Object.hasOwn(value, 'text')) {
    fail('invalid_report_fact', 'plan 必须明确包含 text（字符串或 null）和 source');
  }
  const source = cleanText(value.source, 'plan.source', 300);
  let text = null;
  if (value.text !== null) {
    text = cleanText(value.text, 'plan.text', 2000, { optional: value.text === '' });
    if (!text) text = null;
  }
  return { text, source };
}

/** Mika result input contract; source is descriptive provenance supplied by the trusted caller. */
export function normalizeReportFact(value) {
  if (!isRecord(value)) fail('invalid_report_fact', 'result 必须是对象');
  const allowed = new Set([
    'task_id', 'run_id', 'report_period', 'fact_id', 'fact_date', 'project',
    'business_line', 'deliverable_id', 'feishu_url', 'status', 'summary',
    'technical_details', 'research_key', 'plan', 'source',
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    fail('invalid_report_fact', 'result 含有未定义字段');
  }
  for (const field of ['task_id', 'run_id', 'fact_id', 'deliverable_id']) {
    if (!validId(value[field])) {
      fail('invalid_report_fact', field + ' 格式无效');
    }
  }
  const reportPeriod = normalizePeriod(value.report_period);
  const factDate = validDate(value.fact_date, 'fact_date');
  if (factDate < reportPeriod.start_date || factDate > reportPeriod.end_date) {
    fail('invalid_report_period', 'fact_date 必须落在 result 的 report_period 内');
  }
  if (!STATUSES.has(value.status)) {
    fail('invalid_report_fact', 'status 必须是 completed、in_progress、planned 或 blocked');
  }
  return {
    task_id: value.task_id,
    run_id: value.run_id,
    report_period: reportPeriod,
    fact_id: value.fact_id,
    fact_date: factDate,
    project: cleanText(value.project, 'project', 120),
    business_line: cleanText(value.business_line, 'business_line', 120),
    deliverable_id: value.deliverable_id,
    feishu_url: validateFeishuUrl(value.feishu_url),
    status: value.status,
    summary: cleanText(value.summary, 'summary', 1200),
    technical_details: cleanText(value.technical_details, 'technical_details', 4000, { optional: true }),
    research_key: cleanText(value.research_key, 'research_key', 160, { optional: true }) || null,
    plan: normalizePlan(value.plan),
    source: cleanText(value.source, 'source', 300),
  };
}

function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (isRecord(value)) {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function digest(value) {
  return crypto.createHash('sha256').update(stableJson(value), 'utf8').digest('hex');
}

function factContent(fact) {
  return {
    fact_id: fact.fact_id,
    fact_date: fact.fact_date,
    project: fact.project,
    business_line: fact.business_line,
    deliverable_id: fact.deliverable_id,
    status: fact.status,
    summary: fact.summary,
    technical_details: fact.technical_details,
    research_key: fact.research_key,
    plan: fact.plan,
  };
}

function receiptKey(fact) {
  return [fact.task_id, fact.run_id, fact.fact_id].join('/');
}

function blankLedger() {
  return { version: 1, facts: {}, receipts: {} };
}

function validateStoredFact(factId, row) {
  if (!isRecord(row) || row.fact_id !== factId || !Array.isArray(row.origins)
    || row.origins.length < 1 || typeof row.first_recorded_at !== 'string'
    || !Number.isFinite(Date.parse(row.first_recorded_at))) {
    fail('report_facts_ledger_invalid', '事实台账记录结构无效');
  }
  const allowedKeys = new Set([
    'fact_id', 'fact_date', 'project', 'business_line', 'deliverable_id',
    'feishu_url', 'status', 'summary', 'technical_details', 'research_key',
    'plan', 'origins', 'first_recorded_at',
  ]);
  if (Object.keys(row).some((key) => !allowedKeys.has(key))) {
    fail('report_facts_ledger_invalid', '事实台账记录含有未定义字段');
  }
  let expectedContent = null;
  for (const origin of row.origins) {
    if (!isRecord(origin) || !validId(origin.task_id)
      || !validId(origin.run_id)
      || typeof origin.source !== 'string' || !origin.source
      || typeof origin.recorded_at !== 'string' || !Number.isFinite(Date.parse(origin.recorded_at))) {
      fail('report_facts_ledger_invalid', '事实来源记录结构无效');
    }
    const normalized = normalizeReportFact({
      fact_id: row.fact_id,
      fact_date: row.fact_date,
      project: row.project,
      business_line: row.business_line,
      deliverable_id: row.deliverable_id,
      feishu_url: row.feishu_url,
      status: row.status,
      summary: row.summary,
      technical_details: row.technical_details,
      research_key: row.research_key,
      plan: row.plan,
      task_id: origin.task_id,
      run_id: origin.run_id,
      report_period: origin.report_period,
      source: origin.source,
    });
    const content = factContent(normalized);
    if (expectedContent && stableJson(content) !== stableJson(expectedContent)) {
      fail('report_facts_ledger_invalid', '同一事实的来源内容不一致');
    }
    expectedContent = content;
  }
}

function assertUrlAssociations(facts) {
  const byDeliverable = new Map();
  const byUrl = new Map();
  const rows = Array.isArray(facts) ? facts : Object.values(facts);
  for (const row of rows) {
    if (row.feishu_url) validateFeishuUrl(row.feishu_url);
    const existingUrl = byDeliverable.get(row.deliverable_id);
    if (existingUrl && row.feishu_url && existingUrl !== row.feishu_url) {
      fail('report_fact_url_mismatch', '同一 deliverable_id 关联了不同飞书 URL');
    }
    if (row.feishu_url) {
      byDeliverable.set(row.deliverable_id, row.feishu_url);
      const existingId = byUrl.get(row.feishu_url);
      if (existingId && existingId !== row.deliverable_id) {
        fail('report_fact_url_mismatch', '同一飞书 URL 关联了不同 deliverable_id');
      }
      byUrl.set(row.feishu_url, row.deliverable_id);
    }
  }
}

function readLedger(file) {
  if (!fs.existsSync(file)) return blankLedger();
  let stat;
  try { stat = fs.lstatSync(file); } catch {
    fail('report_facts_ledger_unavailable', '事实台账无法读取');
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_LEDGER_BYTES) {
    fail('report_facts_ledger_invalid', '事实台账必须是大小不超过 10 MB 的普通文件');
  }
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
    fail('report_facts_ledger_invalid', '事实台账不是合法 JSON');
  }
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.facts) || !isRecord(raw.receipts)
    || Object.keys(raw.facts).length > MAX_FACTS || Object.keys(raw.receipts).length > MAX_RECEIPTS) {
    fail('report_facts_ledger_invalid', '事实台账版本或结构无效');
  }
  const state = { version: 1, facts: raw.facts, receipts: raw.receipts };
  for (const [factId, row] of Object.entries(state.facts)) validateStoredFact(factId, row);
  for (const [key, receipt] of Object.entries(state.receipts)) {
    const hasOrigin = isRecord(receipt) && typeof receipt.fact_id === 'string'
      && state.facts[receipt.fact_id]?.origins.some((origin) =>
        key === [origin.task_id, origin.run_id, receipt.fact_id].join('/'));
    if (!hasOrigin || typeof receipt.payload_hash !== 'string'
      || !/^[0-9a-f]{64}$/u.test(receipt.payload_hash)) {
      fail('report_facts_ledger_invalid', '事实台账幂等记录结构无效');
    }
  }
  assertUrlAssociations(state.facts);
  return state;
}

function targetWindow(kind, period) {
  if (kind === 'monthly') {
    const start = typeof period === 'string' && /^\d{4}-\d{2}$/u.test(period) ? period + '-01' : period;
    return periodFromStart('monthly', start);
  }
  if (!['daily', 'weekly', 'haw_weekly'].includes(kind)) {
    fail('invalid_report_kind', 'kind 只支持 daily、weekly、monthly、haw_weekly');
  }
  return periodFromStart(kind === 'haw_weekly' ? 'weekly' : kind, period);
}

/** Return the Shanghai reporting window containing a local calendar date. */
export function reportWindowFor(kind, date) {
  const day = validDate(date, 'date');
  if (kind === 'daily') return periodFromStart('daily', day);
  if (kind === 'weekly' || kind === 'haw_weekly') {
    const weekday = new Date(Date.parse(day + 'T00:00:00.000Z')).getUTCDay();
    return periodFromStart('weekly', addDays(day, -((weekday + 6) % 7)));
  }
  if (kind === 'monthly') return periodFromStart('monthly', day.slice(0, 7) + '-01');
  fail('invalid_report_kind', 'kind 只支持 daily、weekly、monthly、haw_weekly');
}

/** Cross-process safe, idempotent append-only report fact index. */
export class ReportFactsIndex {
  constructor({ ledgerPath, now = () => Date.now(), writeLedger = atomicWriteJson } = {}) {
    if (typeof ledgerPath !== 'string' || !ledgerPath) throw new TypeError('ledgerPath is required');
    this.file = path.resolve(ledgerPath);
    this.now = now;
    this.writeLedger = writeLedger;
    this.compromised = false;
  }

  async _withLock(change) {
    if (this.compromised) fail('report_facts_ledger_unavailable', '事实台账锁状态异常；拒绝继续写入');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    let release;
    try {
      release = await lockfile.lock(this.file, {
        realpath: false,
        stale: 60_000,
        update: 20_000,
        retries: { retries: 180, factor: 1.15, minTimeout: 10, maxTimeout: 100, randomize: true },
        onCompromised: () => { this.compromised = true; },
      });
    } catch {
      fail('report_facts_ledger_busy', '事实台账当前无法取得跨进程锁');
    }
    try {
      const state = readLedger(this.file);
      const outcome = await change(state);
      if (outcome.save) {
        if (Object.keys(state.facts).length > MAX_FACTS || Object.keys(state.receipts).length > MAX_RECEIPTS) {
          fail('report_facts_ledger_full', '事实台账达到容量上限');
        }
        this.writeLedger(this.file, state);
      }
      return outcome.value;
    } catch (error) {
      if (error instanceof ReportFactsError) throw error;
      fail('report_facts_ledger_unavailable', '事实台账读写失败；拒绝报告成功');
    } finally {
      try { await release(); } catch { this.compromised = true; }
    }
  }

  async ingest(input) {
    const [result] = await this.ingestBatch([input]);
    return result;
  }

  /** Validate and append a complete Mika result atomically under one cross-process lock. */
  async ingestBatch(inputs) {
    if (!Array.isArray(inputs)) fail('invalid_report_facts', 'facts 必须是数组');
    const facts = inputs.map(normalizeReportFact);
    return this._withLock((state) => {
      const results = [];
      let changed = false;
      for (const fact of facts) {
        const key = receiptKey(fact);
        const payloadHash = digest(fact);
        const priorReceipt = state.receipts[key];
        if (priorReceipt) {
          if (priorReceipt.fact_id !== fact.fact_id || priorReceipt.payload_hash !== payloadHash) {
            fail('report_fact_conflict', '同一 task/run/fact 重复提交了不同内容');
          }
          results.push({ ok: true, duplicate: true, fact_id: fact.fact_id });
          continue;
        }

        const existing = Object.hasOwn(state.facts, fact.fact_id) ? state.facts[fact.fact_id] : null;
        if (existing) {
          if (stableJson(factContent(existing)) !== stableJson(factContent(fact))) {
            fail('report_fact_conflict', '同一 fact_id 的结构化事实内容冲突');
          }
          if (existing.feishu_url && fact.feishu_url && existing.feishu_url !== fact.feishu_url) {
            fail('report_fact_url_mismatch', '同一 deliverable_id 关联了不同飞书 URL');
          }
          if (!existing.feishu_url && fact.feishu_url) existing.feishu_url = fact.feishu_url;
        } else {
          state.facts[fact.fact_id] = {
            ...factContent(fact),
            feishu_url: fact.feishu_url,
            first_recorded_at: new Date(this.now()).toISOString(),
            origins: [],
          };
        }
        const row = state.facts[fact.fact_id];
        const conflict = Object.values(state.facts).find((item) => item !== row && (
          (item.deliverable_id === fact.deliverable_id && item.feishu_url && fact.feishu_url
            && item.feishu_url !== fact.feishu_url)
          || (item.feishu_url && fact.feishu_url && item.feishu_url === fact.feishu_url
            && item.deliverable_id !== fact.deliverable_id)
        ));
        if (conflict) fail('report_fact_url_mismatch', '飞书 URL 与独立交付 ID 对应关系冲突');
        row.origins.push({
          task_id: fact.task_id,
          run_id: fact.run_id,
          report_period: fact.report_period,
          source: fact.source,
          recorded_at: new Date(this.now()).toISOString(),
        });
        state.receipts[key] = { fact_id: fact.fact_id, payload_hash: payloadHash };
        results.push({ ok: true, duplicate: Boolean(existing), origin_added: true, fact_id: fact.fact_id });
        changed = true;
      }
      return { value: results, save: changed };
    });
  }

  async listFacts() {
    return this._withLock((state) => ({
      value: Object.values(state.facts)
        .sort((a, b) => a.fact_date.localeCompare(b.fact_date) || a.fact_id.localeCompare(b.fact_id))
        .map((row) => JSON.parse(JSON.stringify(row))),
      save: false,
    }));
  }

  async aggregate({ kind, period }) {
    return aggregateReportFacts({ kind, period, facts: await this.listFacts() });
  }
}

function eligibleOrigin(kind, origin) {
  if (kind === 'daily' || kind === 'weekly') return origin.report_period.kind === 'daily';
  return origin.report_period.kind === 'daily' || origin.report_period.kind === 'weekly';
}

function mergeDuplicateFacts(rows) {
  const unique = new Map();
  for (const row of rows) {
    const previous = unique.get(row.fact_id);
    if (!previous) {
      unique.set(row.fact_id, { ...row, origins: [...(row.origins || [])] });
      continue;
    }
    if (stableJson(factContent(previous)) !== stableJson(factContent(row))) {
      fail('report_fact_conflict', '聚合输入中同一 fact_id 的内容冲突');
    }
    previous.origins = [...previous.origins, ...(row.origins || [])];
    if (!previous.feishu_url) previous.feishu_url = row.feishu_url || null;
    if (previous.feishu_url && row.feishu_url && previous.feishu_url !== row.feishu_url) {
      fail('report_fact_url_mismatch', '聚合输入中同一 deliverable_id 关联了不同 URL');
    }
  }
  return [...unique.values()];
}

/** Pure aggregation. Facts are selected by occurrence date, not arrival time. */
export function aggregateReportFacts({ kind, period, facts = [] } = {}) {
  if (!Array.isArray(facts)) fail('invalid_report_facts', 'facts 必须是数组');
  const window = targetWindow(kind, period);
  if (facts.some((fact) => !isRecord(fact))) fail('invalid_report_facts', 'facts 只能包含对象');
  const merged = mergeDuplicateFacts(facts);
  assertUrlAssociations(merged);
  const selected = merged
    .filter((fact) => fact.fact_date >= window.start_date && fact.fact_date <= window.end_date)
    .filter((fact) => kind !== 'haw_weekly'
      || /^haw(?:$|[-_\s])/iu.test(fact.project) || /^haw(?:$|[-_\s])/iu.test(fact.business_line))
    .filter((fact) => (fact.origins || []).some((origin) => eligibleOrigin(kind, origin)))
    .sort((a, b) => a.fact_date.localeCompare(b.fact_date)
      || a.project.localeCompare(b.project)
      || a.deliverable_id.localeCompare(b.deliverable_id)
      || a.fact_id.localeCompare(b.fact_id));
  return { kind, period: window, facts: selected };
}

const STATUS_LABEL = Object.freeze({
  completed: '已完成',
  in_progress: '进行中',
  planned: '计划中',
  blocked: '受阻',
});

function aggregateStatus(statuses) {
  if (statuses.every((status) => status === 'completed')) return 'completed';
  if (statuses.includes('blocked')) return 'blocked';
  if (statuses.includes('in_progress')) return 'in_progress';
  return 'planned';
}

/** Map aggregated facts into the report card's summary, plan, and help fields. */
export function toReportCardFields(aggregate) {
  if (!isRecord(aggregate) || !Array.isArray(aggregate.facts) || !isRecord(aggregate.period)) {
    fail('invalid_report_facts', 'aggregate 结构无效');
  }
  const groups = new Map();
  for (const fact of aggregate.facts) {
    const key = [fact.project, fact.business_line, fact.research_key || fact.fact_id].join('\u0000');
    let group = groups.get(key);
    if (!group) {
      group = { project: fact.project, business_line: fact.business_line, facts: [] };
      groups.set(key, group);
    }
    group.facts.push(fact);
  }
  const summaryLines = [];
  const plans = new Set();
  const helpLines = [];
  for (const group of groups.values()) {
    const facts = group.facts;
    const groupStatus = aggregateStatus(facts.map((fact) => fact.status));
    summaryLines.push(group.project + ' / ' + group.business_line
      + ' [' + STATUS_LABEL[groupStatus] + ']: ' + [...new Set(facts.map((fact) => fact.summary))].join('；'));
    const details = [...new Set(facts.map((fact) => fact.technical_details).filter(Boolean))];
    if (details.length) summaryLines.push('技术细节：' + details.join('；'));
    const deliveries = new Map();
    for (const fact of facts) {
      if (!deliveries.has(fact.deliverable_id)) deliveries.set(fact.deliverable_id, []);
      deliveries.get(fact.deliverable_id).push(fact);
      if (fact.plan?.text) {
        plans.add(fact.fact_date + ' ' + group.project + '/' + group.business_line
          + '：' + fact.plan.text + '（来源：' + fact.plan.source + '）');
      }
    }
    for (const [deliverableId, deliveryFacts] of deliveries) {
      const status = aggregateStatus(deliveryFacts.map((fact) => fact.status));
      const url = deliveryFacts.find((fact) => fact.feishu_url)?.feishu_url || null;
      summaryLines.push('独立交付 ' + deliverableId + ' [' + STATUS_LABEL[status] + ']'
        + (url ? ' ' + url : ''));
      if (status !== 'completed') {
        helpLines.push(deliverableId + '：' + STATUS_LABEL[status]
          + '（' + [...new Set(deliveryFacts.map((fact) => fact.summary))].join('；') + '）');
      }
    }
  }
  return {
    summary: summaryLines.length ? summaryLines.join('\n') : '本周期未收到可核验事实。',
    plan: [...plans].join('\n'),
    help: [...new Set(helpLines)].join('\n'),
  };
}
