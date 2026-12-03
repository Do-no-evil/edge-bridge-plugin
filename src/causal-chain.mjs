/**
 * 自主协作的因果链，逐层区分「到哪一步了」。
 *
 * 存在的理由：过去只有一个 `completed`。它同时被用来表示「Agent 的回合结束」
 * 「工具调用成功」「业务目标达成」和「回传已经送到 ChatGPT」。这四件事经常
 * 不同时成立——写入被拒时回合照样结束，回传事件生成时消息还没发出去，消息
 * 发出去了 ChatGPT 也未必回复。把一层的结论当成另一层，就会误报完成。
 *
 * 这里把链拆成六层，每层各自有独立证据，只回答一件事：
 *
 *   1. agent_turn       Agent 的回合结束了没有（原生会话自己报告的状态）
 *   2. tool_success     这一回合里的工具调用有没有失败（原生摘要/状态里的证据）
 *   3. business_goal    业务目标有没有达成（Bridge 独立核验的结论）
 *   4. return_sent      回传消息有没有真的进入 ChatGPT 对话（事件台账的状态）
 *   5. chatgpt_replied  ChatGPT 有没有就这条回传送回一条回复（回复观察器）
 *   6. next_dispatched  下一轮任务有没有真的被派发（新任务的 parent_task_id）
 *
 * 硬规则：某一层没有证据就是 `unknown`，绝不能从上层「顺推」出来。没有观察
 * 到 ChatGPT 回复时不能说「它没回」，只能说不确定——Bridge 看不到浏览器里
 * 用户自己打的字。
 */

export const CHAIN_LEVELS = Object.freeze([
  'agent_turn', 'tool_success', 'business_goal', 'return_sent', 'chatgpt_replied', 'next_dispatched',
]);

const KNOWN = new Set(['done', 'partial', 'failed', 'unknown']);

function level(state, evidence = null) {
  if (!KNOWN.has(state)) throw new TypeError(`unknown chain state: ${state}`);
  return evidence ? { state, evidence } : { state };
}

/** 1. Agent 回合：只有原生会话明确报告回合结束才算结束。 */
function agentTurnLevel(task) {
  if (!task) return level('unknown', 'task_missing');
  if (task.status === 'running' || task.status === 'queued') {
    // 业务超时已经软化了：任务还在跑，但已经不按原超时收口。证据层仍是进行中。
    return level('failed', 'still_running');
  }
  if (task.status === 'timeout') {
    // 已核实的迟到完成：锚点证明这一回合确实结束了。只用于回合层——回传是否
    // 送达、ChatGPT 是否回复仍由各自层级单独判断，不能顺推。
    const late = task.aionui_status?.late_completion;
    if (late && ['ready', 'none', 'scan_incomplete', 'attribution_refused'].includes(late.status)) {
      return level('done', 'late_completion');
    }
    if (task.aionui_status?.reconciliation?.status === 'late_completed') {
      return level('done', 'late_completed');
    }
    return level('unknown', 'wrapper_timeout');
  }
  if (task.status === 'completed') return level('done', 'native_turn_finished');
  if (task.status === 'interrupted' || task.status === 'cancelled') return level('failed', task.status);
  if (task.status === 'needs_input') return level('partial', 'waiting_for_input');
  if (task.status === 'failed') return level('failed', 'task_failed');
  return level('unknown', `unhandled_status:${task.status}`);
}

/**
 * 2. 工具操作：回合成功不等于工具都成功。原生摘要里明确报告写入被拒/工具错误
 * 时降级为 partial，而不是跟着回合一起算成功。
 */
