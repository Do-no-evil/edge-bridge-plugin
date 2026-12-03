import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { parseChatGptReview, parseReviewFromObservation } from '../src/agent-loop-review-decider.mjs';
import { RETURN_REVIEW_FINAL_LINE, renderReturnMessage } from '../extensions/chatgpt-aion-return/return-template.mjs';

// L1：页面适配层的纯逻辑测试。它读的是 ChatGPT 页面自己渲染的 DOM 标注
// （[data-talvt-turn-state] / [data-user-message-bubble] / [data-response-body]），
// 这里用最小的假 DOM 复现真实结构。真实页面结构由 L4 验收覆盖。
//
// 真实结构（2026-11-19 用 CDP 量过）：每个 [data-talvt-turn-state] 容器包住一整轮
// ——容器里既有本轮的 [data-user-message-bubble]，也有本轮的 [data-response-body]。
// 还没轮到的用户气泡裸露在外，没有容器；历史回复体也不会单独出现。

const ADAPTER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../extensions/chatgpt-aion-return/content/chatgpt-adapter.js',
);

function userEl(text, container = null) {
  return {
    innerText: text,
    getAttribute: (name) => (name === 'data-user-message-bubble' ? 'true' : null),
    closest: (selector) => (selector === '[data-talvt-turn-state]' ? container : null),
    querySelectorAll: () => [],
  };
}

function bodyEl({ id, text, codes = [] }) {
  return {
    innerText: text,
    getAttribute: (name) => (name === 'data-response-body' ? id : null),
    // 真实页面把 markdown 围栏渲染成 <pre><code class="language-xxx">，反引号
    // 在渲染时被消费掉了，innerText 里没有。这里按同样的结构提供代码块节点。
    querySelectorAll: (selector) => (selector === 'pre code'
      ? codes.map((code) => ({
        innerText: code.text,
        getAttribute: (name) => (name === 'class'
          ? (code.language ? `language-${code.language}` : '') : null),
      }))
      : []),
  };
}

function turnNode({ users = [], replies = [], state = 'complete' }) {
  const children = [];
  const node = {
    innerText: [...users, ...replies.map((reply) => reply.text)].join('\n'),
    getAttribute: (name) => (name === 'data-talvt-turn-state' ? state : null),
    querySelectorAll(selector) {
      if (selector === '[data-user-message-bubble]') return children;
      if (selector === '[data-response-body]') return replies.map((reply) => bodyEl(reply));
      return [];
    },
  };
  for (const text of users) children.push(userEl(text, node));
  return node;
}

function fakeDocument({ turns = [], looseUsers = [], streaming = false, editor = null } = {}) {
  const allUsers = [...turns.flatMap((turn) => turn.querySelectorAll('[data-user-message-bubble]')),
    ...looseUsers.map((text) => userEl(text, null))];
  return {
    querySelectorAll(selector) {
      if (selector === '[data-talvt-turn-state]') return turns;
      if (selector === '[data-user-message-bubble]') return allUsers;
      if (selector === 'button' || selector === 'form button, button') return [];
      return [];
    },
    querySelector(selector) {
      if (selector.includes('stop-button')) return streaming ? {} : null;
      if (editor && selector.startsWith('.')) return editor;
      return null;
    },
  };
}

function loadAdapter({ href = 'https://chatgpt.com/c/chatgpt_conversation_A1234567', innerHeight } = {}) {
  const context = {
    Date, Set, String, Number, Boolean, Array, Math, Object, JSON, URL, RegExp,
    location: { href },
    ...(Number.isFinite(innerHeight) ? { innerHeight } : {}),
  };
  context.globalThis = context;
  vm.runInNewContext(fs.readFileSync(ADAPTER, 'utf8'), context);
  return context.BridgeChatGpt;
}

const SENT = '【Bridge 自动回传】项目：project_alpha，任务：task_A123456789。AionUi 已完成。';

test('adapter identifies only /c/<id> conversations and never guesses another path', () => {
  const adapter = loadAdapter();
  assert.equal(adapter.chatId(), 'chatgpt_conversation_A1234567');
  assert.equal(loadAdapter({ href: 'https://chatgpt.com/' }).chatId(), null);
  assert.equal(loadAdapter({ href: 'https://chatgpt.com/g/g-abc/c/chatgpt_conversation_A1234567' }).chatId(), null);
  assert.equal(loadAdapter({ href: 'https://example.com/c/chatgpt_conversation_A1234567' }).chatId(), null);
});

