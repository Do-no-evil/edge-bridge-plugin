import assert from 'node:assert/strict';
import test from 'node:test';
import { bindingIdFor, describeBinding, inferChatFromPresence, inferChatFromUserTurns, resolveRoute } from '../src/routing.mjs';

// 这些用例守住一条规则：用户绑定哪个 Agent、哪个原生会话，就只能向该 Agent
// 和该会话派发；身份无法确认时停止派发，绝不回退到任何 Agent。
//
// 现场原型：ChatGPT 对话 6afd065a-4c34-83ee-babe-ee8338e27e75 绑定了 Claude
// 会话 160edef8，随后两次派发都进了 codex/64ac1509，且全程无报错。

const CHAT = '6afd065a-4c34-83ee-babe-ee8338e27e75';
const CLAUDE_CONV = '160edef8';
const CODEX_CONV = '64ac1509';
const PROJECT = 'chatgpt-aion-bridge';

function claudeBinding(overrides = {}) {
  return {
    chatgpt_conversation_id: CHAT,
    binding_id: bindingIdFor(CHAT, CLAUDE_CONV),
    binding_revision: 3,
    identity: {
      backend_type: 'claude',
      agent_id: '2d23ff1c',
      native_conversation_id: CLAUDE_CONV,
      target_type: 'claude',
      workspace: '/Users/example/chatgpt-aion-bridge',
      verified_from: 'live_sidebar',
    },
    project_key: PROJECT,
    aionui_conversation_id: CLAUDE_CONV,
    status: 'active',
    ...overrides,
  };
}

const claudeSidebar = [{
  id: CLAUDE_CONV,
  backend: 'claude',
  agent_id: '2d23ff1c',
  workspace: '/Users/example/chatgpt-aion-bridge',
}];

test('a bound Claude conversation dispatches to Claude, never to Codex', () => {
  const route = resolveRoute({
    bindings: { [CHAT]: claudeBinding() },
    sidebarEntries: claudeSidebar,
    chatgptConversationId: CHAT,
    projectKey: PROJECT,
  });
  assert.equal(route.ok, true);
  assert.equal(route.agent, 'claude');
  assert.equal(route.conversation_id, CLAUDE_CONV);
  assert.equal(route.agent_id, '2d23ff1c');
  assert.equal(route.target_type, 'claude');
  assert.equal(route.workspace, '/Users/example/chatgpt-aion-bridge');
  assert.equal(route.binding_revision, 3);
  assert.notEqual(route.conversation_id, CODEX_CONV);
  assert.notEqual(route.agent, 'codex');
});

test('identity survives a temporarily unreadable sidebar via the recorded identity', () => {
  const route = resolveRoute({
    bindings: { [CHAT]: claudeBinding() },
    sidebarEntries: [],
    chatgptConversationId: CHAT,
  });
  assert.equal(route.ok, true);
  assert.equal(route.agent, 'claude');
  assert.equal(route.identity_source, 'recorded_at_bind');
});

test('a binding with no verifiable agent identity stops dispatch instead of guessing', () => {
  const route = resolveRoute({
    bindings: {
      [CHAT]: {
        chatgpt_conversation_id: CHAT,
        project_key: PROJECT,
        aionui_conversation_id: CLAUDE_CONV,
        status: 'active',
        auto_submit: true,
      },
    },
    sidebarEntries: [],
    chatgptConversationId: CHAT,
  });
  assert.equal(route.ok, false);
  assert.equal(route.applicable, true);
  assert.equal(route.code, 'binding_target_unknown');
  assert.equal(route.agent, undefined, 'cannot offer a fallback agent');
});

test('an explicit agent that contradicts the binding is refused, not reconciled', () => {
  const route = resolveRoute({
    bindings: { [CHAT]: claudeBinding() },
    sidebarEntries: claudeSidebar,
    chatgptConversationId: CHAT,
    agent: 'codex',
  });
  assert.equal(route.ok, false);
  assert.equal(route.code, 'binding_agent_conflict');
  assert.equal(route.bound_agent, 'claude');
  assert.equal(route.requested_agent, 'codex');
});

test('dispatching to a different native conversation than the bound one is refused', () => {
  const route = resolveRoute({
    bindings: { [CHAT]: claudeBinding() },
    sidebarEntries: claudeSidebar,
    chatgptConversationId: CHAT,
    conversationId: CODEX_CONV,
  });
  assert.equal(route.ok, false);
  assert.equal(route.code, 'binding_conversation_conflict');
});

