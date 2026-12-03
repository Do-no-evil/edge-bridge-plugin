import crypto from 'node:crypto';

/**
 * 统一的「ChatGPT 对话 → AionUi Agent + 原生会话」权威解析。
 *
 * 存在的理由：Bridge 过去从没把「任务来自哪条 ChatGPT 对话」接进派发路径，
 * 缺省 Agent 又静默取 codex。结果是用户明明绑定了一个 Claude 会话，后续任务
 * 仍旧跑在 Codex 上，而且每一步都自洽、没有任何报错。
 *
 * 这里不接受名字字符串推断，也不接受「猜一个最像的」。身份只有两处来源，
 * 都是 AionUi 元数据：侧边栏会话的 `extra.backend` / `extra.agent_id`，以及
 * 绑定时已核验并落盘的身份字段。任何一项无法确认都拒绝派发（fail closed），
 * 绝不回退到任何 Agent。
 *
 * 关于「能不能知道任务来自哪条 ChatGPT 对话」：Secure MCP Tunnel 只转 JSON-RPC，
 * 不携带会话标识（隧道日志只有 request_id，没有对话 ID）。所以识别优先级是：
 *   1. 调用方显式传 `chatgpt_conversation_id`（最强）；
 *   2. 调用方显式传 `conversation_id`，且恰好命中唯一一条 active 绑定；
 *   3. `project_key` 恰好命中唯一一条 active 绑定；
 *   4. 全局只有一条 active 绑定，且调用方没有指向别的项目。
 * 四条都不成立时，返回 `applicable: false`——调用方必须自己给出明确 Agent，
 * 不允许任何缺省。
 *
 * 第 2 条是 2026-11-23 实测补上的：调用方点名了原生会话 e970a894，绑定台账里
 * 也只有它绑在 demo-aionui-e2e，但因为没有 chat id 而落到第 3 条，被另一条
 * project_key 恰好相同（或全局唯一）的绑定抢先匹配，随后在「请求会话 ≠ 绑定
 * 会话」处报 binding_conversation_conflict。原生会话号本身就是确定的身份，
 * 应当参与匹配，而不是只用来做冲突校验。
 */

// 可以直接派发一轮任务的目标类型。
//
// `codex` / `claude` 是 AionUi 原生会话，身份来自 AionUi 元数据（侧边栏或会话
// 详情）；`mika` 是 Multica 里的 agent，身份来自一个 Multica issue，没有 AionUi
// 侧的任何对应物。两者共用同一份绑定结构，靠这一处类型区分语义——运行期不再
// 二次猜测「这条对话到底归谁」。
export const NATIVE_TARGET_TYPES = new Set(['codex', 'claude', 'mika']);

// 走 AionUi 原生会话的目标。`mika` 虽然也是原生目标，但不经过 AionUi 目录，
// 二者的身份校验、派发路径、收口判定都不同，所以单独列出来。
export const AIONUI_TARGET_TYPES = new Set(['codex', 'claude']);

export function isMikaTarget(value) {
  return value === 'mika';
}

export function bindingIdFor(chatgptConversationId, aionuiConversationId) {
  return `bind_${crypto.createHash('sha256')
    .update([chatgptConversationId || '', aionuiConversationId || ''].join('\0'))
    .digest('hex').slice(0, 24)}`;
}

function fail(code, detail = {}) {
  return { ok: false, status: 'failed', applicable: true, code, ...detail };
}