test('adapter recognizes both return variants and rejects altered bodies', () => {
  const adapter = loadAdapter();
  const facts = { goal: '验证回传', agent: 'claude', conversationId: 'conv-1', artifacts: [] };
  const normal = renderReturnMessage('project_alpha', 'task_A123456789', null, facts);
  const attention = renderReturnMessage('project_alpha', 'task_A123456789', { status: 'attention_required', code: 'needs_user' }, facts);
  const review = renderReturnMessage('project_alpha', 'task_A123456789', null, { ...facts, review: true });
  assert.equal(adapter.isReturnShape(normal), true);
  assert.equal(adapter.isReturnShape(attention), true);
  assert.equal(adapter.isReturnShape(review), true);
  assert.equal(adapter.isReturnShape(`${normal}\n额外一句`), false);
  assert.equal(adapter.isReturnShape(normal.replace('3 结果：', '3 结论：')), false);
  assert.equal(adapter.isReturnShape('随便一段用户输入'), false);
  // 审查版必须带着要求回填裁决的末行；没有它就不是审查回传。
  assert.equal(adapter.isReturnShape(review.replace(RETURN_REVIEW_FINAL_LINE, '8 下一步：完成。')), false);
});

test('adapter line labels match the shared template one by one', () => {
  const source = fs.readFileSync(ADAPTER, 'utf8');
  for (const label of ['1 目标：', '2 执行者：', '3 结果：', '4 交付物：', '5 失败信息：', '6 未完成项：', '7 上一轮：', '8 下一步：']) {
    assert.ok(source.includes(`'${label}'`), `适配层的行标签缺少 ${label}`);
  }
});

// 真实页面里 ProseMirror 把每一行渲染成独立段落，读回来的 innerText 每两行之间
// 夹一个空行：9 行模板读出来是 17 行。按行数严格等于 9 判定会把扩展自己刚写进去
// 的回传判成「不是回传」，于是既不覆盖也不提交，事件永久停在 prepared。
// 这条用例把 L4 实测到的形态固定下来。
test('a return filled by ProseMirror still counts as ours when innerText has blank lines between paragraphs', () => {
  const adapter = loadAdapter();
  const facts = { goal: '验证回传', agent: 'claude', conversationId: 'conv-1', artifacts: [] };
  const normal = renderReturnMessage('project_alpha', 'task_A123456789', null, facts);
  const review = renderReturnMessage('project_alpha', 'task_A123456789', null, { ...facts, review: true });
  // 实测形态：每个 \n 变成 \n\n。
  const asRendered = (text) => text.replace(/\n/gu, '\n\n');
  assert.equal(adapter.isReturnShape(asRendered(normal)), true);
  assert.equal(adapter.isReturnShape(asRendered(review)), true);
  // 只是多空行，不该放宽到「随便一段多行文字」。
  assert.equal(adapter.isReturnShape('【Bridge 自动回传】项目：project_alpha，任务：task_A123456789。\n\n随便一段用户输入'), false);
  assert.equal(adapter.isReturnShape(asRendered(normal).replace('3 结果：', '3 结论：')), false);
});

// 实测：整轮结束之后停止按钮仍留在 DOM 里，只是不可见。按存在性判断「生成中」
// 会让投递被无限推迟。
test('a hidden stop button does not count as streaming', () => {
  const adapter = loadAdapter();
  const button = (ariaLabel, visible) => ({
    getAttribute: (name) => (name === 'aria-label' ? ariaLabel : null),
    matches: () => false,
    getClientRects: () => (visible ? [{}] : []),
  });
  const doc = (buttons) => ({
    querySelector: () => null,
    querySelectorAll: (selector) => (selector.includes('button') || selector === 'form button, button' ? buttons : []),
  });
  assert.equal(adapter.isStreaming(doc([button('停止', false)])), false, '隐藏的停止按钮不算生成中');
  assert.equal(adapter.isStreaming(doc([button('停止', true)])), true, '可见的停止按钮就是生成中');
  assert.equal(adapter.isStreaming(doc([button('复制', true)])), false);
});

// 实测：页面同时挂着两个 ProseMirror 输入框，排在前面的那个不可见。写进看不见的
// 那个，用户眼前仍是空的，发送按钮属于另一个，于是「填了」与「发了」对不上。
test('the editor picked for writing is the one actually laid out', () => {
  const adapter = loadAdapter();
  const editor = (text, visible) => ({
    innerText: text,
    getClientRects: () => (visible ? [{}] : []),
    getAttribute: () => null,
    closest: () => null,
  });
  const hidden = editor('', false);
  const shown = editor('', true);
  const documentRef = {
    querySelectorAll: (selector) => (selector.includes('ProseMirror') ? [hidden, shown] : []),
    querySelector: () => null,
  };
  assert.equal(adapter.findEditor(documentRef), shown);
  // 两个都不可见（窗口最小化）时退回第一个候选，行为与过去一致。
  const bothHidden = { ...documentRef, querySelectorAll: () => [hidden, editor('', false)] };
  assert.equal(adapter.findEditor(bothHidden), hidden);
});

