const WRITE_DENIAL_PATTERNS = [
  /(?:写入|写文件|创建文件|修改文件|保存文件).{0,24}(?:被拒绝|遭拒绝|未获批准)/iu,
  /(?:被拒绝|遭拒绝|未获批准).{0,24}(?:写入|写文件|创建文件|修改文件|保存文件)/iu,
  /\b(?:write|file write|file creation|file modification)\b.{0,48}\b(?:denied|rejected|not permitted)\b/iu,
  /\b(?:denied|rejected|not permitted)\b.{0,48}\b(?:write|file creation|file modification)\b/iu,
];

const FAILED_TOOL_STATES = new Set(['error', 'failed', 'failure', 'denied', 'rejected', 'cancelled', 'interrupted']);

/**
 * 本轮工具调用的结构摘要：只留数量与失败项的名字/状态。
 *
 * 这不参与「允许不允许继续执行」的判断，只作为评估业务结果的结构化旁证——
 * 原生回合结束只能说明 Agent 停了，说明不了它写没写成功。
 */
function summarizeTurnTools(raw) {
  if (!Array.isArray(raw)) return null;
  const failed = [];
  for (const call of raw.slice(0, 200)) {
    const status = typeof call?.status === 'string' ? call.status.toLowerCase() : '';
    if (!FAILED_TOOL_STATES.has(status)) continue;
    failed.push({
      name: typeof call?.name === 'string' ? call.name.slice(0, 120) : null,
      status: status.slice(0, 32),
    });
    if (failed.length >= 5) break;
  }
  return { observed: true, total: raw.length, failed };
}

/**
 * 完工回合的业务结果判定。
 *
 * 存在的理由：`status=completed` 只说明 AionUi 原生回合结束了，说明不了业务
 * 目标达成了——写入被拒时回合照样结束。过去这里只有一条线索：在摘要里按关键字
 * 找「写入被拒绝」。这条线索有两个方向的错：
 *
 *   - 漏报/误报都来自「一句话就是全部证据」：开发任务里 agent 完全可能**在描述**
 *     这个缺陷（「确实会把『写入被拒绝但回合结束』排进普通完成回传」），摘要命中
 *     关键字，于是把一次成功的开发任务判成失败；
 *   - 真正被拒绝的那一轮，如果摘要换了说法，就一条都抓不到。
 *
 * 现在优先看结构化证据：本轮新增/修改的交付物（`artifact_collection_status` +
 * `artifacts`）说明文件确实被写过；回合里的工具调用记录（`aionui_turn_tools`）
 * 说明有没有调用以错误/拒绝结束。摘要关键字只在没有被结构化证据否证时才算数。
 *
 * 依然不宣称「业务目标达成」：Bridge 没有独立核实目标是否达成的证据，所以非告警
 * 分支一律是 `execution_completed_unverified`，这是事实，不是保守措辞。
 */
export function assessTaskResult(task) {
  if (task?.backend !== 'aionui' || task.status !== 'completed') return null;
  const summary = typeof task.summary === 'string' ? task.summary.slice(0, 4000) : '';
  const mentionedDenial = WRITE_DENIAL_PATTERNS.some((pattern) => pattern.test(summary));

  const tools = summarizeTurnTools(task.aionui_turn_tools);
  const failedTools = tools?.failed || [];
  // 「这一轮写过文件」是结构化事实：artifact 收集只统计任务开始后被新建或修改、
  // 且能通过工作区边界校验的文件。收集状态为 ready 且有内容，才把它当证据。
  const wroteFiles = task.artifact_collection_status === 'ready'
    && Array.isArray(task.artifacts) && task.artifacts.length > 0;

  if (mentionedDenial) {
    // 有关键字、也有结构旁证（工具调用明确以错误/拒绝结束，或本轮根本没写出文件）
    // 时，才提升为需要人工确认。
    if (failedTools.length > 0) {
      return {
        status: 'attention_required',
        code: 'native_write_rejected',
        evidence: 'turn_tool_calls+agent_summary',
        failed_tools: failedTools,
      };
    }
    if (!wroteFiles) {
      return {
        status: 'attention_required',
        code: 'native_write_rejected',
        evidence: 'agent_summary',
      };
    }
    // 摘要提到了写入被拒绝，但本轮确实有新增/修改文件、工具调用也没有失败项。
    // 这更像「在描述这个场景」而不是「当前任务是失败的」，不能据此报失败；
    // 同样也不能报成功——目标是否达成 Bridge 没核实。把两条证据都摆出来。
    return {
      status: 'execution_completed_unverified',
      code: 'denial_mentioned_but_writes_recorded',
      evidence: 'artifact_collection',
      note: `摘要提到写入被拒绝，但本轮记录了 ${task.artifacts.length} 个新增/修改文件且没有失败的工具调用；需读取 summary 判断那是任务结果还是在描述别的场景。`,
    };
  }

  return {
    status: 'execution_completed_unverified',
    code: 'business_result_unverified',
    evidence: failedTools.length > 0 ? 'native_turn+turn_tool_calls' : 'native_turn',
    ...(failedTools.length > 0 ? { failed_tools: failedTools } : {}),
  };
}