function identityOf(binding, entry) {
  const recorded = binding?.identity && typeof binding.identity === 'object' ? binding.identity : {};
  // mika 绑定的目标是一个 Multica issue，AionUi 侧根本不存在这条会话。拿侧边栏
  // 或会话详情去查它既查不到，真查到了也只是 id 撞车，身份会被改写成别的 Agent。
  // 所以这一支只认绑定落盘的身份：它是在绑定时通过 Multica CLI 核验过的。
  if (isMikaTarget(recorded.target_type) || isMikaTarget(recorded.backend_type)) {
    return {
      backend_type: 'mika',
      agent_id: typeof recorded.agent_id === 'string' && recorded.agent_id ? recorded.agent_id : null,
      native_conversation_id: binding?.aionui_conversation_id || null,
      target_type: 'mika',
      workspace: (typeof entry?.workspace === 'string' && entry.workspace)
        || (typeof recorded.workspace === 'string' && recorded.workspace) || null,
      // Multica 侧的归属：issue 落在哪个工作区、属于哪个项目。派发时用它确认
      // 「这条 issue 仍在本工作区」，而不是相信一份旧记录。
      multica: recorded.multica && typeof recorded.multica === 'object'
        ? {
          issue_id: typeof recorded.multica.issue_id === 'string' ? recorded.multica.issue_id : null,
          workspace_id: typeof recorded.multica.workspace_id === 'string' ? recorded.multica.workspace_id : null,
          project_id: typeof recorded.multica.project_id === 'string' ? recorded.multica.project_id : null,
          issue_identifier: typeof recorded.multica.issue_identifier === 'string'
            ? recorded.multica.issue_identifier : null,
        }
        : null,
      identity_source: 'recorded_at_bind',
    };
  }
  // 实时身份读得到就以它为准；读不到则用绑定时已核验并落盘的身份。
  // 两条都是 AionUi 元数据，不接受从名字或界面文案反推。
  const backendType = entry?.backend || recorded.backend_type || null;
  const agentId = (typeof entry?.agent_id === 'string' && entry.agent_id)
    || (typeof recorded.agent_id === 'string' && recorded.agent_id) || null;
  const workspace = (typeof entry?.workspace === 'string' && entry.workspace)
    || (typeof recorded.workspace === 'string' && recorded.workspace) || null;
  return {
    backend_type: backendType,
    agent_id: agentId,
    native_conversation_id: binding?.aionui_conversation_id || null,
    target_type: NATIVE_TARGET_TYPES.has(backendType) ? backendType : null,
    workspace,
    identity_source: entry?.backend
      ? (entry.live ? 'live_detail' : 'live_sidebar')
      : (recorded.backend_type ? 'recorded_at_bind' : 'unavailable'),
  };
}

/**
 * 解析一条绑定的完整身份。
 *
 * 身份字段取自 AionUi 真实元数据；绑定里已有的身份字段只用于检测「AionUi 侧
 * 身份变了」——两者不一致时同样拒绝，而不是以旧值为准。
 */
export function describeBinding(binding, entry) {
  if (!binding || binding.status === 'removed') return null;
  const identity = identityOf(binding, entry);
  const recorded = binding.identity && typeof binding.identity === 'object' ? binding.identity : null;
  const drift = [];
  if (recorded) {
    for (const key of ['backend_type', 'agent_id', 'native_conversation_id', 'target_type']) {
      const before = recorded[key] ?? null;
      const now = identity[key];
      if (before !== null && now !== null && before !== now) drift.push(key);
    }
  }
  return {
    chatgpt_conversation_id: binding.chatgpt_conversation_id,
    binding_id: binding.binding_id || bindingIdFor(binding.chatgpt_conversation_id, binding.aionui_conversation_id),
    binding_revision: Number.isInteger(binding.binding_revision) ? binding.binding_revision : 0,
    project_key: binding.project_key,
    status: binding.status,
    ...identity,
    ...(drift.length ? { identity_drift: drift } : {}),
  };
}

function pickBinding({ bindings, chatgptConversationId, projectKey, conversationId }) {
  const active = Object.values(bindings || {}).filter((b) => b && b.status !== 'removed');
  if (chatgptConversationId) {
    const found = bindings?.[chatgptConversationId] || null;
    if (!found || found.status === 'removed') {
      return { error: fail('chatgpt_conversation_not_bound', { chatgpt_conversation_id: chatgptConversationId }) };
    }
    return { binding: found };
  }
  // 调用方直接点了原生会话：这条会话本身就是一个确定的身份，比「哪个标签开着」
  // 强。按绑定里已核验的原生会话号匹配，唯一命中才采用；命中多条说明绑定台账
  // 自相矛盾，如实拒绝。
  if (conversationId) {
    const matching = active.filter((b) => b.aionui_conversation_id === conversationId);
    if (matching.length === 1) return { binding: matching[0] };
    if (matching.length > 1) {
      return { error: fail('binding_ambiguous', { reason: 'several_bindings_same_conversation', active_bindings: active.length }) };
    }
    if (!projectKey) return { binding: null };
  }
  if (projectKey) {
    const matching = active.filter((b) => b.project_key === projectKey);
    if (matching.length === 1) return { binding: matching[0] };
    if (matching.length > 1) {
      return { error: fail('binding_ambiguous', { reason: 'multiple_bindings_same_project', active_bindings: active.length }) };
    }
    // 该 project_key 没有绑定：不套用任何绑定，交给调用方显式指定目标。
    return { binding: null };
  }
  if (active.length === 1) return { binding: active[0] };
  if (active.length === 0) return { binding: null };
  return { error: fail('binding_ambiguous', { reason: 'multiple_active_bindings', active_bindings: active.length }) };
}

