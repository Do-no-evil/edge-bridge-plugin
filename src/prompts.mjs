const PROTOCOL = `执行约束（由中转工具注入）：
1. 只在工作目录内创建或修改文件，不要访问工作目录之外的路径。
2. 不要向用户提问后等待；本进程是非交互的。遇到必须由人决定/补充的信息时，按第 3 条暂停。
3. 如果你缺少关键信息、需要人工批准、或必须在多个方案之间做选择：不要猜测。请把问题写进
   工作目录下的 .bridge/NEEDS_INPUT.md（每行一条，以 "1. " 编号），然后立即结束本轮，不要继续执行。
4. 完成本轮任务后，在你的最后一条消息里写一段简洁的中文执行摘要，包含：做了什么、产出文件（相对路径）、
   关键发现、风险或未决事项。这段摘要会原样返回给上游规划方。
5. 如果需要声明产出文件，可写 .bridge/ARTIFACTS.json，内容为相对路径的 JSON 数组；不写也可以，工具会自动收集。
6. 只有当用户任务授权且本轮确实成功交付了飞书文档时，才在最后摘要单独写一行
   DELIVERABLE_JSON: {"title":"真实文档标题","title_verified":true,"status":"completed","feishu_url":"完整真实 URL"}。
   不要把研究引用或搜索结果登记；没有真实 URL 时不要输出此行，标题未核实则设 title_verified=false。`;

export function buildNewTaskPrompt({ task, prompt, round, workspace }) {
  return `[BRIDGE TASK ${task.id} | ROUND ${round}]
你是执行 Agent，负责完成上游规划方（ChatGPT）下发的研究/分析/写作任务。
工作目录：${workspace}

${PROTOCOL}

任务内容：
${prompt}
`;
}

export function buildResumeTaskPrompt({ task, prompt, round, workspace, previousSummary }) {
  const prev = previousSummary
    ? `\n上一轮的执行摘要（供参考，完整上下文在同一会话线程中）：\n${previousSummary}\n`
    : '';
  return `[BRIDGE TASK ${task.id} | ROUND ${round} | CONTINUE THREAD]
你正在继续同一工作目录中的研究线程。工作目录：${workspace}
${prev}
${PROTOCOL}

本轮任务：
${prompt}
`;
}

export function buildAnswerPrompt({ task, answer, workspace }) {
  return `[BRIDGE TASK ${task.id} | HUMAN INPUT RECEIVED]
人工已经补充了此前暂停时请求的信息：

---
${answer}
---

工作目录：${workspace}
请基于以上信息继续完成原任务。不要再次就同一问题请求人工输入（除非出现新的、不同的问题）。
完成后按惯例给出中文执行摘要；如仍有新的阻塞点，写入 .bridge/NEEDS_INPUT.md 后结束。
只有当用户任务授权且本轮确实成功交付了飞书文档时，才额外输出 DELIVERABLE_JSON 行；不要登记研究引用，也不要猜测 URL。
`;
}

/**
 * mika 目标的派发正文。
 *
 * 和 AionUi 那一版的关键差别不在措辞，而在**这一轮没有会话**：任务交给一条
 * Multica issue，agent 在 issue 上执行、把结果写成评论，Bridge 再读回评论。
 * 所以正文必须自带两样东西：
 *
 *   1. **任务 ID**。Bridge 要在 issue 的评论流里认出「哪一条是这一轮的产出」。
 *      一条 issue 上可能同时有别的来源（用户在页面上直接评论、其他 agent 的
 *      交接），正文首行的 `[BRIDGE TASK <id> | ROUND <n>]` 是确定性锚点。
 *   2. **收尾要求**。Bridge 把结果正文原样当作回传给 ChatGPT 的摘要，所以
 *      要求一段完整的中文执行摘要，而不是「已收到」。
 *
 * 执行约束与 AionUi 版同源：没人盯着、不能反问、越界写文件无法解释。唯一
 * 差别是不写 `.bridge/NEEDS_INPUT.md`——那是 AionUi 侧的落盘约定，Multica 里
 * 没有这个约定，缺信息直接写进结果正文，由 Bridge 识别成 needs_input。
 */
// RUIJIE-170（2026-12-03，用户反馈「传输内容有冗余」）：原先 7 条约束、约 900 字
// 每轮原样重复。Multica agent 本来就是非交互执行，「只改工作目录」对不在 Bridge
// 机器上的 agent 也没有意义。只留 Bridge 解析得到、agent 必须照做的 4 条约定：
// 回复位置/摘要、NEEDS_INPUT、DELIVERABLE_JSON、附件与 [→ChatGPT]。
// 2026-12-08（RUIJIE-170）：飞书写入由 Mika 用自己的 lark-cli 直接完成。之前
// Mika 被要求遵循 Bridge 委托写入规范，而委托写入要经过 AionUi 原生会话；
// Mika 在 Multica 里没有这条通道，结果第三轮起飞书一直写不进去。
const MIKA_PROTOCOL = `回复约定：
- 结果作为本条评论的回复；正文原样回传 ChatGPT，写清做了什么、产出、风险或未决事项。
- 缺关键信息或需要人决定：正文首行单独写 NEEDS_INPUT，逐条列问题后结束。
- 确实交付了飞书文档时，末行写 DELIVERABLE_JSON: {"title":"…","title_verified":true,"status":"completed","feishu_url":"真实 URL"}；没有真实 URL 不写。
- 文件用评论附件交换；要主动找 ChatGPT，发一条以 [→ChatGPT] 开头的评论。
- 飞书文档：任务要求写飞书时，直接用你本机已登录的 lark-cli / 飞书 skill 完成（只动任务点名的文档或任务要求新建的文档），写后回读核对；不要改走 Bridge 的委托写入接口（那条路依赖 AionUi 会话）。本机没有可用的 lark-cli 身份时，把内容作为附件交回并说明。
- 时限：按本轮写明的时限交付；没写就是 25 分钟（Bridge 默认等 30 分钟）。到点交已完成部分，并列出没做完的项，不要自行延长。
- 不打转：某张图或某个网页取不到（cookie 弹窗、403、渲染卡住），试一次就放弃，把网址列进未完成项；方案定一次就执行，不反复重新规划；排版不追求完美，没写的要求不做。`;

export function buildMikaTaskPrompt({
  task, prompt, round, workspace, previousSummary = null, resume = false, answer = null,
}) {
  const header = [
    `[BRIDGE TASK ${task.id} | ROUND ${round}${resume ? ' | CONTINUE' : ''}]`,
    `工作目录：${workspace}（Bridge 所在机器）`,
    '',
  ].join('\n');
  const prev = previousSummary
    ? `\n上一轮的执行摘要（供参考）：\n${previousSummary}\n`
    : '';
  const human = answer
    ? `人工已经补充了此前暂停时请求的信息：\n\n---\n${answer}\n---\n\n`
      + '请基于以上信息继续完成原任务。不要再次就同一问题请求人工输入（除非出现新的、不同的问题）。\n\n'
    : '';
  return `${header}${MIKA_PROTOCOL}\n\n${prev}${human}本轮任务：\n${prompt}\n`;
}
