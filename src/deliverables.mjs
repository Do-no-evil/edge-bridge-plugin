import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson, readJsonSafe, nowIso } from './util.mjs';
import { normalizeProjectKey } from './project-sessions.mjs';
import { openArtifactFile } from './artifacts.mjs';

const STATUSES = new Set(['draft', 'in_progress', 'completed', 'reviewed', 'published', 'archived']);
const FEISHU_HOSTS = ['feishu.cn', 'larksuite.com', 'larkoffice.com'];
const FEISHU_DOC_PATH = /^\/(?:docx|docs|wiki|sheets|base)\/([A-Za-z0-9_-]{6,200})\/?$/u;
const MAX_AUTO_FILE_BYTES = 64 * 1024;

function invalid(message) {
  const error = new Error(message);
  error.code = 'invalid_deliverable';
  return error;
}

function cleanText(value, field, maxLength, { optional = false } = {}) {
  if (value === undefined && optional) return undefined;
  if (typeof value !== 'string') throw invalid(`${field} 必须是字符串`);
  const text = value.trim();
  if ((!text && !optional) || text.length > maxLength || /[\u0000-\u001f\u007f-\u009f]/u.test(text)) {
    throw invalid(`${field} 为空、过长或包含控制字符`);
  }
  return text;
}

/** Validate a complete HTTPS Feishu/Lark document URL; never accepts bare keys or lookalike hosts. */
export function validateFeishuDocumentUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 4096 || raw.trim() !== raw || !raw) {
    throw invalid('feishu_url 必须是完整的 HTTPS 飞书文档 URL');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw invalid('feishu_url 格式不合法');
  }
  const hostname = url.hostname.toLowerCase();
  const allowedHost = FEISHU_HOSTS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
  if (url.protocol !== 'https:' || !allowedHost || url.username || url.password || (url.port && url.port !== '443')) {
    throw invalid('feishu_url 必须使用受信任的 HTTPS 飞书/Lark 域名');
  }
  const match = url.pathname.match(FEISHU_DOC_PATH);
  if (!match) throw invalid('feishu_url 路径必须是含文档标识的 docx/docs/wiki/sheets/base 链接');
  return {
    url: url.toString(),
    identity: `${url.protocol}//${hostname}${url.pathname.replace(/\/$/u, '')}`,
  };
}

function safeProject(raw) {
  let project;
  try { project = normalizeProjectKey(raw); } catch { throw invalid('project 格式不合法'); }
  if (!project) throw invalid('project 不能为空');
  return project;
}

function normalizeStatus(raw, { optional = false } = {}) {
  if (raw === undefined && optional) return undefined;
  if (typeof raw !== 'string' || !STATUSES.has(raw)) {
    throw invalid(`status 必须是以下值之一：${[...STATUSES].join(', ')}`);
  }
  return raw;
}

function safeLocalRef(raw) {
  if (raw === undefined) return undefined;
  const value = cleanText(raw, 'local_ref', 500);
  if (path.isAbsolute(value) || value.split(/[\\/]/u).includes('..')) {
    throw invalid('local_ref 必须是工作目录内的相对路径');
  }
  return value;
}

function validDate(raw, field) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(raw)) throw invalid(`${field} 必须是 YYYY-MM-DD`);
  const millis = Date.parse(`${raw}T00:00:00.000Z`);
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 10) !== raw) {
    throw invalid(`${field} 不是有效日期`);
  }
  return millis;
}

function dateMillis(record) {
  const value = record.delivered_at || record.recorded_at;
  const millis = Date.parse(value || '');
  return Number.isFinite(millis) ? millis : null;
}

function emptyData() {
  return { version: 1, deliverables: [] };
}

function publicRecord(record) {
  const { url_identity, ...safe } = record;
  return safe;
}

export class DeliverableStore {
  constructor(cfg) {
    this.file = path.join(cfg.dataDir, 'deliverables.json');
    this.lockFile = `${this.file}.lock`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
  }

  _read() {
    if (!fs.existsSync(this.file)) return emptyData();
    const data = readJsonSafe(this.file, null);
    if (!data || data.version !== 1 || !Array.isArray(data.deliverables)) {
      throw new Error('deliverable store is unreadable; refusing to overwrite it');
    }
    return data;
  }