// 2026-11-25 在真实 ChatGPT 页面实测到的形态：除了隐藏/可见两个 composer，还有
// 一个**也在布局里**的 ProseMirror —— 整条对话正文的渲染容器（top −5121、高 5408，
// 不在任何 form 内）。只按「可见」挑会挑到它，读回来是整段对话正文，于是
// isReturnShape=false、被当成用户草稿、既不覆盖也不提交，事件永久停在 prepared。
// 结构判据（是否在自己的 form 里）才是可靠的。
test('the transcript container is never mistaken for the composer', () => {
  const adapter = loadAdapter();
  const node = ({ text, visible, inForm }) => ({
    innerText: text,
    getClientRects: () => (visible ? [{}] : []),
    getAttribute: () => null,
    closest: (selector) => (selector === 'form' && inForm ? {} : null),
    querySelectorAll: () => [],
  });
  const transcript = node({ text: '整条对话的正文……', visible: true, inForm: false });
  const composer = node({ text: '', visible: true, inForm: true });
  const hiddenComposer = node({ text: '', visible: false, inForm: true });
  const documentRef = (candidates) => ({
    querySelectorAll: (selector) => (selector.includes('ProseMirror') ? candidates : []),
    querySelector: () => null,
  });
  // 顺序随意：在 form 里的那个永远优先。
  assert.equal(adapter.findEditor(documentRef([transcript, hiddenComposer, composer])), composer);
  assert.equal(adapter.findEditor(documentRef([composer, transcript])), composer);
  // 找不到 form（测试替身）时退回「在布局中的」，再退回第一个。
  assert.equal(adapter.findEditor(documentRef([transcript, node({ text: '', visible: false, inForm: false })])), transcript);
});

test('a draft in the composer is only submitted when it is this event’s own text', () => {
  const adapter = loadAdapter();
  const facts = { goal: '验证回传', agent: 'claude', conversationId: 'conv-1', artifacts: [] };
  const ours = renderReturnMessage('project_alpha', 'task_A123456789', null, facts);
  const other = renderReturnMessage('project_alpha', 'task_OTHER99999', null, facts);
  assert.equal(adapter.sameDraft(ours, ours), true);
  // 真实页面读回来每段之间夹空行，逐字比较会永远不等。
  assert.equal(adapter.sameDraft(ours.replace(/\n/gu, '\n\n'), ours), true);
  assert.equal(adapter.sameDraft(ours, ours.replace(/\n/gu, '\n\n')), true);
  // 另一条任务的回传：形状一样，但不是这一条。提交它就等于发错消息。
  assert.equal(adapter.sameDraft(other, ours), false);
  assert.equal(adapter.sameDraft('', ours), false);
  assert.equal(adapter.sameDraft(null, ours), false);
});

test('the send button is looked up inside the composer’s own form first', () => {
  const adapter = loadAdapter();
  const button = (label, { visible = true, id = null } = {}) => ({
    id,
    disabled: false,
    getAttribute: (name) => (name === 'aria-label' ? label : null),
    getClientRects: () => (visible ? [{}] : []),
    matches: () => false,
  });
  const elsewhere = button('发送', { id: 'elsewhere' });
  const send = button('发送', { id: 'real' });
  const composer = {
    innerText: '',
    getClientRects: () => [{}],
    closest: (selector) => (selector === 'form' ? form : null),
    querySelectorAll: () => [],
  };
  const form = {
    querySelector: () => null,
    querySelectorAll: () => [send],
  };
  const documentRef = {
    querySelectorAll: (selector) => {
      if (selector.includes('stop-button')) return [];
      if (selector.includes('ProseMirror')) return [composer];
      if (selector === 'form button, button') return [elsewhere, send];
      return [];
    },
    querySelector: () => null,
  };
  assert.equal(adapter.findSendButton(documentRef), send);
});

test('observe reports nothing until our message actually appears as a user turn', () => {
  const adapter = loadAdapter();
  const before = fakeDocument({
    turns: [turnNode({ users: ['上一轮的提问'], replies: [{ id: 'm-old-1234', text: '旧回复' }] })],
  });
  const baseline = adapter.snapshot(before);
  // 只清空了输入框、页面还没有任何新东西 —— 不能算送达。
  const after = adapter.observe({ baseline, sentText: SENT }, before);
  assert.equal(after.user_seen, false);
  assert.equal(after.reply_seen, false);
  assert.equal(after.reply_complete, false);
  assert.equal(after.reply_message_id, null);
});

