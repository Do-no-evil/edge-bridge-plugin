import { BridgeClient } from '../shared/bridge-client.js';
import { DeliveryDiagnostics } from '../shared/diagnostics.js';
import { chatConversationId, PAGE_MESSAGE, UI_MESSAGE } from '../shared/protocol.js';
import { uploadAttachment, base64ToBytes, sha256Hex } from '../shared/attachment-upload.js';
import { ExtensionStorage } from '../shared/storage.js';
import { DeliveryRunner } from './delivery.js';
import { TabChannel } from './tabs.js';

/**
 * 后台控制器：消息协议、状态读取、绑定变更、轮询编排。
 *
 * 分工是硬的：
 *   - 绑定事实唯一来源是 Bridge。本地存的那份只用于首屏渲染，每次读状态都用
 *     Bridge 的结果覆盖它。
 *   - 扩展不决定「这条回传该进哪条对话」。Bridge 按 binding_id/revision 判定
 *     之后才给出事件；扩展只负责把它送进页面、老实回报页面发生了什么。
 *   - 解绑是用户的最终决定。任何心跳、轮询、任务事件都不许把它复活。
 */

const POLL_ALARM = 'bridge-poll';
/** 页面里取一份生成文件（会话 → 对话 → 下载地址 → 字节 → 哈希）的上限。 */
const GENERATED_FETCH_TIMEOUT_MS = 120_000;
/** 每次从页面读走的字节数（Base64 后约 1MB，单条消息不扛整个文件）。 */
const GENERATED_READ_BYTES = 768 * 1024;
const GENERATED_MAX_BYTES = 200 * 1024 * 1024;
/** 同一对话两次「生成结束」唤醒的最小间隔。投递是串行的，多醒只会排队。 */
const IDLE_MERGE_MS = 1_500;
/** 连续快唤醒超过这个次数就退避，防止页面在两个状态之间抖动。 */
const IDLE_MAX_RAPID = 4;
const IDLE_BACKOFF_MS = 10_000;
/**
 * 一轮轮询正在跑时，某条对话报告「生成结束」——这一轮很可能已经把那条对话
 * 扫过去了（当时还在生成）。信号不能丢，但也不能并发再开一轮：补 **有界** 的
 * 后续复查，最多连补两轮，且只复查报过结束的那几条对话。
 */
const IDLE_MAX_CHAIN = 2;

/**
 * 「协同停滞」判定窗：绑定仍然生效，但 AionUi 那边没有在跑的任务、回传队列
 * 里没有待投递/待处理的回传、页面也不在生成——两边互相等对方动手超过这个
 * 时长，角标 +1，提醒用户去催。
 */
const STALL_AFTER_MS = 60_000;

/**
 * 角标只数「必须人来处理」的回传：Bridge 已把状态停在 needs_attention
 * （重试到上限、发送结果不明、任务失败/needs_input 等需要人接手的情况）。
 * queued/prepared 是还在自动投递路上的，不算未读；任务正常完成也不冒数字——
 * 回传本来就自动写进对话页，把每轮完成都变成角标会让数字常年不清零。
 */
const BADGE_ATTENTION_STATUSES = new Set(['needs_attention']);

export class ExtensionController {
  constructor(chromeApi, {
    fetchImpl = globalThis.fetch.bind(globalThis),
    bridgeUrl = undefined,
    validate = undefined,
    now = () => Date.now(),
  } = {}) {
    this.chrome = chromeApi;
    this.now = now;
    this.validate = validate;
    this.storage = new ExtensionStorage(chromeApi, { now });
    this.client = new BridgeClient({
      fetchImpl,
      ...(bridgeUrl ? { baseUrl: bridgeUrl } : {}),
      extensionId: chromeApi.runtime?.id,
    });
    this.tabs = null;
    this.delivery = null;
    this.diagnostics = null;
    this.initialized = false;
    this.pollPromise = null;
    this.locks = new Map();
    // 每个对话各自记「上次因生成中醒来是什么时候」，用于合并唤醒与退避。
    this.idleWakes = new Map();
    // 一轮轮询进行中收到的「生成结束」：等这一轮落地后补一轮有界复查。
    // 只记对话 ID，不记任何正文。
    this.pendingIdle = new Set();
    this.idleChain = 0;
    // 上次写入的角标数字。读不到 Bridge 时保持原值——「暂时查不了」不能被
    // 画成「没有要处理的事」。
    this.lastBadgeCount = null;
  }

  /**
   * 装配一次。并发的调用共用同一次装配：闹钟、消息、启动回调可能同时进来，
   * 各跑一遍会建出多份 delivery 与 alarm。失败的那次不留下半装状态。
   */
  async init() {
    if (this.initialized) return;
    if (!this.initPromise) {
      this.initPromise = this._init().catch((error) => {
        this.initPromise = null;
        throw error;
      });
    }
    return this.initPromise;
  }

  async _init() {
    await this.storage.init();
    // 凭据只有一处来源。调用点不再各自 `_token()` 一次再手工传，否则迟早有一条
    // 路径忘了带，回一个 401 却看不出是哪里的问题。
    this.client.tokenProvider = async () => (await this.storage.read()).token;
    // 静态 import，不能在这里用 `import()`：MV3 的 service worker 全局作用域
    // 禁止动态导入，那一步会抛错，`tabs`/`delivery` 一直是 null，闹钟轮询每
    // 一分钟静默返回，回传永远留在队列里。实测踩过。
    this.tabs = new TabChannel(this.chrome);
    this.diagnostics = new DeliveryDiagnostics(this.chrome, { now: this.now });
    this.delivery = new DeliveryRunner({
      client: this.client, storage: this.storage, tabs: this.tabs,
      ...(this.validate ? { validate: this.validate } : {}),
      now: this.now,
      canDeliver: async () => (await this.storage.read()).killSwitch !== true,
      diagnostics: this.diagnostics,
    });
    await this.chrome.alarms?.create?.(POLL_ALARM, { periodInMinutes: 1 });
    // 装配完整了才记「已初始化」。反过来的话，一次失败（存储读不出来等）会
    // 让控制器永远停在半装状态，之后每次调用都直接 return。
    this.initialized = true;
  }

  /**
   * 同一对话的操作串行化。快速连点「绑定」、绑定过程中又来一次 presence，
   * 两条路径同时读同一份本地缓存再各自写回，后写的会覆盖前一条的结果。
   */
  _withLock(chatId, operation) {
    if (!chatId) return operation();
    const previous = this.locks.get(chatId) || Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    this.locks.set(chatId, current);
    return current.finally(() => {
      if (this.locks.get(chatId) === current) this.locks.delete(chatId);
    });
  }

  async _token() {
    const state = await this.storage.read();
    return state.token;
  }

  // ---- 消息协议 ----------------------------------------------------------

  async handleMessage(message, sender) {
    await this.init();
    const tab = await this._senderTab(message, sender);
    const chatId = chatConversationId(tab?.url || '') || this._validChatId(message?.chatId);
    switch (message?.type) {
      case UI_MESSAGE.STATE:
        return this._state(chatId, tab?.id ?? null);
      case UI_MESSAGE.OVERVIEW:
        return this._overview();
      case UI_MESSAGE.CONVERSATIONS:
        return this._conversations(chatId, message?.refresh === true);
      case UI_MESSAGE.MIKA_TARGETS:
        return this._mikaTargets(message?.refresh === true, typeof message?.workspaceId === 'string' ? message.workspaceId : null);
      case UI_MESSAGE.CREATE_MIKA_TARGET:
        return this._withLock(chatId, () => this._createMikaTarget(chatId, tab?.id ?? null, message));
      case UI_MESSAGE.BINDINGS:
        return this._bindings();
      case UI_MESSAGE.UNBIND_ANY:
        return this._withLock(this._validChatId(message?.chatId), () => this._unbindAny(message?.chatId));
      case UI_MESSAGE.OPEN_CONVERSATION:
        return this._openConversation(message?.chatId);
      case UI_MESSAGE.PAGE_TITLE:
        return this._pageTitle(chatId, message);
      case UI_MESSAGE.CONNECT:
        return this._connect(chatId, tab?.id ?? null);
      case UI_MESSAGE.CONNECT_COMPLETE:
        return this._completeConnect(message?.requestId);
      case UI_MESSAGE.REVOKE_DEVICE:
        return this._revokeDevice();
      case UI_MESSAGE.BIND:
        return this._withLock(chatId, () => this._bind(chatId, tab?.id ?? null, message));
      case UI_MESSAGE.UNBIND:
        return this._withLock(chatId, () => this._unbind(chatId));
      case UI_MESSAGE.PATCH_BINDING:
        return this._withLock(chatId, () => this._patchBinding(chatId, message?.patch));
      case UI_MESSAGE.PRESENCE:
        return this._withLock(chatId, () => this._presence(chatId, tab?.id ?? null, message));
      case UI_MESSAGE.USER_TURN:
        return this._userTurn(chatId, message);
      case UI_MESSAGE.PAGE_IDLE:
        return this._pageIdle(chatId, message, tab);
      case UI_MESSAGE.KILL_SWITCH:
        return this.setKillSwitch(message?.enabled === true);
      case UI_MESSAGE.UPLOAD_ATTACHMENT:
        return this._uploadAttachment(chatId, message);
      case UI_MESSAGE.DIAGNOSTICS:
        return this._diagnostics();
      default:
        throw new Error('unknown_message');
    }
  }

