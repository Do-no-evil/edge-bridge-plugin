import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { renderReturnMessage } from '../extensions/chatgpt-aion-return/return-template.mjs';

/**
 * 内容脚本「用户输入上报」的 L2 测试：真适配层 + 假 DOM + 假 chrome。
 *
 * 这条通道决定首轮派发落到哪条对话，判错就是跨对话串线，所以逐条钉住：
 *   - 用户气泡增加 → 上报一次，且只报一次；
 *   - 我们自己写进去的回传（也是用户气泡）→ 不报；
 *   - 单页应用里切到另一条对话导致的气泡变化 → 不报；
 *   - 用户往上翻历史导致虚拟化换节点 → 不报，且不吞掉之后真正的输入。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extensions/chatgpt-aion-return');
const ADAPTER = fs.readFileSync(path.join(ROOT, 'content/chatgpt-adapter.js'), 'utf8');
const ENTRY = fs.readFileSync(path.join(ROOT, 'content/content-entry.js'), 'utf8');

const CHAT = 'chatgpt_conversation_A1234567';
const OTHER = 'chatgpt_conversation_B7654321';

function bubble(text, { id = null, top = 100, bottom = 140 } = {}) {
  return {
    innerText: text,
    getAttribute(name) {
      if (name === 'data-user-message-bubble') return 'true';
      if (name === 'data-message-id') return id;
      return null;
    },
    closest: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top, bottom, height: bottom - top, left: 0, right: 0, width: 0 }),
  };
}

function page({ users = [], title = 'ChatGPT', editor = null } = {}) {
  const state = { users, href: `https://chatgpt.com/c/${CHAT}`, visibility: 'visible', title, editor };
  const document = {
    visibilityState: 'visible',
    get title() { return state.title; },
    addEventListener() {},
    querySelectorAll(selector) {
      if (selector === '[data-user-message-bubble]') return state.users;
      if (selector === '[data-talvt-turn-state]') return [];
      if (selector === 'button' || selector === 'form button, button') return [];
      if (selector.includes('ProseMirror') || selector.includes('prompt-textarea')) return state.editor ? [state.editor] : [];
      return [];
    },
    querySelector(selector) {
      if (selector.includes('stop-button')) return null;
      if (selector.includes('ProseMirror')) return state.editor;
      return null;
    },
  };
  return { state, document };
}

function boot({ users = [], title = 'ChatGPT', editor = null } = {}) {
  const { state, document } = page({ users, title, editor });
  const sent = [];
  const intervals = [];
  const listeners = [];
  const context = {
    Date, Set, String, Number, Boolean, Array, Math, Object, JSON, URL, RegExp, Error,
    setTimeout, clearTimeout,
    // 适配层用 instanceof 分辨 textarea/input；真浏览器里这些构造器永远在，
    // 替身里也必须给上，否则读输入框会抛 ReferenceError，测试测的就不是真实行为了。
    HTMLTextAreaElement: class HTMLTextAreaElement {},
    HTMLInputElement: class HTMLInputElement {},
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    document,
    innerHeight: 800,
    location: {
      get href() { return state.href; },
    },
    chrome: {
      runtime: {
        sendMessage(message, callback) {
          sent.push(structuredClone(message));
          if (typeof callback === 'function') queueMicrotask(() => callback());
        },
        onMessage: { addListener: (listener) => listeners.push(listener) },
        lastError: null,
      },
    },
  };
  context.globalThis = context;
  context.addEventListener = () => {};
  vm.createContext(context);
  vm.runInContext(ADAPTER, context);
  vm.runInContext(ENTRY, context);
  // 用户输入走的 1.5 秒轮询；presence 走 20 秒。按间隔各取一个回调。
  const tickUserTurn = () => { for (const item of intervals.filter((i) => i.ms === 1_500)) item.fn(); };
  const tickPresence = () => { for (const item of intervals.filter((i) => i.ms === 20_000)) item.fn(); };
  const tickTitle = () => { for (const item of intervals.filter((i) => i.ms === 5_000)) item.fn(); };
  return {
    sent, state, document, listeners, tickUserTurn, tickPresence, tickTitle,
    userTurns: () => sent.filter((m) => m.type === 'user-turn'),
    titles: () => sent.filter((m) => m.type === 'page-title'),
  };
}

test('a new user bubble is reported once with its message id', () => {
  const app = boot({ users: [bubble('上一轮的问题', { id: 'msg-old-000001' })] });
  app.tickUserTurn();
  assert.equal(app.userTurns().length, 0, '启动时不把历史消息当成新输入');

  app.state.users = [...app.state.users, bubble('开始这一轮工作', { id: 'msg-new-000002' })];
  app.tickUserTurn();
  const [report] = app.userTurns();
  assert.ok(report, '新气泡必须上报');
  assert.equal(report.conversationId, CHAT);
  assert.equal(report.messageId, 'msg-new-000002');
  assert.equal(report.reason, 'user_message_added');

  // 同一条消息不会因为多次轮询被重复上报。
  app.tickUserTurn();
  app.tickUserTurn();
  assert.equal(app.userTurns().length, 1);
});

test('two identical follow-ups are two reports, not one', () => {
  // 「继续」这类短指令用户会连发；只按正文去重会吞掉第二次授权。
  const app = boot({ users: [bubble('第一句', { id: 'msg-a1-000001' })] });
  app.tickUserTurn();
  app.state.users = [...app.state.users, bubble('继续', { id: 'msg-a2-000002' })];
  app.tickUserTurn();
  app.state.users = [...app.state.users, bubble('继续', { id: 'msg-a3-000003' })];
  app.tickUserTurn();
  const ids = app.userTurns().map((m) => m.messageId);
  assert.deepEqual(ids, ['msg-a2-000002', 'msg-a3-000003']);
});

test('our own delivered return is not reported as a user turn', () => {
  const app = boot({ users: [] });
  app.tickUserTurn();
  const message = renderReturnMessage('project_alpha', 'task_A123456789', null, {
    goal: '整理材料', agent: 'claude', conversationId: 'conv-1', artifacts: [],
  });
  app.state.users = [bubble(message, { id: 'msg-return-0001' })];
  app.tickUserTurn();
  assert.equal(app.userTurns().length, 0, '回传正文也是用户气泡，但它不是用户下达的新目标');
});

test('switching conversation inside the single-page app resets the baseline', () => {
  const app = boot({ users: [bubble('A 里的问题', { id: 'msg-a-000001' })] });
  app.tickUserTurn();
  // 切到另一条对话：那条对话本来就有一堆气泡，条数和 ID 全都变了。
  app.state.href = `https://chatgpt.com/c/${OTHER}`;
  app.state.users = [bubble('B 里的历史一', { id: 'msg-b-000001' }), bubble('B 里的历史二', { id: 'msg-b-000002' })];
  app.tickUserTurn();
  assert.equal(app.userTurns().length, 0, '换对话不是用户输入');

  // 在 B 里真的发一条，之后要能正常上报。
  app.state.users = [...app.state.users, bubble('B 里的新目标', { id: 'msg-b-000003' })];
  app.tickUserTurn();
  const [report] = app.userTurns();
  assert.equal(report.conversationId, OTHER);
  assert.equal(report.messageId, 'msg-b-000003');
});

test('a bubble brought in by scrolling is not reported, and does not swallow the next real message', () => {
  const app = boot({ users: [bubble('第一条', { id: 'msg-s1-000001' })] });
  app.tickUserTurn();
  // 往上翻历史：虚拟化把「最后一条」换成视口下方的消息。
  app.state.users = [bubble('第一条', { id: 'msg-s1-000001' }), bubble('更靠后的历史', { id: 'msg-s2-000002', top: 900, bottom: 940 })];
  app.tickUserTurn();
  assert.equal(app.userTurns().length, 0, '滚动不是输入');

  // 滚回底部，用户真的发了一条：必须能报出来（上面那次误判不能推进基线）。
  app.state.users = [...app.state.users, bubble('真正的目标', { id: 'msg-s3-000003' })];
  app.tickUserTurn();
  assert.deepEqual(app.userTurns().map((m) => m.messageId), ['msg-s3-000003']);
});

test('presence heartbeats continue alongside user-turn reports', () => {
  const app = boot({ users: [bubble('问题', { id: 'msg-p1-000001' })] });
  // 加载时先报一次，之后每 20 秒一次：新增的用户输入通道不能挤掉它。
  const initial = app.sent.filter((m) => m.type === 'presence');
  assert.equal(initial.length, 1);
  app.tickPresence();
  const presence = app.sent.filter((m) => m.type === 'presence');
  assert.equal(presence.length, 2);
  assert.equal(presence[1].conversationId, CHAT);
  assert.equal(presence[1].visible, true);
});

test('the page title is reported from the real document title, once per distinct value', () => {
  const app = boot({ title: 'ChatGPT' });
  // 启动时就报一次：标签刚打开、还没有任何绑定时也要让 Bridge 知道这条对话叫什么。
  assert.deepEqual(app.titles().map((m) => m.title), ['ChatGPT']);
  assert.equal(app.titles()[0].conversationId, CHAT);

  app.tickTitle();
  assert.equal(app.titles().length, 1, '标题没变就不重复上报');

  // ChatGPT 在首条回复生成后才把标题改成对话主题；单页应用切换对话时也会变。
  app.state.title = 'bridge 回传调试';
  app.tickTitle();
  assert.deepEqual(app.titles().map((m) => m.title), ['ChatGPT', 'bridge 回传调试']);

  // 不是 /c/<id> 页面就没有对话可归属，一个字都不报。
  app.state.href = 'https://chatgpt.com/';
  app.state.title = '首页';
  app.tickTitle();
  assert.equal(app.titles().length, 2);
});

test('the background can ask a page to re-report presence after a binding is removed', () => {
  const app = boot();
  const before = app.sent.filter((m) => m.type === 'presence').length;
  let reply = null;
  for (const listener of app.listeners) {
    listener({ type: 'BRIDGE_REFRESH', conversationId: CHAT }, {}, (value) => { reply = value; });
  }
  const presence = app.sent.filter((m) => m.type === 'presence');
  assert.equal(presence.length, before + 1, '收到刷新要求后立刻重报一次 presence');
  assert.equal(presence.at(-1).conversationId, CHAT);
  assert.equal(reply?.ok, true);
});

// ---- BRIDGE_READY / BRIDGE_SUBMIT_DRAFT 的草稿身份 ----------------------
//
// 2026-11-25 实测到的卡死路径：输入框里留着一份**上一轮**的回传草稿。
// 只按「是不是回传模板」判断，本条事件就被判成「草稿已经在了」，每分钟回一次
// already_prepared，正文永远不写、消息永远不发。页面这一层必须回答
// 「这份草稿是不是**这一条**」，后台才能决定「补提交」还是「重新写」。

function composer(text, { inForm = true } = {}) {
  const node = {
    innerText: text,
    isContentEditable: true,
    getClientRects: () => [{}],
    closest: (selector) => (selector === 'form' && inForm ? form : null),
    querySelectorAll: () => [],
  };
  const form = {
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
  };
  return node;
}

function askReady(app, message) {
  let reply = null;
  for (const listener of app.listeners) {
    listener({ type: 'BRIDGE_READY', conversationId: CHAT, message }, {}, (value) => { reply = value; });
  }
  return reply;
}

test('BRIDGE_READY distinguishes this event’s own draft from another event’s', () => {
  const facts = { goal: '验证回传', agent: 'claude', conversationId: 'conv-1', artifacts: [] };
  const mine = renderReturnMessage('project_alpha', 'task_A123456789', null, facts);
  const other = renderReturnMessage('project_alpha', 'task_OTHER99999', null, facts);

  const withMine = boot({ editor: composer(mine) });
  const readyMine = askReady(withMine, mine);
  assert.equal(readyMine.draftPresent, true);
  assert.equal(readyMine.draftIsOurs, true, '是扩展写的回传模板');
  assert.equal(readyMine.draftMatchesEvent, true, '而且就是这一条');
  assert.equal(readyMine.editorScope, 'composer_in_form');

  // 形状一样、任务号不同：这是另一条的回传，绝不能当成这一条的草稿。
  const withOther = boot({ editor: composer(other) });
  const readyOther = askReady(withOther, mine);
  assert.equal(readyOther.draftIsOurs, true);
  assert.equal(readyOther.draftMatchesEvent, false, '形状对不代表是同一条');

  // 用户自己打的字：既不是回传，更不是这一条。
  const withUserText = boot({ editor: composer('帮我看下这个报错') });
  const readyUser = askReady(withUserText, mine);
  assert.equal(readyUser.draftPresent, true);
  assert.equal(readyUser.draftIsOurs, false);
  assert.equal(readyUser.draftMatchesEvent, false);

  // 空输入框：没有草稿。
  const empty = boot({ editor: composer('') });
  const readyEmpty = askReady(empty, mine);
  assert.equal(readyEmpty.draftPresent, false);
  assert.equal(readyEmpty.draftMatchesEvent, false);
});

test('BRIDGE_SUBMIT_DRAFT refuses to publish another event’s draft', () => {
  const facts = { goal: '验证回传', agent: 'claude', conversationId: 'conv-1', artifacts: [] };
  const mine = renderReturnMessage('project_alpha', 'task_A123456789', null, facts);
  const other = renderReturnMessage('project_alpha', 'task_OTHER99999', null, facts);

  const app = boot({ editor: composer(other) });
  let reply = null;
  for (const listener of app.listeners) {
    listener({
      type: 'BRIDGE_SUBMIT_DRAFT',
      conversationId: CHAT,
      event: { event_id: 'br_evt_x', message: mine, task_id: 'task_A123456789' },
    }, {}, (value) => { reply = value; });
  }
  assert.equal(reply.status, 'not_sent', '对不上就不发');
  assert.equal(reply.reason, 'draft_is_another_event');
  assert.equal(reply.steps.draft_written, 'draft_mismatch');
});

// ---- 发送按钮的出现时机 ------------------------------------------------
//
// 2026-11-25 第 1 次短任务实测：正文刚写进去的那一轮，发送按钮还在渲染，
// `findSendButton()` 返回 null，于是被记成 `send_button: missing` /
// `skipped_no_button`，白白浪费一整轮（下一轮才发出去）。按钮要等 ProseMirror
// 把输入框状态同步出去才出现，必须给它一个上限，而不是只查一次。

function composerWithLateButton({ appearAfterMs = 300, text = '', onClick = null } = {}) {
  // 真实页面：点发送后输入框会清空。这里照实模拟，否则 submit() 会等不到清空。
  const state = { text, started: Date.now(), sentText: text };
  const clicks = [];
  const button = {
    disabled: false,
    getAttribute: (name) => (name === 'aria-label' ? '发送' : null),
    getClientRects: () => [{}],
    click() { clicks.push(Date.now()); state.text = ''; onClick?.(state.sentText); },
    matches: () => false,
  };
  const form = {
    querySelector: () => null,
    querySelectorAll: () => (Date.now() - state.started >= appearAfterMs ? [button] : []),
  };
  const node = {
    get innerText() { return state.text; },
    isContentEditable: true,
    getClientRects: () => [{}],
    closest: (selector) => (selector === 'form' ? form : null),
    querySelectorAll: () => [],
    focus() {},
  };
  return { node, clicks };
}

test('a send button that appears a moment after the write is waited for, not declared missing', async () => {
  const facts = { goal: '验证回传', agent: 'claude', conversationId: 'conv-1', artifacts: [] };
  const mine = renderReturnMessage('project_alpha', 'task_A123456789', null, facts);
  // 正文已经在输入框里：走「只补提交」这条路，只测按钮的出现时机。
  // 点下去之后页面会把这条消息渲染成用户气泡：这是送达的真正证据。
  let app = null;
  const { node, clicks } = composerWithLateButton({
    appearAfterMs: 300,
    text: mine,
    onClick: (sent) => { if (app) app.state.users = [...app.state.users, bubble(sent, { id: 'msg-late-000001' })]; },
  });
  app = boot({ editor: node });
  let reply = null;
  for (const listener of app.listeners) {
    listener({
      type: 'BRIDGE_SUBMIT_DRAFT',
      conversationId: CHAT,
      event: {
        event_id: 'br_evt_late', task_id: 'task_A123456789',
        message: mine, chatgpt_conversation_id: CHAT,
      },
    }, {}, (value) => { reply = value; });
  }
  const deadline = Date.now() + 6_000;
  while (reply === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(reply, '投递必须有回执');
  assert.equal(reply.steps.send_button, 'enabled', '按钮晚出现也要等到，不能记 missing');
  assert.notEqual(reply.steps.send_action, 'skipped_no_button');
  assert.equal(clicks.length, 1, '只按一次');
});
