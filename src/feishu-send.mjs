import { DEFAULT_LARK_CLI_PATH, executeLarkCli } from './feishu-read.mjs';

const SELF_OPEN_ID = 'ou_82a868e81a404451223dac691908cea3';
export const SELF_FEISHU_OPEN_ID = SELF_OPEN_ID;
const MAX_MARKDOWN_CHARS = 20_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_CHARS = 24_000;
const ALLOWED_DOMAIN_ROOTS = ['feishu.cn', 'larksuite.com', 'larkoffice.com'];

function classifyFailure(result) {
  if (result?.timedOut) return 'timeout';
  if (result?.spawnErrorCode) return result.spawnErrorCode === 'ENOENT' ? 'cli_unavailable' : 'cli_error';
  const text = `${result?.stderr || ''}\n${result?.stdout || ''}`.toLowerCase();
  if (text.includes('keychain') && /(initializ|unlock|locked|denied|unavailable|not found|failed|error)/u.test(text)) {
    return 'keychain_unavailable';
  }
  if (/(user_access_token|access_token|access token|credential|login|logged in|authenticated)/u.test(text)
    && /(invalid|expired|missing|required|unauthorized|not logged|not authenticated|unavailable)/u.test(text)) {
    return 'auth_required';
  }
  if (/(permission denied|forbidden|insufficient permission|scope.*required|403)/u.test(text)) {
    return 'permission_denied';
  }
  // lark-cli 把飞书 API 的业务错误以 exit 1 + JSON 写到 **stderr**。只回一个
  // 笼统的 cli_error 会把这些码彻底埋掉——现场就因此查不出卡片更新失败到底是
  // token 过期（300030）还是别的原因。把真实 code 带出来。
  const apiCode = /"code"\s*:\s*(-?\d+)/u.exec(text);
  if (apiCode && apiCode[1] !== '0') return `api_${apiCode[1]}`;
  return 'cli_error';
}

function failureResult(result, { sending }) {
  const error = classifyFailure(result);
  const details = {
    keychain_unavailable: 'lark-cli 无法读取本机认证信息。',
    auth_required: 'lark-cli 当前 bot 凭据无效、已过期或尚未登录。',
    permission_denied: sending
      ? '当前 bot 身份没有向指定账号发送消息的权限。'
      : '当前 bot 身份无法读取刚发送消息的详情。',
    timeout: sending
      ? '发送等待超时，消息是否送达无法确认；请先核查，不要立即重发。'
      : '读取消息链接超时。',
    cli_unavailable: '无法执行本机 lark-cli。',
    cli_error: sending ? 'lark-cli 发送失败。' : 'lark-cli 消息详情读取失败。',
  };
  return {
    error,
    diagnostic: details[error],
    ...(sending ? { send_status: error === 'timeout' ? 'unknown' : 'failed' } : {}),
  };
}

