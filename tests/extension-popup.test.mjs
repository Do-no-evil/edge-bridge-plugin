import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * 弹窗的 L2 测试：真模块 + 最小假 DOM。
 *
 * 弹窗只有两个屏，但它是用户唯一能看见「到底绑到哪、还在不在」的地方。这里钉住
 * 三件不能错的事：
 *   1. 读不到 AionUi 侧边栏时只说一句原因，不列出任何本地历史，也不许再点绑定；
 *   2. 已绑定的对话显示会话名、Agent 和状态，解绑后立刻回到选择屏；
 *   3. 界面文案不说「已完成」「已发送」这种页面给不出的结论。
 */

class FakeNode {
  constructor(tagName, doc) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parent = null;
    this.listeners = new Map();
    this.classes = new Set();
    this.attributes = new Map();
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.value = '';
    this.checked = false;
    this.title = '';
    this.type = '';
    this.name = '';
  }

  get classList() {
    const classes = this.classes;
    return {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
    };
  }

  get className() {
    return [...this.classes].join(' ');
  }

  set className(value) {
    this.classes = new Set(String(value).split(/\s+/u).filter(Boolean));
  }

  append(...nodes) {
    for (const node of nodes) {
      const child = typeof node === 'string' ? this.ownerDocument.createTextNode(node) : node;
      child.parent = this;
      this.children.push(child);
    }
  }

  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  dispatch(type) {
    for (const listener of this.listeners.get(type) || []) listener({ type, target: this });
  }

  click() {
    if (this.disabled) return;
    this.dispatch('click');
  }

  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }

  /** 收集整棵子树的可见文本，断言文案用。 */
  get text() {
    return [this.textContent, ...this.children.map((child) => child.text || '')].join('').trim();
  }

  get all() {
    return this.children.flatMap((child) => [child, ...child.all]);
  }
}

class FakeDocument {
  constructor(ids) {
    this.byId = new Map(ids.map(([id, tag]) => [id, new FakeNode(tag, this)]));
  }

  createElement(tagName) {
    return new FakeNode(tagName, this);
  }

  getElementById(id) {
    return this.byId.get(id) || null;
  }

  createElement(tag) { return new FakeNode(tag, this); }
  createTextNode(text) {
    const node = new FakeNode('#text', this);
    node.textContent = text;
    return node;
  }
}

const IDS = [
  ['connection', 'span'], ['notice', 'p'], ['unbound', 'section'], ['bound', 'section'],
  ['disconnected', 'section'], ['search', 'input'], ['conversations', 'ul'], ['bind', 'button'],
  ['refresh', 'button'], ['connect', 'button'], ['bound-name', 'span'], ['bound-agent', 'span'],
  ['bound-status', 'span'], ['bound-auto', 'span'], ['toggle-pause', 'button'], ['unbind', 'button'],
  ['attachment', 'button'], ['attachment-input', 'input'], ['attachment-progress', 'p'],
  ['settings', 'button'],
  ['manage', 'details'], ['manage-empty', 'p'], ['manage-note', 'p'], ['managed-bindings', 'ul'],
  // Mika 目标面板（mika-targets-r1）。popup.js 每碰一个不存在的 id 就会在
  // 加载时抛错，所以这里必须与实际用到的 DOM 完全一致。
  ['target-switch', 'div'], ['target-aion', 'button'], ['target-mika', 'button'],
  ['pane-aion', 'div'], ['pane-mika', 'div'], ['mika-search', 'input'], ['mika-targets', 'ul'],
  ['mika-bind', 'button'], ['mika-refresh', 'button'], ['mika-workspace', 'p'], ['mika-ws', 'select'],
  ['mika-create', 'details'], ['mika-title', 'input'], ['mika-description', 'textarea'],
  ['mika-create-submit', 'button'], ['mika-create-note', 'p'],
];