test('observe separates "sent" from "replied" and only completes on a finished new turn', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({
    turns: [turnNode({ users: ['上一轮的提问'], replies: [{ id: 'm-old-1234', text: '旧回复' }] })],
  }));

  // 消息已发出，但页面还没为它开新一轮：用户气泡裸露在外，没有容器。
  const thinking = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [turnNode({ users: ['上一轮的提问'], replies: [{ id: 'm-old-1234', text: '旧回复' }] })],
    looseUsers: [SENT],
    streaming: true,
  }));
  assert.equal(thinking.user_seen, true, '消息已成为一条用户消息');
  assert.equal(thinking.reply_seen, false, '还没出现新回复');

  const streaming = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [
      turnNode({ users: ['上一轮的提问'], replies: [{ id: 'm-old-1234', text: '旧回复' }] }),
      turnNode({ users: [SENT], replies: [{ id: 'm-new-5678', text: '正在写……' }], state: 'in_progress' }),
    ],
    streaming: true,
  }));
  assert.equal(streaming.reply_seen, true);
  assert.equal(streaming.reply_complete, false, '还在流式输出，不算回复完成');

  const done = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [
      turnNode({ users: ['上一轮的提问'], replies: [{ id: 'm-old-1234', text: '旧回复' }] }),
      turnNode({ users: [SENT], replies: [{ id: 'm-new-5678', text: '读完了，结果如下' }] }),
    ],
  }));
  assert.equal(done.reply_seen, true);
  assert.equal(done.reply_complete, true);
  assert.equal(done.reply_message_id, 'm-new-5678');
  assert.match(done.reply_text, /读完了/u);
});

test('observe does not mistake a historical reply for this delivery', () => {
  const adapter = loadAdapter();
  const doc = fakeDocument({
    turns: [turnNode({ users: ['上一轮的提问'], replies: [{ id: 'm-old-1234', text: '旧回复' }] })],
  });
  const baseline = adapter.snapshot(doc);
  const observed = adapter.observe({ baseline, sentText: SENT }, doc);
  assert.equal(observed.reply_seen, false);
  assert.equal(observed.reply_complete, false);
});

test('observe tolerates whitespace rewriting when matching our own message', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  const observed = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [turnNode({ users: [SENT.replace(/，/gu, '，\n')], replies: [] })],
  }));
  assert.equal(observed.user_seen, true);
});

test('our message counts as seen even when the rendered list has not grown', () => {
  const adapter = loadAdapter();
  // ChatGPT 的消息列表是虚拟化的：旧节点被回收、新节点进来，渲染条数可能原地不动
  // 甚至变少。条数不能当证据，模板里的 task_id 才是。
  const baseline = adapter.snapshot(fakeDocument({
    turns: [
      turnNode({ users: ['第一轮提问'], replies: [{ id: 'm-old-1234', text: '旧回复' }] }),
      turnNode({ users: ['第二轮提问'], replies: [{ id: 'm-old-5678', text: '更旧的回复' }] }),
      turnNode({ users: ['第三轮提问'], replies: [{ id: 'm-old-9012', text: '旧回复' }] }),
    ],
  }));
  const observed = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [
      turnNode({ users: ['第三轮提问'], replies: [{ id: 'm-old-9012', text: '旧回复' }] }),
      // 我们的回传还没开新一轮：气泡裸露在外，后面没有回复。
      turnNode({ users: ['第二轮提问'], replies: [{ id: 'm-old-5678', text: '更旧的回复' }] }),
    ],
    looseUsers: [SENT],
  }));
  assert.equal(observed.user_seen, true, '我们的消息在渲染出来的气泡里');
  assert.equal(observed.reply_seen, false, '这一轮还没有回复，不能借用别人的');
});

test('the reply is attributed inside our own turn, not the newest reply elsewhere', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({
    turns: [turnNode({ users: ['第一轮提问'], replies: [{ id: 'm-old-1234', text: '旧回复' }] })],
  }));
  const observed = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [
      turnNode({ users: ['第一轮提问'], replies: [{ id: 'm-old-1234', text: '旧回复' }] }),
      turnNode({ users: [SENT], replies: [{ id: 'm-round1-01', text: '第二轮已完成' }] }),
      turnNode({ users: ['第二轮回传'], replies: [{ id: 'm-round2-02', text: '第三轮已完成' }] }),
    ],
  }));
  assert.equal(observed.user_seen, true);
  assert.equal(observed.reply_seen, true);
  assert.equal(observed.reply_message_id, 'm-round1-01',
    '这一条事件的回复在本轮容器里，不是别处最新的那条');
  assert.equal(observed.reply_complete, true);
});