test('a project that differs from the bound project is refused, not silently swapped', () => {
  const route = resolveRoute({
    bindings: { [CHAT]: claudeBinding() },
    sidebarEntries: claudeSidebar,
    chatgptConversationId: CHAT,
    projectKey: 'bridge-p0-binding-unbinding-race-fix',
  });
  assert.equal(route.ok, false);
  assert.equal(route.code, 'binding_project_conflict');
});

test('a removed binding never routes, and presence cannot revive it', () => {
  const bindings = { [CHAT]: claudeBinding({ status: 'removed' }) };
  const byChat = resolveRoute({ bindings, sidebarEntries: claudeSidebar, chatgptConversationId: CHAT });
  assert.equal(byChat.ok, false);
  assert.equal(byChat.applicable, true);
  assert.equal(byChat.code, 'chatgpt_conversation_not_bound');
  const byProject = resolveRoute({ bindings, sidebarEntries: claudeSidebar, projectKey: PROJECT });
  assert.equal(byProject.applicable, false, 'a removed binding must not be resurrected as an applicable route');
});

test('a paused binding refuses dispatch', () => {
  const route = resolveRoute({
    bindings: { [CHAT]: claudeBinding({ status: 'paused' }) },
    sidebarEntries: claudeSidebar,
    chatgptConversationId: CHAT,
  });
  assert.equal(route.ok, false);
  assert.equal(route.code, 'binding_paused');
});

test('AionUi reporting a different agent than the one recorded at bind time is a drift, not a reroute', () => {
  const route = resolveRoute({
    bindings: { [CHAT]: claudeBinding() },
    sidebarEntries: [{ id: CLAUDE_CONV, backend: 'codex', agent_id: 'aa11', workspace: '/x' }],
    chatgptConversationId: CHAT,
  });
  assert.equal(route.ok, false);
  assert.equal(route.code, 'binding_identity_drift');
  assert.ok(route.drift.includes('backend_type'));
});

test('without a chat id or project key a sole active binding is used; several are ambiguous', () => {
  const single = resolveRoute({ bindings: { [CHAT]: claudeBinding() }, sidebarEntries: claudeSidebar });
  assert.equal(single.ok, true);
  assert.equal(single.agent, 'claude');

  const other = 'chatgpt_conversation_B1234567';
  const ambiguous = resolveRoute({
    bindings: {
      [CHAT]: claudeBinding(),
      [other]: {
        ...claudeBinding(),
        chatgpt_conversation_id: other,
        aionui_conversation_id: CODEX_CONV,
        identity: { ...claudeBinding().identity, backend_type: 'codex', target_type: 'codex', native_conversation_id: CODEX_CONV },
      },
    },
    sidebarEntries: claudeSidebar,
  });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'binding_ambiguous');
});

test('an unknown project key applies no binding so the caller must name an agent', () => {
  const route = resolveRoute({
    bindings: { [CHAT]: claudeBinding() },
    sidebarEntries: claudeSidebar,
    projectKey: 'some-other-project',
  });
  assert.equal(route.ok, false);
  assert.equal(route.applicable, false);
  assert.equal(route.code, 'no_binding_applies');
});

test('the dispatcher field names are honoured, not silently dropped', () => {
  // tasks.mjs 用任务记录里的蛇形字段名调用解析器。有一条用例曾因此假通过：
  // 身份参数被忽略后，解析退化成「只有一条绑定就套上」，恰好命中目标。
  const bindings = { [CHAT]: claudeBinding() };
  const other = 'chatgpt_conversation_B1234567';
  bindings[other] = {
    ...claudeBinding(),
    chatgpt_conversation_id: other,
    aionui_conversation_id: CODEX_CONV,
    identity: { ...claudeBinding().identity, backend_type: 'codex', target_type: 'codex', native_conversation_id: CODEX_CONV },
  };
  const route = resolveRoute({
    bindings,
    sidebarEntries: claudeSidebar,
    // 这个对话并不存在绑定，必须被认出来并拒绝，而不是套用随手一条。
    chatgpt_conversation_id: 'chatgpt_conversation_missing_999',
  });
  assert.equal(route.ok, false);
  assert.equal(route.code, 'chatgpt_conversation_not_bound');

  const conflicts = resolveRoute({
    bindings,
    sidebarEntries: claudeSidebar,
    chatgpt_conversation_id: CHAT,
    conversation_id: CODEX_CONV,
  });
  assert.equal(conflicts.ok, false);
  assert.equal(conflicts.code, 'binding_conversation_conflict');
});