function parseCliJson(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {}
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function findStringField(value, names, depth = 0) {
  if (depth > 12 || value == null || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findStringField(item, names, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const name of names) {
    if (typeof value[name] === 'string' && value[name].length > 0) return value[name];
  }
  for (const nested of Object.values(value)) {
    const found = findStringField(nested, names, depth + 1);
    if (found) return found;
  }
  return null;
}

function safeMessageId(value) {
  return typeof value === 'string' && /^om_[A-Za-z0-9_-]{1,200}$/u.test(value) ? value : null;
}

function safeAppLink(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const allowed = ALLOWED_DOMAIN_ROOTS.some((root) => host === root || host.endsWith(`.${root}`));
    if (url.protocol !== 'https:' || url.username || url.password || !allowed) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function invalidInput(diagnostic) {
  return { ok: false, source: 'lark-cli', error: 'invalid_input', diagnostic };
}

function validIdempotencyKey(value) {
  return value === undefined
    || (typeof value === 'string' && /^[A-Za-z0-9._:-]{1,50}$/u.test(value));
}

function validTimeout(timeoutMs) {
  return Number.isFinite(timeoutMs) && timeoutMs >= 1 && timeoutMs <= MAX_TIMEOUT_MS;
}

/**
 * 共用的发送 + 消息链接回填流程。
 *
 * Markdown 与卡片只有 `--markdown` / `--msg-type interactive --content` 这一处差别，
 * 其余（失败分类、超时语义、链接查询）必须完全一致，否则两条通道会出现「一边
 * 如实报 unknown、另一边假装成功」的不一致。
 */
async function sendToSelf({
  flag, payload, idempotency_key, runCli, cliPath, timeoutMs,
}) {
  const sendArgs = [
    'im', '+messages-send',
    '--user-id', SELF_OPEN_ID,
    '--as', 'bot',
    ...flag,
    '-',
    '--json',
  ];
  if (idempotency_key !== undefined) sendArgs.push('--idempotency-key', idempotency_key);

  let sendResult;
  try {
    sendResult = await runCli(sendArgs, {
      cliPath, input: payload, timeoutMs, maxOutputChars: MAX_OUTPUT_CHARS,
    });
  } catch (error) {
    sendResult = {
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: error?.code === 'ETIMEDOUT' || error?.code === 'TIMEOUT',
      spawnErrorCode: error?.code === 'ENOENT' ? 'ENOENT' : null,
    };
  }

  if (sendResult?.timedOut || sendResult?.spawnErrorCode || sendResult?.exitCode !== 0) {
    const failure = failureResult(sendResult, { sending: true });
    return {
      ok: false,
      source: 'lark-cli',
      message_id: null,
      message_app_link: null,
      ...failure,
    };
  }

  const sendJson = parseCliJson(sendResult.stdout);
  const messageId = safeMessageId(findStringField(sendJson, ['message_id']));
  let appLink = safeAppLink(findStringField(sendJson, ['message_app_link', 'app_link']));
  let lookup = appLink ? 'available' : 'unavailable';
  let lookupError;

  if (!appLink && messageId) {
    let lookupResult;
    try {
      lookupResult = await runCli([
        'im', '+messages-mget',
        '--message-ids', messageId,
        '--as', 'bot',
        '--json',
      ], { cliPath, timeoutMs: Math.min(timeoutMs, 8_000), maxOutputChars: MAX_OUTPUT_CHARS });
    } catch (error) {
      lookupResult = {
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: error?.code === 'ETIMEDOUT' || error?.code === 'TIMEOUT',
        spawnErrorCode: error?.code === 'ENOENT' ? 'ENOENT' : null,
      };
    }
    if (lookupResult?.timedOut || lookupResult?.spawnErrorCode || lookupResult?.exitCode !== 0) {
      lookup = 'failed';
      lookupError = classifyFailure(lookupResult);
    } else {
      const mgetJson = parseCliJson(lookupResult.stdout);
      appLink = safeAppLink(findStringField(mgetJson, ['message_app_link', 'app_link']));
      lookup = appLink ? 'available' : 'unavailable';
    }
  }

  return {
    ok: true,
    source: 'lark-cli',
    send_status: 'sent',
    message_id: messageId,
    message_app_link: appLink,
    message_app_link_lookup: lookup,
    ...(lookupError ? { message_app_link_error: lookupError } : {}),
  };
}

/** Send one explicitly requested Markdown draft to the fixed current-user account. */
export async function sendFeishuSelfDraft(input = {}, {
  runCli = executeLarkCli,
  cliPath = DEFAULT_LARK_CLI_PATH,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['markdown', 'idempotency_key'].includes(key))) {
    return invalidInput('仅接受 markdown 和可选的 idempotency_key。');
  }
  const { markdown, idempotency_key } = input;
  if (typeof markdown !== 'string' || markdown.trim().length === 0 || markdown.length > MAX_MARKDOWN_CHARS || markdown.includes('\0')) {
    return invalidInput(`markdown 必须是非空文本，且不超过 ${MAX_MARKDOWN_CHARS} 个字符。`);
  }
  if (!validIdempotencyKey(idempotency_key)) {
    return invalidInput('idempotency_key 仅支持 1 到 50 位字母、数字、点、下划线、冒号或连字符。');
  }
  if (!validTimeout(timeoutMs)) {
    return invalidInput('发送超时必须在 1 到 20 秒之间。');
  }
  return sendToSelf({
    flag: ['--markdown'], payload: markdown, idempotency_key, runCli, cliPath, timeoutMs,
  });
}

const MAX_CARD_CHARS = 28_000;

/**
 * 发送一张已经构造好的 Interactive 卡片（Card 2.0 JSON）到同一个固定账号。
 *
 * 与 Markdown 通道共用同一套失败语义：超时是 `unknown`（不重发），CLI 报错才是
 * `failed`。卡片 JSON 必须由调用方按 lark-im-card-create 工作流产出，本函数只负责
 * 传输与结果归一化。
 */
export async function sendFeishuSelfCard(input = {}, {
  runCli = executeLarkCli,
  cliPath = DEFAULT_LARK_CLI_PATH,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['card', 'idempotency_key'].includes(key))) {
    return invalidInput('仅接受 card 和可选的 idempotency_key。');
  }
  const { card, idempotency_key } = input;
  if (!card || typeof card !== 'object' || Array.isArray(card) || card.schema !== '2.0') {
    return invalidInput('card 必须是 schema 为 "2.0" 的卡片对象。');
  }
  let content;
  try {
    content = JSON.stringify(card);
  } catch {
    return invalidInput('card 无法序列化为 JSON。');
  }
  if (content.length > MAX_CARD_CHARS || content.includes('\0')) {
    return invalidInput(`卡片 JSON 超过 ${MAX_CARD_CHARS} 字符或含非法字符。`);
  }
  if (!validIdempotencyKey(idempotency_key)) {
    return invalidInput('idempotency_key 仅支持 1 到 50 位字母、数字、点、下划线、冒号或连字符。');
  }
  if (!validTimeout(timeoutMs)) {
    return invalidInput('发送超时必须在 1 到 20 秒之间。');
  }
  return sendToSelf({
    flag: ['--msg-type', 'interactive', '--content'],
    payload: content,
    idempotency_key,
    runCli,
    cliPath,
    timeoutMs,
  });
}

/**
 * 按 message_id 原地改一张已发送的卡片。
 *
 * 这条路径**不需要**回调事件带回来的延迟更新 token，所以不受「30 分钟 / 只能用
 * 两次」的限制，也不受重复回调里 token 被前一次用掉的影响。只要消息还在（14 天
 * 内、且是本 bot 发的）就能改。审批结果回写优先走这里，token 只是退路。
 */
export async function patchFeishuCardMessage(input = {}, {
  runCli = executeLarkCli,
  cliPath = DEFAULT_LARK_CLI_PATH,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['message_id', 'card'].includes(key))) {
    return { ok: false, error: 'invalid_input' };
  }
  const { message_id, card } = input;
  if (typeof message_id !== 'string' || !/^om_[A-Za-z0-9_-]{1,200}$/u.test(message_id)) {
    return { ok: false, error: 'invalid_message_id' };
  }
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    return { ok: false, error: 'invalid_card' };
  }
  if (!validTimeout(timeoutMs)) return { ok: false, error: 'invalid_timeout' };

  let data;
  try {
    // patch 的 content 是**字符串化**的卡片 JSON，套一层再序列化。
    data = JSON.stringify({ content: JSON.stringify(card) });
  } catch {
    return { ok: false, error: 'invalid_card' };
  }
  if (data.length > MAX_CARD_CHARS) return { ok: false, error: 'card_too_large' };

  let result;
  try {
    result = await runCli([
      'api', 'PATCH', `/open-apis/im/v1/messages/${message_id}`,
      '--as', 'bot',
      '--data', data,
      '--json',
    ], { cliPath, timeoutMs, maxOutputChars: MAX_OUTPUT_CHARS });
  } catch (error) {
    result = {
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: error?.code === 'ETIMEDOUT' || error?.code === 'TIMEOUT',
      spawnErrorCode: error?.code === 'ENOENT' ? 'ENOENT' : null,
    };
  }
  if (result?.timedOut || result?.spawnErrorCode || result?.exitCode !== 0) {
    return { ok: false, error: classifyFailure(result) };
  }
  const parsed = parseCliJson(result.stdout);
  if (parsed && typeof parsed.code === 'number' && parsed.code !== 0) {
    return { ok: false, error: `api_${parsed.code}` };
  }
  return { ok: true };
}