test('a rendered list that no longer contains our message is not reported as seen', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({
    turns: [
      turnNode({ users: ['第一轮提问'], replies: [] }),
      turnNode({ users: ['第二轮提问'], replies: [] }),
      turnNode({ users: ['第三轮提问'], replies: [] }),
    ],
  }));
  const observed = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [
      turnNode({ users: ['第二轮提问'], replies: [] }),
      turnNode({ users: ['第三轮提问'], replies: [] }),
    ],
  }));
  assert.equal(observed.user_seen, false);
});

test('a different task on the same project is not our message', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  const other = '【Bridge 自动回传】项目：project_alpha，任务：task_B987654321。AionUi 已完成。请通过 Bridge 的 get_task 读取该任务结果，检查交付物，并按照本对话已确定的目标决定是否提交下一轮；不确定时向用户确认。';
  const observed = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [turnNode({ users: [other], replies: [] })],
  }));
  assert.equal(observed.user_seen, false, '同项目不同任务不能被当成这条事件');
});

test('without a baseline the adapter refuses to attribute any reply, including historical ones', () => {
  const adapter = loadAdapter();
  const observed = adapter.observe({ sentText: SENT }, fakeDocument({
    turns: [turnNode({ users: ['历史提问'], replies: [{ id: 'm-old-1234', text: '历史回复' }] })],
  }));
  assert.equal(observed.baseline_missing, true);
  assert.equal(observed.user_seen, false);
  // 没有基线就分不清「本次的回复」和「历史回复」，所以一条都不能算。
  assert.equal(observed.reply_seen, false);
  assert.equal(observed.reply_complete, false);
  assert.equal(observed.reply_message_id, null);
});

// ---- 回复正文必须保留行结构 ------------------------------------------------
// 审查结论是回复末尾的一段 ```bridge-review 代码块。观察器过去对回复体也用
// `normalize()`（把 \s+ 压成空格），代码块的换行因此消失，解析器按「标记后换行」
// 读取时永远匹配不上——真实链路上每一条裁决都会变成「没有给出结论」。

const ARTIFACT_REPLY = [
  '我读过本轮的交付物。',
  '',
  '```bridge-review',
  JSON.stringify({ decision: 'REVISE', reason: '缺少空数组用例', next_task: '补充 values=[] 的用例并重跑测试' }),
  '```',
].join('\n');

test('the observed reply text keeps line breaks so the review artifact stays parseable', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  const observed = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [turnNode({ users: [SENT], replies: [{ id: 'm-reply-0001', text: ARTIFACT_REPLY }] })],
  }));

  assert.equal(observed.reply_complete, true);
  assert.match(observed.reply_text, /\n/u, '正文换行不能被压平');
  // 观察输出直接喂给真实解析器：这里断言的是两个模块之间的接口，不是各自内部。
  const parsed = parseChatGptReview(observed.reply_text, { taskId: 'task_A123456789' });
  assert.equal(parsed.decision, 'REVISE');
  assert.match(parsed.next_task, /values=\[\]/u);
});

test('user bubbles are still whitespace-squeezed for matching; only replies keep lines', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  const observed = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [turnNode({ users: [SENT.replace(/：/gu, '：\n')], replies: [] })],
  }));
  assert.equal(observed.user_seen, true);
});

// ---- 真实 DOM 形态：围栏渲染成 <pre><code>，正文里没有反引号 ---------------
// 2026-11-23 在真实 ChatGPT 页面只读测量：30 条真实回复里含 ``` 的有 0 条。
// markdown 围栏被渲染成 <pre><code class="language-xxx">，三根反引号是语法、
// 渲染时被消费掉。适配层必须从 DOM 节点交出代码块，判定侧按结构化内容识别，
// 否则真实链路上每一条裁决都会被判成「没有给出结论」。

const ARTIFACT_JSON = JSON.stringify({
  decision: 'ACCEPT', reason: '滑动窗口实现与用例均符合 SPEC', next_task: '',
});