/** 装好全局假浏览器，再加载真弹窗模块。模块在 import 时就会跑一次 main()。 */
async function openPopup(responses) {
  const document = new FakeDocument(IDS);
  // 与 popup.html 对齐：这颗按钮在标记里就带 disabled，标题为空时不能建单。
  // 假 DOM 不会解析属性，这里如实补上，否则测不到「初始不可点」这条。
  document.getElementById('mika-create-submit').disabled = true;
  const sent = [];
  const storageListeners = [];
  const runtimeMessages = [];

  globalThis.document = document;
  globalThis.chrome = {
    runtime: {
      id: 'a'.repeat(32),
      async sendMessage(message) {
        runtimeMessages.push(message);
        const handler = responses[message.type];
        if (!handler) return { ok: false, error: 'unexpected_message' };
        return handler(message);
      },
      openOptionsPage() {},
    },
    storage: { onChanged: { addListener: (listener) => storageListeners.push(listener) } },
    tabs: {
      async query() { return [{ id: 7, url: 'https://chatgpt.com/c/chatgpt_conversation_A1234567' }]; },
    },
  };

  const module = await import(`../extensions/chatgpt-aion-return/popup/popup.js?test=${Math.random()}`);
  await settle();
  return {
    document, sent, runtimeMessages, storageListeners,
    el: (id) => document.getElementById(id),
    module,
    notifyStorage(changes) { for (const listener of storageListeners) listener(changes); },
  };
}

async function settle() {
  // 弹窗的 main() 是若干次串行 await；让出几个微任务周期，它就跑完了。
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

const CHAT = 'chatgpt_conversation_A1234567';

function stateResponse(overrides = {}) {
  return () => ({
    ok: true,
    bridge: 'connected', paired: true, binding: null, connectPending: false,
    conversationId: CHAT, extensionId: 'a'.repeat(32), ...overrides,
  });
}

function conversationsResponse(overrides = {}) {
  return () => ({
    ok: true,
    available: true,
    reason: null,
    conversations: [
      { id: 'conv_a_1234', name: '研究会话', agent: 'claude', projectName: 'Alpha', dispatchable: true, reason: null, boundElsewhere: false, lastRunAt: null },
      { id: 'conv_b_1234', name: '实现会话', agent: 'codex', projectName: 'Alpha', dispatchable: true, reason: null, boundElsewhere: false, lastRunAt: null },
    ],
    binding: null,
    ...overrides,
  });
}

test('an unbound conversation offers the AionUi sidebar list and binds the selection', async () => {
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse(),
    bind: (message) => ({
      ok: true,
      confirmed: true,
      binding: {
        chatgptConversationId: CHAT, conversationName: message.aionuiConversationId === 'conv_b_1234' ? '实现会话' : '研究会话',
        agent: 'codex', status: 'active', autoSubmit: false, projectName: 'Alpha',
      },
    }),
  });

  assert.equal(popup.el('unbound').hidden, false);
  assert.equal(popup.el('bound').hidden, true);
  const radios = popup.el('conversations').all.filter((node) => node.tagName === 'INPUT');
  assert.equal(radios.length, 2);
  assert.equal(popup.el('bind').disabled, true, '没选之前不能绑');

  const codex = radios.find((radio) => radio.value === 'conv_b_1234');
  codex.checked = true;
  codex.dispatch('change');
  assert.equal(popup.el('bind').disabled, false);

  popup.el('bind').dispatch('click');
  await settle();
  const bindMessage = popup.runtimeMessages.find((message) => message.type === 'bind');
  assert.equal(bindMessage.aionuiConversationId, 'conv_b_1234');
  assert.equal(bindMessage.tabId, 7);
  // 绑定成功后直接切到已绑定屏，不需要用户再点一次。
  assert.equal(popup.el('bound').hidden, false);
  assert.equal(popup.el('bound-name').textContent, '实现会话');
  assert.equal(popup.el('bound-agent').textContent, 'Codex');
  assert.equal(popup.el('bound-status').textContent, '正常');
  assert.equal(popup.el('bound-auto').textContent, '关闭（只填入，不发送）');
});

