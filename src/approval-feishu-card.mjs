/**
 * 飞书审批卡片的构造（Card 2.0）。
 *
 * 卡片只承载「要你决定什么 + 三个按钮」，不承载任何工具原始输入：待批项的
 * `tool_call.raw_input` 里可能有完整命令、文档正文或凭据，路由到外部 IM 就
 * 等于把它们公开了。这里只取已经脱敏过的 action summary / risk / 会话标识。
 *
 * 按钮的 callback value 是唯一能让飞书回调定位到具体待批项的东西：
 *   { a: 'approve_once' | 'approve_always' | 'deny', c: conversation_id,
 *     k: call_id, f: approval_fingerprint }
 * 服务端处理时必须重新校验 c/k 确实在自己发过的通知账本里，不能凭 value 直接批准。
 */

import { createHash } from 'node:crypto';
import { safeActionText } from './aionui-confirmations.mjs';

const MAX_SUMMARY = 240;

function escapeMarkdown(value) {
  return String(value ?? '')
    .replace(/\\/gu, '\\\\')
    .replace(/([*_`[\]<>])/gu, '\\$1');
}

/**
 * 卡片里唯一会外发的动作描述。
 *
 * 这里刻意**只发总结过的动作摘要**，不发 `tool_call.raw_input`：后者可能含完整
 * 命令、文档正文或凭据。摘要本身仍然过 `safeActionText` 的脱敏（token、URL
 * query、家目录路径）。
 *
 * 与旧版纯文本通知的差别是刻意的：旧版只发「命令执行」这类分类，用户必须回
 * AionUi 才知道要批什么。既然现在允许在飞书直接批，就必须给出足以判断的信息，
 * 否则一键同意等于盲批。
 */
function summaryOf(value) {
  return safeActionText(value, MAX_SUMMARY) || null;
}

function clip(value, max = MAX_SUMMARY) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * 标识/路径这类「原样展示」的文本用 plain_text，不做 Markdown 转义。
 *
 * 会话 ID 和任务 ID 里全是下划线，一旦塞进 Markdown 代码片段再转义，客户端会
 * 把反斜杠原样显示出来（`task\_x`），用户复制出去就是错的。
 */
function plainLine(content) {
  return {
    tag: 'div',
    text: { tag: 'plain_text', content, text_size: 'notation', text_color: 'grey' },
  };
}

function shortWorkspace(workspace) {
  const base = String(workspace || 'workspace').split('/').filter(Boolean).pop() || 'workspace';
  return clip(base.replace(/[^A-Za-z0-9._一-龥-]/gu, ''), 40) || 'workspace';
}

function riskOf(event) {
  const risk = String(event?.risk || '').toLowerCase();
  if (/high|critical|write|danger/u.test(risk)) return { label: '高风险', high: true };
  if (/medium|moderate/u.test(risk)) return { label: '中风险', high: false };
  if (/low|read/u.test(risk)) return { label: '低风险', high: false };
  return { label: '风险未知', high: false };
}

/** 与 aionui-native-messages 一致的审批事件 ID，用来把通知账本和真实待批项对上。 */
export function approvalEventIdFor(conversationId, callId) {
  const digest = createHash('sha256')
    .update(`${conversationId}\0${callId}`)
    .digest('hex')
    .slice(0, 24);
  return `approval_${digest}`;
}

function button({ id, label, type, value, confirm }) {
  return {
    tag: 'button',
    element_id: id,
    text: { tag: 'plain_text', content: label },
    type,
    width: 'fill',
    behaviors: [{ type: 'callback', value }],
    ...(confirm ? { confirm } : {}),
  };
}

function detailBlock({ summary, risk, pendingCount, background }) {
  const count = Number.isSafeInteger(pendingCount) && pendingCount >= 0
    ? `　　**待处理**　${pendingCount} 项` : '';
  const lines = [
    `**动作**　${escapeMarkdown(clip(summary || 'AionUi 未提供动作描述'))}`,
    `**风险**　${risk.label}${count}`,
  ];
  return {
    tag: 'column_set',
    flex_mode: 'none',
    background_style: background,
    columns: [{
      tag: 'column',
      width: 'weighted',
      weight: 1,
      padding: '10px 12px',
      vertical_align: 'center',
      elements: [{ tag: 'markdown', content: lines.join('\n') }],
    }],
  };
}

/**
 * 构造「待审批」卡片。
 *
 * @param {object} input
 * @param {object} input.task          Bridge 任务（只用 id / workspace / conversation_id）
 * @param {object} input.event         审批事件（action_summary / risk）
 * @param {number|null} input.pendingCount
 * @param {{call_id:string,msg_id:string|null}|null} input.confirmation
 *        真实待批项；为 null 时说明 Bridge 没能从 AionUi 读到它，这时卡片不给按钮
 * @param {string|null} input.confirmationReason 读不到待批项的原因（如 details_unavailable）
 * @param {string|null} input.fingerprint
 * @param {boolean} input.callbackReady 飞书卡片回调通道是否已确认可用
 * @param {number} input.validityMinutes 卡片实际执行的有效期，与文案一致
 */
export function buildApprovalCard({
  task,
  event,
  pendingCount,
  confirmation = null,
  confirmationReason = null,
  fingerprint = null,
  callbackReady = false,
  validityMinutes = 30,
}) {
  const risk = riskOf(event);
  const conversationId = String(task?.conversation_id || '');
  const actionable = Boolean(callbackReady && confirmation?.call_id);
  const detailsUnavailable = confirmationReason === 'details_unavailable';
  const elements = [detailBlock({
    summary: summaryOf(event?.action_summary),
    risk,
    pendingCount,
    background: risk.high ? 'red-50' : 'yellow-50',
  })];
  if (detailsUnavailable) {
    // 详情不可读时卡片只是「有东西待批」的提醒，不假装知道是哪一条，也不给按钮。
    elements.push({
      tag: 'markdown',
      content: '**AionUi 会话里有待批的操作，但 Bridge 读不到这次审批的详情。**\n本条不会自动放行，也不能在飞书里批准。',
      text_size: 'notation',
      margin: '8px 0 0 0',
    });
  }

  elements.push(plainLine(`会话 ${conversationId} · 工作区 ${shortWorkspace(task?.workspace)} · 任务 ${String(task?.id || '')}`));
  elements[elements.length - 1].margin = '8px 0 0 0';

  if (actionable) {
    const value = (a) => ({
      a,
      c: conversationId,
      k: confirmation.call_id,
      ...(confirmation.msg_id ? { m: confirmation.msg_id } : {}),
      ...(fingerprint ? { f: String(fingerprint).slice(0, 64) } : {}),
    });
    // 按钮主次：主操作 primary_filled，其余 default，拒绝按规范走 danger。
    elements.push({
      tag: 'column_set',
      flex_mode: 'stretch',
      horizontal_spacing: '8px',
      margin: '12px 0 0 0',
      columns: [
        {
          tag: 'column', width: 'weighted', weight: 1,
          elements: [button({
            id: 'allow_once', label: '同意这一次', type: 'primary_filled', value: value('approve_once'),
          })],
        },
        {
          tag: 'column', width: 'weighted', weight: 1,
          elements: [button({
            id: 'allow_always',
            label: '总是允许',
            type: 'default',
            value: value('approve_always'),
            confirm: {
              title: { tag: 'plain_text', content: '总是允许？' },
              // 实测（2026-11-19，claude 后端）：`allow_always` 只对当前这一条
              // 请求生效，后续同类调用仍然逐个询问——一个任务里连写 3 个文件会问
              // 3 次。原来的文案写「此后同类操作不再询问」，那是假的。改成如实说明，
              // 并指向真正能一劳永逸的开关（扩展里的「全部放开」）。
              text: {
                tag: 'plain_text',
                content: '只对当前这一条请求生效；同类操作之后仍会逐条询问。要彻底不再问，请在浏览器扩展里把本对话设为「全部放开」。',
              },
            },
          })],
        },
      ],
    });
    elements.push(button({
      id: 'deny', label: '拒绝', type: 'danger', value: value('deny'), confirm: null,
    }));
    elements.push({
      tag: 'markdown',
      content: `点击即在对应 AionUi 会话中生效；自本条送达起 ${validityMinutes} 分钟内有效，过期点击会被拒绝。只认固定本人账号的点击。不点则任务继续等待，不会自动放行。`,
      text_size: 'notation',
      margin: '8px 0 0 0',
    });
  } else {
    // 没有可用的回调通道或对不上真实待批项时，不给按钮——点了也没人接的按钮
    // 比没有按钮更糟。这里如实说明去哪儿处理，以及为什么。
    const reason = confirmationReason === 'details_unavailable'
      ? 'Bridge 读不到这次审批的详情，无法确认卡片对应哪一条待批事项，因此不提供远程批准。'
      : !callbackReady
        ? '飞书卡片回调尚未开通，按钮无法回传决定。'
        : 'Bridge 没能从 AionUi 读到这条待批项的 call_id，无法安全地代为批准。';
    elements.push({
      tag: 'markdown',
      content: `**请到 AionUi 对应会话里点「允许 / 拒绝」。**\n${reason}`,
      margin: '10px 0 0 0',
    });
  }

  return {
    schema: '2.0',
    config: { width_mode: 'default', update_multi: true },
    header: {
      title: { tag: 'plain_text', content: 'AionUi 待你批准一个操作' },
      subtitle: { tag: 'plain_text', content: `${shortWorkspace(task?.workspace)} · ${risk.label}` },
      template: risk.high ? 'red' : 'yellow',
      icon: { tag: 'standard_icon', token: 'approval_colorful' },
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
      vertical_spacing: '8px',
      elements,
    },
  };
}

const DECISION_TEXT = Object.freeze({
  approve_once: { title: '已允许这一次', template: 'green', line: 'AionUi 已收到批准，任务继续执行。' },
  approve_always: { title: '已允许这一次', template: 'green', line: 'AionUi 已收到批准，任务继续执行。同类操作后续仍会逐条询问；要彻底不问，请在扩展里设为「全部放开」。' },
  deny: { title: '已拒绝', template: 'red', line: 'AionUi 已收到拒绝，agent 会停下这条操作。' },
});

/**
 * 点击之后把原卡替换成结果卡（飞书延迟更新的 token 只能用两次，所以每次点击
 * 都必须送一张完整新卡，不能做局部修改）。
 */
export function buildResultCard({
  task, event, decision, outcome, at,
}) {
  const risk = riskOf(event);
  const text = DECISION_TEXT[decision] || { title: '已处理', template: 'grey', line: '' };
  const ok = outcome?.ok === true;
  const reason = ok ? '' : `（${String(outcome?.reason || 'unknown').replace(/[^a-z0-9_]/giu, '').slice(0, 48)}）`;
  const detail = ok
    ? text.line
    : `没能写回 AionUi${reason}。请到 AionUi 会话里手动处理。`;
  return {
    schema: '2.0',
    config: { width_mode: 'default', update_multi: true },
    header: {
      title: { tag: 'plain_text', content: ok ? text.title : '审批未送达' },
      subtitle: { tag: 'plain_text', content: shortWorkspace(task?.workspace) },
      template: ok ? text.template : 'grey',
      icon: { tag: 'standard_icon', token: 'approval_colorful' },
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 16px 12px',
      vertical_spacing: '8px',
      elements: [
        detailBlock({
          summary: event?.action_summary,
          risk,
          pendingCount: null,
          background: ok ? (decision === 'deny' ? 'grey-50' : 'green-50') : 'red-50',
        }),
        { tag: 'markdown', content: detail, margin: '8px 0 0 0' },
        {
          ...plainLine(`会话 ${String(task?.conversation_id || '')}${at ? ` · ${at}` : ''}`),
          margin: '4px 0 0 0',
        },
      ],
    },
  };
}

export const CARD_DECISIONS = Object.freeze(Object.keys(DECISION_TEXT));
