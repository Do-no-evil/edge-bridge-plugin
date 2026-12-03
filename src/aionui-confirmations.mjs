/**
 * AionUi 待批确认（permission confirmation）的读取与批准。
 *
 * AionUi 界面里那排「允许一次 / 始终允许 / 拒绝」按钮，走的是同一个 HTTP 契约：
 *
 *   GET  /api/conversations/<cid>/confirmations
 *   POST /api/conversations/<cid>/confirmations/<call_id>/confirm
 *        body { msg_id, data: { value }, always_allow }
 *
 * `value` 必须是 agent 在待批项里列出的选项值之一（proceed_once、
 * proceed_always_tool、cancel …），不能自造。所以这里先读列表拿到真实选项，
 * 再由调用方决定按哪个。
 *
 * 与 AionUi 界面的能力边界一致：这里只是把「用户点了哪个按钮」这件事从
 * 本机浏览器搬到了飞书，没有放宽任何审批语义。审批仍然是人做的决定。
 */

const BASE_URL = 'http://127.0.0.1:25808';
const SESSION_COOKIE_NAMES = ['aionui-webhost-session', 'aionui-session'];
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/u;
const CSRF_VALUE = /^[a-f0-9]{64}$/iu;
const MAX_ID_LENGTH = 128;

/** agent 可能给出的批准类选项值（按「只此一次」到「一直允许」排列）。 */
export const APPROVE_ONCE_VALUES = Object.freeze([
  'proceed_once', 'allow_once', 'approve_once', 'approve', 'allow',
]);
export const APPROVE_ALWAYS_VALUES = Object.freeze([
  'proceed_always_tool', 'proceed_always_server', 'proceed_always', 'allow_always',
]);
export const DENY_VALUES = Object.freeze([
  'cancel', 'deny', 'reject_once', 'reject_always', 'decline',
  // AionUi 实际下发的拒绝选项是 `reject`（2026-11-26 只读核对）。漏掉它会让
  // 卡片上的「拒绝」按钮变成点了没用的死按钮——它只会收紧权限，不存在扩权风险。
  'reject',
]);

function validConversationId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH
    && /^[A-Za-z0-9_-]+$/u.test(value);
}

function validCallId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH
    && /^[A-Za-z0-9_.:-]+$/u.test(value);
}

function pairedCookieHeader(session) {
  if (session?.version !== 1 || !Array.isArray(session.cookies)) return null;
  const values = [];
  for (const cookie of session.cookies) {
    if (!SESSION_COOKIE_NAMES.includes(cookie?.name)) continue;
    if (typeof cookie.value !== 'string' || !COOKIE_VALUE.test(cookie.value)) continue;
    values.push(`${cookie.name}=${cookie.value}`);
  }
  return values.length ? values.join('; ') : null;
}

async function readCsrf(fetchImpl, cookie) {
  const response = await fetchImpl(`${BASE_URL}/api/conversations`, {
    method: 'GET',
    headers: { cookie },
  });
  if (!response?.ok) return null;
  const list = typeof response.headers?.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [];
  for (const raw of list) {
    const match = String(raw).match(/^aionui-csrf-token=([^;]+)/u);
    if (match && CSRF_VALUE.test(match[1])) return match[1];
  }
  return null;
}

/** 与 native-messages 同口径的脱敏：卡片是外发内容，不能带凭据与绝对路径。 */
export function safeActionText(value, maxLength = 240) {
  if (typeof value !== 'string') return null;
  let text = value.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!text) return null;
  text = text
    .replace(/\b(Bearer\s+)\S+/giu, '$1[redacted]')
    .replace(/((?:access[-_ ]?token|refresh[-_ ]?token|api[-_ ]?key|app[-_ ]?secret|password|credential|secret|token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, '$1[redacted]')
    .replace(/\b(?:sk|xox[baprs]|cli|lark)[_-][A-Za-z0-9_-]{12,}\b/gu, '[redacted]')
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]+/giu, '$1?[redacted]')
    .replace(/\/Users\/[^/\s]+/gu, '~');
  return text.slice(0, maxLength);
}

function itemsOf(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.data?.items)) return payload.data.items;
  if (Array.isArray(payload?.items)) return payload.items;
  return null;
}

/**
 * 把一条待批项收敛成卡片和批准所需的字段。
 *
 * 只保留「能展示的动作摘要」和「agent 真实给出的选项值」；`tool_call.raw_input`
 * 里可能有完整命令或文档正文，绝不外发。
 */
