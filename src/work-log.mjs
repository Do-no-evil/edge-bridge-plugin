/**
 * ChatGPT 工作记录台账（`log_work`）。
 *
 * 由来（用户 2026-12-04 与指挥 agent 拍板）：定时报告要看到「只在 ChatGPT 对话里
 * 完成的调研、讨论、决策」——这类工作没有飞书文档、不走 Bridge 任务，别处都查不到。
 * 因此给 ChatGPT 一个只追加的记账工具：它每天定时推一次，本地收下，定时报告起草时
 * 与交付物台账、任务记录一起作为候选来源。
 *
 * 边界：
 *   - 只追加，不覆盖、不删除。同一条重复推送按内容指纹去重（幂等）。
 *   - 只接受结构化字段，不落任何凭据；文件权限 0600。
 *   - 不访问飞书、不校验链接是否真实存在（链接核验由起草报告的 agent 做）。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import lockfile from 'proper-lockfile';
import { atomicWriteJson } from './util.mjs';

const MAX_ENTRIES = 5000;
const MAX_LEDGER_BYTES = 4_000_000;
const MAX_BATCH = 50;
const MAX_PROJECT_CHARS = 60;
const MAX_SUMMARY_CHARS = 300;
const MAX_OUTCOME_CHARS = 1000;
const MAX_URL_CHARS = 4096;
const MAX_CONVERSATION_CHARS = 200;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;

function blankState() {
  return { version: 1, entries: [], pushes: {} };
}

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** 北京时间的当天日期。台账里所有「今天」都按这个时区算，不看宿主时区。 */
export function shanghaiDate(instant = new Date()) {
  const date = instant instanceof Date ? instant : new Date(instant);
  if (!Number.isFinite(date.getTime())) throw new TypeError('invalid_work_log_date');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function validDate(raw, field) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !DATE.test(raw)) {
    const error = new Error(`${field} 必须是 YYYY-MM-DD`);
    error.code = 'invalid_date';
    throw error;
  }
  const millis = Date.parse(`${raw}T00:00:00.000Z`);
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 10) !== raw) {
    const error = new Error(`${field} 不是合法日期`);
    error.code = 'invalid_date';
    throw error;
  }
  return raw;
}

function cleanText(raw, field, max, { optional = false } = {}) {
  if (raw === undefined || raw === null) {
    if (optional) return undefined;
    const error = new Error(`${field} 不能为空`);
    error.code = 'invalid_entry';
    throw error;
  }
  if (typeof raw !== 'string') {
    const error = new Error(`${field} 必须是字符串`);
    error.code = 'invalid_entry';
    throw error;
  }
  const text = raw.trim();
  if (!text && optional) return undefined;
  if (!text || text.length > max) {
    const error = new Error(`${field} 为空或超过 ${max} 字`);
    error.code = 'invalid_entry';
    throw error;
  }
  return text;
}

/** 只接受 http(s) 链接；不校验能否打开——那是起草阶段的事。 */
function cleanUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > MAX_URL_CHARS || raw.trim() !== raw) {
    const error = new Error('url 必须是完整链接');
    error.code = 'invalid_entry';
    throw error;
  }
  let parsed;
  try { parsed = new URL(raw); } catch {
    const error = new Error('url 格式不合法');
    error.code = 'invalid_entry';
    throw error;
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    const error = new Error('url 只接受 http(s)');
    error.code = 'invalid_entry';
    throw error;
  }
  return parsed.toString();
}

/** 内容指纹：同一件事重复推送只落一条。 */
function fingerprint({ date, project, summary }) {
  return crypto.createHash('sha256')
    .update([date, project, summary].join('\u0000'), 'utf8')
    .digest('hex')
    .slice(0, 32);
}

function isBlank(value) {
  return value === undefined || value === null || value === '';
}

/**
 * 同一指纹再次提交时，算出要覆盖的字段。
 *
 * 只用非空的新值覆盖：`null`、空串、没传都保留旧值——否则一次不带链接的重推
 * 会把原来的 url 冲掉。返回 null 表示没有任何实质变化，调用方按重复计数。
 */
function mergeCorrection(existing, entry) {
  const patch = {};
  for (const field of ['outcome', 'url', 'conversation']) {
    const next = entry[field];
    if (isBlank(next)) continue;
    const prior = isBlank(existing[field]) ? null : existing[field];
    if (next === prior) continue;
    patch[field] = next;
  }
  return Object.keys(patch).length ? patch : null;
}

