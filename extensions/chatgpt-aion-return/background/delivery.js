import { isTerminalDelivery, validateReturnEvent } from '../shared/protocol.js';

/**
 * 一条绑定的回传投递状态机。
 *
 * 每一步只有一个结论，并且都能在页面上找到证据：
 *
 *   queued ──READY 通过──▶ inflight ──页面回报──▶ submitted ──▶ sent
 *      │                       │
 *      │                       ├─ 页面说 deferred（生成中/用户草稿）→ 退回队列
 *      │                       ├─ 页面确认没发出去（按钮不可用/写不进去）→ 退回队列
 *      │                       └─ 页面不回答 → uncertain（等人核对）
 *      └─ 不能发（输入框找不到、别的会话）→ needs_attention
 *
 * 三条不能破的规则：
 * 1. 「我开始发了」这句回执一旦发给 Bridge，事件就变成结果不明；所以在发这句
 *    之前必须确认页面里真的还有人在收，否则一条消息都没送出去却留下一条要人
 *    手工清理的记录。
 * 2. 结果不明的事件绝不自动重发，只能由用户在弹窗里确认后重排。
 * 3. 送达 ≠ 回复。回复由页面上真实渲染出来的轮次证明，不由输入框清空推断。
 *
 * `prepared` 不是终点。它只说明正文已经写进输入框、还没提交：关闭自动发送时
 * 它等用户手工发送；打开自动发送后同一份草稿必须能被接着提交，页面把草稿丢了
 * 则退回全新投递。过去这里把 prepared 当成终态直接回执，事件就永久卡住，
 * 还挡住这条对话后面所有排队的事件——真实故障就是这样产生的。
 */

const OBSERVE_WINDOW_MS = 30 * 60_000;
/**
 * 投递类消息要等页面把活干完：写入正文、点发送、再盯着页面等这条消息渲染出来，
 * 最坏要 10 秒以上。按默认的 5 秒等待会把「页面正在确认」当成「页面没回答」，
 * 把一次真的发出去了的投递记成结果不明——那会卡住整条对话，直到人来核对。
 */
const DELIVERY_TIMEOUT_MS = 25_000;
/**
 * 同一事件被页面确认「没发出去」的次数上限。只统计页面给过证据的失败
 * （按钮不可用、输入框写不进去、提交后页面没有出现这条消息），事件回到队列
 * 重试；超过上限交给人，不在一条对话里无限循环。
 */
const MAX_SEND_ATTEMPTS = 8;

export class DeliveryRunner {
  constructor({
    client, storage, tabs, validate = validateReturnEvent, now = () => Date.now(),
    canDeliver = async () => true, diagnostics = null,
  }) {
    this.client = client;
    this.storage = storage;
    this.tabs = tabs;
    this.validate = validate;
    this.now = now;
    this.canDeliver = canDeliver;
    this.diagnostics = diagnostics;
  }

  /**
   * 记一条环节事实。诊断是可选的：没装配就不记，投递行为完全不受影响。
   * `stage` 见 shared/diagnostics.js 的固定清单。
   *
   * 没有事件的那种记录（标签页没了、页面不应答、队列空）必须带上对话 ID：
   * 同一分钟里可能有七八条绑定各写一条 no_tab，不带对话就分不清哪条在等、
   * 哪条早该关掉。
   */
  _diag(stage, event, outcome, reason = null, chat = null) {
    this.diagnostics?.record({
      stage,
      eventId: event?.event_id || null,
      taskId: event?.task_id || null,
      outcome,
      reason,
      chat,
    });
  }

  /**
   * 绑定里记的那个标签还开着、只是不在这条对话上吗。
   *
   * 只用来区分两种 `no_tab`：标签被关掉要人重新打开对话，标签还在（导航走了、
   * 或页面被浏览器丢弃）等它自己回来即可。拿不到结论时按「不在了」处理——那
   * 是不做任何动作的那一侧。
   */
  async _boundTabStillOpen(binding) {
    const tabId = binding?.tabId;
    if (!Number.isInteger(tabId) || typeof this.tabs.get !== 'function') return false;
    try {
      return (await this.tabs.get(tabId)) != null;
    } catch { return false; }
  }