function toolSuccessLevel(task, business) {
  if (!task) return level('unknown', 'task_missing');
  if (task.status !== 'completed') {
    // 迟到完成证明回合结束了，但没有按完成流程做业务判定；工具痕迹是真实的，
    // 这里仍只能说没有逐项结论，证据措辞要与「回合没结束」区分开。
    const late = task.aionui_status?.late_completion;
    if (task.status === 'timeout' && late && Array.isArray(late.turn_tools)) {
      return level('unknown', late.turn_tools.length > 0
        ? 'late_completion_tools_without_business_assessment'
        : 'late_completion_without_tool_evidence');
    }
    return level('unknown', 'turn_not_finished');
  }
  if (business?.status === 'attention_required') {
    return level('partial', business.code || 'tool_operation_rejected');
  }
  // 回合结束了、也没有业务层告警：只能说「没观察到工具失败」，不等于逐条核实过。
  return level('unknown', 'no_per_tool_evidence');
}

/** 3. 业务目标：只认 Bridge 自己的核验结论。 */
function businessGoalLevel(business) {
  if (!business || typeof business !== 'object') return level('unknown', 'not_assessed');
  if (business.status === 'completed') return level('done', business.code || 'verified');
  if (business.status === 'attention_required') return level('failed', business.code || 'attention_required');
  if (business.status === 'partial') return level('partial', business.code || 'partial');
  return level('unknown', business.status || 'unrecognised');
}

/** 4. 回传：事件台账是唯一权威。 */
function returnSentLevel(events, task) {
  const list = Array.isArray(events) ? events : [];
  // 没有任务就没有「该不该有回传」这回事：那是未知，不是失败。
  if (list.length === 0) return task ? level('failed', 'no_return_event') : level('unknown', 'no_task');
  const statuses = list.map((event) => event.status);
  if (statuses.includes('sent')) return level('done', 'delivery_confirmed');
  if (statuses.includes('uncertain')) return level('unknown', 'delivery_uncertain');
  if (statuses.includes('prepared')) return level('partial', 'draft_filled_not_sent');
  if (statuses.includes('queued')) return level('partial', 'queued');
  if (statuses.every((status) => status === 'skipped')) {
    return level('failed', list[0]?.reason || 'skipped');
  }
  return level('unknown', statuses.join(','));
}

/**
 * 5. ChatGPT 回复：只有回复观察器真的看到一篇回复才成立。
 *
 * 没看到就是 unknown，不是 failed。用户可能正在输入，也可能在别的窗口里操作；
 * Bridge 没有权限读 ChatGPT 的完整消息流，不能把「我没看到」说成「没有」。
 */
function chatgptRepliedLevel(reply) {
  if (!reply || typeof reply !== 'object') return level('unknown', 'reply_not_observed');
  // 看到了回复正文不等于这篇回复写完了。扩展自己报 reply_complete=false 时，
  // ChatGPT 还在生成：把它算成「已回复」会让「回复后没有续派」提前成立。
  if (reply.observed === true && reply.complete === false) return level('partial', 'still_streaming');
  if (reply.observed === true) {
    return {
      ...level('done', reply.message_id ? `observed:${reply.message_id}` : 'observed'),
      // 老观察没有 reply_complete 字段：看到回复是真的，但「是否已经写完」
      // 无法区分。单独标出来，让调用方按不确定处理，而不是猜成已完成。
      completion: reply.complete === true ? 'complete' : 'unknown',
    };
  }
  if (reply.status === 'observing') return level('partial', 'still_observing');
  return level('unknown', 'reply_not_observed');
}

/** 6. 续派：下一轮任务必须自己声明 parent_task_id 才算证据。 */
function nextDispatchedLevel(continuations, { observing = false } = {}) {
  const ids = Array.isArray(continuations) ? continuations.filter((id) => typeof id === 'string' && id) : [];
  if (ids.length > 0) return level('done', ids[ids.length - 1]);
  if (observing) return level('partial', 'waiting_for_next_round');
  return level('unknown', 'no_continuation_observed');
}

/**
 * 由现有台账算出六层状态。
 *
 * 输入全部是已经存在的事实，不新增任何对 ChatGPT 的读取：`task`（任务记录）、
 * `events`（这条任务的回传事件）、`reply`（回复观察器的结果，可缺省）、
 * `continuations`（已登记的续派任务 ID）、`timeline`（各阶段成立时刻，可缺省）。
 */