test('an unreadable sidebar shows one reason and refuses to bind anything', async () => {
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse({
      available: false, reason: 'not_paired', conversations: [], binding: null,
    }),
  });

  assert.match(popup.el('notice').textContent, /AionUi/u);
  assert.match(popup.el('notice').textContent, /Bridge/u);
  assert.equal(popup.el('notice').hidden, false);
  assert.equal(popup.el('notice').className, 'notice error');
  assert.equal(popup.el('conversations').all.filter((node) => node.tagName === 'INPUT').length, 0,
    '读不到就一条候选都不显示，尤其不能显示本地历史');
  assert.equal(popup.el('bind').disabled, true);
  assert.equal(popup.el('search').disabled, true);
  // 失败原因不能被说成「AionUi 没有会话」。
  assert.doesNotMatch(popup.el('conversations').text, /没有可见的会话/u);
});

test('a directory failure that is not a pairing problem asks the user to refresh', async () => {
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse({
      available: false, reason: 'aionui_unavailable', conversations: [], binding: null,
    }),
  });
  assert.match(popup.el('notice').textContent, /刷新/u);
  assert.equal(popup.el('bind').disabled, true);
});

test('a bound conversation shows the authoritative values and unbinds back to the list', async () => {
  const binding = {
    chatgptConversationId: CHAT, conversationName: '研究会话', agent: 'claude',
    status: 'paused', autoSubmit: true, projectName: 'Alpha',
    aionuiConversationId: 'conv_a_1234',
  };
  let current = stateResponse({ binding });
  const popup = await openPopup({
    state: () => current(),
    conversations: conversationsResponse(),
    unbind: () => { current = stateResponse({ binding: null }); return { ok: true, confirmed: true }; },
    'patch-binding': () => ({ ok: true, binding: { ...binding, status: 'active' } }),
  });

  assert.equal(popup.el('bound').hidden, false);
  assert.equal(popup.el('bound-name').textContent, '研究会话');
  assert.equal(popup.el('bound-agent').textContent, 'Claude');
  assert.equal(popup.el('bound-status').textContent, '已暂停');
  assert.equal(popup.el('bound-auto').textContent, '开启');
  assert.equal(popup.el('toggle-pause').textContent, '恢复');

  popup.el('unbind').dispatch('click');
  await settle();
  assert.equal(popup.el('unbound').hidden, false, '解绑后立刻回到选择屏');
  assert.equal(popup.el('bound').hidden, true);
  const listed = popup.el('conversations').all.filter((node) => node.tagName === 'INPUT');
  assert.equal(listed.length, 2);
});

test('the Agent is never guessed: an unverified binding says so', async () => {
  const popup = await openPopup({
    state: stateResponse({
      binding: {
        chatgptConversationId: CHAT, conversationName: '会话', agent: null,
        status: 'active', autoSubmit: false, projectName: 'Alpha',
      },
    }),
    conversations: conversationsResponse(),
  });
  assert.equal(popup.el('bound-agent').textContent, 'Agent 未确认');
});

test('a Bridge that is not running asks the user to connect instead of showing empty lists', async () => {
  const popup = await openPopup({
    state: stateResponse({ bridge: 'offline', paired: false, binding: null }),
    conversations: conversationsResponse({ available: false, reason: 'unpaired', conversations: [] }),
  });
  assert.equal(popup.el('disconnected').hidden, false);
  assert.equal(popup.el('connection').textContent, 'Bridge 未运行');
  assert.equal(popup.el('unbound').hidden, true);
  assert.equal(popup.el('bound').hidden, true);
});

test('the popup never claims the result was delivered or answered', async () => {
  const popup = await openPopup({
    state: stateResponse({
      binding: {
        chatgptConversationId: CHAT, conversationName: '研究会话', agent: 'claude',
        status: 'active', autoSubmit: true, projectName: 'Alpha',
      },
    }),
    conversations: conversationsResponse(),
  });
  // 「已发送」「已收到」「已完成」这些是页面给不出的事实，弹窗不该出现。
  assert.doesNotMatch(popup.el('bound').text, /已发送|已收到|已完成|已送达/u);
  assert.doesNotMatch(popup.el('notice').text, /已发送|已收到|已完成|已送达/u);
});