/**
 * 用事件带回来的延迟更新 token 原地改一张已发送的卡片。
 *
 * 官方约束：token 30 分钟内有效、最多用 2 次，且必须提交**完整**新卡 JSON。
 * 更新失败不影响已经做出的审批决定，所以这里只返回结果，不抛错。
 */
export async function updateFeishuCard(input = {}, {
  runCli = executeLarkCli,
  cliPath = DEFAULT_LARK_CLI_PATH,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['token', 'card', 'open_ids'].includes(key))) {
    return { ok: false, error: 'invalid_input' };
  }
  const { token, card, open_ids } = input;
  if (typeof token !== 'string' || token.length === 0 || token.length > 4096 || /[\s\u0000-\u001f]/u.test(token)) {
    return { ok: false, error: 'invalid_token' };
  }
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    return { ok: false, error: 'invalid_card' };
  }
  if (open_ids !== undefined
    && (!Array.isArray(open_ids) || open_ids.some((id) => typeof id !== 'string' || !/^ou_[A-Za-z0-9_-]+$/u.test(id)))) {
    return { ok: false, error: 'invalid_open_ids' };
  }
  if (!validTimeout(timeoutMs)) return { ok: false, error: 'invalid_timeout' };

  let data;
  try {
    data = JSON.stringify({
      token,
      card: open_ids ? { ...card, open_ids } : card,
    });
  } catch {
    return { ok: false, error: 'invalid_card' };
  }
  if (data.length > MAX_CARD_CHARS) return { ok: false, error: 'card_too_large' };

  let result;
  try {
    result = await runCli([
      'api', 'POST', '/open-apis/interactive/v1/card/update',
      '--as', 'bot',
      '--data', data,
      '--json',
    ], { cliPath, timeoutMs, maxOutputChars: MAX_OUTPUT_CHARS });
  } catch (error) {
    result = {
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: error?.code === 'ETIMEDOUT' || error?.code === 'TIMEOUT',
      spawnErrorCode: error?.code === 'ENOENT' ? 'ENOENT' : null,
    };
  }
  if (result?.timedOut || result?.spawnErrorCode || result?.exitCode !== 0) {
    return { ok: false, error: classifyFailure(result) };
  }
  const parsed = parseCliJson(result.stdout);
  if (parsed && typeof parsed.code === 'number' && parsed.code !== 0) {
    return { ok: false, error: `api_${parsed.code}` };
  }
  return { ok: true };
}



