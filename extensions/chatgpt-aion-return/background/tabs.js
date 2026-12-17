import { chatConversationId } from '../shared/protocol.js';

/**
 * 标签页归属与消息通道。
 *
 * 一条绑定属于某条对话，不属于某个标签页；但投递必须落到一个具体标签页上。
 * 这个模块负责两者之间的映射，以及所有「标签页可能已经不在」的容错：
 * 浏览器重启、标签页关掉重开、扩展更新后页面失去内容脚本、标签页被冻结。
 */
export class TabChannel {
  constructor(chromeApi, { timeoutMs = 5_000 } = {}) {
    this.chrome = chromeApi;
    this.timeoutMs = timeoutMs;
  }

  async get(tabId) {
    if (!Number.isInteger(tabId)) return null;
    try { return await this.chrome.tabs.get(tabId); } catch { return null; }
  }

  /** 找到停在指定对话上的活标签页。 */
  async find(chatId) {
    if (typeof this.chrome.tabs?.query !== 'function') return null;
    try {
      const tabs = await this.chrome.tabs.query({
        url: ['https://chatgpt.com/*', 'https://www.chatgpt.com/*'],
      });
      return (Array.isArray(tabs) ? tabs : [])
        .find((tab) => Number.isInteger(tab?.id) && chatConversationId(tab?.url || '') === chatId) || null;
    } catch { return null; }
  }

  /**
   * 绑定里记的标签页还停在这条对话上就用它；否则找回一个真的停在这条对话上的。
   * 找不到就返回 null——回传留在队列里，界面照实显示，不假装还在投递。
   */
  async resolve(chatId, binding) {
    const current = await this.get(binding?.tabId);
    if (current && chatConversationId(current.url || '') === chatId) return current;
    return this.find(chatId);
  }

  async isAlive(tabId) {
    return (await this.get(tabId)) !== null;
  }

  /**
   * 给标签页发消息，但不等它到天荒地老。
   *
   * 冻结的标签页（窗口在后台、定时器全停）监听还在，消息既不 resolve 也不抛错。
   * 没有上限的话整轮轮询就停在 await 上再也不返回。抛错（没有监听）返回 null。
   */
  async message(tabId, payload, timeoutMs = this.timeoutMs) {
    let timer = null;
    try {
      return await Promise.race([
        this.chrome.tabs.sendMessage(tabId, payload).then((value) => ({ value }), () => ({ value: null })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
          timer?.unref?.();
        }),
      ]).then((settled) => (settled.timedOut ? { timedOut: true } : settled.value));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * 探活三态：true 有监听；false 确定没有（扩展更新后页面没重新注入）；
   * null 超时（页面没在跑）。这一态必须与「没有监听」分开：前者该补注入，
   * 后者补注入只会再花一个上限、且必然也超时。
   */
  async probe(tabId) {
    let timer = null;
    try {
      const settled = await Promise.race([
        this.chrome.tabs.sendMessage(tabId, { type: 'BRIDGE_PING' }).then(() => ({ value: true }), () => ({ value: false })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ value: null }), this.timeoutMs);
          timer?.unref?.();
        }),
      ]);
      return settled.value;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async hasListener(tabId) {
    return (await this.probe(tabId)) === true;
  }

  /**
   * 标签页自己报告的冻结/丢弃状态。只读 `tabs.get` 已有的字段，不新增权限。
   *
   * Chromium 132 起 `Tab.frozen` / `Tab.discarded` 是只读布尔：前者表示页面已被
   * 冻结（定时器与消息处理一起停），后者表示页面已被卸载、下次激活时重建。
   * 两件事不能互相推断，也不能由「消息超时」反推——旧版 Edge 或字段缺失时这里
   * 返回 null，上层记 unknown，不许猜。
   */
  async pageState(tabId) {
    const tab = await this.get(tabId);
    if (!tab) return { present: false, frozen: null, discarded: null };
    return {
      present: true,
      frozen: typeof tab.frozen === 'boolean' ? tab.frozen : null,
      discarded: typeof tab.discarded === 'boolean' ? tab.discarded : null,
    };
  }

  /**
   * 消息不通时给出原因。只有标签页自己报了 `frozen === true` 才叫冻结；
   * 丢弃是另一回事（页面已被卸载）；两者都没有时只能说「没应答」，说不出为什么。
   */
  _unresponsive(state, { injected = false } = {}) {
    if (state?.discarded === true) return 'page_discarded';
    if (state?.frozen === true) return 'page_frozen';
    // 浏览器明确说「没冻结」却仍无应答，和「字段缺失、不知道」不是一回事。
    if (state?.frozen === false) return injected ? 'reinject_timeout_not_frozen' : 'probe_timeout_not_frozen';
    return injected ? 'reinject_timeout' : 'probe_timeout';
  }

  /**
   * 保证标签页里有一个活着的消息监听。
   *
   * 扩展一更新，已经打开的标签页不会自动重新注入内容脚本，那些页面对
   * `tabs.sendMessage` 全是「Receiving end does not exist」。照原样投递就会把
   * 一个根本没送出去的事件记成结果不明。先探一次；没人应答就补注入一次。
   *
   * 返回 `{ ok, reason }` 而不是布尔：这里有两种完全不同的失败，过去都被压成
   * 一个 `no_receiver`。一种是**这会儿没人应答**（`probe` 超时），另一种是页面
   * 在跑但没挂监听、补注入也失败，那是扩展自己的问题。
   *
   * 超时本身不说明原因。是否真的被冻结，只能看标签页自己报的 `frozen` /
   * `discarded`；拿不到字段时记 `probe_timeout`，不猜。2026-11-26 午休那段
   * 40 分钟延迟被先前的改动直接命名成 `page_frozen`，那是把推断写成了观测。
   */
  async ensureContentScript(tabId) {
    const probe = await this.probe(tabId);
    if (probe === true) return { ok: true, reason: null };
    // 超时只说明「这一问没人答」。页面为什么没答要另找证据：标签页自己报的
    // frozen / discarded 是直接证据；拿不到字段就只能记超时，不能命名成冻结。
    // 旧版把超时直接写成 `page_frozen`，等于把推断当成观测。
    if (probe === null) {
      return { ok: false, reason: this._unresponsive(await this.pageState(tabId)) };
    }
    const scripting = this.chrome.scripting;
    if (typeof scripting?.executeScript !== 'function') {
      return { ok: false, reason: 'reinject_unavailable' };
    }
    let timer = null;
    try {
      const injected = await Promise.race([
        scripting.executeScript({
          target: { tabId },
          files: ['content/chatgpt-adapter.js', 'content/generated-file-fetch.js', 'content/content-entry.js'],
        }).then(() => ({ ok: true }), () => ({ ok: false })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ ok: false, timedOut: true }), this.timeoutMs);
          timer?.unref?.();
        }),
      ]);
      // 注入超时同样只是「没人应答」，原因仍由标签页状态决定。
      if (!injected.ok) {
        if (!injected.timedOut) return { ok: false, reason: 'reinject_failed' };
        return { ok: false, reason: this._unresponsive(await this.pageState(tabId), { injected: true }) };
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
    const after = await this.probe(tabId);
    if (after === true) return { ok: true, reason: null };
    if (after === null) {
      return { ok: false, reason: this._unresponsive(await this.pageState(tabId), { injected: true }) };
    }
    return { ok: false, reason: 'reinject_no_listener' };
  }
}