test('a rendered <pre><code> block with no backticks still yields a parseable decision', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  const observed = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [turnNode({
      users: [SENT],
      replies: [{ id: 'm-reply-0002', text: '我看过本轮结果。\n\n结论如下：', codes: [{ language: 'text', text: ARTIFACT_JSON }] }],
    })],
  }));

  assert.equal(observed.reply_complete, true);
  assert.doesNotMatch(observed.reply_text, /```/u, '真实正文里本来就没有反引号');
  assert.equal(observed.reply_code_blocks.length, 1);
  assert.equal(observed.reply_code_blocks[0].language, 'text');
  // 走生产入口：观察结果原样交给判定，不手工拼字符串。
  const parsed = parseReviewFromObservation(observed, { taskId: 'task_A123456789' });
  assert.equal(parsed.decision, 'ACCEPT');
  assert.equal(parsed.has_artifact, true);
});

test('the language name is not a hard requirement; schema uniqueness decides', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  const observed = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [turnNode({
      users: [SENT],
      // 模型没写语言标记（很常见），或平台把未知语言规范成了别的名字。
      replies: [{ id: 'm-reply-0003', text: '读完了。', codes: [{ language: null, text: ARTIFACT_JSON }] }],
    })],
  }));
  assert.equal(parseReviewFromObservation(observed, { taskId: 'task_A123456789' }).decision, 'ACCEPT');
});

test('code blocks that are not the artifact are reported distinctly from no code at all', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  const withOtherCode = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [turnNode({
      users: [SENT],
      replies: [{ id: 'm-reply-0004', text: '给一段示例。', codes: [{ language: 'js', text: 'console.log(1)' }] }],
    })],
  }));
  const parsed = parseReviewFromObservation(withOtherCode, { taskId: 'task_A123456789' });
  assert.equal(parsed.decision, null);
  assert.equal(parsed.code, 'review_artifact_not_json', '有块但不是工件，与「没有块」要能区分');
  assert.equal(parsed.has_artifact, false);

  const noCode = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [turnNode({ users: [SENT], replies: [{ id: 'm-reply-0005', text: '看过了，没问题。' }] })],
  }));
  assert.equal(parseReviewFromObservation(noCode).code, 'review_artifact_missing');
});

test('two artifact-shaped code blocks are ambiguous, not a guess', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  const observed = adapter.observe({ baseline, sentText: SENT }, fakeDocument({
    turns: [turnNode({
      users: [SENT],
      replies: [{
        id: 'm-reply-0006',
        text: '两个候选。',
        codes: [
          { language: 'text', text: ARTIFACT_JSON },
          { language: 'text', text: JSON.stringify({ decision: 'REVISE', reason: 'x', next_task: 'y' }) },
        ],
      }],
    })],
  }));
  assert.equal(parseReviewFromObservation(observed, { taskId: 'task_A123456789' }).code, 'review_artifact_ambiguous');
});

// ---- userSignature：给「用户刚发了一条消息」提供页面事实 ----------------------

function anchoredUser(text, { top = 100, bottom = 140 } = {}) {
  const el = userEl(text, null);
  el.getAttribute = (name) => {
    if (name === 'data-user-message-bubble') return 'true';
    if (name === 'data-message-id') return 'msg-0001-abcd';
    return null;
  };
  el.getBoundingClientRect = () => ({ top, bottom, left: 0, right: 0, height: bottom - top, width: 0 });
  return el;
}

test('userSignature reports count, id, raw text and whether the last bubble is on screen', () => {
  const adapter = loadAdapter({ innerHeight: 800 });
  const doc = {
    querySelectorAll: (selector) => (selector === '[data-user-message-bubble]' ? [anchoredUser('看看这个\n第二行')] : []),
    querySelector: () => null,
  };
  const original = globalThis.innerHeight;
  globalThis.innerHeight = 800;
  try {
    const signature = adapter.userSignature(doc);
    assert.equal(signature.count, 1);
    assert.equal(signature.lastId, 'msg-0001-abcd');
    assert.equal(signature.lastText, '看看这个 第二行');
    // 原始换行保留：回传模板按行匹配，压成单行就永远认不出来。
    assert.equal(signature.lastRaw, '看看这个\n第二行');
    assert.equal(signature.lastAnchored, true);
  } finally {
    globalThis.innerHeight = original;
  }
});

test('a bubble scrolled below the viewport is not treated as a fresh user message', () => {
  // 往上翻历史时列表是反序虚拟化的，DOM 里「最后一条」会换成视口下方的消息。
  const adapter = loadAdapter({ innerHeight: 800 });
  const doc = {
    querySelectorAll: (selector) => (selector === '[data-user-message-bubble]'
      ? [anchoredUser('滚动出来的历史消息', { top: 900, bottom: 960 })] : []),
    querySelector: () => null,
  };
  const original = globalThis.innerHeight;
  globalThis.innerHeight = 800;
  try {
    assert.equal(adapter.userSignature(doc).lastAnchored, false);
  } finally {
    globalThis.innerHeight = original;
  }
});

test('a bubble pushed above the viewport by a long reply still counts as anchored', () => {
  // 回复很长时，刚发出的用户气泡会被顶到视口上方。那是正常形态，不能因为它
  // 不「在视口内」就判成用户没在看。
  const adapter = loadAdapter({ innerHeight: 800 });
  const doc = {
    querySelectorAll: (selector) => (selector === '[data-user-message-bubble]'
      ? [anchoredUser('我的问题', { top: -300, bottom: -260 })] : []),
    querySelector: () => null,
  };
  const original = globalThis.innerHeight;
  globalThis.innerHeight = 800;
  try {
    assert.equal(adapter.userSignature(doc).lastAnchored, true);
  } finally {
    globalThis.innerHeight = original;
  }
});

test('userSignature never throws on a page without geometry APIs', () => {
  const adapter = loadAdapter();
  const doc = {
    querySelectorAll: (selector) => (selector === '[data-user-message-bubble]' ? [userEl('没有几何信息', null)] : []),
    querySelector: () => null,
  };
  const signature = adapter.userSignature(doc);
  assert.equal(signature.count, 1);
  assert.equal(signature.lastAnchored, false);
});

// ---- 同会话连续多轮：回复必须归属到本轮那条回传 ------------------------------
// 2026-11-26 真实三轮（task_20261126010415_cddb2d / …10458_dd837b / …10548_e17560）
// 里，R2、R3 记到了同一个 reply_message_id。原因是第一行身份直到任务号前几位
// 都相同，压缩后前 60 个字符完全一致，而适配层的「前 60 字符兜底」把每一轮的
// 气泡都算成了自己，`ourTurn` 于是取到最新一轮。下面用同一份真实模板复现。

const ROUND_PROJECT = 'aionui-project-797cfd1b19';
const ROUND_TASKS = ['task_20261126010415_cddb2d', 'task_20261126010458_dd837b', 'task_20261126010548_e17560'];

function roundMessage(taskId, round) {
  return renderReturnMessage(ROUND_PROJECT, taskId, null, {
    agent: 'claude',
    conversationId: '4b8ab9c8',
    goal: `三轮真实自动回传专项测试，第${round}轮。ChatGPT已实际读取上一轮交付物`,
    artifacts: [],
  });
}

const [R1, R2, R3] = ROUND_TASKS.map((taskId, index) => roundMessage(taskId, index + 1));

test('the three rounds of one project really do share the first 60 squeezed characters', () => {
  // 这不是构造出来的边界：模板第一行项目名 + 任务号前缀一样长，前 60 字必然相同。
  // 只要这个前提还在，靠前缀兜底归属就一定会串轮。
  const heads = [R1, R2, R3].map((text) => text.replace(/\s+/gu, '').slice(0, 60));
  assert.equal(new Set(heads).size, 1);
  const needles = [R1, R2, R3].map((text) => text.replace(/\s+/gu, '').slice(0, 120));
  assert.equal(new Set(needles).size, 3, '120 字符处已经分岔，只是不足以当唯一判据');
});

test('two returns in one conversation each correlate to their own new reply', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  const page = fakeDocument({
    turns: [
      turnNode({ users: [R1], replies: [{ id: 'reply-round-1', text: '第一轮看完了' }] }),
      turnNode({ users: [R2], replies: [{ id: 'reply-round-2', text: '第二轮看完了' }] }),
    ],
  });
  const one = adapter.observe({ baseline, sentText: R1 }, page);
  const two = adapter.observe({ baseline, sentText: R2 }, page);
  assert.equal(one.reply_message_id, 'reply-round-1');
  assert.equal(two.reply_message_id, 'reply-round-2', '第二条回传不能认领第一轮那条回复');
  assert.notEqual(one.reply_message_id, two.reply_message_id);
});

test('a stale reply or a still-generating parent turn is never handed to the newer return', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  // R1 的回复已经在了；R2 这条刚发出，父轮还在生成。
  const streaming = fakeDocument({
    turns: [
      turnNode({ users: [R1], replies: [{ id: 'reply-round-1', text: '第一轮看完了' }] }),
      turnNode({ users: [R2], replies: [{ id: 'reply-round-2', text: '正在读……' }], state: 'in_progress' }),
    ],
    streaming: true,
  });
  const second = adapter.observe({ baseline, sentText: R2 }, streaming);
  assert.equal(second.reply_message_id, 'reply-round-2', '只看本轮的回复体');
  assert.equal(second.reply_complete, false, '父轮还在生成，不能算完成');

  // 只有旧回复残留、R2 还没有回复：不能把 R1 的回复算给 R2。
  const stale = fakeDocument({
    turns: [turnNode({ users: [R1], replies: [{ id: 'reply-round-1', text: '第一轮看完了' }] })],
    looseUsers: [R2],
  });
  const missing = adapter.observe({ baseline, sentText: R2 }, stale);
  assert.equal(missing.user_seen, true);
  assert.equal(missing.reply_seen, false, '旧回复残留不得被归给新任务');
  assert.equal(missing.reply_message_id, null);
});

test('re-observing an older round does not drift to the newest reply', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  const page = fakeDocument({
    turns: [
      turnNode({ users: [R1], replies: [{ id: 'reply-round-1', text: '第一轮看完了' }] }),
      turnNode({ users: [R2], replies: [{ id: 'reply-round-2', text: '第二轮看完了' }] }),
      turnNode({ users: [R3], replies: [{ id: 'reply-round-3', text: '第三轮看完了' }] }),
    ],
  });
  // 历史任务被重新查询多次，结论必须稳定在第一轮的回复上。
  for (let i = 0; i < 3; i += 1) {
    assert.equal(adapter.observe({ baseline, sentText: R1 }, page).reply_message_id, 'reply-round-1');
  }
});

test('without a rendered reply of its own the round reports no reply, not an inherited one', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  const page = fakeDocument({
    turns: [
      turnNode({ users: [R1], replies: [{ id: 'reply-round-1', text: '第一轮看完了' }] }),
      turnNode({ users: [R2], replies: [] }),
    ],
  });
  const second = adapter.observe({ baseline, sentText: R2 }, page);
  assert.equal(second.user_seen, true);
  assert.equal(second.reply_seen, false);
  assert.equal(second.reply_message_id, null);
});

test('legitimate consecutive continuations keep working round by round', () => {
  const adapter = loadAdapter();
  // 每一轮都在上一轮回复之后出现：这是正常的连续续派，不能被判成串轮。
  const baseline = adapter.snapshot(fakeDocument({
    turns: [turnNode({ users: ['用户最初的提问'], replies: [{ id: 'reply-user-00', text: '好的' }] })],
  }));
  const page = fakeDocument({
    turns: [
      turnNode({ users: ['用户最初的提问'], replies: [{ id: 'reply-user-00', text: '好的' }] }),
      turnNode({ users: [R1], replies: [{ id: 'reply-round-1', text: '第一轮看完了' }] }),
      turnNode({ users: [R2], replies: [{ id: 'reply-round-2', text: '第二轮看完了' }] }),
      turnNode({ users: [R3], replies: [{ id: 'reply-round-3', text: '第三轮看完了' }] }),
    ],
  });
  for (const [index, message] of [R1, R2, R3].entries()) {
    const fact = adapter.observe({ baseline, sentText: message }, page);
    assert.equal(fact.user_seen, true, `第${index + 1}轮的消息已被看到`);
    assert.equal(fact.reply_message_id, `reply-round-${index + 1}`);
    assert.equal(fact.reply_complete, true);
  }
});

test('messageSeen uses the same identity rule, so a send confirmation cannot be borrowed', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  const page = fakeDocument({
    turns: [turnNode({ users: [R1], replies: [{ id: 'reply-round-1', text: '第一轮看完了' }] })],
  });
  // R2 还没渲染出来。R1 与它前 60 字符相同，但任务号不同——不能算已发送。
  assert.equal(adapter.messageSeen({ baseline, sentText: R2 }, page).user_seen, false);
  assert.equal(adapter.messageSeen({ baseline, sentText: R1 }, page).user_seen, true);
});

test('matching needs no timer: the same page state gives the same answer', () => {
  const adapter = loadAdapter();
  const baseline = adapter.snapshot(fakeDocument({}));
  const page = fakeDocument({
    turns: [
      turnNode({ users: [R1], replies: [{ id: 'reply-round-1', text: '第一轮看完了' }] }),
      turnNode({ users: [R2], replies: [{ id: 'reply-round-2', text: '第二轮看完了' }] }),
    ],
  });
  // 观察是页面状态的纯函数：连续调用之间不插延时，结果必须一致。
  const first = adapter.observe({ baseline, sentText: R2 }, page);
  const second = adapter.observe({ baseline, sentText: R2 }, page);
  assert.equal(first.reply_message_id, second.reply_message_id);
  assert.equal(first.reply_complete, second.reply_complete);
});