// 灰掉的选项必须自己说清原因。用户看到的是一行灰字，没有解释就只能猜是插件
// 坏了还是 AionUi 配错了。现场四条真实会话里三条被灰掉，其中两条是目录没授权，
// 一条是 Agent 不支持。
test('every disabled conversation states its own reason instead of just greying out', async () => {
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse({
      conversations: [
        { id: 'conv_a_1234', name: '可绑会话', agent: 'claude', projectName: null, dispatchable: true, reason: null, boundElsewhere: false },
        {
          id: 'conv_b_1234', name: '目录未授权', agent: 'claude', projectName: 'haw', dispatchable: false,
          reason: 'workspace_not_allowed', workspace: '/Users/example/Documents/HAW', boundElsewhere: false,
        },
        {
          id: 'conv_c_1234', name: '助手会话', agent: null, projectName: null, dispatchable: false,
          reason: 'agent_not_supported', boundElsewhere: false,
        },
        {
          id: 'conv_d_1234', name: '别人占着', agent: 'claude', projectName: null, dispatchable: true,
          reason: null, boundElsewhere: true, blockedByTaskId: 'task_20261123124641_2679f2',
        },
      ],
    }),
  });

  // 原因挂在 label 上（radio 的父节点），不是 li。
  const byValue = new Map();
  for (const label of popup.el('conversations').all) {
    if (label.tagName !== 'LABEL') continue;
    const radio = label.all.find((node) => node.tagName === 'INPUT');
    if (radio) byValue.set(radio.value, label);
  }
  const reasonOf = (id) => byValue.get(id).title;
  assert.equal(byValue.get('conv_a_1234').title, '', '能选的不带原因');
  assert.match(reasonOf('conv_b_1234'), /\/Users\/example\/Documents\/HAW/u, '目录没授权要说出具体目录');
  assert.match(reasonOf('conv_c_1234'), /Claude 或 Codex/u);
  assert.match(reasonOf('conv_d_1234'), /另一条 ChatGPT 对话/u);
  assert.match(reasonOf('conv_d_1234'), /任务/u, '那边有真实任务时要说清，而不是只说被绑定');
  // 灰掉的行里也要有一行可见的说明，不能只有 title（触屏和键盘看不到）。
  const visibleReason = (id) => byValue.get(id).all
    .filter((node) => node.classes?.has?.('reason')).map((node) => node.textContent).join('');
  assert.match(visibleReason('conv_b_1234'), /HAW/u);
  assert.match(visibleReason('conv_c_1234'), /Claude 或 Codex/u);
  assert.equal(visibleReason('conv_a_1234'), '');
});

// ---- 绑定管理 ----
//
// 折叠区只在展开时读 Bridge；只列当前有效绑定；每条给出会话名、Agent、ChatGPT
// 标题、自动回传状态；可打开原对话、可当场解除（有确认，运行中任务写进提示）。

function manageResponse(bindings) {
  return () => ({ ok: true, available: true, reason: null, bindings });
}

const MANAGED = [
  {
    chatgptConversationId: 'chatgpt_conversation_A1234567',
    aionuiConversationId: 'conv_a_1234',
    conversationName: '研究会话', projectName: 'Alpha', agent: 'claude',
    status: 'active', autoSubmit: true, title: '第三轮协同',
    titleObservedAt: new Date().toISOString(),
    runningTaskId: null, runningTaskStatus: null,
  },
  {
    chatgptConversationId: 'chatgpt_conversation_B1234567',
    aionuiConversationId: 'conv_b_1234',
    conversationName: '实现会话', projectName: 'Alpha', agent: 'codex',
    status: 'paused', autoSubmit: false, title: null,
    titleObservedAt: null,
    runningTaskId: 'task_20261123124641_2679f2', runningTaskStatus: 'running',
  },
];