  _withLock(change) {
    let fd;
    let token;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      token = crypto.randomBytes(12).toString('hex');
      try {
        fd = fs.openSync(this.lockFile, 'wx', 0o600);
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, created_at: Date.now() }));
        break;
      } catch (error) {
        if (fd !== undefined) {
          try { fs.closeSync(fd); } catch {}
          fd = undefined;
        }
        if (error.code !== 'EEXIST') throw error;
        const lock = readJsonSafe(this.lockFile, null);
        let ownerAlive = false;
        if (Number.isInteger(lock?.pid) && lock.pid > 0) {
          try { process.kill(lock.pid, 0); ownerAlive = true; }
          catch (checkError) { ownerAlive = checkError.code === 'EPERM'; }
        }
        let lockAge = 0;
        try { lockAge = Date.now() - fs.statSync(this.lockFile).mtimeMs; } catch {}
        if (ownerAlive || lockAge < 30_000) return { ok: false, busy: true };
        try { fs.unlinkSync(this.lockFile); } catch {}
      }
    }
    if (fd === undefined) return { ok: false, busy: true };
    try {
      const data = this._read();
      const outcome = change(data);
      if (outcome?.changed) atomicWriteJson(this.file, data);
      return outcome?.value;
    } finally {
      try { fs.closeSync(fd); } catch {}
      const lock = readJsonSafe(this.lockFile, null);
      if (lock?.token === token) {
        try { fs.unlinkSync(this.lockFile); } catch {}
      }
    }
  }

  register(input = {}) {
    const project = safeProject(input.project);
    const title = cleanText(input.title, 'title', 200, { optional: input.title === undefined });
    const status = normalizeStatus(input.status, { optional: true });
    const titleVerified = input.title_verified === undefined ? false : input.title_verified;
    if (typeof titleVerified !== 'boolean') throw invalid('title_verified 必须是布尔值');
    const source = input.source === undefined ? undefined : cleanText(input.source, 'source', 200);
    const localRef = safeLocalRef(input.local_ref);
    const urlInfo = input.feishu_url === undefined || input.feishu_url === null
      ? null
      : validateFeishuDocumentUrl(input.feishu_url);
    const requestedId = input.deliverable_id === undefined
      ? undefined
      : cleanText(input.deliverable_id, 'deliverable_id', 80);

    return this._withLock((data) => {
      let existing;
      if (requestedId) {
        existing = data.deliverables.find((row) => row.id === requestedId);
        if (!existing) throw invalid('deliverable_id 不存在');
        if (existing && existing.project !== project) throw invalid('deliverable_id 不属于指定 project');
      }
      if (!existing && urlInfo) {
        existing = data.deliverables.find((row) => row.project === project && row.url_identity === urlInfo.identity);
      }
      if (!existing && !urlInfo && source) {
        existing = data.deliverables.find((row) => row.project === project && !row.feishu_url && row.source === source);
      }
      if (!existing && !urlInfo && !source && localRef) {
        existing = data.deliverables.find((row) => row.project === project && !row.feishu_url && row.local_ref === localRef);
      }
      if (existing && urlInfo && existing.feishu_url && existing.url_identity !== urlInfo.identity) {
        throw invalid('已有交付物的 Feishu URL 不可被替换；请为另一文档新建记录');
      }
      if (!existing && (!title || !status)) throw invalid('新建记录必须提供 title 和 status');

      const now = nowIso();
      if (!existing) {
        const row = {
          id: crypto.randomUUID(),
          project,
          title,
          title_verification: titleVerified ? 'verified' : 'unverified',
          status,
          feishu_url: urlInfo?.url || null,
          ...(urlInfo ? { url_identity: urlInfo.identity } : {}),
          ...(source ? { source } : {}),
          ...(localRef ? { local_ref: localRef } : {}),
          recorded_at: now,
          ...(status === 'completed' && urlInfo ? { delivered_at: now } : {}),
          last_updated_at: now,
        };
        data.deliverables.push(row);
        return { changed: true, value: { ok: true, created: true, deliverable: publicRecord(row) } };
      }

      let changed = false;
      if (title !== undefined && (titleVerified || existing.title_verification !== 'verified')) {
        if (existing.title !== title) { existing.title = title; changed = true; }
        const verification = titleVerified ? 'verified' : 'unverified';
        if (existing.title_verification !== verification) { existing.title_verification = verification; changed = true; }
      }
      if (status !== undefined && existing.status !== status) { existing.status = status; changed = true; }
      if (urlInfo && !existing.feishu_url) {
        const conflict = data.deliverables.find((row) => row !== existing
          && row.project === project && row.url_identity === urlInfo.identity);
        if (conflict) throw invalid('该项目下已有同一文档 URL 的记录');
        existing.feishu_url = urlInfo.url;
        existing.url_identity = urlInfo.identity;
        changed = true;
      }
      if (source !== undefined && existing.source !== source) { existing.source = source; changed = true; }
      if (localRef !== undefined && existing.local_ref !== localRef) { existing.local_ref = localRef; changed = true; }
      if (existing.status === 'completed' && existing.feishu_url && !existing.delivered_at) {
        existing.delivered_at = now;
        changed = true;
      }
      if (changed) existing.last_updated_at = now;
      return {
        changed,
        value: { ok: true, created: false, updated: changed, deliverable: publicRecord(existing) },
      };
    });
  }

  list({ project, date_from, date_to, status, limit = 20 } = {}) {
    const projectFilter = project === undefined ? undefined : safeProject(project);
    const from = validDate(date_from, 'date_from');
    const to = validDate(date_to, 'date_to');
    if (from !== undefined && to !== undefined && from > to) throw invalid('date_from 不能晚于 date_to');
    const statusFilter = normalizeStatus(status, { optional: true });
    const count = Number(limit);
    if (!Number.isSafeInteger(count) || count < 1 || count > 100) throw invalid('limit 必须是 1 到 100 的整数');
    const start = from;
    const end = to === undefined ? undefined : to + 86_400_000;
    const rows = this._read().deliverables
      .filter((row) => !projectFilter || row.project === projectFilter)
      .filter((row) => !statusFilter || row.status === statusFilter)
      .filter((row) => {
        const millis = dateMillis(row);
        if (millis === null) return start === undefined && end === undefined;
        return (start === undefined || millis >= start) && (end === undefined || millis < end);
      })
      .sort((a, b) => (b.delivered_at || b.recorded_at).localeCompare(a.delivered_at || a.recorded_at))
      .slice(0, count)
      .map(publicRecord);
    return { ok: true, count: rows.length, deliverables: rows };
  }
}

