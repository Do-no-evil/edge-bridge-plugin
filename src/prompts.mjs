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
   不要把研究引用或搜索结果登记；没有真实 URL 时不要输出此行，标题未核实则设 title_verified=false。
6. 你可能不在 Bridge 所在的机器上。需要交付文件时，把文件作为附件挂在本轮结果评论上（回复在本条派发评论下面）；
   Bridge 会把附件下载到工作目录的 mika-results/<任务ID>/ 下，并作为本轮产物回传给上游。
7. 之后如果你需要主动找上游（ChatGPT）——提问、派任务、交文件——在这条 issue 上发一条以 [→ChatGPT] 开头的评论，
   文件作为附件挂在同一条评论上。Bridge 会把它投递进绑定的 ChatGPT 对话，对方会用新一轮任务回复你。`;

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
const MIKA_PROTOCOL = `执行约束（由中转工具注入）：
1. 只在上面给出的工作目录内创建或修改文件，不要访问工作目录之外的路径。
2. 不要向用户提问后等待；本次执行是非交互的。遇到必须由人决定或补充的信息时，按第 3 条处理。
3. 如果你缺少关键信息、需要人工批准、或必须在多个方案之间做选择：不要猜测。把问题逐条写进本轮结果，
   并在正文最前面单独一行写 NEEDS_INPUT，然后立即结束本轮，不要继续执行。
4. 完成本轮任务后，在结果里写一段简洁的中文执行摘要，包含：做了什么、产出文件（相对路径）、
   关键发现、风险或未决事项。这段摘要会原样返回给上游规划方。
5. 只有当用户任务授权且本轮确实成功交付了飞书文档时，才在摘要末尾单独写一行
   DELIVERABLE_JSON: {"title":"真实文档标题","title_verified":true,"status":"completed","feishu_url":"完整真实 URL"}。
   不要把研究引用或搜索结果登记；没有真实 URL 时不要输出此行，标题未核实则设 title_verified=false。
6. 你可能不在 Bridge 所在的机器上。需要交付文件时，把文件作为附件挂在本轮结果评论上（回复在本条派发评论下面）；
   Bridge 会把附件下载到工作目录的 mika-results/<任务ID>/ 下，并作为本轮产物回传给上游。
7. 之后如果你需要主动找上游（ChatGPT）——提问、派任务、交文件——在这条 issue 上发一条以 [→ChatGPT] 开头的评论，
   文件作为附件挂在同一条评论上。Bridge 会把它投递进绑定的 ChatGPT 对话，对方会用新一轮任务回复你。`;

export function buildMikaTaskPrompt({
  task, prompt, round, workspace, previousSummary = null, resume = false, answer = null,
}) {
  const header = [
    `[BRIDGE TASK ${task.id} | ROUND ${round}${resume ? ' | CONTINUE' : ''}]`,
    '你由本机 Bridge 派发，负责完成上游规划方（ChatGPT）下发的研究/分析/写作任务。',
    `工作目录：${workspace}`,
    '',
    '这一轮的结果会作为 issue 评论发回 Bridge；Bridge 取本轮结果正文作为回传给上游的执行摘要。',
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