test('the management panel stays folded until opened and then lists only what Bridge returns', async () => {
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse(),
    bindings: manageResponse(MANAGED),
  });
  // 折叠着就不读列表：管理不是每次打开弹窗都该付的请求。
  assert.equal(popup.runtimeMessages.filter((message) => message.type === 'bindings').length, 0);
  assert.equal(popup.el('manage').hidden, false);

  popup.el('manage').open = true;
  popup.el('manage').dispatch('toggle');
  await settle();

  const rows = popup.el('managed-bindings').all.filter((node) => node.tagName === 'LI');
  assert.equal(rows.length, 2);
  const text = popup.el('managed-bindings').text;
  assert.match(text, /研究会话/u);
  assert.match(text, /Claude/u);
  assert.match(text, /第三轮协同/u, '标题来自扩展上报');
  assert.match(text, /自动发送开启/u);
  assert.match(text, /实现会话/u);
  assert.match(text, /Codex/u);
  assert.match(text, /未获取到标题/u, '没上报过标题就如实说没有，不拿项目名冒充');
  assert.doesNotMatch(text, /未获取到标题（对话 [^）]*）[\s\S]*Alpha[\s\S]*未获取到标题/u);
  assert.match(text, /已暂停/u);
  assert.match(text, /有任务正在执行/u);
});

test('removing another conversation binding asks first and warns about a running task', async () => {
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse(),
    bindings: () => ({ ok: true, available: true, reason: null, bindings: MANAGED }),
    'unbind-any': () => ({ ok: true, confirmed: true, chatId: 'chatgpt_conversation_B1234567' }),
  });
  popup.el('manage').open = true;
  popup.el('manage').dispatch('toggle');
  await settle();

  const row = popup.el('managed-bindings').all
    .filter((node) => node.tagName === 'LI')
    .find((node) => node.text.includes('实现会话'));
  const unbind = row.all.find((node) => node.tagName === 'BUTTON' && node.textContent === '解除绑定');
  unbind.dispatch('click');
  await settle();

  // 点一次不解，只是展开确认；确认里写清影响。
  assert.equal(popup.runtimeMessages.filter((message) => message.type === 'unbind-any').length, 0);
  assert.match(popup.el('managed-bindings').text, /确认解除/u);
  assert.match(popup.el('managed-bindings').text, /任务会继续跑完/u);
  assert.match(popup.el('managed-bindings').text, /不再回传到/u);
  assert.match(popup.el('managed-bindings').text, /不会删除/u);

  const confirm = popup.el('managed-bindings').all
    .find((node) => node.tagName === 'BUTTON' && node.textContent === '确认解除');
  confirm.dispatch('click');
  await settle();
  const message = popup.runtimeMessages.find((item) => item.type === 'unbind-any');
  assert.equal(message.chatId, 'chatgpt_conversation_B1234567');
});

test('opening a bound conversation asks the background and needs no page switch', async () => {
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse(),
    bindings: manageResponse(MANAGED),
    'open-conversation': () => ({ ok: true, opened: true, tabId: 12 }),
  });
  popup.el('manage').open = true;
  popup.el('manage').dispatch('toggle');
  await settle();

  const open = popup.el('managed-bindings').all
    .find((node) => node.tagName === 'BUTTON' && node.textContent === '打开对话');
  open.dispatch('click');
  await settle();
  const message = popup.runtimeMessages.find((item) => item.type === 'open-conversation');
  assert.equal(message.chatId, 'chatgpt_conversation_A1234567');
});

test('an empty or unreadable binding list is not reported as "nothing is bound"', async () => {
  const empty = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse(),
    bindings: manageResponse([]),
  });
  empty.el('manage').open = true;
  empty.el('manage').dispatch('toggle');
  await settle();
  assert.equal(empty.el('manage-empty').hidden, false);
  assert.match(empty.el('manage-empty').textContent, /没有有效绑定/u);

  const unreadable = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse(),
    bindings: () => ({ ok: true, available: false, reason: 'bridge_offline', bindings: [] }),
  });
  unreadable.el('manage').open = true;
  unreadable.el('manage').dispatch('toggle');
  await settle();
  assert.equal(unreadable.el('manage-empty').hidden, true, '读不到时不能说没有绑定');
  assert.equal(unreadable.el('manage-note').hidden, false);
  assert.match(unreadable.el('manage-note').textContent, /读不到/u);
});

