/**
 * 可编辑日报 / 周报 / 月报卡片。
 *
 * 需求边界（用户 2026-12-04 明确）：
 *   - 不自动填写、不自动提交飞书原生「汇报」，不创建云文档审阅载体；
 *   - 只由正式机器人发一张卡片，用户在卡片里**原地多行修改**，点「确认定稿」；
 *   - 定稿后卡片保留一份便于复制的最终正文，由用户手动粘贴到「汇报」。
 *
 * 因此本模块只做三件事：发卡、收编辑、把定稿正文回写进同一张卡。
 * 它不读取任何飞书文档，不写「汇报」，也不调用模型。
 *
 * 回调复用审批通知那条唯一的 `card.action.trigger` 消费连接（同一 EventKey 只允许
 * 一个 consumer），由 ApprovalFeishuNotifier 把 `value.t === 'report'` 的事件转进来。
 */

import path from 'node:path';
import fs from 'node:fs';
import lockfile from 'proper-lockfile';
import { atomicWriteJson } from './util.mjs';
import {
  SELF_FEISHU_OPEN_ID,
  patchFeishuCardMessage,
  probeFeishuCardDelivery,
  readChatgptPushMessages,
  resolveFeishuChatId,
  sendFeishuSelfCard,
} from './feishu-send.mjs';

/**
 * 三个可编辑栏目。顺序即最终正文的顺序；name 是台账里的字段名，永远不变。
 *
 * 标签随报告类型变（用户 2026-12-04 要求）：日报说「今日/明日」，周报月报说
 * 「本周期/下周期」。台账只存 name 和正文，所以改标签不影响已存的数据。
 */
const SECTION_LABELS = Object.freeze({
  daily: { summary: '今日总结', plan: '明日计划', help: '需要协调与帮助' },
  period: { summary: '本周期工作', plan: '下周期计划', help: '需要协调' },
});

/** report_key 前缀决定它是哪一种报告。非日期型 key 按周期口径。 */
export function reportKindOf(reportKey) {
  if (typeof reportKey !== 'string') return null;
  const match = /^(daily|weekly|monthly)-/u.exec(reportKey);
  return match ? match[1] : null;
}

/** 该报告类型的三个栏目（含标签）。 */
export function reportSections(reportKey) {
  const labels = SECTION_LABELS[reportKindOf(reportKey) === 'daily' ? 'daily' : 'period'];
  return [
    { name: 'summary', label: labels.summary },
    { name: 'plan', label: labels.plan },
    { name: 'help', label: labels.help },
  ];
}

/** 栏目名与顺序（与类型无关）。校验、迁移、表单解析都用它。 */
export const REPORT_SECTIONS = Object.freeze(reportSections('daily'));

/**
 * 每栏字数上限。
 *
 * 实测依据（2026-12-04，lark-cli 1.0.98 内置的 Card 2.0 input 文档）：
 * `max_length` 的取值范围是 `[1,1000]`，1000 就是平台硬上限，没有更宽的值可设。
 * 因此月报也不能超过 1000——「放宽到卡片能容纳的最大值」的结果就是对齐这个上限，
 * 而不是无限放宽。定稿正文按纯文本存台账，不受卡片输入框限制。
 */
const MAX_FIELD_CHARS = 1000;
const MAX_TITLE_CHARS = 60;
const MAX_PERIOD_CHARS = 40;
const REPORT_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const EVENT_HISTORY = 200;
// 留出更新窗口余量：当前消息卡原位更新适配器按 14 天消息保留期工作。
const REPORT_CARD_TTL_MS = 13 * 24 * 60 * 60 * 1000;
// 「sending」超过这个时长就认为那次发送已经不在了（进程被杀、CLI 卡死），
// 允许重新核对并重发。比一次正常的发卡耗时（十几秒）宽一个量级，避免把
// 正在进行的发送误判成残留。发送本身仍由台账锁串行化，锁内就能看出发送中。
const SEND_IN_FLIGHT_MS = 5 * 60 * 1000;
const MAX_LEDGER_BYTES = 2_000_000;
const EVENT_ID = /^[A-Za-z0-9._:-]{1,256}$/u;
const MESSAGE_ID = /^om_[A-Za-z0-9_-]{1,200}$/u;

function clip(value, max) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? text.slice(0, max) : text;
}

function blankState() {
  return { version: 2, cards: {} };
}

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function recordClone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

/** Resolve a reporting period from an instant using the report timezone, not the host timezone. */
export function reportPeriodFor(kind, instant = new Date()) {
  const date = instant instanceof Date ? instant : new Date(instant);
  if (!Number.isFinite(date.getTime())) throw new TypeError('invalid_report_date');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date).map(({ type, value }) => [type, value]));
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const localDate = new Date(Date.UTC(year, month - 1, day));
  const shiftDate = (value, days) => new Date(value.getTime() + days * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  const current = localDate.toISOString().slice(0, 10);

  if (kind === 'daily') {
    return { report_key: `daily-${current}`, title: '日报', period: current,
      start_date: current, end_date: current, timezone: 'Asia/Shanghai' };
  }
  if (kind === 'weekly') {
    const mondayOffset = (localDate.getUTCDay() + 6) % 7;
    const start = shiftDate(localDate, -mondayOffset);
    const end = shiftDate(localDate, 6 - mondayOffset);
    return { report_key: `weekly-${start}`, title: '周报', period: `${start} 至 ${end}`,
      start_date: start, end_date: end, timezone: 'Asia/Shanghai' };
  }
  if (kind === 'monthly') {
    const start = `${parts.year}-${parts.month}-01`;
    const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    const period = `${parts.year}-${parts.month}`;
    return { report_key: `monthly-${period}`, title: '月报', period,
      start_date: start, end_date: end, timezone: 'Asia/Shanghai' };
  }
  throw new TypeError('invalid_report_kind');
}

function periodForKey(reportKey) {
  const match = /^(daily|weekly)-(\d{4}-\d{2}-\d{2})$|^(monthly)-(\d{4}-\d{2})$/u.exec(reportKey);
  if (!match) return null;
  const kind = match[1] || match[3];
  const label = match[2] || match[4];
  const date = kind === 'monthly' ? `${label}-01` : label;
  const instant = new Date(`${date}T12:00:00+08:00`);
  try {
    const period = reportPeriodFor(kind, instant);
    return period.report_key === reportKey ? period : { invalid: true };
  } catch {
    return { invalid: true };
  }
}

function isoWeekMonday(year, week) {
  if (!Number.isInteger(year) || !Number.isInteger(week) || week < 1 || week > 53) return null;
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const monday = new Date(jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * 86_400_000
    + (week - 1) * 7 * 86_400_000);
  const day = monday.toISOString().slice(0, 10);
  const back = new Date(Date.parse(`${day}T00:00:00.000Z`));
  back.setUTCDate(back.getUTCDate() + 3);
  if (back.getUTCFullYear() !== year) return null;
  return day;
}

/**
 * Stable report-cycle identity across caller-chosen keys. Legacy acceptance and trial keys
 * often carry the same Shanghai period as the canonical scheduled key; they still occupy
 * that report cycle.
 */
function reportCycleKey(record) {
  const key = typeof record?.report_key === 'string' ? record.report_key : '';
  const title = typeof record?.title === 'string' ? record.title : '';
  let kind = null;
  if (/^weekly-haw-/u.test(key) || /HAW/iu.test(title)) kind = 'haw_weekly';
  else if (/^(daily|weekly|monthly)-/u.test(key)) kind = /^(daily|weekly|monthly)-/u.exec(key)[1];
  else if (/日报/u.test(title)) kind = 'daily';
  else if (/周报/u.test(title)) kind = 'weekly';
  else if (/月报/u.test(title)) kind = 'monthly';
  if (!kind) return null;

  const period = typeof record?.period === 'string' ? record.period : '';
  const dateInPeriod = /^(\d{4}-\d{2}-\d{2})/u.exec(period)?.[1] || null;
  const monthInPeriod = /^(\d{4}-\d{2})(?:$|\s)/u.exec(period)?.[1] || null;
  const dateInKey = /(?:^|-)(\d{4}-\d{2}-\d{2})(?:-|$)/u.exec(key)?.[1]
    || /(?:^|-)(\d{4})(\d{2})(\d{2})(?:-|$)/u.exec(key)?.slice(1).join('-')
    || null;

  if (kind === 'daily') {
    const day = dateInPeriod || dateInKey;
    return day ? `daily:${day}` : null;
  }
  if (kind === 'weekly' || kind === 'haw_weekly') {
    let start = dateInPeriod || dateInKey;
    if (!start) {
      const iso = /^weekly-(\d{4})-w(\d{2})$/iu.exec(key);
      if (iso) start = isoWeekMonday(Number(iso[1]), Number(iso[2]));
    }
    return start ? `${kind}:${start}` : null;
  }
  const month = monthInPeriod || /^(?:monthly-)?(\d{4}-\d{2})(?:$|-)/u.exec(key)?.[1] || null;
  return month ? `monthly:${month}` : null;
}