test('a conversation archived out of the sidebar still resolves from its live detail identity', () => {
  // 现场情形：用户把会话归档后 /api/sidebar 不再列出它，但会话本身和它的 Agent
  // 归属没变，会话详情接口照样读得到。只信侧边栏会把这条真实绑定判成无法确认，
  // 等于把用户现有的绑定弄坏。
  const route = resolveRoute({
    bindings: { [CHAT]: { ...claudeBinding(), identity: undefined } },
    sidebarEntries: [],
    detailEntries: [{
      id: CLAUDE_CONV,
      backend: 'claude',
      agent_id: '2d23ff1c',
      workspace: '/Users/example/chatgpt-aion-bridge',
      live: true,
    }],
    chatgptConversationId: CHAT,
  });
  assert.equal(route.ok, true);
  assert.equal(route.agent, 'claude');
  assert.equal(route.conversation_id, CLAUDE_CONV);
  assert.equal(route.agent_id, '2d23ff1c');
  assert.equal(route.identity_source, 'live_detail');
});

test('the sidebar wins over the detail snapshot when both know the conversation', () => {
  const route = resolveRoute({
    bindings: { [CHAT]: { ...claudeBinding(), identity: undefined } },
    sidebarEntries: claudeSidebar,
    detailEntries: [{ id: CLAUDE_CONV, backend: 'claude', agent_id: 'ffffffff', workspace: '/other', live: true }],
    chatgptConversationId: CHAT,
  });
  assert.equal(route.ok, true);
  assert.equal(route.identity_source, 'live_sidebar');
  assert.equal(route.workspace, '/Users/example/chatgpt-aion-bridge');
});

test('a detail snapshot reporting a different agent than recorded is still a drift, not a reroute', () => {
  const route = resolveRoute({
    bindings: { [CHAT]: claudeBinding() },
    sidebarEntries: [],
    detailEntries: [{ id: CLAUDE_CONV, backend: 'codex', agent_id: 'aa11', workspace: '/x', live: true }],
    chatgptConversationId: CHAT,
  });
  assert.equal(route.ok, false);
  assert.equal(route.code, 'binding_identity_drift');
});

test('a detail snapshot with no agent identity is not a licence to guess one', () => {
  const route = resolveRoute({
    bindings: { [CHAT]: { ...claudeBinding(), identity: undefined } },
    sidebarEntries: [],
    detailEntries: [{ id: CLAUDE_CONV, backend: null, agent_id: null, workspace: '/x', live: true }],
    chatgptConversationId: CHAT,
  });
  assert.equal(route.ok, false);
  assert.equal(route.code, 'binding_target_unknown');
  assert.equal(route.agent, undefined);
});

test('describeBinding reports the version fields delivery re-checks before sending', () => {
  const described = describeBinding(claudeBinding(), claudeSidebar[0]);
  assert.equal(described.binding_id, bindingIdFor(CHAT, CLAUDE_CONV));
  assert.equal(described.binding_revision, 3);
  assert.equal(described.backend_type, 'claude');
  assert.equal(described.native_conversation_id, CLAUDE_CONV);
  assert.equal(described.identity_source, 'live_sidebar');
  assert.equal(describeBinding(claudeBinding({ status: 'removed' }), claudeSidebar[0]), null);
});

test('revisions differ across a rebind so stale events can be told apart', () => {
  const first = describeBinding(claudeBinding({ binding_revision: 1 }), claudeSidebar[0]);
  const second = describeBinding(claudeBinding({ binding_revision: 2 }), claudeSidebar[0]);
  assert.notEqual(first.binding_revision, second.binding_revision);
  // binding_id 绑定的是「对话 → AionUi 会话」这对身份，版本单独走 revision。
  assert.equal(first.binding_id, second.binding_id);
});

// ---- 来源对话推断：模型不填 ID，靠扩展心跳 ----------------------------------
// 隧道只转 JSON-RPC，不带对话标识。要求模型自己填 ID 既不可靠也不该是常规路径。