  async _senderTab(message, sender) {
    if (Number.isInteger(message?.tabId)) {
      try { return await this.chrome.tabs.get(message.tabId); } catch { return null; }
    }
    return sender?.tab || null;
  }

  _validChatId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/u.test(value)
      && !['__proto__', 'constructor', 'prototype'].includes(value) ? value : null;
  }

  // ---- 状态 --------------------------------------------------------------

  /**
   * 一次读全弹窗需要的东西：Bridge 通不通、这条对话绑没绑、绑到哪。
   *
   * 只发一次 /v1/status 和（有 token 时）一次 /v1/bindings/:chatId。不再有
   * 「六路扇出各报一个诊断串」那种设计——弹窗只需要一个能据以画界面的答案。
   */
  async _state(chatId, tabId) {
    const stored = await this.storage.read();
    let pending = stored.connectPending;
    if (pending && Date.parse(pending.expiresAt || '') <= this.now()) {
      pending = null;
      await this.storage.setConnectPending(null);
    }
    let bridge = 'offline';
    let token = stored.token;
    try {
      const status = await this.client.request('/v1/status', { token: null });
      // `/v1/status` 回答的是「这个扩展 Origin 在这台 Bridge 上有没有设备授权」。
      // 本地留着 token 而 Bridge 说没配过，说明 token 已经失效（Bridge 数据被清、
      // 扩展 ID 变了）。继续拿它发请求只会每条都 401，清掉并在界面要求重新连接。
      if (status?.paired === false && token) {
        await this.storage.setToken(null);
        token = null;
      }
      bridge = 'connected';
    } catch (error) {
      bridge = BridgeClient.describe(error) === 'origin_rejected' ? 'origin_rejected' : 'offline';
    }

    let binding = chatId ? stored.bindings[chatId] || null : null;
    if (chatId && token && bridge === 'connected') {
      try {
        const authority = await this.client.request(`/v1/bindings/${encodeURIComponent(chatId)}`);
        binding = await this._syncBinding(chatId, authority?.binding || null, tabId);
      } catch (error) {
        // 读不到权威绑定不等于没有绑定。本地缓存继续用，界面标记「状态未确认」。
        if (BridgeClient.invalidatesToken(error)) {
          await this.storage.setToken(null);
          token = null;
          bridge = 'unpaired';
        } else if (error?.timeout) {
          bridge = 'unconfirmed';
        }
      }
    }
    if (binding && Number.isInteger(tabId) && binding.tabId !== tabId) {
      binding = await this.storage.setBinding(chatId, { ...binding, tabId });
    }
    return {
      bridge,
      paired: Boolean(token),
      binding,
      connectPending: Boolean(pending),
      conversationId: chatId,
      extensionId: this.chrome.runtime?.id || null,
    };
  }

  /**
   * 把 Bridge 的权威绑定写进本地缓存。`binding` 为 null 就删掉这条记录——
   * 已解除的绑定不能靠缓存复活。
   */
  async _syncBinding(chatId, binding, tabId) {
    if (!chatId) return null;
    if (!binding || binding.status === 'removed') {
      await this.storage.setBinding(chatId, null);
      return null;
    }
    return this.storage.setBinding(chatId, this._localBinding(chatId, binding, tabId));
  }

  /**
   * 读回一条绑定的权威状态。`null` 表示 Bridge 明确说这条对话没有绑定；
   * 抛错表示这次读不到（超时/离线），两者不能混为一谈。
   */
  async _readBackBinding(chatId) {
    const readBack = await this.client.request(`/v1/bindings/${encodeURIComponent(chatId)}`);
    return readBack?.binding || null;
  }

  _localBinding(chatId, binding, tabId) {
    // 执行目标的种类。Bridge 给 `target_type` 就用它；老版本 Bridge 没给这个
    // 字段时，mika 绑定仍能从身份里的 `backend_type` 认出来。
    const mika = binding.target_type === 'mika' || binding.identity?.target_type === 'mika';
    const issueIdentifier = typeof binding.issue_identifier === 'string' && binding.issue_identifier
      ? binding.issue_identifier
      : (typeof binding.identity?.multica?.issue_identifier === 'string'
        ? binding.identity.multica.issue_identifier : null);
    return {
      chatgptConversationId: chatId,
      targetType: mika ? 'mika' : (['claude', 'codex'].includes(binding.identity?.backend_type)
        ? binding.identity.backend_type : null),
      projectKey: binding.project_key || null,
      projectName: typeof binding.project_name === 'string' && binding.project_name.trim()
        ? binding.project_name.trim().slice(0, 80)
        : String(binding.project_key || '').replace(/[._-]+/gu, ' ').slice(0, 80),
      // mika 绑定没有 AionUi 会话名。给它 AionUi 的名字就是给了个假名字——那条
      // 会话根本不是目标。用 issue 标识（CWH-12）作为它的显示名。
      conversationName: mika
        ? issueIdentifier
        : (typeof binding.conversation_name === 'string'
          ? binding.conversation_name.trim().slice(0, 120) : null),
      issueIdentifier: mika ? issueIdentifier : null,
      workspace: mika && typeof binding.workspace === 'string' ? binding.workspace : null,
      aionuiConversationId: binding.aionui_conversation_id || null,
      // Agent 只转抄 Bridge 校验过的身份。Bridge 没给出就是 null，弹窗显示
      // 「Agent 未确认」，绝不按惯例填 codex。mika 是目标类型本身，由 Bridge
      // 的 `target_type` 显式给出。
      agent: mika ? 'mika' : (['claude', 'codex'].includes(binding.identity?.backend_type)
        ? binding.identity.backend_type : null),
      status: binding.status === 'paused' ? 'paused' : 'active',
      autoSubmit: binding.auto_submit === true,
      permissionPreset: ['read', 'full'].includes(binding.permission_preset)
        ? binding.permission_preset : null,
      permissionStatus: binding.permission_status || null,
      bindingId: binding.binding_id || null,
      bindingRevision: Number.isInteger(binding.binding_revision) ? binding.binding_revision : null,
      ...(Number.isInteger(tabId) ? { tabId } : {}),
      updatedAt: binding.updated_at || new Date(this.now()).toISOString(),
    };
  }

  /**
   * 设置页需要的全量视图：连接、暂停开关、所有绑定。
   *
   * 绑定列表从 Bridge 逐条读权威状态：设置页是用户放宽授权的地方，那里显示
   * 的「自动发送 / 权限档位」必须与 Bridge 上真正生效的一致，不能靠本地缓存
   * 拼一个看起来对的表。
   */
  async _overview() {
    const stored = await this.storage.read();
    const overview = {
      bridge: 'offline',
      paired: false,
      killSwitch: stored.killSwitch,
      bindings: [],
      bridgeUrl: this.client.baseUrl,
    };
    let token = stored.token;
    try {
      const status = await this.client.request('/v1/status', { token: null });
      if (status?.paired === false && token) {
        await this.storage.setToken(null);
        token = null;
      }
      overview.bridge = 'connected';
    } catch (error) {
      overview.bridge = BridgeClient.describe(error);
    }
    overview.paired = Boolean(token);
    if (!token || overview.bridge !== 'connected') return overview;

    const known = Object.entries(stored.bindings)
      .filter(([, binding]) => binding && binding.status !== 'removed')
      .map(([chatId]) => chatId);
    // 暂停的绑定也要读：设置页正是让用户把它恢复的地方。
    const all = Object.entries(stored.bindings).map(([chatId]) => chatId);
    const ids = [...new Set([...known, ...all])];
    for (const chatId of ids) {
      try {
        const authority = await this.client.request(`/v1/bindings/${encodeURIComponent(chatId)}`);
        const binding = await this._syncBinding(chatId, authority?.binding || null, null);
        if (binding) overview.bindings.push(binding);
      } catch (error) {
        if (BridgeClient.invalidatesToken(error)) {
          await this.storage.setToken(null);
          overview.paired = false;
          break;
        }
      }
    }
    return overview;
  }

  // ---- 会话列表 ----------------------------------------------------------

  /**
   * AionUi 当前可见的会话。失败时原样带回原因，绝不退回任何本地历史。
   */
  async _conversations(chatId, refresh) {
    const token = await this._token();
    if (!token) return { available: false, reason: 'unpaired', conversations: [], binding: null };
    const query = new URLSearchParams();
    if (refresh) query.set('refresh', '1');
    if (chatId) query.set('chatgpt_conversation_id', chatId);
    const suffix = query.toString() ? `?${query}` : '';
    try {
      const result = await this.client.request(`/v1/conversations${suffix}`);
      const conversations = Array.isArray(result?.conversations) ? result.conversations : [];
      return {
        available: result?.available === true,
        reason: typeof result?.reason === 'string' ? result.reason : null,
        conversations: conversations
          .filter((item) => typeof item?.aionui_conversation_id === 'string')
          .map((item) => ({
            id: item.aionui_conversation_id,
            name: typeof item.conversation_name === 'string' ? item.conversation_name : null,
            agent: ['claude', 'codex'].includes(item.agent) ? item.agent : null,
            projectName: typeof item.project_name === 'string' ? item.project_name : null,
            dispatchable: item.dispatchable === true,
            reason: typeof item.dispatch_reason === 'string' ? item.dispatch_reason : null,
            // 目录没授权时 Bridge 会带上会话自己的工作目录。弹窗用它告诉用户
            // 具体该授权哪个目录，而不是只说「不在允许范围」。
            workspace: typeof item.workspace === 'string' ? item.workspace : null,
            boundElsewhere: item.bound_to_other_conversation === true,
            // 占着这条会话的那条 ChatGPT 对话叫什么。扩展上报过标题才有值；
            // 没有就显示对话 ID 前几位，绝不拿项目名顶上。
            boundToChatId: typeof item.bound_to_conversation_id === 'string' ? item.bound_to_conversation_id : null,
            boundToTitle: typeof item.bound_to_conversation_title === 'string' ? item.bound_to_conversation_title : null,
            // 被占用的真实依据：另一条对话跑过真实任务时才有。弹窗据此区分
            // 「另一条对话只是登记过」和「那边真有活，接管会打断它」。
            blockedByTaskId: typeof item.blocked_by_task_id === 'string' ? item.blocked_by_task_id : null,
            lastRunAt: typeof item.last_run_at === 'string' ? item.last_run_at : null,
          })),
        binding: result?.binding || null,
      };
    } catch (error) {
      if (BridgeClient.invalidatesToken(error)) await this.storage.setToken(null);
      return {
        available: false,
        reason: BridgeClient.describe(error),
        conversations: [],
        binding: null,
      };
    }
  }

  // ---- Mika 目标 ---------------------------------------------------------

  /**
   * 可绑定的 Multica issue 列表。
   *
   * 扩展不碰 Multica：这里只是把 Bridge 的答复整理成弹窗要的形状。读不到
   * 时原样带回原因，绝不退回任何本地历史——列表里的每一条都是此刻可以绑定
   * 的目标，缓存一条失效的只会让用户在点下「绑定」时才被拒。
   */
  async _mikaTargets(refresh, workspaceId = null) {
    const token = await this._token();
    if (!token) {
      return {
        available: false, reason: 'unpaired', targets: [], defaultWorkspace: null,
        workspaces: [], workspaceId: null,
      };
    }
    const wsParam = workspaceId ? `&workspace_id=${encodeURIComponent(workspaceId)}` : '';
    const suffix = (refresh ? `?limit=20&offset=0&refresh=${Date.now()}` : '?limit=20&offset=0') + wsParam;
    try {
      const result = await this.client.request(`/v1/mika-targets${suffix}`);
      const targets = Array.isArray(result?.targets) ? result.targets : [];
      return {
        available: result?.available !== false,
        reason: typeof result?.reason === 'string' ? result.reason : null,
        // 不带 workspace 绑定时 Bridge 把任务派到哪。界面必须显示它：mika 目标
        // 没有 AionUi 会话，用户看不到「会话工作目录」这个参照物，不写出来就会
        // 默认任务跑在别处。
        defaultWorkspace: typeof result?.default_workspace === 'string' ? result.default_workspace : null,
        hasMore: result?.has_more === true,
        // 多工作区：Bridge 列出 profile 能进的全部工作区，以及这次实际用的那个。
        workspaces: Array.isArray(result?.workspaces)
          ? result.workspaces
            .filter((ws) => typeof ws?.id === 'string' && ws.id)
            .map((ws) => ({
              id: ws.id,
              name: typeof ws.name === 'string' ? ws.name : null,
              slug: typeof ws.slug === 'string' ? ws.slug : null,
              hasMika: ws.has_mika === true,
            }))
          : [],
        workspaceId: typeof result?.workspace_id === 'string' ? result.workspace_id : null,
        workspaceName: typeof result?.workspace_name === 'string' ? result.workspace_name : null,
        targets: targets
          .filter((item) => typeof item?.id === 'string' && item.id)
          .map((item) => ({
            id: item.id,
            identifier: typeof item.identifier === 'string' ? item.identifier : null,
            title: typeof item.title === 'string' ? item.title : null,
            status: typeof item.status === 'string' ? item.status : null,
            projectName: typeof item.project_name === 'string' ? item.project_name : null,
            boundElsewhere: typeof item.bound_to_conversation_id === 'string',
            boundToChatId: typeof item.bound_to_conversation_id === 'string' ? item.bound_to_conversation_id : null,
            boundToTitle: typeof item.bound_to_conversation_title === 'string'
              ? item.bound_to_conversation_title : null,
          })),
      };
    } catch (error) {
      if (BridgeClient.invalidatesToken(error)) await this.storage.setToken(null);
      return {
        available: false,
        reason: BridgeClient.describe(error),
        targets: [],
        defaultWorkspace: null,
        workspaces: [],
        workspaceId: null,
      };
    }
  }

  /**
   * 新建一条 issue 并把它绑到当前对话。
   *
   * 两步：先建（Bridge → Multica CLI），再走与手动选择完全相同的绑定接口。
   * 不把「建单」和「绑定」合成一个 Bridge 接口，是因为绑定的核验（issue 归属、
   * 目录白名单）必须原样跑一遍——新建的 issue 也要经过同一条证明链，而不是
   * 「我建的所以肯定合法」。
   *
   * 中途失败的语义要说清：建单成功、绑定失败时返回 `created` 目标与失败原因，
   * 用户可以在列表里再选一次它；建单本身失败则什么都不留下。
   */
  async _createMikaTarget(chatId, tabId, message) {
    if (!chatId) throw new Error('chat_url_invalid');
    const token = await this._token();
    if (!token) throw new Error('extension_not_paired');
    const title = typeof message?.title === 'string' ? message.title.trim() : '';
    if (!title) throw new Error('mika_target_title_required');

    let created;
    try {
      created = await this.client.request('/v1/mika-targets', {
        method: 'POST',
        body: {
          title: title.slice(0, 200),
          ...(typeof message?.workspaceId === 'string' && message.workspaceId
            ? { workspace_id: message.workspaceId } : {}),
          ...(typeof message?.description === 'string' && message.description.trim()
            ? { description: message.description.trim().slice(0, 4000) } : {}),
          // 幂等键由弹窗生成：超时重试时不会建出第二条一模一样的 issue。
          ...(typeof message?.idempotencyKey === 'string' && message.idempotencyKey
            ? { idempotency_key: message.idempotencyKey } : {}),
        },
      });
    } catch (error) {
      if (BridgeClient.invalidatesToken(error)) await this.storage.setToken(null);
      // 超时同样不能断言「没建成」：回读列表看它到底在不在，交给用户判断。
      // 这里不做自动重试——重试成功也说不清建出来的是哪一条。
      throw error;
    }
    const target = created?.target || null;
    if (!target?.id) throw new Error('mika_target_create_unconfirmed');

    try {
      const bound = await this._bind(chatId, tabId, {
        aionuiConversationId: target.id,
        targetType: 'mika',
        multicaWorkspaceId: target.workspace_id || created?.workspace_id || message?.workspaceId || null,
      });
      return { ok: true, target, ...bound, created: true, bound: true };
    } catch (error) {
      // 建单已经发生。如实把新目标带回去，让用户能在列表里选它、再绑一次，
      // 而不是以为这件事什么都没发生、又去建第二条。
      //
      // `ok: true` 是刻意的：后台的成功语义是「这条消息处理完了」。绑定这一步
      // 的成败由 `bound` 表达；这里回 `ok: false` 会让弹窗把整件事报成失败，
      // 连带丢掉它刚建出来的那条 issue 标识。
      return {
        ok: true,
        bound: false,
        error: error?.message || error?.code || 'binding_failed',
        target,
        created: true,
      };
    }
  }

  // ---- 全局绑定管理 -------------------------------------------------------

  /**
   * Bridge 台账里当前有效的全部绑定。
   *
   * 数据只从 Bridge 来：本地缓存只用于「Bridge 连不上时告诉用户看不了」，绝不
   * 拿它拼一份列表——缓存里可能留着已经解掉的、或别的 profile 绑的条目，用户
   * 会照着它去解一条根本不存在的绑定。
   */
  async _bindings() {
    const token = await this._token();
    if (!token) return { available: false, reason: 'unpaired', bindings: [] };
    try {
      const result = await this.client.request('/v1/bindings');
      const bindings = Array.isArray(result?.bindings) ? result.bindings : [];
      // 顺手把本地缓存对齐：Bridge 说已经不存在的绑定，缓存里也不能留着。否则
      // 弹窗一刷新还会把一条已解除的绑定当成活的。
      await this._reconcileLocalBindings(bindings);
      // 上报一次当前所有 ChatGPT 标签的标题。Bridge 只存扩展亲眼看到的值，所以
      // 「标签关掉之后标题还在」和「标题不是猜的」是同一件事。
      void this._reportOpenTabTitles();
      return {
        available: result?.available !== false,
        reason: typeof result?.reason === 'string' ? result.reason : null,
        bindings: bindings
          .filter((item) => typeof item?.chatgpt_conversation_id === 'string'
            && typeof item?.aionui_conversation_id === 'string')
          .map((item) => {
            const mika = item.target_type === 'mika';
            return {
              chatgptConversationId: item.chatgpt_conversation_id,
              aionuiConversationId: item.aionui_conversation_id,
              // 目标种类必须一路带到界面：同一个字段里可能是 AionUi 会话号，
              // 也可能是 Multica issue ID，两者显示的文案完全不同。
              targetType: mika ? 'mika' : (['claude', 'codex'].includes(item.target_type)
                ? item.target_type : null),
              conversationName: typeof item.conversation_name === 'string' ? item.conversation_name : null,
              issueIdentifier: mika && typeof item.issue_identifier === 'string' ? item.issue_identifier : null,
              projectName: typeof item.project_name === 'string' ? item.project_name : null,
              agent: item.agent === 'mika' ? 'mika'
                : ['claude', 'codex'].includes(item.agent) ? item.agent : null,
              status: item.status === 'paused' ? 'paused' : 'active',
              autoSubmit: item.auto_submit === true,
              title: typeof item.chatgpt_conversation_title === 'string' ? item.chatgpt_conversation_title : null,
              titleObservedAt: typeof item.chatgpt_conversation_title_observed_at === 'string'
                ? item.chatgpt_conversation_title_observed_at : null,
              runningTaskId: typeof item.running_task_id === 'string' ? item.running_task_id : null,
              runningTaskStatus: typeof item.running_task_status === 'string' ? item.running_task_status : null,
              lastUserTurnAt: typeof item.last_user_turn_at === 'string' ? item.last_user_turn_at : null,
              updatedAt: typeof item.updated_at === 'string' ? item.updated_at : null,
            };
          }),
      };
    } catch (error) {
      if (BridgeClient.invalidatesToken(error)) await this.storage.setToken(null);
      return { available: false, reason: BridgeClient.describe(error), bindings: [] };
    }
  }

  /**
   * 用 Bridge 的列表对齐本地缓存。只删缓存里已经不存在的；不新增——新增由
   * 各自的对话路径（state/presence）负责，它们才知道标签页 ID。
   */
  async _reconcileLocalBindings(authoritative) {
    const stored = await this.storage.read();
    const live = new Set(authoritative.map((item) => item.chatgpt_conversation_id));
    for (const chatId of Object.keys(stored.bindings)) {
      if (live.has(chatId)) continue;
      await this.storage.setBinding(chatId, null);
    }
  }

  /**
   * 解除任意一条绑定，不需要切到那条 ChatGPT 对话所在的标签页。
   *
   * 真正的动作仍是 Bridge 的 DELETE：解绑在 Bridge 上是「这条绑定不再活跃、它
   * 名下待投递的事件作废」，所有标签页下一次读状态都会看到同一个结论，所以
   * 「同步所有标签页」不是靠广播实现的，而是靠没有第二份权威。这里额外做两件事：
   *   1. 立刻清掉本地缓存，并通知所有扩展页面（storage.onChanged 会触发）；
   *   2. 取消本轮投递——不取消任何正在执行的任务，解绑从不终止任务。
   *
   * 结果必须区分「Bridge 明确解除」和「读不到」。后者不能报成功。
   */
  async _unbindAny(chatId) {
    if (!chatId) throw new Error('chat_url_invalid');
    let deletionFailed = null;
    try {
      await this.client.request(`/v1/bindings/${encodeURIComponent(chatId)}`, { method: 'DELETE' });
    } catch (error) {
      if (error?.status !== 404) deletionFailed = error;
    }
    let authority;
    try {
      const readBack = await this.client.request(`/v1/bindings/${encodeURIComponent(chatId)}`);
      authority = readBack?.binding || null;
    } catch {
      if (deletionFailed) throw new Error('binding_state_unconfirmed');
      // DELETE 成功但回读失败：权威状态已经清掉。清缓存，如实说明未回读确认。
      await this.storage.setBinding(chatId, null);
      return { ok: true, confirmed: false, chatId };
    }
    if (authority) {
      if (deletionFailed) throw deletionFailed;
      throw new Error('binding_remove_not_confirmed');
    }
    await this.storage.setBinding(chatId, null);
    // 解绑只在 Bridge 生效一次，其余标签页读到的是同一个结论。但一个还开着的
    // 页面可能正处在「上一轮还是已绑定」的认知里，让它立刻重报一次 presence：
    // Bridge 回了空绑定，页面这一侧马上知道不要再等回传。
    void this._syncOpenTabs(chatId);
    return { ok: true, confirmed: true, chatId };
  }

  /**
   * 让所有停在这条对话上的标签页立刻重报 presence。
   *
   * 只是催一次心跳，不改任何状态：Bridge 的答复才是状态本身。标签页没开、
   * 扩展刚更新过（内容脚本不在）都静默跳过——下一次心跳或下一个动作会补上。
   */
  async _syncOpenTabs(chatId) {
    if (typeof this.chrome.tabs?.query !== 'function' || !this.tabs) return;
    let tabs;
    try {
      tabs = await this.chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://www.chatgpt.com/*'] });
    } catch { return; }
    for (const item of Array.isArray(tabs) ? tabs : []) {
      if (chatConversationId(item?.url || '') !== chatId) continue;
      if (!Number.isInteger(item?.id)) continue;
      void this.tabs.message(item.id, { type: 'BRIDGE_REFRESH', conversationId: chatId });
    }
  }

  /**
   * 打开某条 ChatGPT 原始对话。网页没开着就新建一个标签页。
   *
   * Bridge 只负责告诉扩展「这条绑定对应哪条 ChatGPT 对话」；怎么打开是浏览器
   * 的事。已有标签就切过去，避免同一对话开两份、两份都在投递。
   */
  async _openConversation(chatId) {
    if (!chatId) throw new Error('chat_url_invalid');
    const url = `https://chatgpt.com/c/${chatId}`;
    const existing = this.tabs ? await this.tabs.find(chatId) : null;
    if (existing && Number.isInteger(existing.id)) {
      await this.chrome.tabs.update(existing.id, { active: true }).catch(() => {});
      if (Number.isInteger(existing.windowId)) {
        await this.chrome.windows?.update?.(existing.windowId, { focused: true }).catch(() => {});
      }
      return { ok: true, opened: false, tabId: existing.id };
    }
    const created = await this.chrome.tabs.create({ url, active: true });
    return { ok: true, opened: true, tabId: created?.id ?? null };
  }

  /**
   * 内容脚本报来的页面标题。只转存，不判断该不该有标题。
   *
   * 立即发给 Bridge：标题是页面事实，迟一步上报，标签一关就丢了。
   */
  async _pageTitle(chatId, message) {
    if (!chatId) return { ok: false, error: 'chat_url_invalid' };
    if (message?.conversationId && message.conversationId !== chatId) {
      return { ok: false, error: 'title_tab_mismatch' };
    }
    const title = typeof message?.title === 'string' ? message.title.trim().slice(0, 200) : '';
    if (!title) return { ok: true, skipped: true };
    const stored = await this.storage.read();
    if (!stored.token || stored.killSwitch) return { ok: true, skipped: true };
    try {
      await this.client.request('/v1/conversation-titles', {
        method: 'POST',
        body: { titles: [{ chatgpt_conversation_id: chatId, title }] },
      });
      return { ok: true };
    } catch (error) {
      if (BridgeClient.invalidatesToken(error)) await this.storage.setToken(null);
      return { ok: false, error: BridgeClient.describe(error) };
    }
  }

  /**
   * 把当前所有打开的 ChatGPT 标签的标题报给 Bridge。
   *
   * 用标签自己的 `title`（浏览器已经渲染好的那一行），不是去问页面。标签页从
   * 来没打开过的对话就没有标题——那就如实没有。
   */
  async _reportOpenTabTitles() {
    if (typeof this.chrome.tabs?.query !== 'function') return;
    let tabs;
    try {
      tabs = await this.chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://www.chatgpt.com/*'] });
    } catch { return; }
    const titles = [];
    for (const item of Array.isArray(tabs) ? tabs : []) {
      const chatId = chatConversationId(item?.url || '');
      const title = typeof item?.title === 'string' ? item.title.trim().slice(0, 200) : '';
      if (!chatId || !title) continue;
      titles.push({ chatgpt_conversation_id: chatId, title });
    }
    if (titles.length === 0) return;
    try {
      await this.client.request('/v1/conversation-titles', { method: 'POST', body: { titles } });
    } catch { /* 标题上报失败不影响绑定列表本身 */ }
  }

  // ---- 连接 --------------------------------------------------------------

  /**
   * 发起本机授权。verifier 留在扩展里，Bridge 只存哈希——确认页被别的程序
   * 打开也换不到 token。
   */
  async _connect(chatId, tabId) {
    const bytes = new Uint8Array(32);
    globalThis.crypto.getRandomValues(bytes);
    const verifier = btoa(String.fromCharCode(...bytes)).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/gu, '');
    let result;
    try {
      result = await this.client.request('/v1/authorization/start', {
        method: 'POST', body: { verifier }, token: null,
      });
    } catch (error) {
      throw new Error(error?.status ? `bridge_rejected_${error.status}` : BridgeClient.describe(error));
    }
    if (typeof result?.request_id !== 'string' || !/^[A-Za-z0-9_-]{24,80}$/u.test(result.request_id)
      || result.approval_url !== `${this.client.baseUrl}/authorize#${result.request_id}`) {
      throw new Error('bridge_authorization_invalid');
    }
    await this.storage.setConnectPending({
      requestId: result.request_id,
      verifier,
      expiresAt: result.expires_at,
      ...(Number.isInteger(tabId) && chatId ? { returnTabId: tabId, returnChatId: chatId } : {}),
    });
    await this.chrome.tabs.create({ url: result.approval_url, active: true });
    return { ok: true, pending: true };
  }

  async _completeConnect(requestId) {
    const stored = await this.storage.read();
    const pending = stored.connectPending;
    if (!pending || pending.requestId !== String(requestId || '')
      || Date.parse(pending.expiresAt || '') <= this.now()) {
      throw new Error('authorization_request_not_found');
    }
    const result = await this.client.request('/v1/authorization/complete', {
      method: 'POST',
      body: { request_id: pending.requestId, verifier: pending.verifier },
      token: null,
    });
    if (typeof result?.device_token !== 'string' || !/^[A-Za-z0-9_-]{32,100}$/u.test(result.device_token)) {
      throw new Error('bridge_device_token_invalid');
    }
    await this.storage.setToken(result.device_token);
    await this.storage.setConnectPending(null);
    // 授权是在别的标签页完成的，把用户送回原来那条对话。
    if (Number.isInteger(pending.returnTabId) && pending.returnChatId) {
      const tab = await this.tabs.get(pending.returnTabId);
      if (tab && chatConversationId(tab.url || '') === pending.returnChatId) {
        await this.chrome.tabs.update(pending.returnTabId, { active: true }).catch(() => {});
      }
    }
    return { ok: true, paired: true };
  }

  async _revokeDevice() {
    try { await this.client.request('/v1/device', { method: 'DELETE' }); } catch { /* 服务端已经没有了 */ }
    await this.storage.setToken(null);
    await this.storage.setConnectPending(null);
    return { ok: true };
  }

  // ---- 绑定 --------------------------------------------------------------

  /**
   * 绑定当前 ChatGPT 对话到一条 AionUi 会话。
   *
   * 请求只带两个字段：哪条对话、哪条 AionUi 会话。项目与 Agent 由 Bridge 用
   * 侧边栏核验后推导——前端没有权威来源，让它传就等于让它决定任务进哪里。
   */
  async _bind(chatId, tabId, message) {
    if (!chatId) throw new Error('chat_url_invalid');
    const aionuiConversationId = String(message?.aionuiConversationId || '');
    if (!/^[A-Za-z0-9_-]{4,100}$/u.test(aionuiConversationId)) throw new Error('binding_target_invalid');
    const token = await this._token();
    if (!token) throw new Error('extension_not_paired');
    // 目标种类。缺省是 AionUi 会话——旧调用方（以及弹窗里没切到 Mika 的情况）
    // 的语义完全不变。`target_type: 'mika'` 时这一格装的是 Multica issue ID，
    // 由 Bridge 核验；扩展不另立字段，绑定结构与派发侧保持同一份。
    const targetType = message?.targetType === 'mika' ? 'mika' : null;

    let result;
    try {
      result = await this.client.request('/v1/bindings', {
        method: 'POST',
        body: {
          chatgpt_conversation_id: chatId,
          aionui_conversation_id: aionuiConversationId,
          ...(targetType ? { target_type: targetType } : {}),
          ...(targetType === 'mika' && typeof message?.multicaWorkspaceId === 'string' && message.multicaWorkspaceId
            ? { multica_workspace_id: message.multicaWorkspaceId } : {}),
        },
      });
    } catch (error) {
      if (BridgeClient.invalidatesToken(error)) await this.storage.setToken(null);
      // 超时 = 不知道 Bridge 收到没有。绑定在 Bridge 上已经落盘的常见原因：
      // 落权限档位（Codex 的 full 档要等下一轮）比 10 秒超时更慢。实测过
      // POST 成功了、扩展却报失败、用户又点了第二次。这种情况必须回读权威
      // 状态再决定成败，不能把已生效的绑定报成未完成。
      if (!error?.timeout) throw error;
      let authority = null;
      try {
        authority = await this._readBackBinding(chatId);
      } catch {
        // 回读也读不到：这次操作的结果确实未知，按超时报出去，由用户刷新核对。
        throw error;
      }
      if (!authority || authority.aionui_conversation_id !== aionuiConversationId) throw error;
      const binding = await this._syncBinding(chatId, authority, tabId);
      void this.pollAll();
      return { ok: true, binding, confirmed: true };
    }
    // POST 已经成功，Bridge 上就绑好了。回读只是确认权威状态确实是我刚写的那
    // 一版；回读失败不等于绑定失败，不能告诉用户「绑定未完成」。
    let authority = result?.binding || null;
    let confirmed = false;
    try {
      const readBack = await this.client.request(`/v1/bindings/${encodeURIComponent(chatId)}`);
      if (readBack?.binding?.aionui_conversation_id === aionuiConversationId) {
        authority = readBack.binding;
        confirmed = true;
      }
    } catch { /* 回读失败：用 POST 应答，并标注未经回读确认 */ }
    if (!authority) throw new Error('binding_state_unconfirmed');
    const binding = await this._syncBinding(chatId, authority, tabId);
    void this.pollAll();
    return { ok: true, binding, confirmed };
  }

  async _unbind(chatId) {
    if (!chatId) throw new Error('chat_url_invalid');
    // 本地缓存可能落后于 Bridge（换了浏览器 profile、缓存被清）。先按权威状态
    // 对一次，否则用户会「解不掉一条自己看得见的绑定」。
    let deletionFailed = null;
    try {
      await this.client.request(`/v1/bindings/${encodeURIComponent(chatId)}`, { method: 'DELETE' });
    } catch (error) {
      // 已经不存在的绑定就是解除了。其它错误先记下，用回读结果判定。
      if (error?.status !== 404) deletionFailed = error;
    }
    let authority = null;
    try {
      const readBack = await this.client.request(`/v1/bindings/${encodeURIComponent(chatId)}`);
      authority = readBack?.binding || null;
    } catch (error) {
      if (!deletionFailed) {
        // DELETE 成功但回读失败：权威状态确实已经清掉。清本地缓存，如实说明
        // 「已解除，但没有回读确认」。
        await this.storage.setBinding(chatId, null);
        return { ok: true, confirmed: false };
      }
      throw new Error('binding_state_unconfirmed');
    }
    if (authority) {
      if (deletionFailed) throw deletionFailed;
      throw new Error('binding_remove_not_confirmed');
    }
    await this.storage.setBinding(chatId, null);
    return { ok: true, confirmed: true };
  }

  /**
   * 改绑定的可调项。放宽权限、开启自动发送都必须由用户在设置页显式确认，
   * 这条规则前端也拦一次，但真正的判断在 Bridge。
   */
  async _patchBinding(chatId, patch) {
    if (!chatId) throw new Error('chat_url_invalid');
    const body = {};
    if (patch?.status !== undefined) {
      if (!['active', 'paused'].includes(patch.status)) throw new Error('invalid_status');
      body.status = patch.status;
    }
    if (patch?.autoSubmit !== undefined) {
      if (typeof patch.autoSubmit !== 'boolean') throw new Error('invalid_auto_submit');
      body.auto_submit = patch.autoSubmit;
    }
    if (patch?.permissionPreset !== undefined) {
      if (!['read', 'full'].includes(patch.permissionPreset)) throw new Error('invalid_permission_preset');
      body.permission_preset = patch.permissionPreset;
    }
    if (Object.keys(body).length === 0) throw new Error('nothing_to_patch');
    await this.client.request(`/v1/bindings/${encodeURIComponent(chatId)}`, { method: 'PATCH', body });
    let authority = null;
    try {
      const readBack = await this.client.request(`/v1/bindings/${encodeURIComponent(chatId)}`);
      authority = readBack?.binding || null;
    } catch { /* 回读失败：拿 PATCH 之后的本地值先顶上 */ }
    const binding = authority
      ? await this._syncBinding(chatId, authority, null)
      : await this._applyPatchLocally(chatId, body);
    return { ok: true, binding };
  }

  async _applyPatchLocally(chatId, body) {
    const stored = await this.storage.read();
    const current = stored.bindings[chatId];
    if (!current) return null;
    const next = {
      ...current,
      ...(body.status ? { status: body.status } : {}),
      ...(body.auto_submit !== undefined ? { autoSubmit: body.auto_submit } : {}),
      ...(body.permission_preset ? { permissionPreset: body.permission_preset } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    };
    return this.storage.setBinding(chatId, next);
  }

  // ---- presence ----------------------------------------------------------

  /**
   * 上报「这个标签页停在哪条对话、是否可见」。
   *
   * Bridge 用它判断「这次 MCP 调用来自哪条对话」——隧道不传会话标识，这是
   * 浏览器能提供的唯一亲身证据。同时把权威绑定带回来：绑定在这条路径上被
   * 发现解除时，本地缓存立即跟上。
   */
  async _presence(chatId, tabId, message) {
    if (!chatId) return { ok: false, error: 'chat_url_invalid' };
    if (message?.conversationId && message.conversationId !== chatId) {
      return { ok: false, error: 'presence_tab_mismatch' };
    }
    const stored = await this.storage.read();
    if (!stored.token || stored.killSwitch) return { ok: true, skipped: true };
    try {
      const result = await this.client.request('/v1/presence', {
        method: 'POST',
        body: {
          chatgpt_conversation_id: chatId,
          ...(Number.isInteger(tabId) ? { tab_id: tabId } : {}),
          visible: message?.visible === true,
          // 回传格式能力协商（communication-compact-r2）：Bridge 按这个版本
          // 决定给这条对话投递新精简格式还是旧八项格式。旧扩展不发这个字段，
          // Bridge 一律回退旧格式——新服务配旧扩展不会把回投卡死。
          client_version: chrome.runtime.getManifest().version,
        },
      });
      await this._syncBinding(chatId, result?.binding || null, tabId);
      if (result?.binding) void this.pollAll();
      return { ok: true, bound: Boolean(result?.binding) };
    } catch (error) {
      if (BridgeClient.invalidatesToken(error)) await this.storage.setToken(null);
      return { ok: false, error: BridgeClient.describe(error) };
    }
  }

  // ---- 用户输入 ----------------------------------------------------------

  /**
   * 上报「用户在这条对话里亲手发了一条消息」。
   *
   * 这条不是 presence 的替代品：presence 是持续的可见性心跳，这条是一次性的
   * 因果事件。Bridge 把它记成一个有时间窗的授权，首轮派发用它决定这次调用
   * 属于哪条对话，用掉一次就作废。
   *
   * 不加锁，也不影响本地绑定缓存：它不改变任何绑定，只是告诉 Bridge 一个
   * 页面事实。上报失败就丢掉——下一次用户输入会再报一次，不能因为这次网络
   * 抖动就卡住后面的派发路径。
   */
  async _userTurn(chatId, message) {
    if (!chatId) return { ok: false, error: 'chat_url_invalid' };
    if (message?.conversationId && message.conversationId !== chatId) {
      return { ok: false, error: 'user_turn_tab_mismatch' };
    }
    const stored = await this.storage.read();
    if (!stored.token || stored.killSwitch) return { ok: true, skipped: true };
    const messageId = typeof message?.messageId === 'string' && /^[A-Za-z0-9-]{8,64}$/u.test(message.messageId)
      ? message.messageId : null;
    try {
      const result = await this.client.request('/v1/user-turn', {
        method: 'POST',
        body: {
          chatgpt_conversation_id: chatId,
          ...(messageId ? { message_id: messageId } : {}),
          reason: 'user_message_added',
        },
      });
      return { ok: true, bound: result?.bound === true };
    } catch (error) {
      if (BridgeClient.invalidatesToken(error)) await this.storage.setToken(null);
      return { ok: false, error: BridgeClient.describe(error) };
    }
  }

  // ---- 轮询 --------------------------------------------------------------

  /**
   * 某个页面的 ChatGPT 刚生成完，把排队的回传立刻送出去。
   *
   * 只做三件事：认这条消息属于哪条绑定、合并过密的重复上报、唤醒既有的
   * single-flight 轮询。**不在这里发任何东西**——投递仍走 `pollAll()` →
   * `delivery.run()`，页面会重新回答「现在能不能发」，用户草稿、身份校验、
   * uncertain fail closed 全部原样生效。
   *
   * 为什么值得单独一条消息：2026-11-26 诊断里 `dd64ea` 从成为队首到发出用掉
   * 120.7 秒，13 次 `policy_decided/deferred/chatgpt_still_streaming`，全部在
   * 等一个每分钟才复查一次的状态。这条把这段等待压到一两秒。
   *
   * 为什么按对话合并：同一对话一分钟内可能结束好几次生成（连续多轮）。每次
   * 都唤醒没有意义——投递是串行的，多醒几次也是排队。1.5 秒内重复的直接丢掉；
   * 连续唤醒超过 4 次就退避到 10 秒，防止页面在两个状态间抖动时把轮询打成
   * 高频。退避只影响这一条捷径，原有每分钟闹钟不受影响。
   */
  async _pageIdle(chatId, message, tab = null) {
    if (!chatId) return { ok: false, error: 'chat_url_invalid' };
    // 这条消息只认「来自真实的对话标签页」。`handleMessage` 在拿不到标签页时会
    // 退回消息里自报的 chatId，别的消息用那条路可以，这条不行：它唯一的用途是
    // 触发投递，来源不可信就不该触发。只收紧这一条，不动其它消息的路由。
    if (!tab || chatConversationId(tab.url || '') !== chatId) {
      return { ok: false, error: 'page_idle_no_tab' };
    }
    if (message?.conversationId && message.conversationId !== chatId) {
      return { ok: false, error: 'page_idle_tab_mismatch' };
    }
    const stored = await this.storage.read();
    if (!stored.token || stored.killSwitch) return { ok: true, skipped: true };
    // 只认「确实有一条绑定在这个对话上」。没有绑定就没有要投的东西，不必唤醒。
    const binding = stored.bindings?.[chatId];
    if (!binding || binding.status === 'paused' || binding.chatgptConversationId !== chatId) {
      return { ok: true, skipped: true };
    }

    // 已经有一轮在跑：不能并发再开一轮（会把同一条回传填两次）。但也不能
    // 当成「已经处理过」直接丢掉——那一轮可能早在这条对话结束生成之前就把它
    // 扫过去了，此刻正在别处忙。记下来，等这一轮落地后补一轮有界复查。
    if (this.pollPromise) {
      this.pendingIdle.add(chatId);
      return { ok: true, deferred: true };
    }

    const now = this.now();
    const previous = this.idleWakes.get(chatId) || { at: 0, streak: 0 };
    const gap = now - previous.at;
    // 合并窗口内的重复上报直接丢掉。
    if (gap < IDLE_MERGE_MS) return { ok: true, merged: true };
    // 连续短间隔（10 秒内）的唤醒超过上限就不再推进时间戳；在下一次跨过 10 秒
    // 之前都只合并。`at` 故意留在原地，所以退避不是固定的，页面停下抖动后
    // 下一轮自然恢复。
    const streak = gap < IDLE_BACKOFF_MS ? previous.streak + 1 : 1;
    if (streak > IDLE_MAX_RAPID) {
      this.idleWakes.set(chatId, { at: previous.at, streak });
      return { ok: true, merged: true };
    }
    this.idleWakes.set(chatId, { at: now, streak });
    void this.pollAll();
    return { ok: true, woke: true };
  }

  /**
   * 轮询所有绑定，投递待发回传并观察回复。
   *
   * 只允许一轮在跑：alarm 每分钟触发一次，绑定成功、presence、重排都会立刻再
   * 触发一次。两轮同时读到「这条事件还是 queued」就会同一条回传填两次、发两次。
   */
  pollAll() {
    if (this.pollPromise) return this.pollPromise;
    // 整轮轮询会把每条绑定都重新扫一遍，之前攒下的「等这一轮完了再看」的信号
    // 已经被这次覆盖，不必再补。
    this.pendingIdle.clear();
    this.idleChain = 0;
    return this._startPoll(null);
  }

  /**
   * 补一轮复查：只跑报过「生成结束」的那几条对话。
   *
   * 上限两轮。到达上限后丢掉这批信号，交回每分钟的闹钟——宁可慢一分钟，也不
   * 让一个状态反复变化的页面把轮询打成高频。
   */
  _drainIdle() {
    if (this.pollPromise) return;
    if (this.pendingIdle.size === 0) {
      this.idleChain = 0;
      return;
    }
    if (this.idleChain >= IDLE_MAX_CHAIN) {
      this.pendingIdle.clear();
      this.idleChain = 0;
      return;
    }
    const only = new Set(this.pendingIdle);
    this.pendingIdle.clear();
    this.idleChain += 1;
    void this._startPoll(only);
  }

  _startPoll(only) {
    const run = this._pollOnce(only).finally(() => {
      if (this.pollPromise === run) this.pollPromise = null;
      this._drainIdle();
    });
    this.pollPromise = run;
    return run;
  }

  async _pollOnce(only = null) {
    const state = await this.storage.read();
    if (state.killSwitch || !state.token) {
      // 总开关关着时轮询根本不跑，回传不会前进；角标如实清掉——此刻没有
      // 「正在等待扩展」的事，用户不该看到一个不再变化的数字。
      if (state.killSwitch) await this._setBadge(0);
      return;
    }
    let sawBridgeFailure = false;
    for (const [chatId, binding] of Object.entries(state.bindings)) {
      if (!binding || binding.status === 'paused' || binding.chatgptConversationId !== chatId) continue;
      // 补轮询只复查被点名的那几条；整轮轮询不受这个限制。
      if (only && !only.has(chatId)) continue;
      // 每一轮投递前重读一次开关：这一轮开始时可能还在投递另一条绑定，期间用户
      // 刚按了暂停。开关必须对正在跑的这一轮同样生效。
      if ((await this.storage.read()).killSwitch) {
        await this._setBadge(0);
        return;
      }
      try {
        const result = await this.delivery.run(chatId, binding);
        // 这一轮刚往页面里写过东西：回复不可能在同一瞬间出现，立刻去观察只会
        // 白问一次页面。下一轮（alarm 一分钟一次，或下一次心跳触发的轮询）再
        // 开始观察。
        //
        // 只跳过「刚刚投递完」这一种。`prepared`（草稿已写入、等人发）过去也在
        // 这里被跳过，于是它既不提交也不观察——事件就这样永远停在原地。
        if (result?.outcome === 'sent' || result?.outcome === 'already_prepared') continue;
        await this.delivery.observeReplies(chatId, binding);
      } catch (error) {
        if (BridgeClient.invalidatesToken(error)) {
          await this.storage.setToken(null);
          await this._setBadge(0);
          return;
        }
        sawBridgeFailure = true;
      }
    }
    // ChatGPT 生成文件导入：Bridge 登记了请求就在页面里取字节、走上传台账。
    // 放在投递之后：回传是协作主链路，取文件不能挡它。
    try {
      await this._serviceGeneratedFiles();
    } catch (error) {
      if (BridgeClient.invalidatesToken(error)) {
        await this.storage.setToken(null);
        await this._setBadge(0);
        return;
      }
    }
    // 一轮跑完刷新角标。Bridge 全程不可达时保持上次的数字：数字消失会被读成
    // 「没事了」，而实际上我们根本没看到台账。
    if (!sawBridgeFailure) await this._updateBadge();
  }

  // ---- ChatGPT 生成文件导入（generated-file-import-r1） ----------------------

  /**
   * 领取 Bridge 登记的生成文件导入请求并逐个完成。
   *
   * 字节只来自用户自己已登录的 ChatGPT 页面（内容脚本用页面自己的下载接口取），
   * 之后完全复用附件上传那条路（/v1/transfers/* + size/SHA-256 双端校验）。
   * 每轮最多处理两条，单条失败如实回报，不影响下一条。
   */
  async _serviceGeneratedFiles() {
    let listed;
    try {
      listed = await this.client.request('/v1/generated-files/pending');
    } catch (error) {
      if (BridgeClient.invalidatesToken(error)) throw error;
      return; // 旧 Bridge 没有这条路由（404）或暂时不可达：本轮跳过。
    }
    const requests = Array.isArray(listed?.requests) ? listed.requests.slice(0, 2) : [];
    for (const request of requests) {
      if ((await this.storage.read()).killSwitch) return;
      await this._importGeneratedFile(request);
    }
  }

  async _importGeneratedFile(request) {
    const chatId = this._validChatId(request?.chatgpt_conversation_id);
    const requestId = typeof request?.request_id === 'string' && /^gfr_[a-f0-9]{24}$/u.test(request.request_id)
      ? request.request_id : null;
    if (!chatId || !requestId) return { ok: false, error: 'invalid_request' };
    const base = `/v1/generated-files/${requestId}`;
    try {
      await this.client.request(`${base}/claim`, { method: 'POST', body: {} });
    } catch {
      return { ok: false, error: 'claim_rejected' }; // 别人领了、绑定已停用：不碰它。
    }
    const fail = async (error, detail = null) => {
      try {
        await this.client.request(`${base}/fail`, {
          method: 'POST',
          body: { error, ...(detail ? { detail: String(detail).slice(0, 300) } : {}) },
        });
      } catch { /* 租约到期后 Bridge 会自己退回待办 */ }
      return { ok: false, error };
    };

    // 优先用这条对话自己的标签页；没有就用任意一个 ChatGPT 页面——取哪条对话
    // 的文件由请求里的对话 ID 决定，页面只提供用户的登录会话。
    const state = await this.storage.read();
    let tab = await this.tabs.resolve(chatId, state.bindings?.[chatId] || null);
    if (!tab && typeof this.chrome.tabs?.query === 'function') {
      try {
        const tabs = await this.chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://www.chatgpt.com/*'] });
        tab = (Array.isArray(tabs) ? tabs : []).find((item) => Number.isInteger(item?.id)) || null;
      } catch { tab = null; }
    }
    if (!tab) return fail('no_chatgpt_tab', '浏览器里没有打开的 ChatGPT 页面');
    const ready = await this.tabs.ensureContentScript(tab.id);
    if (!ready.ok) return fail('page_unavailable', ready.reason);

    const fetched = await this.tabs.message(tab.id, { type: PAGE_MESSAGE.FETCH_GENERATED, request }, GENERATED_FETCH_TIMEOUT_MS);
    if (!fetched || fetched.timedOut) return fail('page_fetch_timeout');
    if (fetched.ok !== true) return fail(fetched.error || 'page_fetch_failed', fetched.detail || null);

    let bytes;
    try {
      if (!Number.isSafeInteger(fetched.size) || fetched.size <= 0 || fetched.size > GENERATED_MAX_BYTES) {
        return fail('page_reported_invalid_size');
      }
      bytes = new Uint8Array(fetched.size);
      let offset = 0;
      while (offset < fetched.size) {
        const chunk = await this.tabs.message(tab.id, {
          type: PAGE_MESSAGE.READ_GENERATED, handle: fetched.handle, offset, length: GENERATED_READ_BYTES,
        }, 15_000);
        if (!chunk || chunk.timedOut || chunk.ok !== true || chunk.offset !== offset || !chunk.length) {
          return fail('page_read_failed', chunk?.error || null);
        }
        const part = base64ToBytes(chunk.data_base64);
        if (part.length !== chunk.length || offset + part.length > fetched.size) return fail('page_read_failed', 'length_mismatch');
        bytes.set(part, offset);
        offset += part.length;
      }
    } finally {
      void this.tabs.message(tab.id, { type: PAGE_MESSAGE.RELEASE_GENERATED, handle: fetched.handle }, 5_000);
    }
    // 页面算的哈希与后台收到的字节必须一致，再交给 Bridge 做第三次核对。
    if (await sha256Hex(bytes) !== fetched.sha256) return fail('page_transfer_corrupted');

    let uploaded;
    try {
      uploaded = await uploadAttachment(this.client, {
        chatgptConversationId: chatId,
        bytes,
        filename: fetched.filename,
        sha256HexPrecomputed: fetched.sha256,
      });
    } catch (error) {
      return fail(error?.code || 'upload_failed', error?.stage || null);
    }
    try {
      await this.client.request(`${base}/complete`, {
        method: 'POST',
        body: { transfer_id: uploaded.transferId, source: fetched.source || null },
      });
    } catch (error) {
      return fail(error?.code || 'complete_rejected');
    }
    return { ok: true, transferId: uploaded.transferId };
  }

  // ---- 角标 ---------------------------------------------------------------

  /**
   * 数一遍所有绑定里「必须人来处理」的事，写成图标角标。
   *
   * 首选来源是 `/v1/attention`：BridgeWatch（菜单栏监控）是注意级判定的唯一
   * 引擎，每 10 秒发布一次结论，Bridge 原样转发。读它，扩展角标与程序坞
   * Dock 角标就是同一个数字——同一套规则、同一时刻的同一个结论。
   *
   * BridgeWatch 没在跑（或结论过期）时回退到本地的粗判定：needs_attention
   * 回传数 + 协同停滞绑定数。粗判定规则窄（看不到接管/交回证据），两边可能
   * 短暂不一致，这是降级而不是常态。
   *
   * 任何一条数据读不到时整次更新放弃并保留旧数字——宁可是旧数字，也不能
   * 把「读不到」画成「清零」。
   */
  async _updateBadge() {
    const state = await this.storage.read();
    if (!state.token) {
      await this._setBadge(0);
      return;
    }
    const published = await this._publishedAttention();
    if (published !== null) {
      await this._setBadge(published);
      return;
    }
    let roster;
    try {
      roster = await this._bindings();
    } catch {
      return; // 绑定名单读不到：整次更新放弃，角标保持原值。
    }
    if (!roster?.available) return;
    let attentionTotal = 0;
    let stalledCount = 0;
    for (const entry of roster.bindings) {
      if (entry.status === 'paused') continue;
      const chatId = entry.chatgptConversationId;
      let listed;
      try {
        listed = await this.client.request(`/v1/events?conversation_id=${encodeURIComponent(chatId)}`);
      } catch {
        return; // 读不到这条的台账：整次更新放弃，角标保持原值。
      }
      const events = listed?.events || [];
      let attention = 0;
      let actionable = false; // 还有自动流程要走的：不算停滞。
      for (const event of events) {
        if (BADGE_ATTENTION_STATUSES.has(event.status)) attention += 1;
        else if (event.status === 'queued' || event.status === 'prepared') actionable = true;
      }
      attentionTotal += attention;
      if (attention > 0) continue; // 已经在等人了，不再按停滞重复计数。
      if (actionable) continue;
      if (await this._stalled(chatId, entry)) stalledCount += 1;
    }
    await this._setBadge(attentionTotal + stalledCount);
  }

  /**
   * 读 BridgeWatch 发布的注意级结论。可用条件：端点答 available 且 count 是
   * 非负数字（Bridge 侧已做过 2 分钟新鲜度把关）。其余情况返回 null 走回退。
   */
  async _publishedAttention() {
    try {
      const result = await this.client.request('/v1/attention');
      if (result?.available !== true) return null;
      const count = result.attention_count;
      return typeof count === 'number' && count >= 0 ? count : null;
    } catch {
      return null; // 端点不存在（Bridge 未重启）或读不到：走回退。
    }
  }

  /**
   * 这条绑定此刻是不是「两边都停了」。证据链（全部来自权威来源，不猜）：
   *
   *   - Bridge：`running_task_id` 为空 → AionUi 侧没有在跑的任务；
   *   - Bridge：最后一次真实活动（任务推进/回传记录、用户亲手发消息）距今
   *     超过 STALL_AFTER_MS。presence 心跳不算活动——它每 20 秒都刷新，
   *     拿它当活动证据停滞就永远判不出来；
   *   - 页面：不在生成。问得到才参与判定；标签冻结或没有监听就按「不知道」
   *     处理，不计停滞。
   *
   * 没有打开这条对话的标签页时按停滞计：工作无法被观察，而任务运行与否
   * Bridge 已经答过了——「标签关了」不改变「两边都停着」这个事实。
   */
  async _stalled(chatId, entry) {
    if (entry.runningTaskId) return false;
    const state = await this.storage.read();
    const binding = state.bindings[chatId];
    if (!binding) return false;
    const tab = await this.tabs.resolve(chatId, binding);
    if (tab) {
      const fact = await this.tabs.message(tab.id, { type: 'BRIDGE_READY', conversationId: chatId });
      if (fact?.available === true && fact.streaming === true) return false;
      if (!(fact?.available === true)) return false; // 冻结/未就绪：不知道，不计。
    }
    const lastActivity = Math.max(
      Date.parse(entry.updatedAt || '') || 0,
      Date.parse(entry.lastUserTurnAt || '') || 0,
    );
    if (!lastActivity) return false;
    return this.now() - lastActivity > STALL_AFTER_MS;
  }

  /** 写角标。chrome.action 不存在（旧浏览器/测试桩没给）时静默跳过。 */
  async _setBadge(count) {
    if (count === this.lastBadgeCount) return;
    this.lastBadgeCount = count;
    try {
      await this.chrome.action?.setBadgeText?.({ text: count > 0 ? String(count) : '' });
    } catch { /* 角标写不进去不影响轮询；下一轮再试。 */ }
  }

  // ---- 其它 --------------------------------------------------------------

  async setKillSwitch(enabled) {
    await this.storage.setKillSwitch(enabled);
    return { ok: true, enabled };
  }

  /** 设置页的诊断信息。没有技术细节的界面看不到它，也不会被它塞满。 */
  /**
   * 用户指定附件 → Bridge 上传台账（attachment-transfer-r1）。
   *
   * 字节来自扩展页面 <input type="file"> 的真实 File 句柄，由页面读完以
   * Base64 经 message 转交（MV3 service worker 拿不到页面里的 File 对象）。
   * 上传逻辑全部在 shared/attachment-upload.js：目标会话由 Bridge 按绑定
   * 台账核对，完整性由 init/commit 的 size + SHA-256 双端校验保证。
   * 扩展侧不指定任何磁盘路径。
   */
  async _uploadAttachment(chatId, message) {
    const conversationId = this._validChatId(message?.chatgptConversationId) || chatId;
    if (!conversationId) {
      return { ok: false, error: 'conversation_required' };
    }
    const attachment = message?.attachment;
    if (!attachment || typeof attachment.dataBase64 !== 'string' || !attachment.dataBase64) {
      return { ok: false, error: 'attachment_bytes_required' };
    }
    let bytes;
    try {
      bytes = base64ToBytes(attachment.dataBase64);
    } catch {
      return { ok: false, error: 'attachment_bytes_invalid_base64' };
    }
    try {
      const result = await uploadAttachment(this.client, {
        chatgptConversationId: conversationId,
        bytes,
        filename: attachment.filename,
        sha256HexPrecomputed: attachment.sha256,
        relativePath: typeof attachment.relativePath === 'string' && attachment.relativePath
          ? attachment.relativePath : null,
      });
      return { ok: true, ...result };
    } catch (error) {
      return { ok: false, error: error?.code || 'attachment_upload_failed', stage: error?.stage || null };
    }
  }

  async _diagnostics() {
    const state = await this.storage.read();
    const result = {
      extensionId: this.chrome.runtime?.id || null,
      bridgeUrl: this.client.baseUrl,
      paired: Boolean(state.token),
      bindings: Object.keys(state.bindings).length,
      journal: Object.keys(state.journal).length,
      killSwitch: state.killSwitch,
    };
    try {
      const health = await this.client.request('/v1/health');
      result.bridge = health?.ok === true ? 'ok' : 'invalid_response';
    } catch (error) {
      result.bridge = BridgeClient.describe(error);
    }
    // 最近 40 条投递环节事实：回传卡在哪一环，这一栏直接给出来。只含环节名、
    // 事件 ID、task_id、结果与原因码，没有正文与凭据。
    const recent = await this.diagnostics?.read({ limit: 40 });
    if (Array.isArray(recent) && recent.length > 0) result.delivery = recent;
    return result;
  }
}