test('a conversation taken by another chat names that chat in the picker', async () => {
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse({
      conversations: [
        { id: 'conv_a_1234', name: '可绑会话', agent: 'claude', projectName: null, dispatchable: true, reason: null, boundElsewhere: false },
        {
          id: 'conv_d_1234', name: '别人占着', agent: 'claude', projectName: null, dispatchable: true,
          reason: null, boundElsewhere: true, blockedByTaskId: 'task_20261123124641_2679f2',
          boundToChatId: 'chatgpt_conversation_B1234567', boundToTitle: '实现回传',
        },
        {
          id: 'conv_e_1234', name: '没有标题', agent: 'claude', projectName: null, dispatchable: true,
          reason: null, boundElsewhere: true, boundToChatId: 'chatgpt_conversation_C1234567',
        },
      ],
    }),
  });
  const labels = new Map();
  for (const label of popup.el('conversations').all) {
    if (label.tagName !== 'LABEL') continue;
    const radio = label.all.find((node) => node.tagName === 'INPUT');
    if (radio) labels.set(radio.value, label);
  }
  assert.match(labels.get('conv_d_1234').title, /实现回传/u);
  assert.match(labels.get('conv_d_1234').title, /绑定管理/u, '要告诉用户从哪里能解');
  assert.match(labels.get('conv_e_1234').title, /C1234567/u, '没有标题时用真实对话 ID 的末位，不编名字');
  assert.doesNotMatch(labels.get('conv_e_1234').title, /chatgpt_/u, 'ID 前缀对辨认没有帮助，不占位置');
});

// ---- Mika 目标面板 ----
//
// 一个对话只绑一个目标：Aion 与 Mika 是互斥的两块面板。默认停在 Aion，老体验
// 一字不变；切到 Mika 后选中的是一条 Multica issue，界面上不能再出现任何
// 「AionUi 会话号」的痕迹。

function mikaResponse(overrides = {}) {
  return () => ({
    ok: true,
    available: true,
    reason: null,
    defaultWorkspace: '/Users/example/chatgpt-aion-bridge',
    hasMore: false,
    targets: [
      {
        id: '01a231a9-5c2c-7483-839f-3bb6018a24a0', identifier: 'CWH-12', title: '写一份竞品分析',
        status: 'backlog', projectName: 'ChatGPT Bridge', boundElsewhere: false,
        boundToChatId: null, boundToTitle: null,
      },
      {
        id: '01a231a9-5c2c-7483-839f-3bb6018a24a1', identifier: 'CWH-13', title: '别人占着',
        status: 'in_progress', projectName: 'ChatGPT Bridge', boundElsewhere: true,
        boundToChatId: 'chatgpt_conversation_B1234567', boundToTitle: '另一条对话',
      },
    ],
    ...overrides,
  });
}

test('the popup starts on Aion and only then loads the Mika targets', async () => {
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse(),
    'mika-targets': mikaResponse(),
  });

  // 默认停在 Aion：不切面板就看不到任何新东西，也不因为多一块面板多付一次请求。
  assert.equal(popup.el('pane-aion').hidden, false);
  assert.equal(popup.el('pane-mika').hidden, true);
  assert.equal(popup.el('target-aion').getAttribute('aria-selected'), 'true');
  assert.equal(popup.runtimeMessages.filter((message) => message.type === 'mika-targets').length, 0);

  popup.el('target-mika').dispatch('click');
  await settle();

  assert.equal(popup.el('pane-aion').hidden, true);
  assert.equal(popup.el('pane-mika').hidden, false);
  assert.equal(popup.el('target-mika').getAttribute('aria-selected'), 'true');
  assert.equal(popup.el('mika-bind').disabled, true, '没选之前不能绑');

  const rows = popup.el('mika-targets').all.filter((node) => node.tagName === 'LABEL');
  assert.equal(rows.length, 2);
  assert.match(popup.el('mika-targets').text, /CWH-12/u);
  assert.match(popup.el('mika-targets').text, /写一份竞品分析/u);
  assert.match(popup.el('mika-targets').text, /backlog/u);
  // 已被占用的照样列出，但灰掉并说清占着的是谁。
  assert.match(popup.el('mika-targets').text, /另一条对话/u);
  // 任务实际落地的目录必须看得见——mika 目标没有 AionUi 会话可参照。
  assert.equal(popup.el('mika-workspace').hidden, false);
  assert.match(popup.el('mika-workspace').textContent, /\/Users\/example\/chatgpt-aion-bridge/u);
});

