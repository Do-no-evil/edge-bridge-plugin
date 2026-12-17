/**
 * 扩展内部唯一的协议定义：消息类型、对话 ID 识别、回传事件结构校验。
 *
 * 后台、弹窗、设置页都从这里取，不各写一份。页面里的内容脚本是普通脚本、
 * 不能 import，它用的四个消息名由 `content-name` 测试盯着与这里一致。
 *
 * 回传正文的模板从 `return-template.mjs` 来——那份 Bridge 也 import。扩展不
 * 重算正文，只校验结构。
 */
import { isReturnMessage } from '../return-template.mjs';

export { isReturnMessage };

export const BRIDGE_URL = 'http://127.0.0.1:8766';

export const PAGE_MESSAGE = {
  PING: 'BRIDGE_PING',
  READY: 'BRIDGE_READY',
  OBSERVE: 'BRIDGE_OBSERVE',
  DELIVERY: 'BRIDGE_DELIVERY',
  /**
   * 后台 → 内容脚本：正文上一轮已经写进输入框（事件停在 prepared），这次只补
   * 「点发送并等页面确认」这一步。
   *
   * 不重新写一遍正文：重写会在用户正看着的输入框里掀一次内容，也可能把用户
   * 手工补的字覆盖掉。页面若已没有那份草稿（刷新、被清空），后台会退回全新
   * 投递，不会因此发出第二条消息。
   */
  SUBMIT_DRAFT: 'BRIDGE_SUBMIT_DRAFT',
  /**
   * 后台 → 内容脚本：立即按页面真实可见性重报一次 presence。
   *
   * 别的对话的绑定刚被解除时，那个标签页不能继续按上一轮的认知投递。页面自己
   * 知道自己是可见还是后台，所以由它重报，而不是后台替它声明。
   */
  REFRESH: 'BRIDGE_REFRESH',
  /**
   * 后台 → 内容脚本：在这条对话的页面里取一份 ChatGPT 生成文件的原字节
   * （generated-file-import-r1）。字节留在页面里，回一个短时句柄；后台再用
   * READ_GENERATED 分块读走、RELEASE_GENERATED 释放——单条消息不扛整个文件。
   */
  FETCH_GENERATED: 'BRIDGE_FETCH_GENERATED',
  READ_GENERATED: 'BRIDGE_READ_GENERATED',
  RELEASE_GENERATED: 'BRIDGE_RELEASE_GENERATED',
};

/** 弹窗 / 设置页 → 后台。 */
export const UI_MESSAGE = {
  STATE: 'state',
  OVERVIEW: 'overview',
  CONVERSATIONS: 'conversations',
  /**
   * 全局绑定管理：Bridge 台账里当前有效的全部绑定。
   *
   * 和上面那条单对话状态分开：弹窗打开时当前标签可能根本不在一条 ChatGPT
   * 对话上，绑定列表照样要能看、能解。
   */
  BINDINGS: 'bindings',
  /** 解除任意一条绑定（按那条绑定的 ChatGPT 对话 ID），不必切到原网页。 */
  UNBIND_ANY: 'unbind-any',
  /**
   * 可作为 Mika 执行目标的 Multica issue 列表。
   *
   * 扩展自己没有任何 Multica 凭据；这条请求打到 Bridge，由 Bridge 用它的
   * profile 去查。`refresh` 为 true 时绕过 Bridge 的短缓存。
   */
  MIKA_TARGETS: 'mika-targets',
  /**
   * 新建一条 issue 并把它作为 Mika 目标绑定到当前对话。
   *
   * 建单与绑定是两个动作：先 `POST /v1/mika-targets` 拿到 issue，再用既有的
   * `POST /v1/bindings` 绑上。两步都在后台完成，弹窗只发一次消息——中途失败
   * 时后台会如实说明「建出来了但没绑上」，绝不让用户以为已经绑好。
   */
  CREATE_MIKA_TARGET: 'create-mika-target',
  /** 打开某条绑定的 ChatGPT 原始对话；没有标签页就新建一个。 */
  OPEN_CONVERSATION: 'open-conversation',
  CONNECT: 'connect',
  CONNECT_COMPLETE: 'connect-complete',
  REVOKE_DEVICE: 'revoke-device',
  BIND: 'bind',
  UNBIND: 'unbind',
  PATCH_BINDING: 'patch-binding',
  PRESENCE: 'presence',
  /**
   * 内容脚本 → 后台：用户在这条对话里亲手发了一条消息。
   *
   * 和 presence 是两件事：presence 说「哪个标签可见」，这条说「有人在这条
   * 对话里按了发送」。工具调用与用户按下发送之间可以差几十秒，期间用户可能
   * 已经切走，所以派发身份优先看这条，presence 只作辅助证据。
   */
  USER_TURN: 'user-turn',
  /**
   * 内容脚本 → 后台：页面标题变了（或首次读到）。
   *
   * 标题只有浏览器知道。后台收集后上报 Bridge，绑定管理里显示的是页面上真实
   * 那一行字，不是模型或项目名猜出来的。
   */
  PAGE_TITLE: 'page-title',
  /**
   * 内容脚本 → 后台：这条对话刚从「生成中」变成「生成结束」。
   *
   * 只在真正的 true→false 那一刻发一次，不是轮询。后台收到后唤醒既有的
   * single-flight 投递循环，把「等 ChatGPT 说完」这段从最多一个闹钟周期
   * （60 秒）压到一两秒。2026-11-26 实测：同一对话连续六条回传的送达间隔
   * 118–176 秒，其中 120.7 秒纯粹是这一个等待（诊断 13 次
   * `policy_decided/deferred/chatgpt_still_streaming`）。
   *
   * 它不改变任何投递判定：唤醒后走的是同一条 `run()`，页面仍会自己回答
   * 「现在能不能发」。拿不到可靠状态时不发这条消息，退回原有每分钟轮询。
   */
  PAGE_IDLE: 'page-idle',
  KILL_SWITCH: 'kill-switch',
  DIAGNOSTICS: 'diagnostics',
  /**
   * 扩展页面 → 后台：把用户在文件选择器里亲手选中的附件传给 Bridge。
   *
   * 字节来源只有扩展页面的 <input type="file">——「精确指定」由浏览器选择器
   * 保证，后台不扫描磁盘、不猜路径。附件字节经这条消息从页面进入后台，
   * 再由后台按 Bridge 上传台账分块提交（attachment-transfer-r1）。
   */
  UPLOAD_ATTACHMENT: 'upload-attachment',
};