  /**
   * 尝试把这条对话的待投递事件送进页面。返回处理结果，仅供日志与测试。
   */
  async run(chatId, binding) {
    // 绑定里的 tabId 可能是上一次浏览器会话里的死 ID。找回真正停在该对话上的
    // 标签页并迁移；找不到就算了——回传留在队列里，界面照实显示。
    const tab = await this.tabs.resolve(chatId, binding);
    if (!tab) {
      // `no_tab` 也是二义的：绑定里记的那个标签可能已经被关掉，也可能还在、只是
      // 不再停在这条对话上（导航走了、页面刚被丢弃还没恢复）。前者要人重新打开
      // 对话，后者等页面醒来自会回来。2026-11-26 午休期间 no_tab 与 no_receiver
      // 交替出现，事后完全无法回答标签到底还在不在。
      const detached = await this._boundTabStillOpen(binding);
      this._diag('tab_verified', null, 'failed', detached ? 'no_tab_detached' : 'no_tab', chatId);
      return { outcome: 'no_tab', reason: detached ? 'no_tab_detached' : 'no_tab' };
    }
    const tabId = tab.id;
    if (tabId !== binding.tabId) binding = { ...binding, tabId };
    // 扩展更新后已打开的页面不会自动重新注入内容脚本，先补一次。补不上就不发：
    // 硬发的结果是事件被记成结果不明，而它其实一条消息都没送出去。
    // 失败原因原样记进诊断：页面被冻结（本机休眠/锁屏）和扩展挂了是两件事，
    // 过去两种都只留一句 `no_receiver`。
    const receiver = await this.tabs.ensureContentScript(tabId);
    if (!receiver?.ok) {
      this._diag('tab_verified', null, 'failed', receiver?.reason || 'no_receiver', chatId);
      return { outcome: 'no_receiver', reason: receiver?.reason || null };
    }

    const listed = await this.client.request(`/v1/events?conversation_id=${encodeURIComponent(chatId)}`);
    const event = listed?.event;
    if (!event || !this.validate(event, chatId)) {
      this._diag('event_received', null, 'none', null, chatId);
      return { outcome: 'no_event' };
    }
    this._diag('event_received', event, 'ok', event.status);
    this._diag('tab_verified', event, 'ok', `tab:${tabId}`);

    const state = await this.storage.read();
    let journalEntry = state.journal[event.event_id];
    const inFlight = journalEntry?.status;
    // 已确认送达 / 已跳过 / 需要人：都不再动。
    //
    // 一个例外：台账记的是「结果不明」，而 Bridge 把这条事件重新交了出来。
    // 那只有一个来源——用户在弹窗里核对过页面、明确点了重排。重排是人作出的
    // 决定，扩展不能拿自己的旧台账把它顶回去。
    if (inFlight === 'uncertain' && event.status === 'queued') {
      await this.storage.setJournalEntry(event.event_id, null);
      journalEntry = null;
    } else if (isTerminalDelivery(inFlight)) {
      return { outcome: 'already_handled', status: inFlight };
    }
    const failures = Number(journalEntry?.sendFailures) || 0;
    // 上一轮发到一半被打断（service worker 回收、浏览器关闭、扩展更新）。
    // 先核对页面：这条回传正文如果已经作为用户消息出现，那就是送达了，补记
    // sent；核对不到才记成结果不明。过去这里直接算「不知道」，一次 SW 回收就
    // 让一条其实已经送到的回传变成要人手清的记录，并挡住整条对话。
    if (journalEntry?.status === 'inflight') {
      if (await this._confirmManualSend(chatId, tabId, event, journalEntry?.pendingReply || null)) {
        return { outcome: 'sent' };
      }
      await this.storage.setJournalEntry(event.event_id, { status: 'uncertain', updatedAt: new Date(this.now()).toISOString() });
      await this._ack(event.event_id, 'uncertain', 'previous_delivery_result_unknown');
      return { outcome: 'uncertain_from_inflight' };
    }
    // 事件说自己属于别的项目：不能投。这条对话绑的是另一个 AionUi 会话。
    if (event.project_key !== binding.projectKey) {
      await this._record(event.event_id, 'needs_attention', 'event_identity_mismatch');
      return { outcome: 'needs_attention', reason: 'event_identity_mismatch' };
    }
    // 页面反复确认「没发出去」：不再无限重试，交给用户看。
    if (failures >= MAX_SEND_ATTEMPTS) {
      await this._record(event.event_id, 'needs_attention', 'retry_limit_reached');
      return { outcome: 'needs_attention', reason: 'retry_limit_reached' };
    }

    // 页面此刻能不能发，由页面回答。不能发就不改事件状态：留在队列里下一轮再试，
    // 比记成结果不明更接近事实。
    // 带上本条事件的正文：页面要靠它回答「输入框里这份草稿是不是这一条」。
    const ready = await this.tabs.message(tabId, {
      type: 'BRIDGE_READY', conversationId: chatId, message: event.message,
    });
    if (ready && ready.available === false && ready.transient !== true) {
      this._diag('editor_located', event, 'failed', 'composer_unavailable');
      await this._record(event.event_id, 'needs_attention', 'composer_unavailable');
      return { outcome: 'needs_attention', reason: 'composer_unavailable' };
    }
    if (!ready || ready.available !== true) {
      this._diag('editor_located', event, 'none', 'ready_no_answer');
      return { outcome: 'not_ready' };
    }
    this._diag('editor_located', event, ready.editorScope || 'unknown', ready.editorScope === 'composer_in_form' ? null : 'not_in_form');
    if (ready.streaming === true) {
      this._diag('policy_decided', event, 'deferred', 'chatgpt_still_streaming');
      return { outcome: 'deferred', reason: 'chatgpt_still_streaming' };
    }

    const prepared = inFlight === 'prepared' || event.prepared === true;
    // 输入框里是别人的草稿：绝不覆盖。已经写进去的是我们的草稿则另说。
    if (ready.draftPresent === true && ready.draftIsOurs !== true && !prepared) {
      this._diag('policy_decided', event, 'deferred', 'composer_has_user_draft');
      return { outcome: 'deferred', reason: 'composer_has_user_draft' };
    }
    // 发「已经开始」之前最后确认一次页面还在收消息。标签页可能刚刚重载或导航走。
    // 这一条过去直接返回、不记诊断：页面在 READY 之后死掉的那一轮，时间线上
    // 就只剩「事件没动」这一个事实，与队列里根本没事件无法区分。
    if (!(await this.tabs.hasListener(tabId))) {
      this._diag('tab_verified', event, 'failed', 'listener_lost');
      return { outcome: 'no_receiver', reason: 'listener_lost' };
    }
    // 以及用户此刻还允许发送。暂停开关可能在这次轮询开始之后才按下：那也必须在
    // 真的往输入框写之前生效，而不是等下一轮。
    if (!(await this.canDeliver())) {
      this._diag('policy_decided', event, 'deferred', 'delivery_paused');
      return { outcome: 'deferred', reason: 'delivery_paused' };
    }

    const autoSubmit = event.auto_submit === true && binding.autoSubmit === true;
    const baseline = journalEntry?.pendingReply || null;
    // 策略判定的两个来源分开记：事件侧与绑定侧各是什么，才知道是「Bridge 没让发」
    // 还是「这条绑定关着自动发送」。只填不发的现象全靠这一条区分。
    this._diag(
      'policy_decided', event,
      autoSubmit ? 'auto_submit' : 'fill_only',
      autoSubmit ? null : `event:${event.auto_submit === true} binding:${binding.autoSubmit === true}`,
    );

    // 正文已经写进输入框：只有「提交」这一步没做。不重新写第二遍——重新写入会
    // 在用户正看着的输入框里掀一次内容，还可能把用户补的字覆盖掉。
    if (prepared) {
      // 不管自动发送开没开，先看这份草稿是不是已经被人发出去、页面渲染出来了。
      // 用户亲手按了发送就是送达，事件不能永远停在 prepared。
      if (await this._confirmManualSend(chatId, tabId, event, baseline)) {
        this._diag('user_message', event, 'seen', 'manual_send_confirmed');
        return { outcome: 'sent' };
      }
      // 「输入框里是回传模板」不等于「输入框里是这一条」：页面会留着上一轮没发
      // 出去的那份草稿。只按形状判断，这一条就会被判成「已经准备好」，每分钟
      // 回一次 already_prepared，永远发不出去——实测到的卡死路径。逐字比对不上
      // 就按全新投递走，页面会先撤掉自己那份旧草稿再写这一条。
      const draftIsThisEvent = ready.draftMatchesEvent === true;
      this._diag('draft_written', event,
        draftIsThisEvent ? 'own_draft_present' : (ready.draftIsOurs === true ? 'draft_is_another_event' : 'draft_missing'));
      if (!autoSubmit) {
        // 用户关着自动发送：草稿留在输入框里等人发，什么都不写、也不重复回执
        // （重复回执会把 attempts 推高，看起来像在反复投递）。草稿已经不在
        // （页面刷新、用户清空）就往下走，按全新投递补一份进来——「只填入，
        // 不发送」的含义是补上草稿，不是让这条回传消失。
        if (draftIsThisEvent) return { outcome: 'already_prepared' };
      } else if (draftIsThisEvent) {
        await this.storage.setJournalEntry(event.event_id, {
          status: 'inflight',
          ...(baseline ? { pendingReply: baseline } : {}),
          ...(failures ? { sendFailures: failures } : {}),
          updatedAt: new Date(this.now()).toISOString(),
        });
        await this._ack(event.event_id, 'uncertain', 'auto_send_started');
        let response = null;
        try {
          response = await this.tabs.message(tabId, {
            type: 'BRIDGE_SUBMIT_DRAFT', conversationId: chatId, event,
          }, DELIVERY_TIMEOUT_MS);
        } catch { response = null; }
        return this._finish(event, response, { preAcked: true, baseline, failures });
      }
      // 输入框里已经没有我们的草稿（页面重载、用户清空、别的对话抢了焦点）：
      // 全新投递一次。Bridge 上这条事件从未被提交过，不会产生第二条消息。
    }

    await this.storage.setJournalEntry(event.event_id, {
      status: 'inflight',
      ...(failures ? { sendFailures: failures } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    });
    // 自动发送是唯一会真的替用户按下发送的动作。先声明，再动作：Bridge 那边
    // 从此把它当结果不明，直到页面给出证据。
    if (autoSubmit) await this._ack(event.event_id, 'uncertain', 'auto_send_started');

    let response = null;
    try {
      response = await this.tabs.message(tabId, {
        type: 'BRIDGE_DELIVERY', conversationId: chatId, event, autoSubmit,
      }, DELIVERY_TIMEOUT_MS);
    } catch { response = null; }

    return this._finish(event, response, { preAcked: autoSubmit, baseline: null, failures });
  }

  /**
   * 把页面回答翻译成事件状态。
   *
   * `preAcked` 表示调用前已经向 Bridge 声明「开始自动发送」，事件此刻在 Bridge
   * 上是 uncertain。这种情况下页面明确回答「没发出去」必须把事件放回队列，
   * 而不是留下一条要人手清的结果不明——那是页面给过证据的「没有发」，
   * 不是「不知道」。
   */
  async _finish(event, response, { preAcked, baseline, failures = 0 }) {
    const eventId = event.event_id;
    const status = response?.status;
    const updatedAt = new Date(this.now()).toISOString();
    // 页面侧的 11 个环节事实随结果一起落到诊断里。没有 response 就是页面没回答，
    // 这是「超时/被回收」与「页面明确拒绝」的分界，必须单独记。
    const steps = response?.steps && typeof response.steps === 'object' ? response.steps : {};
    const stepStage = {
      event_received: 'event_received',
      editor_located: 'editor_located',
      draft_written: 'draft_written',
      input_event: 'input_event',
      send_button: 'send_button',
      send_action: 'send_action',
      user_message: 'user_message',
      reply_observed: 'reply_observed',
    };
    if (!response) this._diag('failure', event, 'no_page_response', 'delivery_timeout');
    for (const [key, stageName] of Object.entries(stepStage)) {
      if (steps[key]) this._diag(stageName, event, String(steps[key]));
    }

    // 什么都没写、什么都没点：直接回队列，台账不留半条记录。
    // 上一轮拍的基线与发送原文要留着：页面上那份草稿还在，之后确认「是不是
    // 被人发出去」和「ChatGPT 回了什么」都只能靠它。
    if (status === 'deferred') {
      const keepPending = Boolean(baseline?.baseline);
      const hasState = failures || keepPending;
      await this.storage.setJournalEntry(eventId, hasState
        ? {
          status: 'queued',
          ...(failures ? { sendFailures: failures } : {}),
          ...(keepPending ? { pendingReply: baseline } : {}),
          updatedAt,
        }
        : null);
      if (preAcked) await this._ack(eventId, 'queued', 'page_confirmed_not_sent');
      return { outcome: 'deferred', reason: response.reason || null };
    }
    // 页面确认自己没发出去（输入框写不进去、发送按钮不可用、草稿对不上）。
    // 什么都没发生，退回队列等下一轮；连续失败到上限后交给人。
    if (status === 'not_sent') {
      const nextFailures = failures + 1;
      await this.storage.setJournalEntry(eventId, {
        status: 'queued',
        sendFailures: nextFailures,
        ...(baseline?.baseline ? { pendingReply: baseline } : {}),
        updatedAt,
      });
      if (nextFailures >= MAX_SEND_ATTEMPTS) {
        await this._record(eventId, 'needs_attention', 'retry_limit_reached');
        return { outcome: 'needs_attention', reason: 'retry_limit_reached' };
      }
      if (preAcked) await this._ack(eventId, 'queued', 'page_confirmed_not_sent');
      return { outcome: 'not_sent', reason: response.reason || null };
    }

    const recorded = status === 'submitted' ? 'sent'
      : status === 'filled' ? 'prepared'
        : status === 'rejected' || status === 'mismatch' ? 'needs_attention'
          : 'uncertain';
    if (recorded !== 'sent') {
      // 没到 sent 就把页面给的原因一并记下：它决定下一轮是重试、退回队列，
      // 还是交给人。返回状态码本身看不出「按钮不可用」和「点了没反应」的区别。
      this._diag('failure', event, recorded, response?.reason || status || 'delivery_response_unknown');
    }
    // 基线 + 我们发出去的原文是「ChatGPT 是否真的回复了」的唯一依据，跟着事件走。
    const pending = response?.baseline && typeof response.baseline === 'object'
      ? { baseline: response.baseline, sentText: event.message, startedAt: this.now() }
      : baseline;
    await this.storage.setJournalEntry(eventId, {
      status: recorded,
      ...(pending ? { pendingReply: pending } : {}),
      updatedAt,
    });
    await this._ack(eventId, recorded, response?.reason || 'delivery_response_unknown');
    return { outcome: recorded };
  }

  /** 自动发送关闭时，确认输入框里那份草稿是不是已经被人发出去、页面渲染出来了。 */
  async _confirmManualSend(chatId, tabId, event, baseline) {
    if (!baseline?.baseline) return false;
    const fact = await this.tabs.message(tabId, {
      type: 'BRIDGE_OBSERVE',
      baseline: baseline.baseline,
      sentText: event.message,
      startedAt: baseline.startedAt || 0,
    });
    if (!fact?.available || fact.user_seen !== true) return false;
    await this.storage.setJournalEntry(event.event_id, {
      status: 'sent', pendingReply: baseline, updatedAt: new Date(this.now()).toISOString(),
    });
    await this._ack(event.event_id, 'sent', null, this._replyFacts(fact));
    return true;
  }

  /**
   * 对已送达（或送达结果不明）的事件观察真实回复。只记录事实，不改事件状态。
   *
   * 这一步是「ChatGPT 真的审查了」这条因果链上唯一不依赖扩展自述的证据。
   * `uncertain` 也在这里核对：当时没能确认消息是否发出，而页面现在确实出现了
   * 这条用户消息，那它其实发出去了——补记 sent，不重发。
   */
  async observeReplies(chatId, binding) {
    const state = await this.storage.read();
    const pending = Object.entries(state.journal)
      .filter(([, entry]) => entry && typeof entry.pendingReply === 'object');
    if (pending.length === 0) return { observed: 0 };
    const tab = await this.tabs.resolve(chatId, binding);
    if (!tab) {
      // 「没标签页」与「页面被冻结」在结果上都是 0 条观察，但原因完全不同：
      // 前者要用户把对话打开，后者等本机醒来即可。诊断必须说得出是哪一种，
      // 否则整段延迟只剩一条 `no_tab`，和「标签被关掉」无法区分。
      const detached = await this._boundTabStillOpen(binding);
      this._diag('tab_verified', null, 'failed', detached ? 'observe_no_tab_detached' : 'observe_no_tab', chatId);
      return { observed: 0 };
    }
    const receiver = await this.tabs.ensureContentScript(tab.id);
    if (!receiver?.ok) {
      this._diag('tab_verified', null, 'failed', `observe_${receiver?.reason || 'no_receiver'}`, chatId);
      return { observed: 0 };
    }
    let listed;
    try {
      listed = await this.client.request(`/v1/events?conversation_id=${encodeURIComponent(chatId)}`);
    } catch { return { observed: 0 }; }
    let observed = 0;
    for (const event of listed?.events || []) {
      if (!['sent', 'uncertain'].includes(event.status) || event.reply_observation?.reply_complete) continue;
      const baseline = (await this.storage.read()).journal[event.event_id]?.pendingReply;
      if (!baseline) continue;
      // 观察有上限：标签页切到后台、页面根本不回流时，不该每分钟问一次。
      if (Number(baseline.startedAt) && this.now() - Number(baseline.startedAt) > OBSERVE_WINDOW_MS) {
        await this._dropPendingReply(event.event_id);
        continue;
      }
      const fact = await this.tabs.message(tab.id, {
        type: 'BRIDGE_OBSERVE',
        baseline: baseline.baseline,
        sentText: baseline.sentText,
        startedAt: baseline.startedAt,
      });
      if (!fact?.available || fact.user_seen !== true) continue;
      await this._ack(event.event_id, 'sent', null, this._replyFacts(fact));
      // 第 10 环节只有这里能给出真实值：提交那一刻 ChatGPT 还没开始回答，
      // 那时记的 `reply_observed` 必然是 none。只在真的看到新回复时补一条——
      // 还没回的那些轮不记，否则一分钟一条把 400 条上限刷满。
      if (fact.reply_seen === true) {
        this._diag('reply_observed', event, fact.reply_complete === true ? 'complete' : 'streaming');
      }
      observed += 1;
      if (fact.reply_complete === true) await this._dropPendingReply(event.event_id);
    }
    return { observed };
  }

  _replyFacts(fact) {
    return {
      user_seen: true,
      reply_seen: fact.reply_seen === true,
      reply_complete: fact.reply_complete === true,
      reply_message_id: fact.reply_message_id || null,
      reply_text: fact.reply_text || '',
      reply_code_blocks: Array.isArray(fact.reply_code_blocks) ? fact.reply_code_blocks : [],
    };
  }

  async _dropPendingReply(eventId) {
    const state = await this.storage.read();
    const entry = state.journal[eventId];
    if (!entry?.pendingReply) return;
    const { pendingReply: _cleared, ...rest } = entry;
    await this.storage.setJournalEntry(eventId, { ...rest, updatedAt: new Date(this.now()).toISOString() });
  }

  async _record(eventId, status, reason) {
    const state = await this.storage.read();
    const previous = state.journal[eventId];
    await this.storage.setJournalEntry(eventId, {
      status,
      ...(status === 'needs_attention' ? { reason } : {}),
      ...(previous?.pendingReply ? { pendingReply: previous.pendingReply } : {}),
      ...(previous?.sendFailures ? { sendFailures: previous.sendFailures } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    });
    await this._ack(eventId, status, reason);
  }

  async _ack(eventId, status, reason = null, reply = null) {
    await this.client.request(`/v1/events/${eventId}/ack`, {
      method: 'POST',
      body: {
        status,
        ...(reason ? { reason } : {}),
        ...(reply ? { reply } : {}),
      },
    }).catch(() => {});
  }
}