test('binding from the Mika pane sends target_type mika and keeps the issue id in the shared field', async () => {
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse(),
    'mika-targets': mikaResponse(),
    bind: (message) => ({
      ok: true,
      confirmed: true,
      binding: {
        chatgptConversationId: CHAT,
        aionuiConversationId: message.aionuiConversationId,
        targetType: 'mika', issueIdentifier: 'CWH-12',
        conversationName: 'CWH-12', agent: 'mika', status: 'active',
        autoSubmit: false, projectName: 'ChatGPT Bridge',
      },
    }),
  });
  popup.el('target-mika').dispatch('click');
  await settle();

  const radio = popup.el('mika-targets').all
    .find((node) => node.tagName === 'INPUT' && node.value === '01a231a9-5c2c-7483-839f-3bb6018a24a0');
  radio.checked = true;
  radio.dispatch('change');
  assert.equal(popup.el('mika-bind').disabled, false);

  popup.el('mika-bind').dispatch('click');
  await settle();

  const message = popup.runtimeMessages.find((item) => item.type === 'bind');
  // 字段复用是设计：不另立 issue_id。
  assert.equal(message.aionuiConversationId, '01a231a9-5c2c-7483-839f-3bb6018a24a0');
  assert.equal(message.targetType, 'mika');
  assert.equal(message.issueId, undefined);
  assert.equal(message.tabId, 7);

  assert.equal(popup.el('bound').hidden, false);
  // 显示 Mika / CWH-12，绝不显示一个 AionUi 会话号。
  assert.equal(popup.el('bound-name').textContent, 'Mika / CWH-12');
  assert.equal(popup.el('bound-agent').textContent, 'Mika');
});

test('a bound Mika conversation never shows an AionUi conversation or "Agent 未确认"', async () => {
  const popup = await openPopup({
    state: stateResponse({
      binding: {
        chatgptConversationId: CHAT, aionuiConversationId: '01a231a9-5c2c-7483-839f-3bb6018a24a0',
        targetType: 'mika', issueIdentifier: 'CWH-12', conversationName: 'CWH-12',
        agent: 'mika', status: 'active', autoSubmit: false, projectName: 'ChatGPT Bridge',
      },
    }),
    conversations: conversationsResponse(),
  });

  assert.equal(popup.el('bound-name').textContent, 'Mika / CWH-12');
  assert.equal(popup.el('bound-agent').textContent, 'Mika');
  assert.doesNotMatch(popup.el('bound').text, /Agent 未确认/u);
  assert.doesNotMatch(popup.el('bound').text, /01a231a9/u, '不能把 issue ID 当成会话号显示');
});

test('an unreadable Multica says so instead of pretending there are no issues', async () => {
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse(),
    'mika-targets': mikaResponse({ available: false, reason: 'multica_not_configured', targets: [] }),
  });
  popup.el('target-mika').dispatch('click');
  await settle();

  assert.equal(popup.el('notice').hidden, false);
  assert.match(popup.el('notice').textContent, /Multica/u);
  assert.match(popup.el('mika-targets').text, /读不到/u);
  assert.doesNotMatch(popup.el('mika-targets').text, /还没有 issue/u, '读不到 ≠ 一条都没有');
  assert.equal(popup.el('mika-search').disabled, true);
  assert.equal(popup.el('mika-bind').disabled, true);
});