/**
 * 从扩展的 presence 心跳推断「这次调用来自哪条 ChatGPT 对话」。
 *
 * 为什么需要：Secure MCP Tunnel 只转发 JSON-RPC，请求里没有对话标识；隧道日志
 * 只有 request_id。要求模型自己填 `chatgpt_conversation_id` 既不可靠（它没有
 * 可靠来源，只能猜或照抄上文），也不该成为常规路径。扩展本来就在每 20 秒上报
 * 「我这个标签在哪条对话」，这就是现成的、由浏览器亲身证明的来源。
 *
 * 判据：
 *   1. presence 未过期（默认 2 分钟内的心跳）；
 *   2. 有可见标签时，以可见性判断「哪条是用户在操作的」——可见标签多于一个无法
 *      区分，不挑；
 *   3. 可见的那条没绑定，就拒绝派发（unbound_caller），绝不拿别的绑定顶替；
 *   4. 没有任何标签可见（整窗在后台）时，可见性没有判别力，退回「唯一一条已绑定
 *      的对话」——这是常规自主续派路径，不能因为用户切了窗口就断掉。
 *
 * 「可见」这个声明用更短的窗口：标签开着时每 20 秒心跳一次，一个标签被关掉之后
 * 就没有下一次心跳了。如果沿用 2 分钟的总窗口，一条刚关掉的标签会继续以「唯一
 * 可见」的身份把后面两分钟的派发全吸走。所以可见性只在 `visibleMaxAgeMs`（默认
 * 45 秒，两轮心跳）内成立；过期就降级为「开着但不在前台」。
 *
 * 关键一点：判断「哪些标签开着」时不能先把未绑定对话滤掉。过去的写法只留已绑定
 * 候选，于是「用户正在一条没绑定的对话里提问、旁边挂着一条已绑定的旧标签」被判定
 * 成唯一候选，任务被静默送进那条旧绑定。这正是「项目里有一个活跃 Claude 绑定，
 * 别的对话的任务也进了 Claude」。
 *
 * 返回值里的 `confidence` 如实反映证据强度，派发侧记进任务，事后能分清这条任务的
 * 身份是哪种强度。
 */
export function inferChatFromPresence({
  bindings, presence, maxAgeMs = 120_000, visibleMaxAgeMs = 45_000, now = Date.now(),
} = {}) {
  const fresh = [];
  for (const entry of Object.values(presence || {})) {
    const chatId = entry?.chatgpt_conversation_id;
    if (typeof chatId !== 'string' || !chatId) continue;
    const seenAt = Date.parse(entry.updated_at || '');
    if (!Number.isFinite(seenAt) || now - seenAt > maxAgeMs) continue;
    const binding = bindings?.[chatId];
    fresh.push({
      chatgpt_conversation_id: chatId,
      tab_id: entry.tab_id ?? null,
      seen_at: entry.updated_at,
      // 可见性的有效期比「开着」短：没有新心跳的可见声明不能继续当真。
      visible: entry.visible === true && now - seenAt <= visibleMaxAgeMs,
      bound: Boolean(binding) && binding.status !== 'removed',
    });
  }
  if (fresh.length === 0) return null;
  const found = (only, confidence) => ({
    chatgpt_conversation_id: only.chatgpt_conversation_id,
    tab_id: only.tab_id,
    seen_at: only.seen_at,
    source: 'presence_heartbeat',
    confidence,
  });
  const visible = fresh.filter((c) => c.visible);
  // 多个标签都在前台（比如两个窗口并排）：无法确定这次调用由哪条发起。
  if (visible.length > 1) {
    return {
      ambiguous: true,
      reason: 'multiple_visible',
      candidates: visible.map((c) => c.chatgpt_conversation_id),
    };
  }
  if (visible.length === 1) {
    const [only] = visible;
    // 用户眼前这条没绑定：调用很可能就来自它。不能拿别的绑定顶替，也不能退回
    // project_key 静默路由——那是把别的对话的任务塞进这条项目里的 Claude。
    if (!only.bound) {
      return {
        unbound_caller: true,
        chatgpt_conversation_id: only.chatgpt_conversation_id,
        tab_id: only.tab_id,
        seen_at: only.seen_at,
      };
    }
    return found(only, fresh.length === 1 ? 'single_visible' : 'unique_visible_among_several');
  }
  // 整窗在后台（或只剩不可见标签）：可见性不能用来区分，退回已绑定候选。
  // 未绑定的对话在这里没有可派发的目标，不构成候选，但也正因为如此，此时无法
  // 排除「调用其实来自某条未绑定对话」——所以证据强度只能记为最弱的那一档。
  const bound = fresh.filter((c) => c.bound);
  if (bound.length === 0) return null;
  if (bound.length === 1) return found(bound[0], 'single_open');
  return {
    ambiguous: true,
    reason: 'several_open_no_visible',
    candidates: bound.map((c) => c.chatgpt_conversation_id),
  };
}

