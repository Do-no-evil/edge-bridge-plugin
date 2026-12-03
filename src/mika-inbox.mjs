import path from 'node:path';
import { atomicWriteJson, readJsonSafe } from './util.mjs';

/**
 * Mika（Multica agent）主动发起 → ChatGPT。
 *
 * 原有链路只有「ChatGPT 派任务 → Mika 执行 → 结果回传」一个方向：Bridge 只会回传
 * 它自己派出去的任务。这里补上另一个方向：
 *
 *   1. 定时读每条「mika 绑定」对应的 Multica issue 上的新评论；
 *   2. 作者是 agent、正文以约定标记（默认 `[→ChatGPT]`）开头的评论，视为 Mika
 *      主动发给上游的消息；
 *   3. 交给 TaskManager.recordMikaAgentMessage 登记成一条已完成的 mika 任务，
 *      由既有的浏览器回传链路投递进绑定的 ChatGPT 对话（附件一并下载、登记为产物）；
 *   4. ChatGPT 照常用 submit_task 回复，Mika 在同一条 issue 上收到下一轮。
 *
 * 防死循环：
 *   - 只认 agent 发的、带标记的评论；Bridge 自己发的派发评论（作者是成员）永远不算；
 *   - 每条 ChatGPT 对话每小时最多投递 `maxPerHour` 条，超出的评论记为跳过，不补发；
 *   - 只看绑定建立之后的评论，绑定之前的历史不重放。
 *
 * 状态落在 `<dataDir>/mika-inbox.json`：每条 issue 的读取游标、已处理评论、投递时间。
 */

const DEFAULT_MARKER = '[→ChatGPT]';
const ALT_MARKERS = ['[->ChatGPT]', '[→chatgpt]', '[->chatgpt]'];
const SEEN_LIMIT = 2000;

function mikaProjectKey(issueId) {
  const tail = String(issueId || '').replace(/[^A-Za-z0-9]/gu, '').slice(-10);
  return `mika-issue-${tail || 'unknown'}`;
}

function ts(value) {
  const n = Date.parse(value || '');
  return Number.isFinite(n) ? n : 0;
}

export function stripMarker(content, marker = DEFAULT_MARKER) {
  const text = String(content || '').replace(/^\s+/u, '');
  for (const m of [marker, ...ALT_MARKERS]) {
    if (m && text.startsWith(m)) return text.slice(m.length).trim();
  }
  return null;
}

export class MikaInbox {
  constructor({ cfg, manager, broker, multica = null, now = () => Date.now() } = {}) {
    this.cfg = cfg;
    this.manager = manager;
    this.broker = broker;
    this.multica = multica || manager?.multica || null;
    this.now = now;
    this.file = path.join(cfg.dataDir, 'mika-inbox.json');
    const raw = readJsonSafe(this.file, null);
    this.state = raw && typeof raw === 'object' && raw.version === 1
      ? raw : { version: 1, cursors: {}, seen: {}, deliveries: {} };
    this.timer = null;
    this.busy = false;
  }

  get options() {
    const conf = this.cfg.multica?.agentInitiated || {};
    return {
      enabled: conf.enabled !== false,
      pollIntervalMs: Math.max(5_000, Number(conf.pollIntervalMs) || 15_000),
      marker: typeof conf.marker === 'string' && conf.marker ? conf.marker : DEFAULT_MARKER,
      maxPerHour: Math.max(1, Number(conf.maxPerHour) || 6),
    };
  }

