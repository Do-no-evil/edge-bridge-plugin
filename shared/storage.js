/**
 * 扩展存储的唯一读写入口。
 *
 * 只存三类东西，别的一概不写：
 *   1. 本机凭据（设备 token）——Bridge 授权的产物，丢了要重新授权；
 *   2. 界面偏好（自动发送、权限档位）——Bridge 上也有权威副本，这里只是缓存；
 *   3. 投递台账（每条回传在页面上的处理结果）——Bridge 不知道页面发生了什么，
 *      这是它唯一的来源。
 *
 * 绑定本身**不在这里当权威**：Bridge 是唯一权威，这里只存一份用于首屏渲染的
 * 缓存，任何一次状态读取都会用 Bridge 的结果覆盖它。
 *
 * 键名沿用旧版（`bridgeDeviceToken`/`bindings`/`deliveryJournal`/`killSwitch`），
 * 因此升级时已有的设备授权与绑定缓存直接可用，不需要迁移脚本。
 */

const JOURNAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const JOURNAL_MAX = 2000;

const KEYS = {
  token: 'bridgeDeviceToken',
  bindings: 'bindings',
  journal: 'deliveryJournal',
  killSwitch: 'killSwitch',
  connectPending: 'connectPending',
  prefs: 'uiPrefs',
};

function objectOr(value, fallback) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : fallback;
}

export class ExtensionStorage {
  constructor(chromeApi, { now = () => Date.now() } = {}) {
    this.chrome = chromeApi;
    this.now = now;
    // 台账的读-改-写必须串行。storage.local 没有事务：两处同时「读出整张表 →
    // 改自己那条 → 写回整张表」时，后写的那次会把先写那条整个抹掉。实测过：
    // 同一条事件的台账在 10 条与 9 条之间反复横跳，它自己的 inflight 记录被
    // 别人的旧快照覆盖掉，于是下一轮又当「没投递过」重新走一遍。
    this.writeChain = Promise.resolve();
  }

  /** 把所有台账写入排成一条链；一次失败不阻断后面的写入。 */
  _serialize(operation) {
    const run = this.writeChain.then(operation, operation);
    this.writeChain = run.then(() => {}, () => {});
    return run;
  }

  async init() {
    // 内容脚本不该读得到设备 token。弹窗和设置页是扩展页面，属于可信上下文。
    await this.chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
    await this._migrate();
  }

  /**
   * 上一版把暂停记成布尔 `paused`，这一版用 `status: active|paused`。只留布尔
   * 字段的旧缓存如果直接给新代码读，`status` 是 undefined，一条被用户暂停的
   * 绑定会被当成正常投递——用户暂停过的东西不能因为升级又开始发。
   *
   * 只在这一处转换，且只在字段缺失时写。Bridge 上的权威值在下一次状态读取时
   * 会覆盖它。
   */
  async _migrate() {
    const stored = await this.chrome.storage.local.get(KEYS.bindings);
    const bindings = objectOr(stored[KEYS.bindings], {});
    let changed = false;
    const next = {};
    for (const [chatId, binding] of Object.entries(bindings)) {
      if (!binding || typeof binding !== 'object') continue;
      if (typeof binding.status === 'string') { next[chatId] = binding; continue; }
      next[chatId] = { ...binding, status: binding.paused === true ? 'paused' : 'active' };
      changed = true;
    }
    if (changed) await this.chrome.storage.local.set({ [KEYS.bindings]: next });
  }

  async read() {
    const stored = await this.chrome.storage.local.get(null);
    return {
      token: typeof stored[KEYS.token] === 'string' && stored[KEYS.token] ? stored[KEYS.token] : null,
      bindings: objectOr(stored[KEYS.bindings], {}),
      journal: objectOr(stored[KEYS.journal], {}),
      killSwitch: stored[KEYS.killSwitch] === true,
      connectPending: objectOr(stored[KEYS.connectPending], null),
      prefs: objectOr(stored[KEYS.prefs], {}),
    };
  }

  async setToken(token) {
    await this.chrome.storage.local.set({ [KEYS.token]: token || null });
  }

  async setKillSwitch(enabled) {
    await this.chrome.storage.local.set({ [KEYS.killSwitch]: enabled === true });
  }

  async setConnectPending(pending) {
    await this.chrome.storage.local.set({ [KEYS.connectPending]: pending || null });
  }

  async setPrefs(patch) {
    const current = objectOr((await this.chrome.storage.local.get(KEYS.prefs))[KEYS.prefs], {});
    await this.chrome.storage.local.set({ [KEYS.prefs]: { ...current, ...patch } });
  }

  /**
   * 写一条对话的绑定缓存。`binding` 为 null 表示这条对话现在没有绑定。
   *
   * 读-改-写整张表而不是只写一个键：storage.local 没有事务，一次只写一部分
   * 会在并发写入时丢掉别的对话的记录。
   */
  async setBinding(chatId, binding) {
    const stored = await this.chrome.storage.local.get(KEYS.bindings);
    const bindings = { ...objectOr(stored[KEYS.bindings], {}) };
    if (!binding) delete bindings[chatId];
    else bindings[chatId] = binding;
    await this.chrome.storage.local.set({ [KEYS.bindings]: bindings });
    return binding;
  }

  async setJournalEntry(eventId, entry) {
    return this._serialize(async () => {
      const stored = await this.chrome.storage.local.get(KEYS.journal);
      const journal = { ...objectOr(stored[KEYS.journal], {}) };
      if (entry === null) delete journal[eventId];
      else journal[eventId] = entry;
      await this.chrome.storage.local.set({ [KEYS.journal]: this._prune(journal) });
    });
  }

  /**
   * 只保留最近 7 天、最多 2000 条。台账是「这条回传处理到哪一步」的记忆，
   * 过期记录没有任何用途，留着只会让每次写入越来越慢。
   */
  _prune(journal) {
    const cutoff = this.now() - JOURNAL_TTL_MS;
    const recent = Object.entries(journal)
      .filter(([, record]) => Date.parse(record?.updatedAt || '') >= cutoff)
      .sort((a, b) => String(b[1].updatedAt).localeCompare(String(a[1].updatedAt)))
      .slice(0, JOURNAL_MAX);
    return Object.fromEntries(recent);
  }
}

export { KEYS as STORAGE_KEYS };