/**
 * 核对一张「送达结果不明」的卡片到底发出去了没有。
 *
 * 背景：发卡时 lark-cli 超时，Bridge 只能把台账记成 `uncertain`——消息可能已经
 * 落到飞书，也可能没落。旧行为是「13 天到期前一律不许重发」，一次超时就等于把这个
 * report_key 锁死。这里提供两条只读核对路径：
 *
 *   1. 台账里有 `message_id`：直接按 ID 取消息详情，取到就是已送达。
 *   2. 没有 ID：翻这个 p2p 会话最近的消息，找标题和周期都对得上的那张卡。
 *      卡片只有本 bot 能往这个会话发，标题+周期足以认领同一个 report_key。
 *
 * 都核对不到就返回 `delivered: false` —— 由调用方决定重发，并在台账里记一次。
 */
export async function probeFeishuCardDelivery(input = {}, {
  runCli = executeLarkCli,
  cliPath = DEFAULT_LARK_CLI_PATH,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['message_id', 'title', 'period', 'chat_id', 'sent_after'].includes(key))) {
    return { ok: false, error: 'invalid_input' };
  }
  const { message_id: messageId, title, period, chat_id: chatId, sent_after: sentAfter } = input;
  if (!validTimeout(timeoutMs)) return { ok: false, error: 'invalid_timeout' };
  const run = async (args, limit = 8_000) => {
    try {
      const result = await runCli(args, { cliPath, timeoutMs: Math.min(timeoutMs, limit), maxOutputChars: MAX_OUTPUT_CHARS });
      if (result?.timedOut || result?.spawnErrorCode || result?.exitCode !== 0) {
        return { ok: false, error: classifyFailure(result) };
      }
      return { ok: true, json: parseCliJson(result.stdout) };
    } catch (error) {
      return { ok: false, error: classifyFailure({
        timedOut: error?.code === 'ETIMEDOUT' || error?.code === 'TIMEOUT',
        spawnErrorCode: error?.code === 'ENOENT' ? 'ENOENT' : null,
      }) };
    }
  };

  // 路径 1：按消息 ID 直取。
  if (typeof messageId === 'string' && /^om_[A-Za-z0-9_-]{1,200}$/u.test(messageId)) {
    const result = await run([
      'im', '+messages-mget', '--message-ids', messageId, '--as', 'bot', '--json',
    ]);
    if (result.ok) {
      const message = (result.json?.data?.messages || []).find((item) => item?.message_id === messageId);
      if (message && message.deleted !== true) {
        return {
          ok: true,
          delivered: true,
          method: 'message_id',
          message_id: messageId,
          message_app_link: safeAppLink(message.message_app_link) || null,
        };
      }
      // 取到了但明确不存在/已删除：可以安全重发。
      return { ok: true, delivered: false, method: 'message_id', reason: message ? 'message_deleted' : 'message_not_found' };
    }
    // 取不到（超时、权限、CLI 错误）不等于没发出去，交给会话扫描再判一次。
  }

  // 路径 2：翻会话最近消息，按卡片标题 + 周期认领同一张卡。
  if (typeof chatId === 'string' && /^oc_[A-Za-z0-9_-]{1,200}$/u.test(chatId) && title) {
    const result = await run([
      'im', '+chat-messages-list', '--chat-id', chatId, '--as', 'bot',
      '--page-size', '20', '--order', 'desc', '--no-reactions', '--json',
    ], 12_000);
    if (result.ok) {
      const cutoff = Number.isFinite(Date.parse(sentAfter || '')) ? Date.parse(sentAfter) : null;
      const wanted = [String(title), String(period || '')].filter(Boolean);
      const mine = (result.json?.data?.messages || []).filter((item) => {
        if (item?.deleted === true || item?.msg_type !== 'interactive') return false;
        const content = String(item?.content || '');
        if (!content.includes('<card')) return false;
        // 卡片渲染后的头部形如 <card title="日报 · 可编辑" subtitle="2026-12-04 · …">。
        if (!content.includes(`title="${wanted[0]}`)) return false;
        if (wanted[1] && !content.includes(wanted[1])) return false;
        // 只认本次发卡之后的消息，避免把同 key 的历史卡片当成本次结果。
        if (!cutoff) return true;
        const created = Date.parse(`${String(item?.create_time || '').replace(' ', 'T')}:00+08:00`);
        return !Number.isFinite(created) || created >= cutoff - 120_000;
      });
      if (mine.length) {
        const message = mine[0];
        return {
          ok: true,
          delivered: true,
          method: 'chat_scan',
          message_id: safeMessageId(message.message_id),
          message_app_link: safeAppLink(message.message_app_link) || null,
        };
      }
      return { ok: true, delivered: false, method: 'chat_scan', reason: 'not_in_recent_messages' };
    }
    return { ok: false, error: result.error || 'probe_unavailable' };
  }

  return { ok: false, error: 'no_probe_target' };
}

