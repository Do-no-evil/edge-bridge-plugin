/**
 * ChatGPT 页面适配层：识别对话、读写输入框、判断是否正在生成、观察真实回复。
 *
 * 这一层只回答「页面现在是什么样」，不决定「要不要发」。是否投递、是否自动
 * 发送由后台按 Bridge 的权威状态决定。所有函数都返回事实，不返回结论：
 * 「按了发送」不等于「消息已送达」，「输入框清空了」更不等于「ChatGPT 回了」。
 *
 * 页面选择器（2026-11-19 / 11-23 在真实 ChatGPT 页面上核对）：
 *   .ProseMirror[contenteditable="true"]   composer
 *   button[data-testid="send-button"]      发送按钮（生成中会变成 stop-button）
 *   [data-talvt-turn-state]                一轮对话容器，complete 表示已结束
 *   [data-user-message-bubble]             用户消息气泡
 *   [data-response-body="<id>"]            assistant 回复体，属性值就是消息 ID
 */
(() => {
  const GUARD = '__bridgeReturnAdapterLoaded';
  if (globalThis[GUARD]) return;
  globalThis[GUARD] = true;

  const SEND_LABELS = ['发送', 'Send prompt', 'Send message', 'Send'];
  const STOP_LABELS = ['停止', 'Stop', 'Stop streaming'];
  const STOP_BUTTON = '[data-testid="stop-button"], [data-tid="stop-button"]';
  const RESPONSE_BODY = '[data-response-body]';
  const RESPONSE_ATTR = 'data-response-body';
  const USER_BUBBLE = '[data-user-message-bubble]';
  const TURN_STATE = '[data-talvt-turn-state]';
  const TALVT_ATTR = 'data-talvt-turn-state';
  const LANGUAGE_CLASS = /(?:^|\s)language-([A-Za-z0-9_+-]{1,40})(?:\s|$)/u;

  // ---- 对话识别 ----------------------------------------------------------

  function chatId() {
    try {
      const url = new URL(location.href);
      if (url.protocol !== 'https:' || !['chatgpt.com', 'www.chatgpt.com'].includes(url.hostname)) return null;
      const match = url.pathname.match(/^\/c\/([A-Za-z0-9_-]{8,128})\/?$/u);
      return match && !['__proto__', 'constructor', 'prototype'].includes(match[1]) ? match[1] : null;
    } catch {
      return null;
    }
  }

  // ---- 回传模板形状 ------------------------------------------------------
  //
  // 逐字比对留给后台：模板真值在 `return-template.mjs`，Bridge 也 import 同一份。
  // 这里只需要回答一个问题——「输入框里这段到底是不是我们自己的回传」——它同时
  // 决定「能不能覆盖草稿」和「能不能发送」。所以按八个固定行标签逐行判定：
  // 标签固定、内容可变。行标签必须与模板一致，测试盯着两边。
  const HEADER_RE = /^【Bridge (?:自动回传|执行提醒|待审查回传)】项目：[A-Za-z0-9._-]{1,80}，任务：[A-Za-z0-9_-]{6,120}。(\n|$)/u;
  const LINE_LABELS = [
    '1 目标：', '2 执行者：', '3 结果：', '4 交付物：',
    '5 失败信息：', '6 未完成项：', '7 上一轮：', '8 下一步：',
  ];
  const REVIEW_TAIL = /^8 下一步：[\s\S]*get_task[\s\S]*bridge-review/u;

  /**
   * 输入框里的正文按「非空行」比对。
   *
   * 真实页面里 ProseMirror 把每一行渲染成独立段落，`innerText` 读回来每个段落
   * 之间都夹一个空行：模板 9 行读出来是 17 行。按行数严格等于 9 判定，会把
   * 扩展自己刚写进去的回传判成「不是回传」——于是它既不肯覆盖（当成用户草稿），
   * 也不肯提交（没有可提交的草稿），事件永远停在 prepared。这是实测到的
   * 卡死路径，不是猜测。
   *
   * 空行在正文里没有语义，模板也从不使用空行，所以忽略它们是安全的；行标签
   * 顺序、条数与末行要求仍然逐条校验。
   */
  function bodyLines(text) {
    return String(text).replace(/\r\n?/gu, '\n').split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }

  // 精简格式（communication-compact-r1）的中间行标签：目的/结果/异常。
  // 两种格式的身份行相同；精简格式行数不定（2–6 个非空行），末行仍须是
  // 固定机器行（普通末行以「8 下一步：」开头；审查版额外要求 bridge-review）。
  // r2：精简正文行标签（成果/遗留为 r2 改名，结果/异常为 r1 历史正文兼容）；
  // 「成果」可带括注（成果（Agent 自报，未独立核实）：…）。
  const COMPACT_LINE_RE = /^(目的|成果|结果|遗留|异常)(（[^）]*）)?：/u;
  const FINAL_LINE_PREFIX = '8 下一步：';

  function isReturnShape(text) {
    if (typeof text !== 'string' || !HEADER_RE.test(text)) return false;
    const lines = bodyLines(text);
    const isReviewHeader = lines[0].startsWith('【Bridge 待审查回传】');
    // 精简格式：身份行 + 1–4 行自然正文。r2 起普通精简没有固定末行；
    // r1 过渡期正文带「8 下一步：」末行，同样接受。审查版仍必须以
    // 固定审查契约行收尾（REVIEW_TAIL）。
    if (lines.length >= 2 && lines.length <= 6 && !lines[1].startsWith('1 目标：')) {
      const finalLine = lines[lines.length - 1];
      const isFinalLine = finalLine.startsWith(FINAL_LINE_PREFIX);
      const middle = isFinalLine ? lines.slice(1, -1) : lines.slice(1);
      if (middle.length === 0) return false;
      for (const line of middle) {
        if (!COMPACT_LINE_RE.test(line)) return false;
      }
      if (isReviewHeader) return isFinalLine && REVIEW_TAIL.test(finalLine);
      return true;
    }
    // 旧八项格式：原样校验。
    if (lines.length !== 9) return false;
    for (let index = 0; index < LINE_LABELS.length; index += 1) {
      if (!lines[index + 1].startsWith(LINE_LABELS[index])) return false;
    }
    if (isReviewHeader) return REVIEW_TAIL.test(lines[8]);
    return true;
  }

  /**
   * 输入框里这段正文是不是**这一条**回传。
   *
   * `isReturnShape` 只回答「是不是 Bridge 的回传模板」，回答不了「是哪一条」。
   * 实测页面上会留着一份上一轮的回传草稿（上一轮没发出去、或页面刷新后恢复），
   * 只按形状判断就会把那条旧回传当成这一条的草稿提交出去——发错一条，且
   * 这一条仍然没发。所以「只补提交」这条路必须逐字比对（忽略空白）。
   */
  function sameDraft(text, expected) {
    if (typeof text !== 'string' || typeof expected !== 'string') return false;
    const left = squeezeAll(text);
    const right = squeezeAll(expected);
    return Boolean(left) && left === right;
  }

  // ---- composer ----------------------------------------------------------

  const EDITOR_CANDIDATES = 'div.ProseMirror[contenteditable="true"], [contenteditable="true"][role="textbox"], [data-testid="prompt-textarea"], textarea[placeholder]';

  /**
   * 找用户真正的输入框。
   *
   * 真实页面上同时挂着多个 `div.ProseMirror[contenteditable="true"]`：一个隐藏、
   * 一个可见，**还有一个是整条对话正文的渲染容器**。2026-11-25 实测：那个容器
   * 在布局里（`getClientRects().length === 1`，top −5121、高 5408），所以「只挑
   * 可见的」照样选错。选错之后读回来的是整段对话正文：不是回传模板 → 当成用户
   * 草稿 → 既不覆盖也不提交，事件永远停在 prepared 并占住队首。这是实测到的
   * 卡死路径。
   *
   * 结构判据比可见性可靠：真正的 composer 一定在自己的 `form` 里，那个 form 里
   * 有发送按钮；对话正文容器不在任何 form 内。所以优先级是
   * 「在 form 里的」>「在布局中的」> 第一个候选（测试替身、隐藏窗口保持旧行为）。
   */
  function findEditor(documentRef = document) {
    const candidates = [...documentRef.querySelectorAll(EDITOR_CANDIDATES)];
    if (candidates.length === 0) return null;
    const rendered = (element) => {
      try {
        const rects = element?.getClientRects?.();
        return Boolean(rects && rects.length > 0);
      } catch { return false; }
    };
    const inForm = (element) => {
      try {
        return Boolean(element?.closest?.('form'));
      } catch { return false; }
    };
    const composer = candidates.find((element) => inForm(element) && rendered(element))
      || candidates.find(inForm);
    if (composer) return composer;
    return candidates.find(rendered) || candidates[0];
  }

  function readEditor(editor) {
    if (!editor) return '';
    if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) return editor.value;
    return editor.innerText ?? '';
  }

  /**
   * 是否正在生成。
   *
   * 只看「在布局中」的停止按钮：真实页面整轮结束之后，停止按钮仍然留在 DOM 里，
   * 只是不可见（实测 `getClientRects().length === 0`）。按存在性判断会让一条已经
   * 结束的对话永远显示「生成中」，投递被无限推迟——这是实测到的卡死原因之一。
   */
  function isStreaming(documentRef = document) {
    const rendered = (element) => {
      try { return Boolean(element?.getClientRects?.()?.length); } catch { return false; }
    };
    const stops = [...documentRef.querySelectorAll(`${STOP_BUTTON}, button`)];
    if (stops.some((button) => STOP_BUTTON.split(', ').some((selector) => button.matches?.(selector))
      && rendered(button))) return true;
    return stops.some((button) => rendered(button)
      && STOP_LABELS.includes((button.getAttribute('aria-label') || '').trim()));
  }

  /**
   * 找发送按钮。优先取「和输入框同一个 form」里的那个。
   *
   * 真实页面上发送按钮没有 `data-testid`，只能按 aria-label 找；页面又同时挂着
   * 对话正文容器与 composer，按 label 全页扫描可能扫到别处的按钮。用 composer
   * 所在的 form 收窄范围，剩下的判断才是「这个按钮是不是发送」。
   */
  function findSendButton(documentRef = document) {
    const rendered = (element) => {
      try { return Boolean(element?.getClientRects?.()?.length); } catch { return false; }
    };
    const isSendLabel = (button) => {
      const label = (button.getAttribute?.('aria-label') || '').trim();
      return SEND_LABELS.some((candidate) => label === candidate || label.startsWith(candidate));
    };
    let scope = documentRef;
    try {
      const form = findEditor(documentRef)?.closest?.('form');
      if (form) scope = form;
    } catch { /* 取不到 form 就退回全页 */ }
    const direct = scope.querySelector?.('button[data-testid="send-button"]')
      || documentRef.querySelector('button[data-testid="send-button"]')
      || documentRef.querySelector('button[data-testid="composer-send-button"]');
    if (direct) return direct;
    const matches = [...(scope.querySelectorAll?.('button') || [])].filter(isSendLabel);
    if (matches.length > 0) return matches.find(rendered) || matches[0];
    const anywhere = [...documentRef.querySelectorAll('form button, button')].filter(isSendLabel);
    // 页面同时挂着隐藏与可见两套输入区时，可见的那一个才是用户眼前的。
    return anywhere.find(rendered) || anywhere[0] || null;
  }

  /**
   * 写入编辑器。ProseMirror 只认真实的编辑事件：直接改 textContent 会在下一次
   * 渲染时被清掉，所以走 `execCommand`，让框架自己收到 beforeinput/input。
   */
  function writeEditor(editor, text) {
    editor.focus();
    if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(editor), 'value')?.set;
      setter?.call(editor, text);
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      return;
    }
    if (!editor.isContentEditable) throw new Error('editor_not_editable');
    const selection = globalThis.getSelection?.();
    selection?.removeAllRanges();
    const range = document.createRange();
    range.selectNodeContents(editor);
    selection?.addRange(range);
    document.execCommand('delete');
    document.execCommand('insertText', false, text);
  }

  function clearEditor(documentRef = document) {
    const editor = findEditor(documentRef);
    if (!editor) return false;
    try {
      writeEditor(editor, '');
      return !readEditor(editor).trim();
    } catch { return false; }
  }

  /** 把回传正文填进空输入框。输入框里已有任何内容都拒绝覆盖。 */
  function fillDraft(text, documentRef = document) {
    const editor = findEditor(documentRef);
    if (!editor) return { status: 'unavailable', reason: 'composer_missing' };
    if (readEditor(editor).trim()) return { status: 'blocked', reason: 'composer_not_empty' };
    try {
      writeEditor(editor, text);
    } catch {
      return { status: 'failed', reason: 'composer_write_failed' };
    }
    // 回读比对按非空行：ProseMirror 会在段落之间渲染空行，逐字比较永远不等。
    const readBack = bodyLines(readEditor(editor));
    const expected = bodyLines(text);
    const same = readBack.length === expected.length
      && readBack.every((line, index) => line === expected[index]);
    return same ? { status: 'filled', editor } : { status: 'filled', editor, unverified: true };
  }

  /**
   * 点发送并等到输入框真的空掉。
   *
   * 这只是「点了按钮」的回执：输入框空掉可能因为消息发出去了，也可能因为
   * ChatGPT 正在生成、页面把按钮换成了「停止」而输入框被清空。真正的送达证据
   * 是下面 `confirmSent` 在页面上找到这条用户消息，两步必须都成立。
   */
  async function submit(editor, documentRef = document) {
    const button = findSendButton(documentRef);
    if (!button || button.disabled) return { status: 'unknown', reason: 'send_control_unavailable' };
    button.click();
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (!readEditor(editor).trim()) return { status: 'clicked' };
    }
    return { status: 'unknown', reason: 'send_result_unknown' };
  }

  // ---- 发送证据 ----------------------------------------------------------

  function squeezeAll(text) {
    return String(text || '').replace(/\s+/gu, '');
  }

  /**
   * 回传的身份：第一行的项目 + 任务 ID。
   *
   * 同一项目里连续几轮回传，第一行到任务号前几位为止完全一样
   * （`【Bridge自动回传】项目：aionui-project-797cfd1b19，任务：task_20261126010`），
   * 恰好落在「前 60 个字符」的兜底匹配范围内。于是每一条事件都会同时命中
   * 所有轮次的气泡，`ours` 取最后一轮，第二轮的回复就被记成了第三轮那条。
   * 2026-11-26 三轮真实回传里 R2、R3 记到同一个 reply_message_id 就是这个原因。
   * 任务 ID 是本项目内唯一能区分轮次的字段，身份行是唯一可用的判别式。
   */
  function identityOf(sentText) {
    const match = squeezeAll(sentText)
      .match(/^【Bridge(?:自动回传|执行提醒|待审查回传)】项目：[A-Za-z0-9._-]{1,80}，任务：[A-Za-z0-9_-]{6,120}。/u);
    return match ? match[0] : null;
  }

  /**
   * 「这段正文是不是我们这条消息」的判定。
   *
   * 能拿到身份行时只认身份行：身份行带着唯一的任务 ID，页面渲染的换行差异也
   * 压不掉它。拿不到身份行（不是本扩展写的回传）才退回正文比对，保留原来的
   * 前缀容错。
   */
  function matcherFor(sentText) {
    const identity = identityOf(sentText);
    if (identity) return (text) => squeezeAll(text).includes(identity);
    const needle = squeezeAll(sentText).slice(0, 120);
    const head = needle.slice(0, 60);
    return (text) => {
      const body = squeezeAll(text);
      return Boolean(needle) && (body.includes(needle) || (head.length > 20 && body.includes(head)));
    };
  }

  /** 页面上是否已经出现我们这条回传（按正文匹配，不按条数：列表会虚拟化）。 */
  function messageSeen({ baseline, sentText } = {}, documentRef = document) {
    if (!squeezeAll(sentText)) return { user_seen: false, message_id: null, reply_seen: false, reply_complete: false, reply_message_id: null };
    const matches = matcherFor(sentText);
    const turns = readTurns(documentRef);
    const ours = turns.filter((turn) => turn.users.some(matches));
    const ourTurn = ours[ours.length - 1] || null;
    if (!ourTurn) {
      return { user_seen: false, message_id: null, reply_seen: false, reply_complete: false, reply_message_id: null };
    }
    const known = new Set(Array.isArray(baseline?.assistantIds) ? baseline.assistantIds : []);
    const own = ourTurn.replies.filter((reply) => !known.has(reply.messageId) && reply.text.length > 0);
    const target = own[0] || null;
    // 用户气泡的 message id 只有裸气泡上有；容器里的取容器自己的那一轮 id。
    let messageId = null;
    for (const el of documentRef.querySelectorAll(USER_BUBBLE)) {
      if (matches(el.innerText)) { messageId = messageIdOf(el); break; }
    }
    return {
      user_seen: true,
      message_id: messageId,
      reply_seen: Boolean(target),
      reply_complete: Boolean(target && ourTurn.complete && !isStreaming(documentRef)),
      reply_message_id: target?.messageId || null,
    };
  }

  /**
   * 等页面把这条回传渲染成一条用户消息。
   *
   * ChatGPT 在生成回复时把发送按钮换成「停止」，点它不会发送，输入框却可能
   * 被清空；页面也可能在提交后几秒才插入气泡。所以既不能凭输入框清空算送达，
   * 也不能在点上按钮的瞬间就断言没送达——最多等一段时间再看页面。
   */
  async function confirmSent({ baseline, sentText } = {}, documentRef = document, { timeoutMs = 8000, pollMs = 250 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let fact = messageSeen({ baseline, sentText }, documentRef);
    while (!fact.user_seen && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      fact = messageSeen({ baseline, sentText }, documentRef);
    }
    return fact;
  }

  // ---- 回复观察 ----------------------------------------------------------

  function normalize(text) {
    return String(text || '').replace(/\s+/gu, ' ').trim();
  }

  function squeeze(text) {
    return String(text || '').replace(/\s+/gu, '');
  }

  /** 正文保留换行：审查结论是末尾的代码块，压成单行就解析不出来了。 */
  function preserveLines(text) {
    return String(text || '').replace(/\r\n?/gu, '\n').trim();
  }

  function readCodeBlocks(body) {
    if (typeof body.querySelectorAll !== 'function') return [];
    const out = [];
    for (const code of body.querySelectorAll('pre code')) {
      const className = typeof code.getAttribute === 'function' ? (code.getAttribute('class') || '') : '';
      const language = (LANGUAGE_CLASS.exec(className) || [])[1] || null;
      const text = preserveLines(code.innerText ?? '');
      if (text) out.push({ language, text: text.slice(0, 12_000) });
    }
    return out;
  }

  /**
   * 一轮对话 = 容器 + 其中的用户气泡 + assistant 回复。
   * 容器外的用户气泡（回复还没出现）也算一轮，这样 user_seen 不会漏。
   */
  function readTurns(documentRef = document) {
    const turns = [];
    for (const state of documentRef.querySelectorAll(TURN_STATE)) {
      const replies = [...state.querySelectorAll(RESPONSE_BODY)]
        .map((body) => ({
          messageId: body.getAttribute(RESPONSE_ATTR),
          text: preserveLines(body.innerText),
          codeBlocks: readCodeBlocks(body),
        }))
        .filter((reply) => reply.messageId && /^[A-Za-z0-9-]{8,64}$/u.test(reply.messageId));
      turns.push({
        users: [...state.querySelectorAll(USER_BUBBLE)].map((el) => normalize(el.innerText)).filter(Boolean),
        replies,
        complete: state.getAttribute(TALVT_ATTR) === 'complete',
      });
    }
    for (const el of documentRef.querySelectorAll(USER_BUBBLE)) {
      if (typeof el.closest === 'function' && el.closest(TURN_STATE)) continue;
      const text = normalize(el.innerText);
      if (text) turns.push({ users: [text], replies: [], complete: false });
    }
    return turns;
  }

  function snapshot(documentRef = document) {
    const ids = [];
    for (const turn of readTurns(documentRef)) for (const reply of turn.replies) ids.push(reply.messageId);
    return {
      userCount: documentRef.querySelectorAll(USER_BUBBLE).length,
      assistantIds: ids,
      at: Date.now(),
    };
  }

  function messageIdOf(el) {
    const direct = el.getAttribute?.('data-message-id');
    if (direct && /^[A-Za-z0-9-]{8,64}$/u.test(direct)) return direct;
    const turn = typeof el.closest === 'function' ? el.closest(TURN_STATE) : null;
    const fromTurn = turn?.getAttribute?.('data-message-id');
    return fromTurn && /^[A-Za-z0-9-]{8,64}$/u.test(fromTurn) ? fromTurn : null;
  }

  /**
   * 用户消息的当前状态：条数、最后一条的正文与消息 ID。
   *
   * 只回答「用户那边多了什么」，不判断是不是用户本人打的——页面分不清「人手
   * 输入」和「脚本填进去再点发送」，那一步由入口层按自己投递过的正文比对。
   * 条数会因为消息列表虚拟化而变少，所以「多了」的判据同时看条数与最后一条
   * 的 ID，由调用方决定用哪个。
   *
   * `lastAnchored` 是页面几何事实：最后一条用户气泡不在视口下方。用户往上翻
   * 历史时，列表是反序虚拟化的，DOM 里「最后一条」会换成更靠后、位于视口下方
   * 的消息——那是滚动造成的，不是新消息。反过来，刚发出的气泡被流式回复顶到
   * 视口上方是正常情形，不能因此判成「不在看」，所以只排除「在下方」。
   */
  function userSignature(documentRef = document) {
    const bubbles = documentRef.querySelectorAll(USER_BUBBLE);
    const last = bubbles.length ? bubbles[bubbles.length - 1] : null;
    let anchored = false;
    try {
      const rect = last?.getBoundingClientRect?.();
      const viewportHeight = Number(globalThis.innerHeight) || 0;
      anchored = Boolean(rect && viewportHeight > 0 && rect.top < viewportHeight + 8);
    } catch {
      anchored = false;
    }
    return {
      count: bubbles.length,
      lastId: last ? messageIdOf(last) : null,
      lastText: last ? normalize(last.innerText).slice(0, 200) : '',
      // 原始换行版本留给「这是不是我们自己写的回传」判定：回传模板按行匹配，
      // 压成单行就永远对不上。
      lastRaw: last ? preserveLines(last.innerText).slice(0, 4_000) : '',
      lastAnchored: anchored,
    };
  }

  /**
   * 观察一次，返回事实：
   *   userSeen       我们这条消息是否真的成为一条用户消息
   *   replySeen      是否出现基线之后、属于这一轮的新回复
   *   replyComplete  该回复是否已结束（容器 complete 且不在流式中）
   *
   * 用户消息按文本比对而不是按条数：ChatGPT 的消息列表是虚拟化的，滚出视口的
   * 节点会被回收，条数可能不变甚至变少。归属按容器判断，不按「最新一条回复」：
   * 同时连着多轮时后者会把后一轮的回复记到前一条事件上。容器自己的定位同样
   * 不能靠正文前缀——同项目连续多轮的前缀是相同的，只能认第一行里的任务 ID。
   */
  function observe({ baseline, sentText, startedAt = 0 } = {}, documentRef = document) {
    const hasBaseline = Boolean(baseline && Array.isArray(baseline.assistantIds));
    if (!hasBaseline) {
      // 没有基线就分不清历史和本次，一律不下结论。
      return {
        baseline_missing: true,
        user_seen: false,
        reply_seen: false,
        reply_complete: false,
        reply_message_id: null,
        reply_text: null,
        reply_code_blocks: [],
        streaming: isStreaming(documentRef),
        observed_at: new Date().toISOString(),
      };
    }
    const known = new Set(baseline.assistantIds);
    const needle = squeeze(sentText);
    const matches = matcherFor(sentText);
    const turns = readTurns(documentRef);
    const ours = needle ? turns.filter((turn) => turn.users.some(matches)) : [];
    const ourTurn = ours[ours.length - 1] || null;
    const userSeen = needle
      ? Boolean(ourTurn)
      : documentRef.querySelectorAll(USER_BUBBLE).length > (Number(baseline.userCount) || 0);
    const own = ourTurn
      ? ourTurn.replies.filter((reply) => !known.has(reply.messageId) && reply.text.length > 0)
      : [];
    const target = own[0] || null;
    return {
      baseline_missing: false,
      user_seen: userSeen,
      reply_seen: Boolean(target),
      reply_complete: Boolean(target && ourTurn.complete && !isStreaming(documentRef)),
      reply_message_id: target?.messageId || null,
      reply_text: target ? target.text.slice(0, 12_000) : null,
      reply_code_blocks: target ? (target.codeBlocks || []) : [],
      streaming: isStreaming(documentRef),
      observed_at: new Date().toISOString(),
      ...(startedAt ? { elapsed_ms: Date.now() - startedAt } : {}),
    };
  }

  globalThis.BridgeChatGpt = {
    chatId,
    isReturnShape,
    sameDraft,
    findEditor,
    findSendButton,
    readEditor,
    isStreaming,
    fillDraft,
    clearEditor,
    submit,
    confirmSent,
    messageSeen,
    snapshot,
    userSignature,
    observe,
    readTurns,
    normalize,
  };
})();