test('creating a Mika issue binds it and lands on the bound screen', async () => {
  let created = null;
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse(),
    'mika-targets': mikaResponse(),
    'create-mika-target': (message) => {
      created = message;
      return {
        ok: true,
        created: true,
        bound: true,
        target: { id: '01a231a9-5c2c-7483-839f-3bb6018a24a0', identifier: 'CWH-12', title: message.title },
        binding: {
          chatgptConversationId: CHAT, conversationName: 'CWH-12', targetType: 'mika',
          issueIdentifier: 'CWH-12', agent: 'mika', status: 'active', autoSubmit: false,
          projectName: 'ChatGPT Bridge',
        },
      };
    },
  });
  popup.el('target-mika').dispatch('click');
  await settle();

  assert.equal(popup.el('mika-create-submit').disabled, true, '没标题不能建');
  popup.el('mika-title').value = '  写一份竞品分析  ';
  popup.el('mika-title').dispatch('input');
  assert.equal(popup.el('mika-create-submit').disabled, false);

  popup.el('mika-create-submit').dispatch('click');
  await settle();

  assert.equal(created.type, 'create-mika-target');
  assert.equal(created.title, '写一份竞品分析');
  assert.match(created.idempotencyKey, /^mika_/u, '超时重试要靠幂等键认出同一次建单');
  assert.equal(popup.el('bound').hidden, false);
  assert.equal(popup.el('bound-name').textContent, 'Mika / CWH-12');
});

test('a created issue whose bind failed is reported as created-but-unbound, not as a total failure', async () => {
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse(),
    'mika-targets': mikaResponse(),
    'create-mika-target': () => ({
      ok: true,
      created: true,
      bound: false,
      error: 'binding_conflict_unbind_first',
      target: { id: '01a231a9-5c2c-7483-839f-3bb6018a24a0', identifier: 'CWH-12', title: '写一份竞品分析' },
    }),
  });
  popup.el('target-mika').dispatch('click');
  await settle();
  popup.el('mika-title').value = '写一份竞品分析';
  popup.el('mika-title').dispatch('input');
  popup.el('mika-create-submit').dispatch('click');
  await settle();

  // 建单发生过，就必须把新 issue 的编号说出来；同时说清绑定没完成以及为什么。
  assert.match(popup.el('notice').textContent, /CWH-12/u);
  assert.match(popup.el('notice').textContent, /先解除/u);
  assert.equal(popup.el('unbound').hidden, false, '没绑上就不能切到已绑定屏');
});

test('the management list names Mika targets and hides the AionUi-only permission preset', async () => {
  const popup = await openPopup({
    state: stateResponse(),
    conversations: conversationsResponse(),
    bindings: manageResponse([
      {
        chatgptConversationId: 'chatgpt_conversation_A1234567',
        aionuiConversationId: '01a231a9-5c2c-7483-839f-3bb6018a24a0',
        targetType: 'mika', issueIdentifier: 'CWH-12', conversationName: 'CWH-12',
        projectName: 'ChatGPT Bridge', agent: 'mika', status: 'active', autoSubmit: false,
        title: '第三轮协同', titleObservedAt: new Date().toISOString(),
        runningTaskId: null, runningTaskStatus: null,
      },
    ]),
  });
  popup.el('manage').open = true;
  popup.el('manage').dispatch('toggle');
  await settle();

  const text = popup.el('managed-bindings').text;
  assert.match(text, /Mika \/ CWH-12/u);
  assert.doesNotMatch(text, /Agent 未确认/u);
  assert.doesNotMatch(text, /01a231a9/u);

  // 解绑确认说的是 issue，不是「AionUi 会话」。
  const unbind = popup.el('managed-bindings').all
    .find((node) => node.tagName === 'BUTTON' && node.textContent === '解除绑定');
  unbind.dispatch('click');
  await settle();
  assert.match(popup.el('managed-bindings').text, /issue 本身不会删除/u);
});