/**
 * 按消息 ID 反查它所在的会话 id。
 *
 * 机器人身份不能列 p2p 会话，但能按 message_id 取详情，详情里带 chat_id。
 * 报告卡片服务用它确认「本人私聊」的 chat_id，再去扫 ChatGPT 的日报素材消息。
 */
export async function resolveFeishuChatId(input = {}, {
  runCli = executeLarkCli,
  cliPath = DEFAULT_LARK_CLI_PATH,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['message_id'].includes(key))) {
    return { ok: false, error: 'invalid_input' };
  }
  const messageId = safeMessageId(input.message_id);
  if (!messageId) return { ok: false, error: 'invalid_message_id' };
  let result;
  try {
    result = await runCli([
      'im', '+messages-mget', '--message-ids', messageId, '--as', 'bot', '--json',
    ], { cliPath, timeoutMs: Math.min(timeoutMs, 8_000), maxOutputChars: MAX_OUTPUT_CHARS });
  } catch (error) {
    return {
      ok: false,
      error: classifyFailure({
        timedOut: error?.code === 'ETIMEDOUT' || error?.code === 'TIMEOUT',
        spawnErrorCode: error?.code === 'ENOENT' ? 'ENOENT' : null,
      }),
    };
  }
  if (result?.timedOut || result?.spawnErrorCode || result?.exitCode !== 0) {
    return { ok: false, error: classifyFailure(result) };
  }
  const json = parseCliJson(result.stdout);
  const message = (json?.data?.messages || []).find((item) => item?.message_id === messageId);
  const chatId = message?.chat_id;
  if (typeof chatId !== 'string' || !/^oc_[A-Za-z0-9_-]{1,200}$/u.test(chatId)) {
    return { ok: false, error: 'chat_id_not_found' };
  }
  return { ok: true, chat_id: chatId };
}