  start() {
    const opts = this.options;
    if (!opts.enabled || !this.multica || this.multica.configured !== true) return false;
    // 每一轮有结果（投递 / 跳过 / 出错）才打日志；第一轮额外报告看到了几条绑定，
    // 方便确认轮询确实在看那条 issue。出错不能静默——否则“没投递”无从排查。
    let first = true;
    const run = () => this.tick()
      .then((report) => {
        if (first) {
          first = false;
          console.log(`[bridge] mika inbox first tick: bindings=${this._mikaBindings().length}`);
        }
        if (report && (report.delivered?.length || report.skipped?.length || report.errors?.length)) {
          console.log(`[bridge] mika inbox ${JSON.stringify(report)}`);
        }
      })
      .catch((err) => console.error(`[bridge] mika inbox tick failed: ${err?.code || ''} ${String(err?.message || err).slice(0, 300)}`));
    this.timer = setInterval(run, opts.pollIntervalMs);
    this.timer.unref?.();
    return true;
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  _persist() {
    const seen = Object.entries(this.state.seen);
    if (seen.length > SEEN_LIMIT) {
      seen.sort((a, b) => ts(a[1]?.at) - ts(b[1]?.at));
      this.state.seen = Object.fromEntries(seen.slice(-SEEN_LIMIT));
    }
    atomicWriteJson(this.file, this.state);
  }

  /** 当前有效的 mika 绑定。 */
  _mikaBindings() {
    const bindings = this.broker?.state?.bindings || {};
    return Object.values(bindings).filter((b) => b
      && b.status !== 'removed'
      && b.identity?.target_type === 'mika'
      && typeof b.aionui_conversation_id === 'string'
      && typeof b.chatgpt_conversation_id === 'string');
  }

  /** 这条 issue 上最近一条 Bridge 派发的任务：决定主动消息落在哪个工作目录、哪个项目键下。 */
  _latestTaskFor(issueId) {
    let latest = null;
    for (const task of this.manager.store.all()) {
      if (task?.target_type !== 'mika') continue;
      if ((task.multica_issue_id || task.conversation_id) !== issueId) continue;
      if (task.origin === 'mika_agent_message') continue;
      if (!latest || ts(task.created_at) > ts(latest.created_at)) latest = task;
    }
    return latest;
  }

  _deliveredLastHour(chatId) {
    const cutoff = this.now() - 60 * 60 * 1000;
    const list = (this.state.deliveries[chatId] || []).filter((at) => ts(at) >= cutoff);
    this.state.deliveries[chatId] = list;
    return list.length;
  }

  async tick() {
    if (this.busy) return { skipped: 'busy' };
    this.busy = true;
    const report = { delivered: [], skipped: [], errors: [] };
    try {
      const opts = this.options;
      if (!opts.enabled || !this.multica || this.multica.configured !== true) return report;
      for (const binding of this._mikaBindings()) {
        const issueId = binding.aionui_conversation_id;
        // 多工作区：每条绑定记着自己的 Multica 工作区，按它取客户端。
        const client = typeof this.manager?._multicaFor === 'function'
          ? this.manager._multicaFor({ multica_workspace_id: binding.identity?.multica?.workspace_id || null })
          : this.multica;
        const since = this.state.cursors[issueId] || binding.created_at || null;
        let comments;
        try {
          comments = await client.listIssueComments(issueId, { since });
        } catch (err) {
          report.errors.push({ issue: issueId, code: err?.code || 'error', message: String(err?.message || '').slice(0, 200) });
          continue;
        }
        comments.sort((a, b) => ts(a.created_at) - ts(b.created_at));
        let cursor = since;
        // 某条评论处理失败后，游标停在它之前，保证下一轮还能读到它重试。
        let frozen = false;
        for (const comment of comments) {
          if (!comment?.id) continue;
          if (!frozen && ts(comment.created_at) > ts(cursor)) cursor = comment.created_at;
          if (this.state.seen[comment.id]) continue;
          if (ts(comment.created_at) < ts(binding.created_at)) continue;
          if (String(comment.author_type || '').toLowerCase() !== 'agent') continue;
          const message = stripMarker(comment.content, opts.marker);
          if (message === null) continue;
          const chatId = binding.chatgpt_conversation_id;
          if (this._deliveredLastHour(chatId) >= opts.maxPerHour) {
            this.state.seen[comment.id] = { at: new Date(this.now()).toISOString(), result: 'rate_limited' };
            report.skipped.push({ comment: comment.id, reason: 'rate_limited' });
            continue;
          }
          const latest = this._latestTaskFor(issueId);
          const workspace = latest?.workspace || binding.identity?.workspace || this.cfg.defaultWorkspace;
          const projectKey = binding.project_key || latest?.project_key || mikaProjectKey(issueId);
          try {
            const { task, duplicate } = await this.manager.recordMikaAgentMessage({
              binding,
              comment,
              message: message || '（空消息，见附件）',
              workspace,
              projectKey,
              issueIdentifier: latest?.multica_issue_identifier || null,
            });
            const at = new Date(this.now()).toISOString();
            this.state.seen[comment.id] = { at, result: duplicate ? 'duplicate' : 'recorded', task_id: task.id };
            if (!duplicate) {
              (this.state.deliveries[chatId] ||= []).push(at);
              report.delivered.push({ comment: comment.id, task_id: task.id });
            }
          } catch (err) {
            // 不标记 seen、冻结游标：下一轮重试（比如附件下载临时失败）。
            frozen = true;
            if (ts(comment.created_at) <= ts(cursor)) cursor = since;
            report.errors.push({ comment: comment.id, code: err?.code || 'error', message: String(err?.message || '').slice(0, 200) });
          }
        }
        if (cursor) this.state.cursors[issueId] = cursor;
      }
      this._persist();
      return report;
    } finally {
      this.busy = false;
    }
  }
}