/** 后台接受的消息类型。内容脚本与扩展页面共用这一条通道。 */
export const MESSAGE_TYPES = new Set(Object.values(UI_MESSAGE));

const PROJECT_RE = /^[A-Za-z0-9._-]{1,80}$/u;
const TASK_RE = /^[A-Za-z0-9_-]{6,120}$/u;

export function isProjectKey(value) {
  return typeof value === 'string' && PROJECT_RE.test(value);
}

export function isTaskId(value) {
  return typeof value === 'string' && TASK_RE.test(value);
}

/**
 * 从标签页 URL 取出 ChatGPT 对话 ID。
 *
 * 只认 `https://chatgpt.com/c/<id>` 这种形态：别的路径（首页、项目页、分享页）
 * 没有稳定的对话标识，拿它去绑定只会绑错。`__proto__` 之类排除掉，因为对话
 * ID 会被当作对象键。
 */
export function chatConversationId(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:' || !['chatgpt.com', 'www.chatgpt.com'].includes(url.hostname)) return null;
    const match = url.pathname.match(/^\/c\/([A-Za-z0-9_-]{8,128})\/?$/u);
    return match && !['__proto__', 'constructor', 'prototype'].includes(match[1]) ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * 回传事件的结构校验。
 *
 * 正文由 Bridge 生成（facts 只有它手里有），扩展这边核对的是「这条事件确实是
 * 发给这个对话、这个项目、这个任务的」，以及正文形状符合共享模板。不重算正文：
 * 重算必然与 Bridge 那份逐字不同，那条回传就永远送不出去。
 */
export function validateReturnEvent(event, chatId, matchesTemplate = isReturnMessage) {
  return Boolean(event
    && event.chatgpt_conversation_id === chatId
    && typeof event.event_id === 'string'
    && /^br_evt_[a-f0-9]{32}$/u.test(event.event_id)
    && isTaskId(event.task_id)
    && isProjectKey(event.project_key)
    && matchesTemplate(event.message, event.project_key, event.task_id));
}

/**
 * 投递台账里代表「不用再看这条事件」的状态。
 *
 * `prepared` 不在内：它只说明正文写进了输入框、还没提交。打开自动发送之后，
 * 同一份草稿要能被接着提交；页面把草稿丢了则退回全新投递。把它当成终点，
 * 事件会永远卡住，还挡住这条对话后面所有排队的事件。
 */
export function isTerminalDelivery(status) {
  return ['sent', 'skipped', 'uncertain', 'needs_attention'].includes(status);
}
