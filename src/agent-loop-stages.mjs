/**
 * Agent Loop 的状态机：只从「已经落盘的事实」推导当前处在哪一步。
 *
 * 存在的理由：过去一轮循环只有一个 `record.status`，而它被四种不同的东西
 * 同时使用——任务自己的状态、审查的结论、续派的进展、人工干预的结果。于是
 * 「Agent 回合结束」会被读成「任务达标」，「审查被打断」和「审查决定停止」
 * 也会显示成同一个值。重启之后从哪种状态接着跑，就没有可靠依据。
 *
 * 这里不新增一套可写状态位，而是把状态变成**推导结果**：同一份持久化记录，
 * 无论进程是否重启、重放多少次，都算出同一个阶段。写入侧只写事实（任务状态、
 * 事件、决定、派发结果），阶段永远由这些事实推出来，因此不会出现「状态说
 * 已完成，事实说还没审」的漂移。
 *
 *   CREATED          任务已提交，尚未进入执行
 *   DISPATCHED       已派给原生会话
 *   AGENT_RUNNING    Agent 正在跑这一回合
 *   AGENT_TURN_COMPLETED  回合结束（不等于业务达标）
 *   RESULT_COLLECTED 结果与证据通过校验（摘要、锚点、交付物哈希）
 *   REVIEW_PENDING   等待审查（模型审查或 ChatGPT 审查）
 *   REVIEW_COMPLETED 审查出了结论，尚未决定是否续派
 *   NEXT_DISPATCHED  已派发下一轮
 *   ACCEPTED / DONE  审查通过，循环终止
 *   WAITING_USER     需要人工决策（审批、补充信息、策略拒绝、预算耗尽）
 *   RECOVERY_REQUIRED 续派/审查失败或结果不明，必须人工判断能否重试
 *   STOPPED          人工停止，或任务以失败/超时/取消结束
 */

export const LOOP_STAGES = Object.freeze([
  'CREATED', 'DISPATCHED', 'AGENT_RUNNING', 'AGENT_TURN_COMPLETED', 'RESULT_COLLECTED',
  'REVIEW_PENDING', 'REVIEW_COMPLETED', 'NEXT_DISPATCHED', 'ACCEPTED', 'DONE',
  'WAITING_USER', 'RECOVERY_REQUIRED', 'STOPPED',
]);

/** 终止阶段：进入之后循环不再自行推进，只有人工动作能改变。 */
export const TERMINAL_STAGES = Object.freeze(['DONE', 'WAITING_USER', 'RECOVERY_REQUIRED', 'STOPPED']);

const TASK_STAGE = {
  queued: 'CREATED',
  running: 'DISPATCHED',
  needs_input: 'WAITING_USER',
  failed: 'STOPPED',
  cancelled: 'STOPPED',
  timeout: 'RECOVERY_REQUIRED',
  interrupted: 'RECOVERY_REQUIRED',
};

function decisionStage(record) {
  const decision = record?.decision?.decision;
  if (!decision) return null;
  if (decision === 'approve') return 'DONE';
  if (decision === 'blocked') return 'WAITING_USER';
  if (decision === 'stop') {
    // 轮数用尽、任务失败、人工停止：都不该被读成「审查拒绝」。
    return /^max_rounds_reached/u.test(String(record.decision.reason || '')) ? 'WAITING_USER' : 'STOPPED';
  }
  if (decision === 'revise') {
    if (record.dispatch_status === 'submitted') return 'NEXT_DISPATCHED';
    if (record.dispatch_status === 'failed') return 'RECOVERY_REQUIRED';
    if (record.dispatch_status === 'stopped') return 'STOPPED';
    // pending 与 dry_run 都还没真正派出下一轮，停在「审查已完成」。
    return 'REVIEW_COMPLETED';
  }
  return null;
}

/**
 * 推导单条循环记录所处阶段。
 *
 * 优先级：人工停止 > 已有审查结论 > 审查进行中 > 事件已落盘 > 任务自身状态。
 * 这条顺序保证「审查结论一旦落盘，任务后续的状态变化不会把它覆盖掉」。
 */
export function deriveStage({ record = null, task = null, registration = null } = {}) {
  if (registration?.state === 'stopped') return 'STOPPED';
  if (record) {
    const fromDecision = decisionStage(record);
    if (fromDecision) return fromDecision;
    if (record.review_status === 'reviewing') return 'REVIEW_PENDING';
    if (record.review_status === 'pending_chatgpt') return 'REVIEW_PENDING';
    if (record.review_status === 'pending' && record.event) {
      return record.event.evidence?.source_verified === true ? 'RESULT_COLLECTED' : 'AGENT_TURN_COMPLETED';
    }
  }
  if (!task) return 'CREATED';
  if (task.status === 'completed') return 'AGENT_TURN_COMPLETED';
  return TASK_STAGE[task.status] || 'DISPATCHED';
}

/**
 * 一个循环链（root 任务 + 所有续派任务）的整体阶段。
 *
 * 判定顺序：
 *   1. 链上任何一轮拿到终止结论（接受、需要用户、失败、停止）——整条链就停在
 *      那一轮。后续轮次本身就是它派出去的，不存在「它终止了但后面还在跑」。
 *   2. 没有终止结论时，看最新一轮：链的实际进度由最后一轮决定。
 *
 * 上游轮次的 NEXT_DISPATCHED 是一段历史，不是当前状态。把「最早未完成」当成
 * 链状态会让整条链永远显示 NEXT_DISPATCHED——父任务派发完就不会再被改写，
 * 而真正在等审查的是子任务。
 */
export function deriveChainStage(records = [], { task = null, registration = null } = {}) {
  if (registration?.state === 'stopped') return 'STOPPED';
  if (records.length === 0) return deriveStage({ record: null, task, registration });
  const ordered = [...records].sort((a, b) => String(a?.event?.timestamp || '').localeCompare(String(b?.event?.timestamp || '')));
  const stages = ordered.map((record) => deriveStage({ record, task: null, registration }));
  const terminal = stages.find((stage) => TERMINAL_STAGES.includes(stage));
  return terminal || stages[stages.length - 1];
}