test('a single fresh, bound heartbeating conversation identifies the source', () => {
  const now = Date.parse('2026-11-20T03:40:00.000Z');
  const inferred = inferChatFromPresence({
    bindings: { [CHAT]: claudeBinding() },
    presence: {
      [CHAT]: { chatgpt_conversation_id: CHAT, tab_id: 11, updated_at: '2026-11-20T03:39:40.000Z' },
    },
    now,
  });
  assert.equal(inferred.chatgpt_conversation_id, CHAT);
  assert.equal(inferred.tab_id, 11);
  assert.equal(inferred.source, 'presence_heartbeat');
});

test('a stale heartbeat does not identify anything', () => {
  const now = Date.parse('2026-11-20T03:40:00.000Z');
  const inferred = inferChatFromPresence({
    bindings: { [CHAT]: claudeBinding() },
    presence: {
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T03:30:00.000Z' },
    },
    now,
  });
  assert.equal(inferred, null, 'a tab closed ten minutes ago cannot be the caller');
});

test('an open but unbound conversation never becomes the dispatch source', () => {
  const now = Date.parse('2026-11-20T03:40:00.000Z');
  const inferred = inferChatFromPresence({
    bindings: {},
    presence: {
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T03:39:55.000Z' },
    },
    now,
  });
  assert.equal(inferred, null);
});

test('several live bound conversations are ambiguous rather than arbitrarily picked', () => {
  const now = Date.parse('2026-11-20T03:40:00.000Z');
  const other = 'chatgpt_conversation_B1234567';
  const inferred = inferChatFromPresence({
    bindings: { [CHAT]: claudeBinding(), [other]: claudeBinding({ chatgpt_conversation_id: other }) },
    presence: {
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T03:39:55.000Z' },
      [other]: { chatgpt_conversation_id: other, updated_at: '2026-11-20T03:39:58.000Z' },
    },
    now,
  });
  assert.equal(inferred.ambiguous, true);
  assert.deepEqual(inferred.candidates.sort(), [CHAT, other].sort());
  assert.equal(inferred.chatgpt_conversation_id, undefined, 'must not pick one');
});

test('a removed binding still heartbeating does not identify a source', () => {
  const now = Date.parse('2026-11-20T03:40:00.000Z');
  const inferred = inferChatFromPresence({
    bindings: { [CHAT]: claudeBinding({ status: 'removed' }) },
    presence: {
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T03:39:55.000Z' },
    },
    now,
  });
  assert.equal(inferred, null, 'unbinding means this conversation is no longer a dispatch source');
});

test('among several open bound conversations the single visible tab identifies the source', () => {
  // 心跳只能证明「这条对话开着」。多个都开着时，可见的那个才是用户在操作的那条。
  const now = Date.parse('2026-11-20T03:40:00.000Z');
  const other = 'chatgpt_conversation_B1234567';
  const inferred = inferChatFromPresence({
    bindings: { [CHAT]: claudeBinding(), [other]: claudeBinding({ chatgpt_conversation_id: other }) },
    presence: {
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T03:39:55.000Z', visible: false },
      [other]: { chatgpt_conversation_id: other, updated_at: '2026-11-20T03:39:58.000Z', visible: true },
    },
    now,
  });
  assert.equal(inferred.chatgpt_conversation_id, other);
  assert.equal(inferred.confidence, 'unique_visible_among_several');
});

test('two visible bound conversations stay ambiguous rather than being tie-broken', () => {
  const now = Date.parse('2026-11-20T03:40:00.000Z');
  const other = 'chatgpt_conversation_B1234567';
  const inferred = inferChatFromPresence({
    bindings: { [CHAT]: claudeBinding(), [other]: claudeBinding({ chatgpt_conversation_id: other }) },
    presence: {
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T03:39:55.000Z', visible: true },
      [other]: { chatgpt_conversation_id: other, updated_at: '2026-11-20T03:39:58.000Z', visible: true },
    },
    now,
  });
  assert.equal(inferred.ambiguous, true);
  assert.equal(inferred.chatgpt_conversation_id, undefined);
});

