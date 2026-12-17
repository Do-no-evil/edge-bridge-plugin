/**
 * 页面 → 后台的消息入口：presence 心跳、投递、观察、探活。
 *
 * 这一层只做转发与状态检查，不判断该不该投递。「能不能发」由后台根据 Bridge
 * 的权威状态决定，「现在页面能不能发」由这里如实回答。
 */
(() => {
  const GUARD = '__bridgeReturnEntryLoaded';
  if (globalThis[GUARD]) return;
  globalThis[GUARD] = true;

  const adapter = globalThis.BridgeChatGpt;
  if (!adapter) return;

  // 发送前拍的基线。发送后只有「基线之后新出现的、属于我们那一轮的回复」
  // 才算数，否则历史消息会被当成本次结果。
  let pendingBaseline = null;
  // 本页已经处理过的最后一条事件。后台有投递台账，但它只在拿到页面回执之后
  // 才写；service worker 在收到回执前被回收、或回执超时，重试就会把同一条
  // 回传再发一遍。页面这一层也记住自己做过什么，同一条事件不再重复写入。
  let lastEvent = null;

  function reportPresence(visibleOverride) {
    const conversationId = adapter.chatId();
    if (!conversationId) return;
    try {
      chrome.runtime.sendMessage({
        type: 'presence',
        conversationId,
        visible: visibleOverride ?? document.visibilityState === 'visible',
      }, () => void chrome.runtime.lastError);
    } catch {}
  }

  reportPresence();
  // 20 秒心跳：Bridge 用它判断「这次调用来自哪条对话」。
  setInterval(() => reportPresence(), 20_000);
  // 可见性变化立即补报。20 秒的窗口里旧标签仍被记成「可见」，Bridge 看到两条
  // 都可见就只能拒绝派发——用户刚切过来问一句就被判成「无法确定来自哪条」。
  let lastVisible = document.visibilityState === 'visible';
  document.addEventListener('visibilitychange', () => {
    const visible = document.visibilityState === 'visible';
    if (visible === lastVisible) return;
    lastVisible = visible;
    reportPresence(visible);
  });
  // 关标签时主动声明「我不在看了」：否则 Bridge 要等可见性自己过期。
  globalThis.addEventListener?.('pagehide', () => reportPresence(false));

  // ---- 页面标题 ----------------------------------------------------------
  //
  // ChatGPT 的标题只有页面自己知道（标签上那一行字）。绑定管理要显示「这条
  // 绑定对应的是哪条对话」，用页面真正的标题，不用项目名或模型猜。标题可能
  // 在首条回复生成后才变成有意义的内容（生成中是「ChatGPT」），所以按值变化
  // 上报，不按时间轮询。
  let lastTitle = null;
  function reportTitle() {
    const conversationId = adapter.chatId();
    if (!conversationId) return;
    const title = typeof document.title === 'string' ? document.title.trim().slice(0, 200) : '';
    if (!title || title === lastTitle) return;
    lastTitle = title;
    try {
      chrome.runtime.sendMessage({
        type: 'page-title',
        conversationId,
        title,
      }, () => void chrome.runtime.lastError);
    } catch {}
  }
  reportTitle();
  // 单页应用切换对话时 document.title 会换成新对话的标题；轮询比 MutationObserver
  // 便宜，且这一步不参与任何投递判定。
  setInterval(reportTitle, 5_000);

  // ---- 用户输入事件 ------------------------------------------------------
  //
  // presence 说的是「哪个标签可见」，工具调用和用户按下发送之间可以差几十秒，
  // 用户完全可能在这期间切到另一条对话。用户消息才是这次调用的因果上游，所以
  // 这条通道单独上报「此刻有人在这条对话里发了消息」。同一条消息只报一次，
  // 并跳过我们自己写进去的回传正文（那也是用户气泡）。
  let lastUser = adapter.userSignature();
  // 刚投递完的那几秒里出现的气泡是我们自己的消息，不是用户输入。
  let selfDeliveryUntil = 0;
  let lastReported = null;
  // 记录基线属于哪条对话：ChatGPT 是单页应用，切换对话不重新加载页面。切过去
  // 之后气泡条数会变，若拿旧基线比就会把「换了一条对话」当成「用户刚发了一条」，
  // 把派发身份指到用户根本没输入过的地方。
  let baselineChatId = adapter.chatId();

  function reportUserTurn() {
    const conversationId = adapter.chatId();
    if (!conversationId) return;
    if (conversationId !== baselineChatId) {
      baselineChatId = conversationId;
      lastUser = adapter.userSignature();
      lastReported = null;
      return;
    }
    const signature = adapter.userSignature();
    const previous = lastUser;
    if (!signature.lastText || signature.count === 0) {
      lastUser = signature;
      return;
    }
    const grew = signature.count > previous.count;
    const replaced = Boolean(signature.lastId) && signature.lastId !== previous.lastId
      && signature.lastText !== previous.lastText;
    if (!grew && !replaced) {
      lastUser = signature;
      return;
    }
    // 最后一条气泡在视口下方 = 用户往上翻了历史，虚拟化换掉了 DOM 里的节点，
    // 那不是新消息。这条不通过就不推进基线：等页面滚回底部再判一次，否则
    // 一次误判会把这轮用户输入永久吞掉。
    if (!signature.lastAnchored) return;
    lastUser = signature;
    if (Date.now() < selfDeliveryUntil) return;
    // 我们自己写进去的回传也是「用户气泡」。按原始换行匹配模板，别把回传
    // 当成用户下达的工作目标报上去。
    if (adapter.isReturnShape(signature.lastRaw)) return;
    // 去重键带上条数：用户连发两条一模一样的话（「继续」很常见），只按正文
    // 比会把第二条吞掉，那一轮就丢了新的输入授权。
    const key = `${signature.count}:${signature.lastId || signature.lastText}`;
    if (key === lastReported) return;
    lastReported = key;
    try {
      chrome.runtime.sendMessage({
        type: 'user-turn',
        conversationId,
        messageId: signature.lastId,
        reason: 'user_message_added',
      }, () => void chrome.runtime.lastError);
    } catch {}
  }

  // ---- 生成结束上报 ------------------------------------------------------
  //
  // 投递的唯一阻塞原因是「ChatGPT 还在生成」（页面把发送按钮换成了停止）。
  // 后台只能每分钟问一次，所以实测里这一段等掉 120 秒。下面那个 1.5 秒的
  // 定时器本来就在跑（用户输入上报），顺带读一个已经算好的布尔量即可：只在
  // true→false 那一刻上报一次，平常什么也不发。
  //
  // 三个刻意的限制：
  //   1. 不新增权限、不调私有 API——isStreaming 读的是页面自己的停止按钮；
  //   2. 不强行停止生成，也不在生成期间抢输入框——只回答「现在结束了」；
  //   3. 读不到可靠状态就不上报（异常吞掉），后台退回原有每分钟轮询。
  //
  // 初值取首次读数：页面加载时若本来就不在生成，不该报一次「刚结束」。
  let lastStreaming = null;
  function reportIdle() {
    const conversationId = adapter.chatId();
    if (!conversationId) return;
    let streaming;
    try { streaming = adapter.isStreaming() === true; } catch { return; }
    if (lastStreaming === null) { lastStreaming = streaming; return; }
    if (streaming === lastStreaming) return;
    lastStreaming = streaming;
    if (streaming) return;
    try {
      chrome.runtime.sendMessage({
        type: 'page-idle',
        conversationId,
        reason: 'streaming_ended',
      }, () => void chrome.runtime.lastError);
    } catch {}
  }

  /**
   * 页面是异步渲染的：用户发出去到气泡出现之间有一拍。轮询比观察 DOM 稳，
   * 且这段代码不参与投递判定，多一次读取没有副作用。
   *
   * 两件事共用这一拍：用户输入上报与生成结束上报都只读页面已有状态，合成
   * 一个定时器省掉一次整页扫描；两个函数各自内部吞掉异常，一个出错不影响另一个。
   */
  setInterval(() => { reportUserTurn(); reportIdle(); }, 1_500);

  /**
   * 投递一条回传。返回的是页面事实：
   *   filled  已填入草稿（自动发送关闭时到此为止）
   *   submitted 已提交，且页面上真的出现了这条用户消息
   *   deferred 现在不能发（生成中 / 用户草稿占着输入框），什么都没动
   *   not_sent 页面确认没发出去（写不进去 / 发送按钮不可用），可以退回队列重试
   *   unknown  点了发送但页面没有给出这条消息的证据
   *
   * 除状态外还带 `steps`：11 个环节各自的页面事实，供后台写结构化诊断。
   * 只放判定与布尔量，不放正文、不放对话内容。
   */
  async function deliver(event, autoSubmit) {
    const steps = {};
    const conversationId = adapter.chatId();
    if (!conversationId || event?.chatgpt_conversation_id !== conversationId) {
      return { status: 'mismatch', reason: 'page_url_mismatch', steps: { tab_verified: 'url_mismatch' } };
    }
    // 同一条事件在本页只处理一次。重复投递（后台重试、乱序回执）返回原结果，
    // 不再往输入框写第二遍。
    if (event?.event_id && lastEvent?.event_id === event.event_id) {
      return { ...lastEvent.result, duplicate: true };
    }
    if (!adapter.isReturnShape(event?.message)) {
      return { status: 'rejected', reason: 'message_template_mismatch', steps: { event_received: 'template_mismatch' } };
    }
    // ChatGPT 正在生成时发送按钮是「停止」，填进去也发不出去，还会挡住后面
    // 每一条回传。先如实回答「等它说完」。
    if (adapter.isStreaming()) return { status: 'deferred', reason: 'chatgpt_still_streaming', steps: { policy_decided: 'streaming' } };
    const editor = adapter.findEditor();
    steps.editor_located = editor ? (editor.closest?.('form') ? 'composer_in_form' : 'composer_no_form') : 'missing';
    const draft = adapter.readEditor(editor).trim();
    // 上一次投递可能留下自己的模板（撞上流式输出时）。只撤自己的，别人的一律不碰。
    if (draft && adapter.isReturnShape(draft)) {
      adapter.clearEditor();
      steps.draft_written = 'cleared_previous_own_draft';
    } else if (draft) {
      return { status: 'deferred', reason: 'composer_has_user_draft', steps: { ...steps, draft_written: 'blocked_foreign_draft' } };
    }

    pendingBaseline = adapter.snapshot();
    const filled = adapter.fillDraft(event.message);
    steps.draft_written = filled.status;
    steps.input_event = filled.unverified ? 'readback_unverified' : (filled.status === 'filled' ? 'readback_ok' : filled.reason || 'failed');
    if (filled.status !== 'filled') {
      // 输入框在我们检查之后又被写进了字（用户草稿）：什么都没动，退回队列。
      if (filled.status === 'blocked') {
        return { status: 'deferred', reason: filled.reason || 'composer_not_empty', steps };
      }
      return { status: 'not_sent', reason: filled.reason || 'composer_write_failed', steps };
    }
    // 从这一笔写下之后再出现的气泡是我们自己的，不是用户输入。窗口给足：
    // 页面渲染出气泡可能比 fill 晚好几秒。
    selfDeliveryUntil = Date.now() + 15_000;
    if (!autoSubmit) return { status: 'filled', baseline: pendingBaseline, steps };
    return submitFilled(event, filled.editor, steps);
  }

  /**
   * 把已经写进输入框的回传提交出去。写与发分成两步，是为了让「上一轮已填入、
   * 这一轮才打开自动发送」能接着提交同一份草稿，而不是再写一遍。
   */
  /**
   * 等到发送按钮出现并且可用。
   *
   * 刚才写进正文时页面还在渲染：发送按钮要等 ProseMirror 把输入框状态同步出去
   * 才出现。只查一次就判「没有按钮」会把一次能发出去的回传记成失败——实测到
   * 的那一轮就是这样白跑了一趟（`send_button: missing` → `skipped_no_button`），
   * 下一轮才发出去。这里给它上限，等不到才如实说没有。
   */
  async function waitSendButton({ timeoutMs = 2000, pollMs = 100 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let button = adapter.findSendButton?.() || null;
    while ((!button || button.disabled) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      const next = adapter.findSendButton?.() || null;
      if (next) button = next;
    }
    return button;
  }

  /**
   * 把已经写进输入框的回传提交出去。写与发分成两步，是为了让「上一轮已填入、
   * 这一轮才打开自动发送」能接着提交同一份草稿，而不是再写一遍。
   */
  async function submitFilled(event, editor, steps = {}) {
    const baseline = pendingBaseline || adapter.snapshot();
    // 发送按钮此刻在不在、能不能按，单独记一份：按钮不可用与「点了没反应」
    // 是两种完全不同的失败，过去在日志里分不出来。
    const button = await waitSendButton();
    steps.send_button = !button ? 'missing' : (button.disabled ? 'disabled' : 'enabled');
    if (!button) {
      steps.send_action = 'skipped_no_button';
      return { status: 'not_sent', reason: 'send_control_unavailable', baseline, steps };
    }
    // ProseMirror 异步更新内部状态，发送按钮要等一拍才可用。
    await new Promise((resolve) => setTimeout(resolve, 250));
    const sent = await adapter.submit(editor);
    steps.send_action = sent.status === 'clicked' ? 'clicked_composer_cleared' : (sent.reason || sent.status);
    if (sent.status !== 'clicked') {
      // 没发出去就别把草稿留在输入框里：它会挡住后面每一条回传。
      adapter.clearEditor();
      // 页面明确说的「没发」与「不知道发没发」必须分开：前者可以退回队列重试，
      // 后者只能交给人核对。按钮不可用是明确的没发；点了但输入框一直不清空
      // 才叫不知道。
      return {
        status: sent.reason === 'send_control_unavailable' ? 'not_sent' : 'unknown',
        reason: sent.reason || 'send_failed',
        baseline,
        steps,
      };
    }
    // 「点了按钮、输入框空了」不是送达证据。真正的证据是这条消息作为用户消息
    // 出现在页面上；ChatGPT 正在生成回复时按钮会变成「停止」，点它不会发送，
    // 输入框却可能被清空。最多等 8 秒，等不到就如实说不知道。
    const confirmed = await adapter.confirmSent({
      baseline,
      sentText: event?.message || '',
      eventId: event?.event_id || null,
    });
    steps.user_message = confirmed.user_seen ? 'seen' : 'not_seen';
    steps.reply_observed = confirmed.reply_seen
      ? (confirmed.reply_complete ? 'complete' : 'streaming') : 'none';
    return {
      status: confirmed.user_seen ? 'submitted' : 'unknown',
      ...(confirmed.user_seen ? {} : { reason: 'message_not_rendered' }),
      baseline,
      steps,
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    // 探活：扩展更新后已打开的标签页会失去内容脚本，后台靠这个决定要不要补注入。
    if (message?.type === 'BRIDGE_PING') {
      sendResponse({ ok: true, url_chat_id: adapter.chatId() });
      return false;
    }
    // 投递前问「现在能不能发」。不能发就不要动后台的事件状态：留在队列里
    // 下一分钟再试，比记成结果不明更接近事实。
    if (message?.type === 'BRIDGE_READY') {
      try {
        const editor = adapter.findEditor();
        if (!editor) { sendResponse({ available: false, transient: true, reason: 'composer_missing' }); return false; }
        const draft = adapter.readEditor(editor).trim();
        const expected = typeof message?.message === 'string' ? message.message : '';
        sendResponse({
          available: true,
          streaming: adapter.isStreaming() === true,
          draftIsOurs: Boolean(draft) && adapter.isReturnShape(draft),
          // 形状对只说「这段是扩展写的」，不说「是哪一条」。页面上会留着一份
          // 上一轮没发出去的回传草稿，只凭形状判断就会把那条当成这一条的草稿，
          // 于是这一条永远等不到自己的正文——实测到的卡死路径。
          draftMatchesEvent: expected ? adapter.sameDraft(draft, expected) : false,
          draftPresent: Boolean(draft),
          // 「这个编辑器是不是真 composer」由页面结构自己回答（是否在 form 内）。
          // 后台把它写进诊断，选错编辑器时能一眼看出来，而不是只看到
          // 「填了但发不出去」。
          editorScope: editor.closest?.('form') ? 'composer_in_form' : 'no_form',
        });
      } catch {
        sendResponse({ available: false, transient: true, reason: 'ready_check_failed' });
      }
      return false;
    }
    if (message?.type === 'BRIDGE_OBSERVE') {
      try {
        sendResponse({
          available: true,
          url_chat_id: adapter.chatId(),
          ...adapter.observe({
            baseline: message?.baseline || pendingBaseline,
            sentText: message?.sentText || '',
            startedAt: Number(message?.startedAt) || 0,
          }),
        });
      } catch {
        sendResponse({ available: false, reason: 'observe_exception' });
      }
      return false;
    }
    if (message?.type === 'BRIDGE_REFRESH') {
      // 别的标签页里的用户刚解除（或改动了）这条对话的绑定。立刻按页面自己的
      // 真实可见性重报一次，Bridge 会把最新绑定带回来——页面不再按旧认知等回传。
      reportPresence();
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === 'BRIDGE_DELIVERY') {
      void deliver(message.event, message.autoSubmit === true)
        .then((result) => {
          // deferred 不算处理过：它什么都没写，下一轮还要再试。
          if (message.event?.event_id && result?.status !== 'deferred' && result?.status !== 'not_sent') {
            lastEvent = { event_id: message.event.event_id, result };
          }
          sendResponse(result);
        })
        .catch(() => sendResponse({ status: 'unknown', reason: 'delivery_exception' }));
      return true;
    }
    // ChatGPT 生成文件的原字节（generated-file-import-r1）。取数逻辑全在
    // generated-file-fetch.js；这里只做消息转发。
    const generated = globalThis.BridgeGeneratedFile;
    if (message?.type === 'BRIDGE_FETCH_GENERATED') {
      if (!generated) { sendResponse({ ok: false, error: 'fetcher_not_loaded' }); return false; }
      void generated.fetchFile(message.request)
        .then((result) => sendResponse(result))
        .catch(() => sendResponse({ ok: false, error: 'fetch_exception' }));
      return true;
    }
    if (message?.type === 'BRIDGE_READ_GENERATED') {
      sendResponse(generated ? generated.readChunk(message.handle, message.offset, message.length) : { ok: false, error: 'fetcher_not_loaded' });
      return false;
    }
    if (message?.type === 'BRIDGE_RELEASE_GENERATED') {
      sendResponse(generated ? generated.release(message.handle) : { ok: true });
      return false;
    }
    if (message?.type === 'BRIDGE_SUBMIT_DRAFT') {
      // 上一轮已经把正文写进输入框，这一轮只补提交。页面若已没有那份草稿，
      // 什么都不点，回 not_sent 让后台退回全新投递——绝不在这里重新写入，
      // 也绝不把一份对不上的内容发出去。
      const steps = {};
      try {
        const editor = adapter.findEditor();
        steps.editor_located = editor ? (editor.closest?.('form') ? 'composer_in_form' : 'composer_no_form') : 'missing';
        const draft = editor ? adapter.readEditor(editor).trim() : '';
        if (!draft || !adapter.isReturnShape(draft)) {
          steps.draft_written = 'missing_draft';
          sendResponse({ status: 'not_sent', reason: 'draft_missing', steps });
          return false;
        }
        // 形状对不代表是同一条：页面上可能留着上一轮的回传草稿。提交别人的
        // 那条等于发错消息，而且这一条仍然没发出去。对不上就回 not_sent，
        // 让后台按全新投递重写一份这条事件的正文。
        if (!adapter.sameDraft(draft, message?.event?.message || '')) {
          steps.draft_written = 'draft_mismatch';
          sendResponse({ status: 'not_sent', reason: 'draft_is_another_event', steps });
          return false;
        }
        steps.draft_written = 'own_draft_present';
        if (adapter.isStreaming()) {
          sendResponse({ status: 'deferred', reason: 'chatgpt_still_streaming', steps });
          return false;
        }
        void submitFilled(message.event, editor, steps)
          .then((result) => {
            if (message.event?.event_id && result?.status !== 'not_sent') {
              lastEvent = { event_id: message.event.event_id, result };
            }
            sendResponse(result);
          })
          .catch(() => sendResponse({ status: 'unknown', reason: 'delivery_exception', steps }));
        return true;
      } catch {
        sendResponse({ status: 'not_sent', reason: 'submit_draft_failed', steps });
        return false;
      }
    }
    return false;
  });
})();