function parseStructuredPayload(value) {
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === 'object' && !Array.isArray(item));
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value.deliverables)) {
    return value.deliverables.filter((item) => item && typeof item === 'object' && !Array.isArray(item));
  }
  if (typeof value.title === 'string' && typeof value.status === 'string') return [value];
  return [];
}

/** Extract only explicit deliverable structures; plain links and prose are ignored. */
export function extractStructuredDeliverables(summary) {
  if (typeof summary !== 'string' || !summary) return [];
  const out = [];
  const addJson = (text) => {
    try { out.push(...parseStructuredPayload(JSON.parse(text))); } catch {}
  };
  for (const line of summary.split(/\r?\n/u)) {
    const match = line.match(/^\s*DELIVERABLE_JSON\s*:\s*(\S.*)$/u);
    if (match) addJson(match[1]);
  }
  try {
    const parsed = JSON.parse(summary);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.deliverables)) {
      out.push(...parseStructuredPayload(parsed));
    }
  } catch {}
  for (const match of summary.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/giu)) {
    try {
      const parsed = JSON.parse(match[1]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.deliverables)) {
        out.push(...parseStructuredPayload(parsed));
      }
    } catch {}
  }
  return out;
}

function artifactDeliverables(task) {
  const rows = [];
  const knownNames = new Set(['DELIVERABLES.json', '.bridge/DELIVERABLES.json']);
  for (const artifact of task.artifacts || []) {
    if (!knownNames.has(artifact?.path)) continue;
    let opened;
    try { opened = openArtifactFile(task, artifact.path); } catch { continue; }
    try {
      if (opened.stat.size > MAX_AUTO_FILE_BYTES) continue;
      const bytes = Buffer.alloc(opened.stat.size);
      const read = fs.readSync(opened.fd, bytes, 0, bytes.length, 0);
      if (read !== bytes.length) continue;
      rows.push(...parseStructuredPayload(JSON.parse(bytes.toString('utf8'))));
    } catch {
      // A malformed declaration is ignored and cannot affect task completion.
    } finally {
      try { fs.closeSync(opened.fd); } catch {}
    }
  }
  return rows;
}

/** Register explicit final deliverables from Bridge-completed tasks, without changing task state. */
export function autoRegisterTaskDeliverables(store, task) {
  const rawProject = task?.project_key || task?.deliverable_project;
  if (!store || task?.status !== 'completed' || !task?.id || !rawProject) return 0;
  let project;
  try { project = safeProject(rawProject); } catch { return 0; }
  const declarations = [
    ...extractStructuredDeliverables(task.summary),
    ...artifactDeliverables(task),
  ];
  let registered = 0;
  for (const item of declarations) {
    try {
      const status = normalizeStatus(item.status);
      const title = cleanText(item.title, 'title', 200);
      const feishuUrl = item.feishu_url === undefined ? undefined : item.feishu_url;
      const result = store.register({
        project,
        title,
        title_verified: item.title_verified === true,
        status,
        feishu_url: feishuUrl,
        source: task.id,
        local_ref: item.local_ref,
      });
      if (result?.ok) registered += 1;
    } catch {
      // Bad declarations are ignored. Completion status and the task result stay untouched.
    }
  }
  return registered;
}