function publicCardRecord(record, now) {
  return {
    ok: true,
    report_key: record.report_key,
    generation: record.generation,
    revision: record.revision,
    card_id: record.card_id,
    delivery_state: record.delivery_state,
    state: record.state,
    title: record.title,
    period: record.period,
    fields: { ...record.fields },
    final_text: record.state === 'finalized'
      ? composeFinalText({
        title: record.title, period: record.period,
        fields: record.fields, report_key: record.report_key,
      })
      : null,
    message_id: record.message_id,
    message_app_link: record.message_app_link || null,
    expires_at: record.expires_at,
    expired: Date.parse(record.expires_at) <= now,
    last_operator_id: record.last_operator_id || null,
    last_event_id: record.last_event_id || null,
    card_update: record.card_update || null,
    finalized_at: record.finalized_at || null,
    finalized_by: record.finalized_by || null,
  };
}

/** 校验一个 YYYY-MM-DD；空串/未定义返回 undefined（表示不限）。 */
function normalizeDay(raw, field) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(raw)) {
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

/**
 * 这张报告属于哪一天（Asia/Shanghai）。
 *
 * 日期型 report_key 直接给出这一天；非日期型（例如 HAW 专项 weekly-haw-…）退回
 * 卡片创建时刻的上海日期。取值只用于筛选和排序，不影响报告内容。
 */
function reportDayOf(record) {
  const period = record?.period;
  const hawWeekly = /^weekly-haw-(\d{4}-\d{2}-\d{2})$/u.exec(record?.report_key || '');
  if (hawWeekly) return hawWeekly[1];
  if (typeof period === 'string') {
    const start = /^(\d{4}-\d{2}-\d{2})/u.exec(period);
    if (start && record.report_key?.startsWith('daily-')) return start[1];
  }
  const keyed = /^(?:daily|weekly)-(\d{4}-\d{2}-\d{2})$/u.exec(record?.report_key || '');
  if (keyed) return keyed[1];
  const monthly = /^monthly-(\d{4})-(\d{2})$/u.exec(record?.report_key || '');
  if (monthly) return `${monthly[1]}-${monthly[2]}-01`;
  const created = Date.parse(record?.created_at || '');
  if (!Number.isFinite(created)) return null;
  try { return reportPeriodFor('daily', new Date(created)).period; } catch { return null; }
}

/**
 * 汇总去重用的稳定标识。
 *
 * 周报/月报要「同一份东西只出现一次」。卡片本身是一条飞书消息，所以用消息 ID
 * 作身份；还没送达的卡片退回 card_id。两项都没有时返回 null，调用方不得据此去重。
 */
function cardUrlIdentity(record) {
  if (typeof record?.message_id === 'string' && record.message_id) {
    return `feishu-message:${record.message_id}`;
  }
  if (typeof record?.card_id === 'string' && record.card_id) return `report-card:${record.card_id}`;
  return null;
}

/** Accept the official event envelope and the normalized flat shape emitted by older CLI builds. */
export function normalizeReportCardActionEvent(raw = {}) {
  const body = isRecord(raw?.event) ? raw.event : raw;
  const action = isRecord(body?.action) ? body.action : (isRecord(raw?.action) ? raw.action : {});
  const context = isRecord(body?.context) ? body.context : (isRecord(raw?.context) ? raw.context : {});
  const operator = isRecord(body?.operator) ? body.operator : (isRecord(raw?.operator) ? raw.operator : {});
  const header = isRecord(raw?.header) ? raw.header : (isRecord(body?.header) ? body.header : {});
  return {
    ...(isRecord(raw) ? raw : {}),
    event_id: raw?.event_id || raw?.approval_event_id || header.event_id || body?.event_id || null,
    operator_id: raw?.operator_id || body?.operator_id || operator.open_id || null,
    action_tag: raw?.action_tag || body?.action_tag || action.tag || null,
    action_value: raw?.action_value ?? body?.action_value ?? action.value ?? null,
    action_name: raw?.action_name || body?.action_name || action.name || null,
    form_value: raw?.form_value ?? body?.form_value ?? action.form_value ?? null,
    message_id: raw?.message_id || body?.message_id || context.open_message_id || null,
    token: raw?.token || body?.token || null,
  };
}

/**
 * 这次回调请求的是哪个动作，只用于审计日志。
 *
 * 分三步找：显式 value 里的 `a`；form 提交时提交按钮的 `action.name`
 * （形如 `finalize_r3`，官方回调里没有 action_value）；再退回 `action_tag`。
 * 全程只读，不参与任何校验——校验仍在 `_parseActionValue` 里做。
 */
export function reportActionName(event, suppliedValue = null) {
  let value = suppliedValue ?? event?.action_value;
  if (typeof value === 'string' && value.trim()) {
    try { value = JSON.parse(value); } catch { value = null; }
  }
  if (isRecord(value) && typeof value.a === 'string' && value.a) return value.a;
  const name = typeof event?.action_name === 'string' ? event.action_name : '';
  if (/^finalize_r/u.test(name)) return 'finalize';
  if (name === 'reopen_edit') return 'edit';
  if (/^edit_r/u.test(name)) return 'edit';
  return event?.action_tag || null;
}

/**
 * 最终正文。
 *
 * 用「栏目名 + 正文」的纯文本排列，不带任何 Markdown 装饰，用户复制后直接粘贴
 * 到「汇报」的输入框即可。卡片里也按原样逐行渲染，不套代码块（见 markdownBlock）。
 * 栏目名按报告类型取：日报「今日总结 / 明日计划」、周报月报「本周期工作 / 下周期计划」。
 */
export function composeFinalText({ title, period, fields, report_key: reportKey }) {
  const head = title && period ? `${title}（${period}）` : (title || period || '');
  const lines = [];
  if (head) lines.push(head, '');
  for (const section of reportSections(reportKey)) {
    const body = String(fields?.[section.name] || '').trim();
    if (!body && section.name === 'help') continue;
    lines.push(`${section.label}`, body || '（无）', '');
  }
  return lines.join('\n').trim();
}

function markdownBlock(text) {
  // 不能用 ``` 围栏包正文：实测（2026-12-04，lark-cli 1.0.98）飞书把围栏内的
  // 多行正文压成一行再放进 plain_text 块，用户复制出来就没有换行了。裸 markdown
  // 保留换行，复制出来的就是逐行文本。
  return String(text || '');
}

/**
 * 三栏的初始行数（用户 2026-12-04 要求）：总览栏最长，计划次之，协调栏通常为空。
 *
 * Card 2.0 的 `input` 支持 `width: fill`、`rows`、`auto_resize`、`max_rows`；
 * `config.width_mode: fill` 让整张卡铺满会话宽度。两者一起用，桌面端输入框才会
 * 和卡片同宽，而不是缩在半个卡片里。`auto_resize` 只在 PC 生效，超过 `max_rows`
 * 才出滚动条，所以 20 行足够容纳目前 1000 字的正文。
 */
const SECTION_ROWS = Object.freeze({ summary: 8, plan: 5, help: 3 });
const INPUT_MAX_ROWS = 20;

function inputElement(section, value) {
  return {
    tag: 'input',
    name: section.name,
    required: section.name !== 'help',
    input_type: 'multiline_text',
    width: 'fill',
    rows: SECTION_ROWS[section.name] || 4,
    auto_resize: true,
    max_rows: INPUT_MAX_ROWS,
    max_length: MAX_FIELD_CHARS,
    label: { tag: 'plain_text', content: section.label },
    label_position: 'top',
    placeholder: {
      tag: 'plain_text',
      content: section.name === 'help' ? '没有就留空' : `填写${section.label}`,
    },
    default_value: clip(value, MAX_FIELD_CHARS),
  };
}

/**
 * 构造卡片。
 *
 * state:
 *   editing   —— 三个输入框 + 「确认定稿」
 *   finalized —— 定稿正文（可整段复制）+「继续修改」
 */
export function buildReportCard({ record, state = 'editing', chatgptPush = null }) {
  const title = clip(record?.title, MAX_TITLE_CHARS) || '工作汇报';
  const period = clip(record?.period, MAX_PERIOD_CHARS);
  const fields = record?.fields || {};
  const finalized = state === 'finalized';
  const sections = reportSections(record?.report_key);

  const elements = [];
  if (finalized) {
    elements.push({
      tag: 'markdown',
      content: '**已定稿。** 下面是最终正文，复制后粘贴到飞书「汇报」即可。',
    });
    elements.push({
      tag: 'markdown',
      content: markdownBlock(composeFinalText({
        title, period, fields, report_key: record?.report_key,
      })),
      margin: '8px 0 0 0',
    });
    elements.push({
      tag: 'column_set',
      flex_mode: 'stretch',
      margin: '12px 0 0 0',
      columns: [{
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [{
          tag: 'button',
          element_id: 'reopen_edit',
          text: { tag: 'plain_text', content: '继续修改' },
          type: 'default',
          width: 'fill',
          behaviors: [{
            type: 'callback',
            value: {
              t: 'report', k: record?.report_key, g: record?.generation,
              r: record?.revision, a: 'edit',
            },
          }],
        }],
      }],
    });
    elements.push({
      tag: 'markdown',
      content: '定稿时间与操作人已记录；「继续修改」不会清空已填内容。',
      text_size: 'notation',
      margin: '8px 0 0 0',
    });
  } else {
    elements.push({
      tag: 'markdown',
      content: '直接在下面各栏里改，改完点「确认定稿」。定稿后正文会留在卡片里，复制粘贴到飞书「汇报」即可。不会自动提交。',
    });
    // ChatGPT 每天定时推一次工作记录。没收到推送时明确写出来，用户才知道
    // 「今天只有本地台账的内容」不是漏掉了什么，而是上游没推。
    if (chatgptPush && chatgptPush.pushed === false) {
      elements.push({
        tag: 'markdown',
        content: '**今天未收到 ChatGPT 推送**：本卡内容只来自本地台账（交付物、任务记录）。ChatGPT 那边只做了调研、没落成文档的工作不在其中。',
        text_size: 'notation',
        margin: '8px 0 0 0',
      });
    } else if (chatgptPush && chatgptPush.pushed === true) {
      elements.push({
        tag: 'markdown',
        content: `已收到 ChatGPT 推送（${chatgptPush.count} 条），相关条目已并入正文。`,
        text_size: 'notation',
        margin: '8px 0 0 0',
      });
    }
    elements.push({
      tag: 'form',
      name: 'report_form',
      vertical_spacing: '8px',
      margin: '8px 0 0 0',
      elements: [
        ...sections.map((section) => inputElement(section, fields[section.name])),
        {
          tag: 'button',
          // Card.action.trigger also returns action.name. Encoding revision here provides
          // a version anchor without depending on custom action payload support in a form.
          name: `finalize_r${record?.revision}`,
          text: { tag: 'plain_text', content: '确认定稿' },
          type: 'primary_filled',
          width: 'fill',
          form_action_type: 'submit',
          margin: '8px 0 0 0',
        },
      ],
    });
    elements.push({
      tag: 'markdown',
      content: `每栏最多 ${MAX_FIELD_CHARS} 字；点确认后内容保存在本机台账，卡片改版为可复制的定稿正文。`,
      text_size: 'notation',
      margin: '8px 0 0 0',
    });
  }

  // width_mode: 'fill' 让卡片铺满会话宽度（Card 2.0 支持 default/compact/fill）。
  // 之前是 default（≤600px），三栏输入框在桌面端只占卡片一半，正文要滚动才能看完。
  return {
    schema: '2.0',
    config: { width_mode: 'fill', update_multi: true },
    header: {
      title: {
        tag: 'plain_text',
        content: finalized ? `${title} · 已定稿` : `${title} · 可编辑`,
      },
      subtitle: {
        tag: 'plain_text',
        content: [period, finalized ? '复制正文后手动粘贴「汇报」' : '改完点确认定稿']
          .filter(Boolean).join(' · '),
      },
      template: finalized ? 'green' : 'blue',
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
      vertical_spacing: '8px',
      elements,
    },
  };
}

/**
 * 卡片台账 + 回调处理。
 *
 * 台账只存卡片状态与用户填的正文，不存任何凭据；文件权限 0600。
 */
export class ReportCardService {
  constructor({
    cfg,
    sendCard = sendFeishuSelfCard,
    patchCard = patchFeishuCardMessage,
    probeCard = probeFeishuCardDelivery,
    // 只读扫 ChatGPT 私聊素材。默认不扫（null）：单测不碰网络，生产由 bridge.mjs
    // 显式注入；没注入时卡片就不显示推送提示，也不会误报「未收到」。
    scanPushes = null,
    resolveChatId = null,
    selfChatId = null,
    workLog = null,
    now = () => Date.now(),
    ledgerPath = null,
    runCli,
    cliPath,
    writeLedger = atomicWriteJson,
  } = {}) {
    if (!cfg?.dataDir && !ledgerPath) throw new TypeError('cfg.dataDir or ledgerPath is required');
    this.file = ledgerPath || path.join(cfg.dataDir, 'report-cards.json');
    this.sendCard = sendCard;
    this.patchCard = patchCard;
    this.probeCard = probeCard;
    this.scanPushes = typeof scanPushes === 'function' ? scanPushes : null;
    this.resolveChatId = typeof resolveChatId === 'function' ? resolveChatId : null;
    // 与机器人的 p2p 会话 id。发卡接口只给 message_id、不给 chat_id，所以这个值
    // 来自配置（核实一次即可长期复用）；没有它就只能按 message_id 核对。
    this.selfChatId = typeof selfChatId === 'string' && /^oc_[A-Za-z0-9_-]{1,200}$/u.test(selfChatId)
      ? selfChatId : null;
    this.workLog = workLog;
    this.now = now;
    this.runCli = runCli;
    this.cliPath = cliPath;
    this.writeLedger = writeLedger;
    this.state = blankState();
    this.ledgerHealthy = true;
    this.actionLocks = new Set();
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
      if (!isRecord(raw) || ![1, 2].includes(raw.version)
        || !isRecord(raw.cards)) throw new Error('invalid_ledger_schema');

      const migrated = { version: 2, cards: {} };
      for (const [key, oldRecord] of Object.entries(raw.cards)) {
        if (!REPORT_KEY.test(key) || !isRecord(oldRecord)
          || oldRecord.report_key !== key
          || !Number.isSafeInteger(oldRecord.generation) || oldRecord.generation < 1
          || !['editing', 'finalized'].includes(oldRecord.state)
          || typeof oldRecord.title !== 'string' || oldRecord.title.length > MAX_TITLE_CHARS
          || typeof oldRecord.period !== 'string' || oldRecord.period.length > MAX_PERIOD_CHARS
          || !isRecord(oldRecord.fields)
          || REPORT_SECTIONS.some((section) => typeof oldRecord.fields[section.name] !== 'string'
            || oldRecord.fields[section.name].length > MAX_FIELD_CHARS)
          || (oldRecord.message_id != null && !MESSAGE_ID.test(oldRecord.message_id))) {
          throw new Error('invalid_ledger_record');
        }
        const createdAt = Number.isFinite(Date.parse(oldRecord.created_at || ''))
          ? oldRecord.created_at : new Date(this.now()).toISOString();
        const expiresAt = Number.isFinite(Date.parse(oldRecord.expires_at || ''))
          ? oldRecord.expires_at
          : new Date(Date.parse(createdAt) + REPORT_CARD_TTL_MS).toISOString();
        const updatedAt = Number.isFinite(Date.parse(oldRecord.updated_at || ''))
          ? oldRecord.updated_at : createdAt;
        const eventHistory = Array.isArray(oldRecord.event_history)
          ? oldRecord.event_history.slice(-EVENT_HISTORY)
          : (Array.isArray(oldRecord.handled_events)
            ? oldRecord.handled_events.slice(-EVENT_HISTORY).map((eventId) => ({
              event_id: eventId, outcome: 'legacy_handled', at: updatedAt,
            })) : []);
        const fields = Object.fromEntries(REPORT_SECTIONS.map(({ name }) => [name, oldRecord.fields[name]]));
        migrated.cards[key] = {
          report_key: key,
          card_id: typeof oldRecord.card_id === 'string'
            ? oldRecord.card_id : 'report:' + key + ':g' + oldRecord.generation,
          generation: oldRecord.generation,
          revision: Number.isSafeInteger(oldRecord.revision) && oldRecord.revision > 0
            ? oldRecord.revision : 1,
          title: oldRecord.title,
          period: oldRecord.period,
          fields,
          state: oldRecord.state,
          // `sending` 必须原样保留：另一个进程正在发这张卡时，这里读出 `sending`
          // 才能挡住重复发送。遗留的 `sending`（进程被杀）由 SEND_IN_FLIGHT_MS
          // 在发送阶段判成过期，退回「核对后再发」。
          delivery_state: oldRecord.delivery_state === 'sent' && oldRecord.message_id
            ? 'sent'
            : (oldRecord.delivery_state === 'sending' ? 'sending' : 'uncertain'),
          message_id: oldRecord.message_id || null,
          message_app_link: typeof oldRecord.message_app_link === 'string'
            ? clip(oldRecord.message_app_link, 2048) : null,
          expires_at: expiresAt,
          created_at: createdAt,
          updated_at: updatedAt,
          last_event_id: typeof oldRecord.last_event_id === 'string' ? oldRecord.last_event_id : null,
          last_operator_id: typeof oldRecord.last_operator_id === 'string'
            ? oldRecord.last_operator_id
            : (typeof oldRecord.finalized_by === 'string' ? oldRecord.finalized_by : null),
          finalized_at: typeof oldRecord.finalized_at === 'string' ? oldRecord.finalized_at : null,
          finalized_by: typeof oldRecord.finalized_by === 'string' ? oldRecord.finalized_by : null,
          card_update: typeof oldRecord.card_update === 'string' ? oldRecord.card_update : null,
          // 重发与核对留痕：事后核对「同一份报告为什么发了两张卡」只能靠这几项。
          ...(typeof oldRecord.resend_reason === 'string'
            ? { resend_reason: clip(oldRecord.resend_reason, 64) } : {}),
          ...(Number.isSafeInteger(oldRecord.previous_generation)
            ? { previous_generation: oldRecord.previous_generation } : {}),
          ...(typeof oldRecord.previous_message_id === 'string'
            && MESSAGE_ID.test(oldRecord.previous_message_id)
            ? { previous_message_id: oldRecord.previous_message_id } : {}),
          ...(typeof oldRecord.previous_delivery_state === 'string'
            ? { previous_delivery_state: clip(oldRecord.previous_delivery_state, 32) } : {}),
          ...(isRecord(oldRecord.previous_delivery_probe)
            ? {
              previous_delivery_probe: {
                at: typeof oldRecord.previous_delivery_probe.at === 'string'
                  ? oldRecord.previous_delivery_probe.at : null,
                delivered: oldRecord.previous_delivery_probe.delivered === true,
                method: typeof oldRecord.previous_delivery_probe.method === 'string'
                  ? clip(oldRecord.previous_delivery_probe.method, 32) : null,
                reason: typeof oldRecord.previous_delivery_probe.reason === 'string'
                  ? clip(oldRecord.previous_delivery_probe.reason, 128) : null,
              },
            }
            : {}),
          ...(isRecord(oldRecord.delivery_probe)
            ? {
              delivery_probe: {
                at: typeof oldRecord.delivery_probe.at === 'string' ? oldRecord.delivery_probe.at : null,
                delivered: oldRecord.delivery_probe.delivered === true,
                method: typeof oldRecord.delivery_probe.method === 'string'
                  ? clip(oldRecord.delivery_probe.method, 32) : null,
                reason: typeof oldRecord.delivery_probe.reason === 'string'
                  ? clip(oldRecord.delivery_probe.reason, 128) : null,
              },
            }
            : {}),
          ...(isRecord(oldRecord.delivery_reconciled)
            ? {
              delivery_reconciled: {
                at: typeof oldRecord.delivery_reconciled.at === 'string'
                  ? oldRecord.delivery_reconciled.at : null,
                method: typeof oldRecord.delivery_reconciled.method === 'string'
                  ? clip(oldRecord.delivery_reconciled.method, 32) : null,
              },
            }
            : {}),
          event_history: eventHistory.filter((item) => isRecord(item)
            && typeof item.event_id === 'string' && EVENT_ID.test(item.event_id))
            .map((item) => ({
              event_id: item.event_id,
              ...(typeof item.operator_id === 'string' ? { operator_id: item.operator_id } : {}),
              ...(typeof item.message_id === 'string' && MESSAGE_ID.test(item.message_id)
                ? { message_id: item.message_id } : {}),
              ...(typeof item.action === 'string' ? { action: item.action } : {}),
              ...(Number.isSafeInteger(item.source_revision)
                ? { source_revision: item.source_revision } : {}),
              ...(Number.isSafeInteger(item.revision) ? { revision: item.revision } : {}),
              outcome: item.outcome === 'rejected' ? 'rejected' : 'accepted',
              ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
              at: Number.isFinite(Date.parse(item.at || '')) ? item.at : updatedAt,
            })),
        };
      }
      this.state = migrated;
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

  /** Acquire an inter-process lock, reload the latest disk snapshot, then mutate and save it. */
  async _withLedgerLock(operation) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const release = await lockfile.lock(this.file, {
      realpath: false,
      stale: 60_000,
      update: 20_000,
      retries: { retries: 300, factor: 1.15, minTimeout: 10, maxTimeout: 100, randomize: true },
      onCompromised: () => { this.ledgerHealthy = false; },
    });
    try {
      this._load();
      if (!this.ledgerHealthy) return { ok: false, error: 'report_card_ledger_unavailable' };
      return await operation();
    } finally {
      try { await release(); } catch { this.ledgerHealthy = false; }
    }
  }

  _cliOptions() {
    return {
      ...(this.runCli ? { runCli: this.runCli } : {}),
      ...(this.cliPath ? { cliPath: this.cliPath } : {}),
    };
  }

  /**
   * 只读核对上一张「结果不明」的卡片是否其实已经送达。
   *
   * 核对手段失效（CLI 报错、没配会话 id）一律返回 delivered:false —— 允许重发是
   * 有意为之：宁可多一张卡，也不能让一个 report_key 因为一次超时永远发不出去。
   * 每次核对结论都落进台账（`delivery_probe`），事后能查是谁判的、凭什么判的。
   */
  async _probeDelivered(previous) {
    const timestamp = new Date(this.now()).toISOString();
    const record = (probe) => {
      previous.delivery_probe = {
        at: timestamp,
        delivered: probe?.delivered === true,
        method: probe?.method || null,
        reason: probe?.reason || probe?.error || null,
      };
    };
    let probe;
    try {
      probe = await this.probeCard({
        ...(previous.message_id ? { message_id: previous.message_id } : {}),
        title: previous.title,
        period: previous.period,
        ...(this.selfChatId ? { chat_id: this.selfChatId } : {}),
        sent_after: previous.updated_at || previous.created_at,
      }, this._cliOptions());
    } catch {
      probe = { ok: false, delivered: false, error: 'probe_exception' };
    }
    record(probe);
    if (!probe?.delivered) return {
      delivered: false,
      verified: probe?.ok === true,
      method: probe?.method || null,
      reason: probe?.reason || probe?.error || null,
    };
    return {
      delivered: true,
      method: probe.method || 'unknown',
      message_id: probe.message_id || null,
      message_app_link: probe.message_app_link || null,
    };
  }

  /**
   * Read-only recovery probe for a send whose response was lost. It never sends again.
   * A negative or unavailable probe leaves the delivery uncertain for an operator to
   * resolve; that rule prevents restart recovery from producing duplicate cards.
   */
  async reconcileDelivery(reportKey) {
    if (!this.ledgerHealthy) return { ok: false, error: 'report_card_ledger_unavailable' };
    let record;
    try {
      record = await this._withLedgerLock(async () => {
        const current = this.state.cards[reportKey];
        if (!current) return { ok: false, error: 'report_card_not_found' };
        if (current.delivery_state === 'sent' && current.message_id) {
          return {
            ok: true, delivered: true, generation: current.generation,
            message_id: current.message_id, message_app_link: current.message_app_link || null,
            reconciled: true,
          };
        }
        if (!['sending', 'uncertain'].includes(current.delivery_state)) {
          return { ok: false, error: 'report_card_not_uncertain' };
        }
        const reservedAt = Date.parse(current.updated_at || current.created_at || '');
        if (current.delivery_state === 'sending' && Number.isFinite(reservedAt)
          && this.now() - reservedAt < SEND_IN_FLIGHT_MS) {
          return { ok: false, error: 'report_card_send_in_flight' };
        }
        return { ok: true, record: recordClone(current) };
      });
    } catch {
      return { ok: false, error: 'report_card_ledger_unavailable' };
    }
    if (!record?.ok || !record.record) return record;

    const probe = await this._probeDelivered(record.record);
    try {
      return await this._withLedgerLock(async () => {
        const current = this.state.cards[reportKey];
        if (!current || current.generation !== record.record.generation) {
          return { ok: false, error: 'report_card_generation_changed' };
        }
        const at = new Date(this.now()).toISOString();
        current.delivery_probe = {
          at,
          delivered: probe.delivered === true,
          method: probe.method || null,
          reason: probe.reason || null,
        };
        if (probe.delivered) {
          if (probe.message_id) current.message_id = probe.message_id;
          if (probe.message_app_link) current.message_app_link = probe.message_app_link;
          current.delivery_state = 'sent';
          current.delivery_reconciled = { at, method: probe.method || 'unknown', previous_state: 'uncertain' };
          current.updated_at = at;
          if (!this._save()) return { ok: false, error: 'report_card_ledger_unavailable' };
          return {
            ok: true, delivered: true, generation: current.generation,
            message_id: current.message_id, message_app_link: current.message_app_link || null,
            method: probe.method || 'unknown',
          };
        }
        if (current.delivery_state === 'sending') current.delivery_state = 'uncertain';
        current.updated_at = at;
        if (!this._save()) return { ok: false, error: 'report_card_ledger_unavailable' };
        return {
          ok: probe.verified === true,
          delivered: false,
          confirmed_absent: probe.verified === true && probe.method === 'chat_scan',
          generation: current.generation,
          method: probe.method || null,
          reason: probe.reason || 'probe_unavailable',
        };
      });
    } catch {
      this.ledgerHealthy = false;
      return { ok: false, error: 'report_card_ledger_unavailable' };
    }
  }

  /** 按卡片消息 ID 找记录：form 提交按钮不带 behaviors，回调里没有 value.k。 */
  findByMessageId(messageId) {
    if (typeof messageId !== 'string' || !MESSAGE_ID.test(messageId)) return null;
    for (const record of Object.values(this.state.cards)) {
      if (record?.message_id && record.message_id === messageId) return record;
    }
    return null;
  }

  get(reportKey) {
    if (!this.ledgerHealthy) return { ok: false, error: 'report_card_ledger_unavailable' };
    this._load();
    if (!this.ledgerHealthy) return { ok: false, error: 'report_card_ledger_unavailable' };
    const record = this.state.cards[reportKey];
    if (!record) return { ok: false, error: 'report_card_not_found' };
    return {
      ok: true,
      report_key: record.report_key,
      generation: record.generation,
      revision: record.revision,
      card_id: record.card_id,
      delivery_state: record.delivery_state,
      state: record.state,
      title: record.title,
      period: record.period,
      fields: { ...record.fields },
      final_text: record.state === 'finalized'
        ? composeFinalText({
        title: record.title, period: record.period, fields: record.fields,
        report_key: record.report_key,
      })
        : null,
      message_id: record.message_id,
      expires_at: record.expires_at,
      expired: Date.parse(record.expires_at) <= this.now(),
      last_operator_id: record.last_operator_id || null,
      last_event_id: record.last_event_id || null,
      card_update: record.card_update || null,
      finalized_at: record.finalized_at || null,
      finalized_by: record.finalized_by || null,
    };
  }

  list({ date_from, date_to, state, report_key: reportKeyFilter, limit = 200 } = {}) {
    if (!this.ledgerHealthy) return { ok: false, error: 'report_card_ledger_unavailable' };
    this._load();
    if (!this.ledgerHealthy) return { ok: false, error: 'report_card_ledger_unavailable' };
    let from;
    let to;
    try {
      from = normalizeDay(date_from, 'date_from');
      to = normalizeDay(date_to, 'date_to');
    } catch (error) {
      return { ok: false, error: error.code || 'invalid_date', message: error.message };
    }
    if (from && to && from > to) {
      return { ok: false, error: 'invalid_date_range', message: 'date_from 不能晚于 date_to' };
    }
    const stateFilter = state === undefined || state === null || state === ''
      ? null : String(state);
    if (stateFilter && !['editing', 'finalized'].includes(stateFilter)) {
      return { ok: false, error: 'invalid_state', message: 'state 只能是 editing 或 finalized。' };
    }
    const count = Number(limit);
    if (!Number.isSafeInteger(count) || count < 1 || count > 1000) {
      return { ok: false, error: 'invalid_limit', message: 'limit 必须是 1 到 1000 的整数' };
    }
    const rows = Object.values(this.state.cards)
      .filter((record) => !stateFilter || record.state === stateFilter)
      .filter((record) => {
        if (!from && !to) return true;
        const day = reportDayOf(record);
        if (!day) return false;
        return (!from || day >= from) && (!to || day <= to);
      })
      .filter((record) => !reportKeyFilter || record.report_key === reportKeyFilter)
      .sort((a, b) => {
        const dayA = reportDayOf(a) || '';
        const dayB = reportDayOf(b) || '';
        return dayA === dayB
          ? String(a.report_key).localeCompare(String(b.report_key))
          : dayA.localeCompare(dayB);
      })
      .slice(-count)
      .map((record) => ({
        report_key: record.report_key,
        card_id: record.card_id,
        generation: record.generation,
        revision: record.revision,
        delivery_state: record.delivery_state,
        state: record.state,
        title: record.title,
        period: record.period,
        // 周报/月报汇总要读正文：定稿的返回全文，未定稿的返回 null，
        // 让汇总方不会把还在编辑的草稿当成既成事实。
        final_text: record.state === 'finalized'
          ? composeFinalText({
            title: record.title, period: record.period,
            fields: record.fields, report_key: record.report_key,
          })
          : null,
        // 汇总去重用的稳定标识：同一张卡无论重发几代，只要落在同一条消息上就是同一个。
        url_identity: cardUrlIdentity(record),
        message_id: record.message_id,
        message_app_link: record.message_app_link || null,
        report_day: reportDayOf(record),
        expires_at: record.expires_at,
        last_operator_id: record.last_operator_id || null,
        finalized_at: record.finalized_at || null,
        updated_at: record.updated_at,
      }));
    return { ok: true, cards: rows, count: rows.length };
  }

  /**
   * 发一张新卡；同一 report_key 再次发送时递增 generation，旧卡的点击一律作废。
   */
  async send(input = {}) {
    if (!this.ledgerHealthy) return { ok: false, error: 'report_card_ledger_unavailable' };
    const allowed = new Set(['report_key', 'title', 'period', 'summary', 'plan', 'help']);
    if (!isRecord(input) || Object.keys(input).some((key) => !allowed.has(key))) {
      return { ok: false, error: 'invalid_input', message: '日报卡片只接受标题、周期和三个栏目。' };
    }
    const reportKey = typeof input.report_key === 'string' ? input.report_key : '';
    if (!REPORT_KEY.test(reportKey)) {
      return { ok: false, error: 'invalid_report_key', message: 'report_key 只允许小写字母、数字和连字符，最长 64 位。' };
    }
    if (input.period !== undefined && typeof input.period !== 'string') {
      return { ok: false, error: 'invalid_period', message: 'period 必须是字符串。' };
    }
    const title = clip(input.title, MAX_TITLE_CHARS);
    let period = clip(input.period, MAX_PERIOD_CHARS);
    if (!title) return { ok: false, error: 'invalid_title', message: 'title 不能为空。' };
    const keyedPeriod = periodForKey(reportKey);
    if (keyedPeriod?.invalid || (keyedPeriod && period && period !== keyedPeriod.period)) {
      return {
        ok: false,
        error: 'invalid_report_period',
        message: '日期型 report_key 与 period 不匹配；日报、周报、月报日期按 Asia/Shanghai 计算。',
      };
    }
    if (keyedPeriod) period = keyedPeriod.period;
    const fields = {};
    // 调用方到底传了哪几栏。重发时按栏决定「用新的还是沿用旧的」，所以必须分清
    // 「传了空串」和「根本没传」——两者在合并时的含义完全不同。
    const suppliedFields = new Set();
    for (const section of REPORT_SECTIONS) {
      const value = input[section.name];
      if (value !== undefined && typeof value !== 'string') {
        return { ok: false, error: 'invalid_field', message: `${section.name} 必须是字符串。` };
      }
      if (typeof value === 'string' && value.length > MAX_FIELD_CHARS) {
        // 预填正文超长时明确拒绝，而不是悄悄截断——截断会把用户没看到的内容丢掉，
        // 而定稿正文是用户要拿去粘贴的原文。
        return {
          ok: false,
          error: 'field_too_long',
          message: `${section.name} 超过 ${MAX_FIELD_CHARS} 字；卡片输入框上限也是 ${MAX_FIELD_CHARS}，请先精简。`,
        };
      }
      if (value !== undefined) suppliedFields.add(section.name);
      fields[section.name] = typeof value === 'string' ? value : '';
    }

    let reservation;
    try {
      reservation = await this._withLedgerLock(async () => {
        const previous = this.state.cards[reportKey];
        // 已定稿的卡片不再重发：定稿正文是用户亲手改过、要粘去「汇报」的原文，
        // 换一张新卡会让那张卡消失。直接把正文交回调用方。
        if (previous && previous.state === 'finalized') {
          return {
            ok: false,
            error: 'report_card_finalized',
            message: '该报告已定稿，不再重发；下面是已定稿正文。',
            state: 'finalized',
            revision: previous.revision,
            generation: previous.generation,
            message_id: previous.message_id,
            finalized_at: previous.finalized_at || null,
            final_text: composeFinalText({
              title: previous.title, period: previous.period,
              fields: previous.fields, report_key: previous.report_key,
            }),
          };
        }

        // 送达结果未核实的旧卡：先核对它是不是其实已经发出去了。
        // 核对不到就允许重发——旧行为是「到期前一律锁死」，一旦某次 CLI 超时
        // 而实际已送达，这个 report_key 就再也发不出卡片。
        //
        // 唯一例外是「刚刚还在发」：另一个进程/另一次调用正在发这张卡，此时重发
        // 会真的发出两张。这一步必须挡住，否则跨进程互斥就失效了。
        if (previous && previous.delivery_state !== 'sent') {
          const reservedAt = Date.parse(previous.updated_at || previous.created_at || '');
          const inFlight = previous.delivery_state === 'sending'
            && Number.isFinite(reservedAt)
            && this.now() - reservedAt < SEND_IN_FLIGHT_MS;
          if (inFlight) {
            return {
              ok: false,
              error: 'previous_send_uncertain',
              send_status: 'sending',
              message: '这张报告卡片正在发送中，未重发。',
            };
          }
          const probe = await this._probeDelivered(previous);
          if (probe.delivered) {
            const nowIso = new Date(this.now()).toISOString();
            previous.delivery_state = 'sent';
            if (probe.message_id) previous.message_id = probe.message_id;
            if (probe.message_app_link) previous.message_app_link = probe.message_app_link;
            previous.delivery_reconciled = {
              at: nowIso,
              method: probe.method,
              previous_state: 'uncertain',
            };
            previous.updated_at = nowIso;
            if (!this._save()) return { ok: false, error: 'report_card_ledger_unavailable' };
            return {
              ok: true,
              reconciled: true,
              report_key: reportKey,
              generation: previous.generation,
              revision: previous.revision,
              card_id: previous.card_id,
              message_id: previous.message_id,
              message_app_link: previous.message_app_link,
              expires_at: previous.expires_at,
              state: previous.state,
              ledger_saved: true,
              note: '上一张卡片核对后确认已经送达，未重发；在飞书里继续编辑那张卡即可。',
            };
          }
        }

        const generation = previous ? previous.generation + 1 : 1;
        const timestamp = new Date(this.now()).toISOString();
        const record = {
          report_key: reportKey,
          card_id: 'report:' + reportKey + ':g' + generation,
          generation,
          revision: 1,
          title,
          period,
          // 重发时谁说了算（2026-12-04 17:39 事故后改正）：
          //   - 调用方传了某一栏：这一栏一律用调用方的，哪怕内容比旧值短；
          //   - 调用方没传这一栏：沿用旧值，不把用户已填的内容清空；
          //   - 调用方一栏都没传：整体沿用旧值。
          // 旧实现是 `{ ...previous.fields }` 整体继承，结果 17:39 的正式日报
          // 重发同一个 key 时，新正文被上午测试卡的占位正文整份盖掉。
          fields: previous
            ? Object.fromEntries(REPORT_SECTIONS.map(({ name }) => [
              name,
              suppliedFields.has(name) ? fields[name] : previous.fields[name],
            ]))
            : fields,
          state: 'editing',
          delivery_state: 'sending',
          message_id: null,
          message_app_link: null,
          expires_at: new Date(this.now() + REPORT_CARD_TTL_MS).toISOString(),
          created_at: timestamp,
          updated_at: timestamp,
          event_history: [],
          // 上一张卡是「结果不明」才走到这里的；记一笔，便于事后核对重复发卡。
          ...(previous && previous.delivery_state !== 'sent'
            ? {
              resend_reason: 'previous_send_unverified',
              previous_generation: previous.generation,
              previous_message_id: previous.message_id || null,
              previous_delivery_state: previous.delivery_state,
              ...(previous.delivery_probe ? { previous_delivery_probe: previous.delivery_probe } : {}),
            }
            : {}),
        };
        const oldRecord = recordClone(previous);
        this.state.cards[reportKey] = record;
        if (!this._save()) {
          if (oldRecord) this.state.cards[reportKey] = oldRecord;
          else delete this.state.cards[reportKey];
          return { ok: false, error: 'report_card_ledger_unavailable', message: '未发送卡片。' };
        }
        return { ok: true, report_key: reportKey, generation, record, oldRecord };
      });
    } catch {
      this.ledgerHealthy = false;
      return { ok: false, error: 'report_card_ledger_unavailable', message: '未发送卡片。' };
    }
    if (!reservation?.ok) return reservation || { ok: false, error: 'report_card_ledger_unavailable' };
    if (reservation.reconciled) return reservation;

    const { generation, record, oldRecord } = reservation;
    const card = buildReportCard({ record, state: 'editing', chatgptPush: await this.pushStatusFor(record) });
    let sent;
    try {
      sent = await this.sendCard({ card, idempotency_key: 'report-card:' + reportKey + ':g' + generation }, this._cliOptions());
    } catch {
      sent = { ok: false, error: 'send_exception', send_status: 'unknown' };
    }
    const uncertain = !sent?.ok || !MESSAGE_ID.test(sent.message_id || '')
      ? sent?.send_status === 'unknown' || sent?.ok === true
      : false;
    try {
      return await this._withLedgerLock(async () => {
        const current = this.state.cards[reportKey];
        if (!current || current.generation !== generation
          || !['sending', 'uncertain'].includes(current.delivery_state)) {
          return { ok: false, error: 'send_result_superseded', send_status: 'unknown' };
        }
        if (!sent?.ok || !MESSAGE_ID.test(sent.message_id || '')) {
          if (uncertain) {
            current.delivery_state = 'uncertain';
            current.updated_at = new Date(this.now()).toISOString();
            if (!this._save()) return { ok: false, error: 'report_card_ledger_unavailable', send_status: 'unknown' };
            return {
              ok: false, error: 'send_result_uncertain', send_status: sent?.send_status || 'unknown',
              message: '卡片送达结果未核实；台账会在卡片到期后允许重试。',
            };
          }
          if (oldRecord) this.state.cards[reportKey] = oldRecord;
          else delete this.state.cards[reportKey];
          if (!this._save()) return { ok: false, error: 'report_card_ledger_unavailable' };
          return {
            ok: false, error: sent?.error || 'send_failed', send_status: sent?.send_status || null,
            message: '卡片发送失败；已恢复原台账记录。',
          };
        }

        current.message_id = sent.message_id;
        current.message_app_link = typeof sent.message_app_link === 'string' ? sent.message_app_link : null;
        current.delivery_state = 'sent';
        current.updated_at = new Date(this.now()).toISOString();
        if (!this._save()) {
          current.delivery_state = 'uncertain';
          return {
            ok: false, error: 'send_receipt_not_persisted', send_status: 'unknown',
            message: '卡片可能已发送，但消息 ID 未能可靠写入台账；卡片到期后可重试。',
          };
        }
        return {
          ok: true,
          report_key: reportKey,
          generation,
          revision: current.revision,
          card_id: current.card_id,
          message_id: current.message_id,
          message_app_link: current.message_app_link,
          expires_at: current.expires_at,
          state: 'editing',
          ledger_saved: true,
          note: '用户在卡片里编辑并点「确认定稿」后，本机台账会保存正文；不会自动写入飞书「汇报」。',
        };
      });
    } catch {
      this.ledgerHealthy = false;
      return {
        ok: false, error: 'send_receipt_not_persisted', send_status: 'unknown',
        message: '卡片可能已发送，但台账锁无法确认发送结果；卡片到期后可重试。',
      };
    }
  }

  /**
   * 卡片回调的结构化审计日志。
   *
   * 过去回调路径一行日志都不写，现场只能翻台账的 `event_history` 反推「服务端到底
   * 有没有收到这次点击」。这里每条回调固定输出一行 JSON：时间、event_id、
   * report_key、action、操作人 open_id、outcome。正文、表单内容、凭据一律不写。
   *
   * 写 stdout 而不是单独文件：LaunchAgent 的 StandardOutPath 已经在收 stdout，
   * 再开一个文件只会多一处要轮转的地方。日志失败绝不能影响回调结果。
   */
  _logCallback({ event, reportKey, action, outcome }) {
    const line = {
      at: new Date(this.now()).toISOString(),
      log: 'report_card_action',
      event_id: typeof event?.event_id === 'string' ? event.event_id : null,
      report_key: typeof reportKey === 'string' ? reportKey : null,
      action: typeof action === 'string' ? action : null,
      operator_open_id: typeof event?.operator_id === 'string' ? event.operator_id : null,
      outcome: outcome || 'unknown',
    };
    try {
      process.stdout.write(`${JSON.stringify(line)}\n`);
    } catch {}
  }

  /**
   * 处理一次卡片回调。调用方（notifier）已确认 action_tag=button 且 value.t==='report'。
   */
  async handleAction(rawEvent, suppliedValue = null) {
    const event = normalizeReportCardActionEvent(rawEvent);
    const result = await this._handleActionInner(event, suppliedValue);
    this._logCallback({
      event,
      reportKey: this.findByMessageId(event.message_id)?.report_key || null,
      action: reportActionName(event, suppliedValue),
      outcome: result?.ok ? `accepted${result.reason ? ':' + result.reason : ''}` : (result?.reason || 'rejected'),
    });
    return result;
  }

  async _handleActionInner(event, suppliedValue) {
    if (!this.ledgerHealthy) return { ok: false, reason: 'report_card_ledger_unavailable' };

    // Operator identity is checked before looking at payload details or parsing form data.
    if (event.operator_id !== SELF_FEISHU_OPEN_ID) {
      return { ok: false, reason: event.operator_id ? 'operator_not_trusted' : 'operator_missing' };
    }
    if (event.action_tag !== 'button') return { ok: false, reason: 'invalid_action_tag' };
    const knownRecord = this.findByMessageId(event.message_id);
    const actionKey = knownRecord?.report_key;
    if (actionKey && this.actionLocks.has(actionKey)) {
      return { ok: false, reason: 'action_in_progress' };
    }
    if (actionKey) this.actionLocks.add(actionKey);
    try {
      return await this._withLedgerLock(async () => {
        const record = this.findByMessageId(event.message_id);
        if (!record || record.delivery_state !== 'sent') {
          return { ok: false, reason: 'report_card_not_found' };
        }
        return this._handleActionLocked(event, suppliedValue, record.report_key);
      });
    } catch {
      this.ledgerHealthy = false;
      return { ok: false, reason: 'report_card_ledger_unavailable' };
    } finally {
      if (actionKey) this.actionLocks.delete(actionKey);
    }
  }

  async _handleActionLocked(event, suppliedValue, reportKey) {
    const record = this.state.cards[reportKey];
    if (!record || event.message_id !== record.message_id || record.delivery_state !== 'sent') {
      return { ok: false, reason: 'report_card_not_found' };
    }
    const eventId = typeof event.event_id === 'string' && EVENT_ID.test(event.event_id)
      ? event.event_id : null;
    if (!eventId) return { ok: false, reason: 'event_id_missing' };
    const priorEvent = record.event_history.find((item) => item.event_id === eventId);
    if (priorEvent) {
      if (priorEvent.outcome === 'rejected') {
        return { ok: false, reason: priorEvent.reason || 'duplicate_rejected_event', state: record.state, revision: record.revision };
      }
      return { ok: true, reason: 'duplicate_event', state: record.state, revision: record.revision };
    }

    const value = this._parseActionValue(event, suppliedValue, record);
    if (!value.ok) return this._reject(record, eventId, event.operator_id, null, null, value.reason);
    if (value.value.t !== 'report' || value.value.k !== record.report_key) {
      return this._reject(record, eventId, event.operator_id, value.value.a, value.value.r, 'report_card_not_found');
    }
    if (!Number.isSafeInteger(value.value.g) || value.value.g !== record.generation) {
      return this._reject(record, eventId, event.operator_id, value.value.a, value.value.r, 'report_card_superseded');
    }

    // The ordering is deliberate: actor → known message → event replay → expiry → revision → form.
    if (Date.parse(record.expires_at) <= this.now()) {
      return this._reject(record, eventId, event.operator_id, value.value.a, value.value.r, 'report_card_expired');
    }
    if (!Number.isSafeInteger(value.value.r) || value.value.r !== record.revision) {
      return this._reject(record, eventId, event.operator_id, value.value.a, value.value.r, 'report_card_revision_conflict');
    }

    const action = value.value.a;
    if (action !== 'edit' && action !== 'finalize') {
      return this._reject(record, eventId, event.operator_id, action, value.value.r, 'invalid_action');
    }
    if ((action === 'edit' && record.state !== 'finalized')
      || (action === 'finalize' && record.state !== 'editing')) {
      return this._reject(record, eventId, event.operator_id, action, value.value.r, 'report_card_state_conflict');
    }

    let nextFields = null;
    if (action === 'finalize') {
      const formResult = this._parseForm(event.form_value);
      if (!formResult.ok) {
        return this._reject(record, eventId, event.operator_id, action, value.value.r, formResult.reason);
      }
      nextFields = formResult.fields;
    }

    const before = recordClone(record);
    const timestamp = new Date(this.now()).toISOString();
    record.revision += 1;
    record.last_event_id = eventId;
    record.last_operator_id = event.operator_id;
    record.updated_at = timestamp;
    record.event_history = [...record.event_history, {
      event_id: eventId,
      operator_id: event.operator_id,
      message_id: event.message_id,
      action,
      source_revision: value.value.r,
      revision: record.revision,
      outcome: 'accepted',
      at: timestamp,
    }].slice(-EVENT_HISTORY);
    if (action === 'edit') {
      record.state = 'editing';
      record.finalized_at = null;
      record.finalized_by = null;
    } else {
      record.fields = nextFields;
      record.state = 'finalized';
      record.finalized_at = timestamp;
      record.finalized_by = event.operator_id;
    }
    if (!this._save()) {
      this.state.cards[reportKey] = before;
      return { ok: false, reason: 'report_card_ledger_unavailable' };
    }

    const cardUpdate = await this._patch(record, record.state);
    record.card_update = cardUpdate;
    // Failure to record patch outcome does not roll back the already-persisted final text.
    this._save();
    return {
      ok: true,
      state: record.state,
      revision: record.revision,
      card_update: cardUpdate,
      ...(record.state === 'finalized'
        ? {
          final_text: composeFinalText({
            title: record.title, period: record.period, fields: record.fields,
            report_key: record.report_key,
          }),
        }
        : {}),
    };
  }

  _parseActionValue(event, suppliedValue, record) {
    let value = suppliedValue ?? event.action_value;
    if (typeof value === 'string') {
      if (!value.trim()) value = {};
      else {
        try { value = JSON.parse(value); } catch { return { ok: false, reason: 'invalid_action_value' }; }
      }
    }
    if (value == null) value = {};
    if (!isRecord(value)) return { ok: false, reason: 'invalid_action_value' };
    if (value.t === 'report') return { ok: true, value };

    // A form submit can omit custom value. The official callback includes action.name;
    // its revision suffix anchors the submitted form to the rendered card revision.
    const match = /^finalize_r([1-9][0-9]{0,15})$/u.exec(event.action_name || '');
    if (match) {
      return {
        ok: true,
        value: { t: 'report', k: record.report_key, g: record.generation, r: Number(match[1]), a: 'finalize' },
      };
    }
    return { ok: false, reason: 'report_card_revision_missing' };
  }

  _parseForm(rawForm) {
    let form = rawForm;
    if (typeof form === 'string') {
      try { form = JSON.parse(form); } catch { return { ok: false, reason: 'invalid_form_value' }; }
    }
    if (!isRecord(form) || Object.keys(form).some((key) => !REPORT_SECTIONS.some((section) => section.name === key))) {
      return { ok: false, reason: 'invalid_form_value' };
    }
    const fields = {};
    for (const section of REPORT_SECTIONS) {
      const raw = form[section.name];
      if (raw !== undefined && typeof raw !== 'string') return { ok: false, reason: 'invalid_form_value' };
      if (typeof raw === 'string' && raw.length > MAX_FIELD_CHARS) return { ok: false, reason: 'field_too_long' };
      fields[section.name] = raw || '';
    }
    if (!fields.summary.trim()) return { ok: false, reason: 'summary_empty' };
    return { ok: true, fields };
  }

  _reject(record, eventId, operatorId, action, sourceRevision, reason) {
    const before = recordClone(record);
    const at = new Date(this.now()).toISOString();
    record.last_event_id = eventId;
    record.last_operator_id = operatorId;
    record.event_history = [...record.event_history, {
      event_id: eventId,
      operator_id: operatorId,
      message_id: record.message_id,
      action: typeof action === 'string' ? action : null,
      source_revision: Number.isSafeInteger(sourceRevision) ? sourceRevision : null,
      revision: record.revision,
      outcome: 'rejected',
      reason,
      at,
    }].slice(-EVENT_HISTORY);
    if (!this._save()) {
      this.state.cards[record.report_key] = before;
      return { ok: false, reason: 'report_card_ledger_unavailable' };
    }
    return { ok: false, reason };
  }

  /**
   * 这张卡对应的那一天有没有收到 ChatGPT 推送。
   *
   * 只有日报关心这个（周报/月报汇总的是已定稿的日报，不直接看推送）。
   *
   * 两个来源合起来看（用户 2026-12-04 要求：「不能只看 log_work」）：
   *   1. `log_work` 台账：ChatGPT 主动调 Bridge 记账时写入；
   *   2. 机器人私聊里以「【ChatGPT 今日成果】」开头的消息：它 17:00 定时推的其实是
   *      这条消息，不记账的话只看台账就会误报「未收到推送」。
   *
   * 任一来源有推送就算收到；两边都没有、且两个来源都读得到，才算真没收到。会话
   * id 缺失或扫描失败时返回 null，卡片不显示提示——宁可不说，也不误报。
   */
  async pushStatusFor(record) {
    if (reportKindOf(record?.report_key) !== 'daily') return null;
    const day = reportDayOf(record);
    if (!day) return null;

    let logged = null;
    if (this.workLog) {
      try { logged = this.workLog.pushStatus(day); } catch { logged = null; }
    }

    let scanned = null;
    if (this.scanPushes) {
      const chatId = await this._selfChatId(record);
      if (chatId) {
        try {
          const result = await this.scanPushes({ chat_id: chatId, day }, this._cliOptions());
          if (result?.ok) scanned = { count: Number(result.count) || 0, message_ids: result.message_ids || [] };
        } catch { scanned = null; }
      }
    }

    if (!logged && !scanned) return null;
    // 同一条推送既记账又在私聊里时按「条数取大」合并，不重复计数。
    const count = Math.max(logged?.count || 0, scanned?.count || 0);
    return {
      date: day,
      pushed: Boolean(logged?.pushed) || Boolean(scanned?.count),
      count,
      ...(scanned?.count ? { message_ids: scanned.message_ids } : {}),
    };
  }

  /**
   * 本人私聊会话 id：优先用配置值（发卡接口不给 chat_id），否则按已发卡片的消息
   * 反查一次并记住。
   *
   * 首次发卡时当前 record 还没有 message_id，所以退一步用台账里任意一张已送达
   * 的卡去反查——它们都发往同一个私聊。都反查不到就返回 null，推送扫描跳过。
   */
  async _selfChatId(record) {
    if (this.selfChatId) return this.selfChatId;
    if (!this.resolveChatId) return null;
    const candidates = [record?.message_id, ...Object.values(this.state.cards)
      .filter((item) => item && item.report_key !== record?.report_key)
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
      .map((item) => item.message_id)];
    for (const messageId of candidates) {
      if (!MESSAGE_ID.test(messageId || '')) continue;
      try {
        const resolved = await this.resolveChatId({ message_id: messageId }, this._cliOptions());
        if (resolved?.ok && resolved.chat_id) {
          this.selfChatId = resolved.chat_id;
          return this.selfChatId;
        }
      } catch { /* 换下一条 */ }
    }
    return null;
  }

  async _patch(record, state) {
    if (!record.message_id) return 'no_message_id';
    // 卡片改版（定稿 / 继续修改）整段在台账锁内，而推送扫描要调 lark-cli、最长十几秒：
    // 放进锁里会拖住用户点击并卡住其他写操作。推送提示只在发新卡（起草那一刻）显示，
    // 改版后的卡片不再重复它——状态没变，用户刚刚也看过。
    const card = buildReportCard({ record, state, chatgptPush: null });
    try {
      const result = await this.patchCard(
        { message_id: record.message_id, card },
        this._cliOptions(),
      );
      return result?.ok ? 'updated:message_patch' : 'failed:' + (result?.error || 'unknown');
    } catch {
      return 'failed:unknown';
    }
  }
}