/** 机器人私聊里 ChatGPT 日报素材的固定首行标记。 */
export const CHATGPT_PUSH_MARKER = '【ChatGPT 今日成果】';

function messageCreateTime(item) {
  const raw = String(item?.create_time || '').trim();
  if (!raw) return null;
  const iso = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}:00+08:00`;
  const millis = Date.parse(iso);
  return Number.isFinite(millis) ? millis : null;
}

function messageText(item) {
  if (typeof item?.content !== 'string') return '';
  return item.content;
}

/**
 * 只读扫描机器人私聊，找出当天以「【ChatGPT 今日成果】」开头的消息。
 *
 * 为什么读消息而不只读 `log_work`：`log_work` 是 ChatGPT 主动调 Bridge 记账才有的；
 * 它每天 17:00 定时推的其实是飞书私聊里的一条消息。卡片说「今天未收到推送」时，
 * 必须把这条真实消息算进去，否则会误报。
 *
 * 只读、只扫本 bot 与本人这条 p2p 会话；`chat_id` 由调用方给（机器人身份无法列 p2p
 * 会话）。找不到会话或读取失败时返回 `pushed: null`，让卡片保持沉默，而不是假装没推。
 */
export async function readChatgptPushMessages(input = {}, {
  runCli = executeLarkCli,
  cliPath = DEFAULT_LARK_CLI_PATH,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some((key) => !['chat_id', 'day'].includes(key))) {
    return { ok: false, error: 'invalid_input' };
  }
  const { chat_id: chatId, day } = input;
  if (typeof chatId !== 'string' || !/^oc_[A-Za-z0-9_-]{1,200}$/u.test(chatId)) {
    return { ok: false, error: 'invalid_chat_id' };
  }
  const dayStart = typeof day === 'string' ? Date.parse(`${day}T00:00:00+08:00`) : NaN;
  const dayEnd = Number.isFinite(dayStart) ? dayStart + 24 * 60 * 60 * 1000 : NaN;
  if (!Number.isFinite(dayStart)) return { ok: false, error: 'invalid_day' };

  let result;
  try {
    // 会话里卡片正文很长，50 条原样拉下来会超过 CLI 输出上限而被截断成非 JSON。
    // 用 --jq 只取判定需要的字段，正文截到 600 字（标记在首行，够判断也够预览）。
    result = await runCli([
      'im', '+chat-messages-list', '--chat-id', chatId, '--as', 'bot',
      '--page-size', '50', '--order', 'desc', '--no-reactions', '--json',
      '--jq', '{messages: [.data.messages[] | {message_id, create_time, msg_type, deleted,'
        + ' content: ((.content // "") | .[0:600])}]}',
    ], { cliPath, timeoutMs: Math.min(timeoutMs, 12_000), maxOutputChars: 160_000 });
  } catch (error) {
    return {
      ok: false,
      error: classifyFailure({
        timedOut: error?.code === 'ETIMEDOUT' || error?.code === 'TIMEOUT',
        spawnErrorCode: error?.code === 'ENOENT' ? 'ENOENT' : null,
      }),
    };
  }
  if (result?.timedOut || result?.spawnErrorCode || result?.exitCode !== 0) {
    return { ok: false, error: classifyFailure(result) };
  }
  const json = parseCliJson(result.stdout);
  // --jq 的投影直接在根上给 {messages: [...]}；没走 jq 的旧构建仍是 data.messages。
  const messages = json?.messages || json?.data?.messages;
  if (!Array.isArray(messages)) return { ok: false, error: 'push_scan_invalid_response' };

  const matched = messages.filter((item) => {
    if (item?.deleted === true) return false;
    const created = messageCreateTime(item);
    if (created === null || created < dayStart || created >= dayEnd) return false;
    return messageText(item).trim().startsWith(CHATGPT_PUSH_MARKER);
  });

  return {
    ok: true,
    day,
    count: matched.length,
    pushed: matched.length > 0,
    message_ids: matched.map((item) => safeMessageId(item?.message_id)).filter(Boolean),
    // 只返回首行之后的正文预览，够起草方判断「这条是不是今天的素材」。
    previews: matched.map((item) => messageText(item).slice(0, 400)),
  };
}