export class WorkLogService {
  constructor({
    cfg, ledgerPath = null, now = () => Date.now(), writeLedger = atomicWriteJson,
  } = {}) {
    if (!cfg?.dataDir && !ledgerPath) throw new TypeError('cfg.dataDir or ledgerPath is required');
    this.file = ledgerPath || path.join(cfg.dataDir, 'work-log.json');
    this.now = now;
    this.writeLedger = writeLedger;
    this.state = blankState();
    this.ledgerHealthy = true;
    this._load();
  }

  _load() {
    this.state = blankState();
    this.ledgerHealthy = true;
    if (!fs.existsSync(this.file)) return;
    try {
      const stat = fs.lstatSync(this.file);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_LEDGER_BYTES) {
        throw new Error('invalid_ledger_file');
      }
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.entries)) {
        throw new Error('invalid_ledger_schema');
      }
      const entries = raw.entries
        .filter((row) => isRecord(row)
          && typeof row.id === 'string'
          && DATE.test(row.date || '')
          && typeof row.project === 'string'
          && typeof row.summary === 'string'
          && typeof row.fingerprint === 'string')
        .map((row) => ({
          id: row.id,
          date: row.date,
          project: row.project,
          summary: row.summary,
          outcome: typeof row.outcome === 'string' ? row.outcome : '',
          url: typeof row.url === 'string' && row.url ? row.url : null,
          conversation: typeof row.conversation === 'string' ? row.conversation : null,
          source: 'chatgpt',
          fingerprint: row.fingerprint,
          recorded_at: typeof row.recorded_at === 'string' ? row.recorded_at : null,
          // 可选字段：只有被修正过的条目才有。旧读取方忽略它，不影响现有结构。
          ...(typeof row.updated_at === 'string' ? { updated_at: row.updated_at } : {}),
        }))
        .slice(-MAX_ENTRIES);
      const pushes = isRecord(raw.pushes) ? raw.pushes : {};
      this.state = {
        version: 1,
        entries,
        pushes: Object.fromEntries(Object.entries(pushes)
          .filter(([day, value]) => DATE.test(day) && isRecord(value))
          .map(([day, value]) => [day, {
            pushed_at: typeof value.pushed_at === 'string' ? value.pushed_at : null,
            count: Number.isSafeInteger(value.count) ? value.count : 0,
          }])),
      };
    } catch {
      this.ledgerHealthy = false;
      this.state = blankState();
    }
  }

  _save() {
    if (!this.ledgerHealthy) return false;
    try {
      this.writeLedger(this.file, this.state);
      return true;
    } catch {
      this.ledgerHealthy = false;
      return false;
    }
  }

  async _withLock(operation) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const release = await lockfile.lock(this.file, {
      realpath: false,
      stale: 30_000,
      update: 10_000,
      retries: { retries: 200, factor: 1.15, minTimeout: 10, maxTimeout: 100, randomize: true },
      onCompromised: () => { this.ledgerHealthy = false; },
    });
    try {
      this._load();
      if (!this.ledgerHealthy) return { ok: false, error: 'work_log_ledger_unavailable' };
      return await operation();
    } finally {
      try { await release(); } catch { this.ledgerHealthy = false; }
    }
  }

  /**
   * 一次调用写入一批。ChatGPT 定时任务每天只调一次，所以批量是主路径；
   * 空数组是合法输入——它记录「今天确实没有成果」，与「今天没推送」是两回事。
   */
  async log(input = {}) {
    if (!this.ledgerHealthy) return { ok: false, error: 'work_log_ledger_unavailable' };
    const allowed = new Set(['entries', 'push_date']);
    if (!isRecord(input) || Object.keys(input).some((key) => !allowed.has(key))) {
      return { ok: false, error: 'invalid_input', message: 'log_work 只接受 entries 和可选的 push_date。' };
    }
    if (!Array.isArray(input.entries)) {
      return { ok: false, error: 'invalid_entries', message: 'entries 必须是数组；今天没有成果就传空数组。' };
    }
    if (input.entries.length > MAX_BATCH) {
      return { ok: false, error: 'too_many_entries', message: `一次最多 ${MAX_BATCH} 条；请合并后重推。` };
    }
    const today = shanghaiDate(this.now());
    let pushDate;
    try {
      pushDate = validDate(input.push_date, 'push_date') || today;
    } catch (error) {
      return { ok: false, error: error.code || 'invalid_date', message: error.message };
    }

    let normalized;
    try {
      normalized = input.entries.map((entry, index) => {
        if (!isRecord(entry)) throw Object.assign(new Error(`第 ${index + 1} 条不是对象`), { code: 'invalid_entry' });
        const date = validDate(entry.date, `entries[${index}].date`) || today;
        const project = cleanText(entry.project, `entries[${index}].project`, MAX_PROJECT_CHARS);
        const summary = cleanText(entry.summary, `entries[${index}].summary`, MAX_SUMMARY_CHARS);
        return {
          date,
          project,
          summary,
          outcome: cleanText(entry.outcome, `entries[${index}].outcome`, MAX_OUTCOME_CHARS, { optional: true }) || '',
          url: cleanUrl(entry.url),
          conversation: cleanText(entry.conversation, `entries[${index}].conversation`,
            MAX_CONVERSATION_CHARS, { optional: true }) || null,
        };
      });
    } catch (error) {
      return { ok: false, error: error.code || 'invalid_entry', message: error.message };
    }

    try {
      return await this._withLock(async () => {
        const known = new Set(this.state.entries.map((row) => row.fingerprint));
        const timestamp = new Date(this.now()).toISOString();
        const added = [];
        let updated = 0;
        let duplicates = 0;
        for (const entry of normalized) {
          const print = fingerprint(entry);
          if (known.has(print)) {
            // 指纹相同 = 同一天、同项目、同 summary。同一件事只留一条，但如果结论/链接
            // 变了要就地更新：否则 ChatGPT 改了结论再推，返回值只说「重复」，台账里
            // 留着的仍是旧结论，日报读到的就是过时的内容——静默丢数据。
            const existing = this.state.entries.find((row) => row.fingerprint === print);
            const merged = mergeCorrection(existing, entry);
            if (!merged) { duplicates += 1; continue; }
            Object.assign(existing, merged, { updated_at: timestamp });
            updated += 1;
            continue;
          }
          known.add(print);
          const row = {
            id: 'wrk_' + print,
            ...entry,
            source: 'chatgpt',
            fingerprint: print,
            recorded_at: timestamp,
          };
          this.state.entries.push(row);
          added.push(row);
        }
        this.state.entries = this.state.entries.slice(-MAX_ENTRIES);
        // 推送本身要留痕：日报卡片据此区分「今天推了但没成果」与「今天没收到推送」。
        const prior = this.state.pushes[pushDate];
        this.state.pushes[pushDate] = {
          pushed_at: timestamp,
          count: (Number.isSafeInteger(prior?.count) ? prior.count : 0) + added.length + updated,
        };
        if (!this._save()) return { ok: false, error: 'work_log_ledger_unavailable' };
        return {
          ok: true,
          push_date: pushDate,
          recorded: added.length,
          updated,
          duplicates,
          total_today: this.state.entries.filter((row) => row.date === pushDate).length,
          message: `已记录 ${added.length} 条`
            + (updated ? `，更新 ${updated} 条` : '')
            + (duplicates ? `（${duplicates} 条重复已忽略）` : ''),
        };
      });
    } catch {
      this.ledgerHealthy = false;
      return { ok: false, error: 'work_log_ledger_unavailable' };
    }
  }

  list({ date_from, date_to, project, limit = 200 } = {}) {
    if (!this.ledgerHealthy) return { ok: false, error: 'work_log_ledger_unavailable' };
    this._load();
    if (!this.ledgerHealthy) return { ok: false, error: 'work_log_ledger_unavailable' };
    let from;
    let to;
    try {
      from = validDate(date_from, 'date_from');
      to = validDate(date_to, 'date_to');
    } catch (error) {
      return { ok: false, error: error.code || 'invalid_date', message: error.message };
    }
    if (from && to && from > to) return { ok: false, error: 'invalid_range', message: 'date_from 不能晚于 date_to' };
    const count = Number(limit);
    if (!Number.isSafeInteger(count) || count < 1 || count > 1000) {
      return { ok: false, error: 'invalid_limit', message: 'limit 必须是 1 到 1000 的整数' };
    }
    const projectFilter = typeof project === 'string' && project.trim() ? project.trim() : null;
    const rows = this.state.entries
      .filter((row) => (!from || row.date >= from) && (!to || row.date <= to))
      .filter((row) => !projectFilter || row.project === projectFilter)
      .sort((a, b) => (a.date === b.date
        ? String(a.recorded_at).localeCompare(String(b.recorded_at))
        : a.date.localeCompare(b.date)))
      .slice(-count);
    return {
      ok: true,
      entries: rows,
      count: rows.length,
      pushes: from || to
        ? Object.fromEntries(Object.entries(this.state.pushes)
          .filter(([day]) => (!from || day >= from) && (!to || day <= to)))
        : this.state.pushes,
    };
  }

  /** 某天到底有没有收到推送——日报卡片用它决定要不要显示提示。 */
  pushStatus(day) {
    const key = validDate(day, 'date');
    const push = this.state.pushes[key];
    if (!push) return { date: key, pushed: false, count: 0, pushed_at: null };
    return { date: key, pushed: true, count: push.count, pushed_at: push.pushed_at };
  }
}