test('a single open conversation is reported with the weaker single_open confidence', () => {
  const now = Date.parse('2026-11-20T03:40:00.000Z');
  const inferred = inferChatFromPresence({
    bindings: { [CHAT]: claudeBinding() },
    presence: { [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T03:39:55.000Z', visible: false } },
    now,
  });
  assert.equal(inferred.chatgpt_conversation_id, CHAT);
  assert.equal(inferred.confidence, 'single_open');
});

test('an unbound visible conversation never routes to another tab\'s binding', () => {
  // 现场故障形态：用户正在一条没绑定的对话里提问，旁边挂着一条已绑定的旧标签。
  // 旧实现把未绑定对话滤掉，只剩一条候选，于是判成 single_open 并静默派给旧绑定。
  const now = Date.parse('2026-11-20T03:40:00.000Z');
  const mine = 'chatgpt_conversation_MINE0001';
  const inferred = inferChatFromPresence({
    bindings: { [CHAT]: claudeBinding() },
    presence: {
      [mine]: { chatgpt_conversation_id: mine, updated_at: '2026-11-20T03:39:59.000Z', visible: true },
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T03:39:55.000Z', visible: false },
    },
    now,
  });
  assert.equal(inferred.unbound_caller, true);
  assert.equal(inferred.chatgpt_conversation_id, mine);
  assert.equal(inferred.confidence, undefined, 'this is not a dispatch licence, just a report of who asked');
});

test('two visible conversations are ambiguous even when only one of them is bound', () => {
  const now = Date.parse('2026-11-20T03:40:00.000Z');
  const mine = 'chatgpt_conversation_MINE0001';
  const inferred = inferChatFromPresence({
    bindings: { [CHAT]: claudeBinding() },
    presence: {
      [mine]: { chatgpt_conversation_id: mine, updated_at: '2026-11-20T03:39:59.000Z', visible: true },
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T03:39:55.000Z', visible: true },
    },
    now,
  });
  assert.equal(inferred.ambiguous, true);
  assert.equal(inferred.reason, 'multiple_visible');
  assert.equal(inferred.chatgpt_conversation_id, undefined);
});

test('with every tab in the background, bound conversations stay candidates and several of them remain ambiguous', () => {
  const now = Date.parse('2026-11-20T03:40:00.000Z');
  const other = 'chatgpt_conversation_B1234567';
  const inferred = inferChatFromPresence({
    bindings: { [CHAT]: claudeBinding(), [other]: claudeBinding({ chatgpt_conversation_id: other }) },
    presence: {
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T03:39:55.000Z', visible: false },
      [other]: { chatgpt_conversation_id: other, updated_at: '2026-11-20T03:39:58.000Z', visible: false },
    },
    now,
  });
  assert.equal(inferred.ambiguous, true);
  assert.equal(inferred.reason, 'several_open_no_visible');
});

test('a whole background window keeps autonomous continuation working for the one bound conversation', () => {  // 自主续派经常发生在窗口切到后台时：所有标签都报不可见。这时可见性没有
  // 判别力，只有一条已绑定对话就必须照常派发，不能因为用户切了窗口就断链。
  const now = Date.parse('2026-11-20T03:40:00.000Z');
  const stray = 'chatgpt_conversation_STRAY0001';
  const inferred = inferChatFromPresence({
    bindings: { [CHAT]: claudeBinding() },
    presence: {
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T03:39:55.000Z', visible: false },
      [stray]: { chatgpt_conversation_id: stray, updated_at: '2026-11-20T03:39:56.000Z', visible: false },
    },
    now,
  });
  assert.equal(inferred.chatgpt_conversation_id, CHAT);
  assert.equal(inferred.confidence, 'single_open', 'weaker evidence, recorded honestly');
});

test('a closed tab stops claiming visibility, so the tab the user switched to wins', () => {
  // 现场故障形态：用户在 A（已绑定 Claude）里干活，开后 B（已绑定 codex）看了一眼，
  // 然后关掉 B 回到 A。B 不再有心跳，但它的最后一条心跳说 visible=true。如果可见
  // 声明跟总窗口一样长（2 分钟），这两分钟里所有派发都会被关掉的 B 吸走。
  const now = Date.parse('2026-11-20T08:50:00.000Z');
  const B = 'chatgpt_conversation_CODEX002';
  const inferred = inferChatFromPresence({
    bindings: { [CHAT]: claudeBinding(), [B]: claudeBinding({ chatgpt_conversation_id: B }) },
    presence: {
      // B 关闭前最后一条：60 秒前，当时可见
      [B]: { chatgpt_conversation_id: B, updated_at: '2026-11-20T08:49:00.000Z', visible: true },
      // A 是用户真正在看的那条
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T08:49:58.000Z', visible: true },
    },
    now,
  });
  assert.equal(inferred.chatgpt_conversation_id, CHAT, 'the stale visible claim must not win');
  assert.equal(inferred.confidence, 'unique_visible_among_several');
});

test('a visible claim decays faster than the presence entry itself', () => {
  const now = Date.parse('2026-11-20T08:50:00.000Z');
  const inferred = inferChatFromPresence({
    bindings: { [CHAT]: claudeBinding() },
    // 90 秒前的心跳：整体仍算开着，但「可见」已经不能当真
    presence: { [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-20T08:48:30.000Z', visible: true } },
    now,
  });
  assert.equal(inferred.chatgpt_conversation_id, CHAT);
  assert.equal(inferred.confidence, 'single_open', 'open, but no longer trusted as the focused tab');
});

// ---- 调用方点名原生会话时，会话号本身就是确定的身份 -------------------------
// 现场（2026-11-23）：调用方传 conversation_id=e970a894 + project_key=demo-aionui-e2e，
// 没传 chat id。绑定台账里 e970a894 只绑在 demo-aionui-e2e 上，却报了
// binding_conversation_conflict——因为 pickBinding 只看 project_key，挑中了另一条
// 绑定（它的 project_key 恰好同名，或全局只剩它一条），随后在「请求会话 ≠ 绑定
// 会话」处被拒绝。原生会话号是可核验的具体目标，应当参与匹配。

test('a caller-named native conversation resolves to the binding that owns it', () => {
  const route = resolveRoute({
    bindings: { [CHAT]: claudeBinding() },
    sidebarEntries: claudeSidebar,
    conversation_id: CLAUDE_CONV,
  });
  assert.equal(route.ok, true);
  assert.equal(route.conversation_id, CLAUDE_CONV);
  assert.equal(route.chatgpt_conversation_id, CHAT);
  assert.equal(route.agent, 'claude');
});

test('a native conversation owned by another binding is never taken over by a same-named project', () => {
  const other = 'chatgpt_conversation_B1234567';
  const bindings = {
    [CHAT]: claudeBinding(), // project_key = PROJECT
    [other]: {
      ...claudeBinding(),
      chatgpt_conversation_id: other,
      binding_id: bindingIdFor(other, CODEX_CONV),
      aionui_conversation_id: CODEX_CONV,
      identity: {
        ...claudeBinding().identity,
        backend_type: 'codex',
        target_type: 'codex',
        native_conversation_id: CODEX_CONV,
      },
    },
  };
  // 点名 CODEX_CONV：必须落到那条绑定上（它的 project_key 也是 PROJECT），
  // 而不是被「project_key 唯一命中 Claude 绑定」那条规则抢走。
  const route = resolveRoute({ bindings, sidebarEntries: claudeSidebar, conversation_id: CODEX_CONV, project_key: PROJECT });
  assert.equal(route.ok, true);
  assert.equal(route.conversation_id, CODEX_CONV);
  assert.equal(route.agent, 'codex', '会话号与绑定一致时不能改派给同项目的另一个 Agent');
});

test('a native conversation with no binding still falls through instead of being invented', () => {
  const route = resolveRoute({
    bindings: { [CHAT]: claudeBinding() },
    sidebarEntries: claudeSidebar,
    conversation_id: 'ffffffff',
    project_key: 'some-other-project',
  });
  assert.equal(route.ok, false);
  assert.equal(route.applicable, false);
  assert.equal(route.code, 'no_binding_applies');
});

// ---- 用户输入窗口 -----------------------------------------------------------
// presence 回答「哪个标签可见」。用户按下发送之后可能已经切走，工具调用却还
// 在原来那条对话里跑。用户消息是因果上游，所以它排在 presence 之上。

const OTHER_CHAT = 'chatgpt_conversation_B1234567';

test('a single recent user turn in a bound conversation identifies the source', () => {
  const now = Date.parse('2026-11-24T03:40:00.000Z');
  const inferred = inferChatFromUserTurns({
    bindings: { [CHAT]: claudeBinding() },
    userTurns: {
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-24T03:39:30.000Z', reason: 'user_message_added' },
    },
    now,
  });
  assert.equal(inferred.chatgpt_conversation_id, CHAT);
  assert.equal(inferred.source, 'user_turn_window');
  assert.equal(inferred.confidence, 'user_message_observed');
  assert.equal(inferred.armed_by, 'user_message_added');
});

test('a user turn older than the window no longer identifies anything', () => {
  const now = Date.parse('2026-11-24T03:40:00.000Z');
  const inferred = inferChatFromUserTurns({
    bindings: { [CHAT]: claudeBinding() },
    userTurns: { [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-24T03:30:00.000Z' } },
    now,
  });
  assert.equal(inferred, null);
});

test('a window already consumed by a task cannot explain a second dispatch', () => {
  const now = Date.parse('2026-11-24T03:40:00.000Z');
  const inferred = inferChatFromUserTurns({
    bindings: { [CHAT]: claudeBinding() },
    userTurns: {
      [CHAT]: {
        chatgpt_conversation_id: CHAT,
        updated_at: '2026-11-24T03:39:30.000Z',
        consumed_by_task_id: 'task_A123456789',
      },
    },
    now,
  });
  assert.equal(inferred, null, '一次用户输入只能解释一次调用');
});

test('a user turn in an unbound or removed conversation reports who asked but is not a dispatch source', () => {
  const now = Date.parse('2026-11-24T03:40:00.000Z');
  const entry = { [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-24T03:39:30.000Z' } };
  const unbound = inferChatFromUserTurns({ bindings: {}, userTurns: entry, now });
  // 如实报告「用户刚在一条没绑定的对话里说话」，但绝不给派发许可：没有
  // chatgpt_conversation_id 之外的任何目标，也没有 confidence。
  assert.equal(unbound.unbound_caller, true);
  assert.equal(unbound.chatgpt_conversation_id, CHAT);
  assert.equal(unbound.source, undefined);
  assert.equal(unbound.confidence, undefined);
  const removed = inferChatFromUserTurns({
    bindings: { [CHAT]: claudeBinding({ status: 'removed' }) }, userTurns: entry, now,
  });
  assert.equal(removed.unbound_caller, true, '解绑之后这条对话不再是派发来源');
});

test('two conversations with recent user turns stay ambiguous', () => {
  const now = Date.parse('2026-11-24T03:40:00.000Z');
  const inferred = inferChatFromUserTurns({
    bindings: { [CHAT]: claudeBinding(), [OTHER_CHAT]: claudeBinding({ chatgpt_conversation_id: OTHER_CHAT }) },
    userTurns: {
      [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-24T03:39:30.000Z' },
      [OTHER_CHAT]: { chatgpt_conversation_id: OTHER_CHAT, updated_at: '2026-11-24T03:39:50.000Z' },
    },
    now,
  });
  assert.equal(inferred.ambiguous, true);
  assert.equal(inferred.chatgpt_conversation_id, undefined);
  assert.deepEqual(inferred.candidates.sort(), [CHAT, OTHER_CHAT].sort());
});

test('a user turn wins over a visible tab in another conversation', () => {
  // 现场形态：用户在 A 里发了任务，执行期间切到 B 读东西。presence 指向 B，
  // 但这次调用是 A 那条消息引出的。两条证据同时存在时以用户输入为准。
  const now = Date.parse('2026-11-24T03:40:00.000Z');
  const bindings = { [CHAT]: claudeBinding(), [OTHER_CHAT]: claudeBinding({ chatgpt_conversation_id: OTHER_CHAT }) };
  const fromTurn = inferChatFromUserTurns({
    bindings,
    userTurns: { [CHAT]: { chatgpt_conversation_id: CHAT, updated_at: '2026-11-24T03:39:30.000Z' } },
    now,
  });
  const fromPresence = inferChatFromPresence({
    bindings,
    presence: { [OTHER_CHAT]: { chatgpt_conversation_id: OTHER_CHAT, updated_at: '2026-11-24T03:39:58.000Z', visible: true } },
    now,
  });
  assert.equal(fromTurn.chatgpt_conversation_id, CHAT);
  assert.equal(fromPresence.chatgpt_conversation_id, OTHER_CHAT);
});