/**
 * 从「用户在这条对话里亲手发了一条消息」推断这次调用来自哪条 ChatGPT 对话。
 *
 * 为什么需要它，而不是继续只靠 presence：
 * presence 回答的是「哪个标签此刻可见」。工具调用与用户按下发送之间可以差几十秒，
 * 用户完全可能在这一轮执行期间切到另一条对话去读东西。这时 presence 指向 B，
 * 而这次调用是 A 里那条消息引出的——把「当前活动标签」当成调用来源会直接串线。
 *
 * 用户消息是因果上游：没有这条消息，就不会有这次工具调用。扩展在页面上看到
 * 用户气泡增加，就把「这条对话在什么时刻被用户输入过」报给 Bridge。判据：
 *   1. 该对话的派发窗口未过期（默认 3 分钟）；
 *   2. 该对话有 active 绑定；
 *   3. 窗口未被上一轮任务用掉（一次授权只解释一次调用）；
 *   4. 恰好一条对话满足。多于一条就不猜——两条对话都在最近被输入过时，
 *      无法证明这次调用由哪条引出，如实拒绝。
 *
 * 返回的 confidence 只有一档：这是用户输入事件，不是密码学证明。Bridge 会把它
 * 如实记进任务记录，事后能分清哪条任务是「用户刚在那儿说过话」派出去的。
 */
export function inferChatFromUserTurns({
  bindings, userTurns, maxAgeMs = 180_000, now = Date.now(),
} = {}) {
  const bound = [];
  const unbound = [];
  for (const entry of Object.values(userTurns || {})) {
    const chatId = entry?.chatgpt_conversation_id;
    if (typeof chatId !== 'string' || !chatId) continue;
    const at = Date.parse(entry.updated_at || '');
    if (!Number.isFinite(at) || now - at > maxAgeMs) continue;
    // 已被上一轮任务消费的窗口不再解释新调用：否则用户在同一对话里只说过
    // 一句话，之后每一条没有身份的任务都会被算到这句话头上。
    if (typeof entry.consumed_by_task_id === 'string' && entry.consumed_by_task_id) continue;
    const binding = bindings?.[chatId];
    if (!binding || binding.status === 'removed') {
      // 未绑定的对话同样要记账。只留已绑定候选的话，用户在一个没绑定的对话里
      // 提问、旁边挂着一条已绑定对话，就会被判成「唯一候选」并静默送进那条绑定。
      // presence 侧已经修过这个形态，用户输入这一层不能重犯。
      unbound.push({ chatgpt_conversation_id: chatId, at: entry.updated_at });
      continue;
    }
    bound.push({ chatgpt_conversation_id: chatId, at: entry.updated_at, reason: entry.reason || null });
  }
  if (bound.length === 0 && unbound.length === 0) return null;
  // 用户刚在没有绑定的对话里发过消息：这次调用很可能来自那里。不派发，也不拿
  // 别的绑定顶替。
  if (bound.length === 0) {
    return {
      unbound_caller: true,
      chatgpt_conversation_id: unbound[unbound.length - 1].chatgpt_conversation_id,
      reason: 'user_turn_in_unbound_conversation',
    };
  }
  if (bound.length > 1) {
    return {
      ambiguous: true,
      reason: 'several_conversations_with_recent_user_turn',
      candidates: bound.map((item) => item.chatgpt_conversation_id),
    };
  }
  if (unbound.length > 0) {
    // 一条已绑定、一条未绑定，两边都在最近被输入过：无法证明这次调用由哪条引出。
    return {
      ambiguous: true,
      reason: 'bound_and_unbound_recent_user_turns',
      candidates: [bound[0].chatgpt_conversation_id, ...unbound.map((item) => item.chatgpt_conversation_id)],
    };
  }
  const [only] = bound;
  return {
    chatgpt_conversation_id: only.chatgpt_conversation_id,
    source: 'user_turn_window',
    confidence: 'user_message_observed',
    seen_at: only.at,
    armed_by: only.reason,
  };
}