export function describeCausalChain({
  task = null,
  events = [],
  reply = null,
  continuations = [],
  timeline = null,
} = {}) {
  const business = task ? (task.business_result || task.aionui_business_result || null) : null;
  const eventList = Array.isArray(events) ? events : [];
  const chain = {
    agent_turn: agentTurnLevel(task),
    tool_success: toolSuccessLevel(task, business),
    business_goal: businessGoalLevel(business),
    return_sent: returnSentLevel(eventList, task),
    chatgpt_replied: chatgptRepliedLevel(reply),
    next_dispatched: nextDispatchedLevel(continuations, {
      // 回传还没送到，就不该在等下一轮——那会让「没续派」看起来像「还在等」。
      observing: eventList.some((event) => event.status === 'sent'),
    }),
  };
  const summary = summarise(chain);
  return {
    levels: CHAIN_LEVELS.map((name) => ({ level: name, ...chain[name] })),
    // 一句话结论：能对外宣称「完成」的层级，永远低于等于真正有证据的那一层。
    summary,
    // 当前阶段从哪一刻开始。宽限按它算，而不是按任务创建时间——跑了两小时
    // 的任务刚结束，不该立刻被当成停摆。取不到就 null，由调用方按自己登记的
    // 时刻算，不编一个时间。
    stage_since: stageSince(summary, timeline, task),
  };
}

/**
 * 阶段起点。只在该阶段真的有证据时返回时间：
 *   - Agent 还没结束：任务开始时间（这一阶段从任务开始就在进行）。
 *   - Agent 结束、回传没送达：任务结束时间。
 *   - 回传送达、还没回复：回传送达时间。
 *   - 已回复/回复生成中：回复被观察到的时刻。
 *   - 已续派：不需要起点（这条链已经走完）。
 */
function stageSince(summary, timeline, task) {
  const iso = (value) => (typeof value === 'string' && value ? value : null);
  const finishedAt = iso(timeline?.agent_finished_at) || iso(task?.finished_at);
  const deliveredAt = iso(timeline?.return_delivered_at);
  const repliedAt = iso(timeline?.reply_observed_at);
  switch (summary) {
    case 'in_progress':
      return iso(task?.started_at) || iso(task?.created_at);
    case 'turn_failed':
      return finishedAt;
    case 'return_not_delivered':
    case 'return_pending':
      return finishedAt;
    case 'delivery_uncertain':
      return deliveredAt || finishedAt;
    case 'delivered':
    case 'delivered_awaiting_reply':
      return deliveredAt || finishedAt;
    case 'reply_streaming':
    case 'reply_received':
      return repliedAt || deliveredAt || finishedAt;
    default:
      return null;
  }
}

function summarise(chain) {
  // 回复正在生成：既不是「还没回」，也不是「已经回完了」。单独说，
  // 否则会落进 delivered_awaiting_reply，把「正在写的回复」说成没有回复。
  if (chain.return_sent.state === 'done'
    && chain.chatgpt_replied.state === 'partial'
    && chain.chatgpt_replied.evidence === 'still_streaming') {
    return 'reply_streaming';
  }
  if (chain.business_goal.state === 'done' && chain.return_sent.state === 'done') {
    return chain.chatgpt_replied.state === 'done'
      ? (chain.next_dispatched.state === 'done' ? 'collaboration_round_tripped' : 'reply_received')
      : 'delivered_awaiting_reply';
  }
  if (chain.return_sent.state === 'done') return 'delivered';
  // 结果不明要单独说：它既不是「已送达」也不是「没送到」，重新排队前
  // 必须由人核对对话。
  if (chain.return_sent.evidence === 'delivery_uncertain') return 'delivery_uncertain';
  if (chain.return_sent.state === 'partial') return 'return_pending';
  if (chain.return_sent.state === 'failed') return 'return_not_delivered';
  if (chain.agent_turn.state === 'failed') return 'turn_failed';
  return 'in_progress';
}