export function normalizeConfirmation(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const data = item.data && typeof item.data === 'object' && !Array.isArray(item.data)
    ? item.data
    : item.content && typeof item.content === 'object' && !Array.isArray(item.content)
      ? item.content : item;
  const toolCall = data.tool_call && typeof data.tool_call === 'object' ? data.tool_call : null;
  const callId = [item.call_id, data.call_id, toolCall?.tool_call_id]
    .find(validCallId);
  if (!callId) return null;
  const msgId = [item.msg_id, data.msg_id, item.message_id]
    .find((value) => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH);
  const options = (Array.isArray(data.options) ? data.options
    : Array.isArray(toolCall?.options) ? toolCall.options : [])
    .map((option) => (typeof option === 'string' ? option : option?.value ?? option?.option_id ?? option?.kind))
    .filter((value) => typeof value === 'string' && value.length > 0 && value.length <= 64)
    .slice(0, 8);
  return {
    call_id: callId,
    msg_id: msgId || null,
    title: safeActionText(data.title || data.description || toolCall?.title
      || toolCall?.raw_input?.description || data.action),
    risk: safeActionText(data.risk ?? toolCall?.risk, 64),
    command_type: safeActionText(data.command_type, 64),
    options,
  };
}

/** 从 agent 给出的选项里挑出「同意一次 / 始终允许 / 拒绝」各自该用的值。 */
export function resolveGrantValues(options) {
  const list = Array.isArray(options) ? options : [];
  const pick = (candidates) => list.find((value) => candidates.includes(value)) || null;
  return {
    approve_once: pick(APPROVE_ONCE_VALUES),
    approve_always: pick(APPROVE_ALWAYS_VALUES),
    deny: pick(DENY_VALUES),
  };
}

/** 读当前会话里所有待批项；读不到返回 ok:false 和原因，调用方据此退回纯通知。 */
export async function listPendingConfirmations({ store, conversationId, fetchImpl = globalThis.fetch }) {
  if (!validConversationId(conversationId)) return { ok: false, reason: 'invalid_conversation_id' };
  let session;
  try {
    session = await store?.load?.();
  } catch {
    return { ok: false, reason: 'session_unavailable' };
  }
  const cookie = pairedCookieHeader(session);
  if (!cookie) return { ok: false, reason: 'not_paired' };
  try {
    const response = await fetchImpl(`${BASE_URL}/api/conversations/${conversationId}/confirmations`, {
      headers: { cookie },
    });
    if (!response?.ok) return { ok: false, reason: 'confirmations_unavailable' };
    const payload = await response.json();
    const items = itemsOf(payload);
    if (!items) return { ok: false, reason: 'unsupported_response' };
    return {
      ok: true,
      items: items.map(normalizeConfirmation).filter(Boolean),
    };
  } catch {
    return { ok: false, reason: 'confirmations_unavailable' };
  }
}

/**
 * 提交一次审批决定。
 *
 * 注意：`value` 必须来自该待批项的 options，本模块不做任何「猜一个值」的兜底——
 * 猜错会让用户的点击产生和预期不同的后果。调用方传了不在列表里的值就拒绝。
 */
export async function confirmConversationRequest({
  store,
  conversationId,
  callId,
  msgId = null,
  value,
  alwaysAllow = false,
  fetchImpl = globalThis.fetch,
}) {
  if (!validConversationId(conversationId)) return { ok: false, reason: 'invalid_conversation_id' };
  if (!validCallId(callId)) return { ok: false, reason: 'invalid_call_id' };
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) {
    return { ok: false, reason: 'invalid_value' };
  }
  if (msgId !== null && (typeof msgId !== 'string' || msgId.length === 0 || msgId.length > MAX_ID_LENGTH)) {
    return { ok: false, reason: 'invalid_msg_id' };
  }
  let session;
  try {
    session = await store?.load?.();
  } catch {
    return { ok: false, reason: 'session_unavailable' };
  }
  const cookie = pairedCookieHeader(session);
  if (!cookie) return { ok: false, reason: 'not_paired' };
  const csrf = await readCsrf(fetchImpl, cookie);
  if (!csrf) return { ok: false, reason: 'csrf_unavailable' };
  try {
    const response = await fetchImpl(
      `${BASE_URL}/api/conversations/${conversationId}/confirmations/${encodeURIComponent(callId)}/confirm`,
      {
        method: 'POST',
        headers: {
          cookie: `${cookie}; aionui-csrf-token=${csrf}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
        },
        body: JSON.stringify({
          // msg_id 是 AionUi 的**必填**字段：缺了它整个请求直接 400
          // "Invalid JSON request body."，而不是当作可选忽略。所以拿不到
          // msg_id 时送空串（实测 200），绝不能把键省掉。
          msg_id: msgId || '',
          data: { value },
          always_allow: Boolean(alwaysAllow),
        }),
      },
    );
    const status = response?.status;
    if (!response?.ok) {
      return { ok: false, reason: 'confirm_rejected', http_status: status };
    }
    return { ok: true, value, always_allow: Boolean(alwaysAllow), http_status: status };
  } catch {
    return { ok: false, reason: 'confirm_failed' };
  }
}