/**
 * 按调用方身份解析派发目标。
 *
 * 三种结果：
 *   - `ok: true`：身份已证明，调用方必须使用返回的 agent / conversation / project。
 *   - `ok: false, applicable: true`：存在绑定但无法确认或存在冲突，必须拒绝派发。
 *   - `ok: false, applicable: false`：没有可套用的绑定，调用方需自行给出明确 Agent。
 */
export function resolveRoute({
  bindings,
  sidebarEntries = [],
  // 侧边栏只列「界面里当前可见」的会话：用户把会话归档之后，它就从侧边栏
  // 消失，但会话本身和它的 Agent 身份依然存在（AionUi 会话详情接口照样能读）。
  // 只信侧边栏会把两条真实可验证的绑定误判成「无法确认」，所以详情快照是
  // 第二条实时身份来源。两者都是 AionUi 元数据，谁都没有就拒绝派发。
  detailEntries = [],
  // mika 目标的实时核验。`resolveRoute` 必须是同步的（submit() 是同步 API），
  // 所以这里只读一份预热的快照；真正的 CLI 查询在绑定时与后台刷新里完成。
  // 不传就等于「没有新鲜证据」，按落盘身份走——那正是绑定当时核验过的结论。
  mikaVerifier = null,
  chatgptConversationId = null,
  projectKey = null,
  conversationId = null,
  agent = null,
  // 派发侧（tasks.mjs）用任务记录里的字段名，绑定侧用驼峰。两边都收，
  // 否则这些身份参数会被静默忽略，解析退化成「只有一条绑定就套上」。
  chatgpt_conversation_id: chatgptConversationIdSnake = null,
  project_key: projectKeySnake = null,
  conversation_id: conversationIdSnake = null,
} = {}) {
  const wantedChatId = chatgptConversationId || chatgptConversationIdSnake || null;
  const wantedProjectKey = projectKey || projectKeySnake || null;
  const wantedConversationId = conversationId || conversationIdSnake || null;
  const picked = pickBinding({
    bindings,
    chatgptConversationId: wantedChatId,
    projectKey: wantedProjectKey,
    conversationId: wantedConversationId,
  });
  if (picked.error) return picked.error;
  if (!picked.binding) {
    return { ok: false, status: 'unbound', applicable: false, code: 'no_binding_applies' };
  }
  const binding = picked.binding;
  const isMika = isMikaTarget(binding.identity?.target_type)
    || isMikaTarget(binding.identity?.backend_type);
  // 侧边栏优先：它同时带 workspace/agent_id 且与用户眼前所见一致。
  // 侧边栏没有这条会话时才看详情快照（典型情形：会话已被归档）。
  // mika 目标没有 AionUi 会话，两条 AionUi 快照都不参与——拿 id 去撞别的会话
  // 只会把身份改写成 AionUi 的某个 Agent。
  const entry = isMika ? null : (
    sidebarEntries.find((item) => item.id === binding.aionui_conversation_id)
    || detailEntries.find((item) => item.id === binding.aionui_conversation_id)
    || null);
  const described = describeBinding(binding, entry);
  if (!described) return fail('binding_removed', { binding_id: null });
  if (described.status === 'paused') {
    return fail('binding_paused', { binding_id: described.binding_id, binding_revision: described.binding_revision });
  }
  if (described.identity_drift) {
    return fail('binding_identity_drift', {
      binding_id: described.binding_id,
      binding_revision: described.binding_revision,
      drift: described.identity_drift,
    });
  }
  if (!described.backend_type || !described.target_type) {
    return fail('binding_target_unknown', {
      binding_id: described.binding_id,
      reason: 'agent_identity_unverified',
    });
  }
  if (isMika) {
    // mika 目标的「这条 issue 还在、还是本工作区的、目录没被挪走」由绑定时的
    // CLI 核验证明，落进 identity.multica。缺任何一项都不是可派发的目标：
    // 派出去会在 Multica 侧建出一条谁都不知道属于哪条对话的 run。
    const multica = described.multica || {};
    if (!multica.issue_id || !multica.workspace_id) {
      return fail('binding_target_unknown', {
        binding_id: described.binding_id,
        reason: 'multica_issue_unverified',
      });
    }
    if (!described.workspace) {
      return fail('binding_workspace_unverified', { binding_id: described.binding_id });
    }
    // 预热的实时核验结论。只在明确说「这条 issue 已经不属于本工作区」时拒绝；
    // 读不到（offline）不是拒绝理由——一份读不到的实时快照不能推翻绑定当时
    // 的核验结果，否则 Multica 抖一下就整条链路停摆。
    const verdict = typeof mikaVerifier === 'function' ? mikaVerifier(binding) : null;
    if (verdict && verdict.ok === false && verdict.applicable === true) {
      return fail(verdict.code || 'binding_target_unknown', {
        binding_id: described.binding_id,
        ...(verdict.detail ? { detail: verdict.detail } : {}),
      });
    }
    if (agent && agent !== 'mika') {
      return fail('binding_agent_conflict', {
        binding_id: described.binding_id,
        bound_agent: 'mika',
        requested_agent: agent,
      });
    }
    if (wantedConversationId && wantedConversationId !== described.native_conversation_id) {
      return fail('binding_conversation_conflict', {
        binding_id: described.binding_id,
        bound_conversation_id: described.native_conversation_id,
        requested_conversation_id: wantedConversationId,
      });
    }
    if (wantedProjectKey && wantedProjectKey !== described.project_key) {
      return fail('binding_project_conflict', {
        binding_id: described.binding_id,
        bound_project_key: described.project_key,
        requested_project_key: wantedProjectKey,
      });
    }
    return {
      ok: true,
      status: 'resolved',
      applicable: true,
      binding_id: described.binding_id,
      binding_revision: described.binding_revision,
      chatgpt_conversation_id: described.chatgpt_conversation_id,
      project_key: described.project_key,
      // 复用 aionui_conversation_id 这一格装 issue ID，是为了让绑定结构、扩展、
      // BridgeWatch 的形状保持一致；语义由 target_type 决定。
      conversation_id: described.native_conversation_id,
      issue_id: multica.issue_id,
      multica_workspace_id: multica.workspace_id,
      multica_project_id: multica.project_id || null,
      issue_identifier: multica.issue_identifier || null,
      agent: 'mika',
      agent_id: described.agent_id,
      target_type: 'mika',
      backend_type: 'mika',
      workspace: described.workspace,
      identity_source: described.identity_source,
    };
  }
  // 绑定里记的 Agent 与请求的不一致：不派出，也不「取其一」。
  if (agent && agent !== described.backend_type) {
    return fail('binding_agent_conflict', {
      binding_id: described.binding_id,
      bound_agent: described.backend_type,
      requested_agent: agent,
    });
  }
  // 调用方给了具体会话，但和绑定不一致：说明它在向别的会话派发。
  if (wantedConversationId && wantedConversationId !== described.native_conversation_id) {
    return fail('binding_conversation_conflict', {
      binding_id: described.binding_id,
      bound_conversation_id: described.native_conversation_id,
      requested_conversation_id: wantedConversationId,
    });
  }
  // 项目不一致时不能静默改用绑定的项目：那等于把任务塞进用户没指定的项目。
  // 绑定本身就是「这条对话只跑这个项目」的声明，所以如实拒绝。
  if (wantedProjectKey && wantedProjectKey !== described.project_key) {
    return fail('binding_project_conflict', {
      binding_id: described.binding_id,
      bound_project_key: described.project_key,
      requested_project_key: wantedProjectKey,
    });
  }
  if (!described.workspace) {
    return fail('binding_workspace_unverified', { binding_id: described.binding_id });
  }
  return {
    ok: true,
    status: 'resolved',
    applicable: true,
    binding_id: described.binding_id,
    binding_revision: described.binding_revision,
    chatgpt_conversation_id: described.chatgpt_conversation_id,
    project_key: described.project_key,
    conversation_id: described.native_conversation_id,
    agent: described.backend_type,
    agent_id: described.agent_id,
    target_type: described.target_type,
    backend_type: described.backend_type,
    workspace: described.workspace,
    identity_source: described.identity_source,
  };
}
