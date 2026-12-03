/**
 * 回传正文的唯一渲染与校验处。
 *
 * 这个文件同时被两处加载：
 *   - 本机 Bridge（src/browser-return.mjs）用它生成事件正文；
 *   - 扩展（protocol.mjs / content-script.js）用它校验「这确实是一条回传」。
 *
 * 为什么合并成一份：过去 Bridge 和扩展各存一份逐字相同的模板，任何一边改一个
 * 字，扩展就会把每一条回传判成 identity mismatch；更糟的是「写入被拒绝」那条
 * 模板要靠一个额外参数才选得出来，扩展侧少传一次，最该送到对话里的那条就永远
 * 送不到。现在只有这里能生成正文，扩展只做结构校验，不再重算一份。
 *
 * 正文按需求给满八项：任务与目标、执行者与原生会话、结果、交付物、失败信息、
 * 未完成项、与上一轮的关系、下一轮核查所需信息。只放结构事实，不粘贴 summary
 * 或日志——ChatGPT 用 get_task 自己读，对话里保持简短。
 */

const PROJECT_RE = /^[A-Za-z0-9._-]{1,80}$/u;
const TASK_RE = /^[A-Za-z0-9_-]{6,120}$/u;

export const RETURN_HEADER_NORMAL = '【Bridge 自动回传】';
export const RETURN_HEADER_ATTENTION = '【Bridge 执行提醒】';
/** 审查模式下的回传表头。带 `review` 标记的那条正文里包含必须回填的裁决工件。 */
export const RETURN_HEADER_REVIEW = '【Bridge 待审查回传】';

// 结构校验用的固定片段。改正文措辞要同时改这里，测试会盯住两边一致。
const LINE_PREFIXES = [
  '1 目标：',
  '2 执行者：',
  '3 结果：',
  '4 交付物：',
  '5 失败信息：',
  '6 未完成项：',
  '7 上一轮：',
  '8 下一步：',
];
export const RETURN_FINAL_LINE = '8 下一步：调用 get_task 读取 summary 与 artifacts 后再向用户报告；基于本轮续派时，将本任务 ID 作为 parent_task_id。';

/** 审查模式末行：要求 ChatGPT 读完结果后回填固定格式的裁决，Bridge 据此续派。 */
// 示例里的 reason / next_task 写成 `__REASON__` / `__NEXT_TASK__` 这种占位记号，
// 而不是「一句话结论」这类看起来就是真实答案的中文句子。原因是照抄：模型把示例
// 原样抄下来时，中文占位加上一个句号、改一个字、或加个前缀，就和真实结论分不开；
// 双下划线记号无论怎么加标点都还是记号，判定侧只要认这个形状就能拒。
export const RETURN_REVIEW_FINAL_LINE = '8 下一步：请先调用 get_task 读取 summary 与 artifacts，再在回复末尾输出唯一的 fenced code block（语言标记 bridge-review），内容必须恰好是 {"decision":"ACCEPT|REVISE|BLOCKED","reason":"__REASON__","next_task":"__NEXT_TASK__"}；把两个 __ 记号替换成真实内容，ACCEPT / BLOCKED 时 next_task 留空。';

/**
 * 审查模式的完整契约只有一处：上面那行 RETURN_REVIEW_FINAL_LINE。
 *
 * 正文固定九行，`isReturnMessage` 逐行校验，所以格式说明不能再另起一段塞进
 * 正文；再存一份「完整契约」常量，只会让它和实际的末行、以及解析器
 * `agent-loop-review-decider.mjs` 三边各说各话。要改格式，改末行和解析器，
 * 测试会同时盯住两边。
 */

export function isAttentionResult(businessResult) {
  return businessResult?.status === 'attention_required';
}

function oneLine(value, max) {
  // 换行会把一行拆成两行，结构校验就废了；控制字符也一并压掉。
  const text = typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim()
    : '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function renderReturnMessage(projectKey, taskId, businessResult = null, facts = null) {
  if (!PROJECT_RE.test(projectKey || '') || !TASK_RE.test(taskId || '')) {
    throw new TypeError('invalid_return_identity');
  }
  const review = facts?.review === true;
  const attention = isAttentionResult(businessResult);
  const header = review ? RETURN_HEADER_REVIEW : attention ? RETURN_HEADER_ATTENTION : RETURN_HEADER_NORMAL;
  // mika 目标的「执行者」是一条 Multica issue 上的 agent，不是 AionUi 的原生
  // 会话。写成「未记录 · 原生会话 <issue-id>」有两处错：执行者明明就是 Mika，
  // 而 issue ID 被说成原生会话只会在排查时把人引到 AionUi 去找一条不存在的会话。
  const mika = facts?.targetType === 'mika';
  const agentName = mika
    ? `Mika（Multica issue ${oneLine(facts?.issueIdentifier, 40) || oneLine(facts?.conversationId, 100) || '未记录'}）`
    : facts?.agent === 'claude' ? 'Claude Code'
      : facts?.agent === 'codex' ? 'Codex CLI' : '未记录（Bridge 未取得可信的 Agent 身份）';
  const conversation = oneLine(facts?.conversationId, 100) || '未记录';
  const executor = mika
    ? `${agentName} · Multica run ${oneLine(facts?.runId, 100) || '未记录'}`
    : `${agentName} · 原生会话 ${conversation}`;
  const goal = oneLine(facts?.goal, 120);
  const all = Array.isArray(facts?.artifacts) ? facts.artifacts : [];
  const names = all.map((item) => oneLine(typeof item === 'string' ? item : item?.path, 60))
    .filter(Boolean).slice(0, 3);
  const artifactLine = all.length === 0
    ? '没有登记交付物；是否真的产出了文件要看 get_task 的 artifacts 与 summary'
    : `${all.length} 个：${names.join('、')}${all.length > names.length ? ` 等 ${all.length} 个` : ''}`;
  const parent = oneLine(facts?.parentTaskId, 130);
  const failure = attention
    ? `业务结果被标记为 ${oneLine(businessResult?.code, 40) || 'attention_required'}，详见第 3、6 项`
    : businessResult?.code === 'denial_mentioned_but_writes_recorded'
      // 摘要提到了写入被拒绝，但本轮确实写了文件、工具调用也没失败。既不能说
      // 失败，也不能说成功：把两条证据都摆出来，让人自己判断那是不是在描述。
      ? '摘要提到写入被拒绝，但本轮记录了新增/修改文件且没有失败的工具调用；需读取 summary 判断'
      : Array.isArray(businessResult?.failed_tools) && businessResult.failed_tools.length > 0
        ? `有 ${businessResult.failed_tools.length} 个工具调用以失败结束，详见 get_task 的 aionui_turn_tools`
        : '未观察到工具或业务失败（不等于逐项核实过）';
  return [
    `${header}项目：${projectKey}，任务：${taskId}。`,
    `${LINE_PREFIXES[0]}${goal || '未记录（以本轮 submit_task 的 prompt 为准）'}`,
    `${LINE_PREFIXES[1]}${executor}`,
    // 这一行措辞决定了 ChatGPT 是「直接报告完成」还是「先核对再报告」，
    // 不能为了简洁删掉后半句。
    attention
      ? `${LINE_PREFIXES[2]}回合已结束，但业务结果需要人工确认（attention_required）`
      : `${LINE_PREFIXES[2]}回合已结束；业务目标尚未由 Bridge 独立核实`,
    `${LINE_PREFIXES[3]}${artifactLine}`,
    `${LINE_PREFIXES[4]}${failure}`,
    `${LINE_PREFIXES[5]}Bridge 没有结构化证据，需要读取 get_task 的 summary 判断`,
    `${LINE_PREFIXES[6]}${parent ? `由 ${parent} 续派` : '无（本对话此前没有可追溯的上一轮）'}`,
    review ? RETURN_REVIEW_FINAL_LINE : RETURN_FINAL_LINE,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 精简回传（communication-compact-r1）
//
// 用户的判断：八项固定编号把结构化事实塞满对话——目标被机械截断成 120 字、
// 「业务目标尚未由 Bridge 独立核实」这类元语言每条都重复、路径清单和原生会话
// ID 占掉正文却对决策没有帮助。精简正文只保留对话真正需要的：本轮目的、实际
// 结果、关键异常（仅在必要时）。机器细节（交付物清单、会话 ID、上一轮、工具
// 失败）全部收进 get_task。末行保持机器可读（父子续派与审查解析都靠它）。
//
// 兼容：身份行（第一行）不变——扩展的 identityOf/消息归属判定只认它；旧八项
// 格式仍然合法（isReturnMessage 两种都认），历史 sent 事件和逐字比对不受影响。
// 未验证的业务结果绝不写成成功：结果行如实摘录 summary，没有 summary 就明说。
//
// R2 收口：普通（非审查）精简回传去掉固定机器末行——「调用 get_task 后再报告；
// 续派用 parent_task_id」每条重复，对读过一轮的对话是噪音。父子续派与详情指引
// 由任务记录（parent_id）和 get_task 承担，不需要正文逐条教。审查模式保留固定
// 末行（审查协议的固定九行是 agent-loop 解析的前提，独立保留）。
//
// 结构（普通：非空行 2–4 行；审查：同 R1 精简 + 固定审查末行）：
//   身份行（与旧版一致）
//   目的：<默认一句，约 60 字>
//   成果：<默认一句，约 100 字：事实证据 + Agent 结论句>
//   遗留：<仅当有关键遗留/异常时一行；没有就整行省略>
//   [审查模式] 末行：RETURN_REVIEW_FINAL_LINE
//
// R3 收口：R2 实测（台账 8 条）目的行 300–418 字——无 goal 时回落的是整段
// prompt（只是按句截断到 400），成果行在 summary 首段是流水账时也拖到 300+。
// 回传是给规划方扫一眼的：默认目的一句（约 60 字）、成果一句（约 100 字），
// 优先调用方显式的短 goal 与 Agent summary 的第一句实质结论；完整内容 get_task
// 仍可读，不增模型调用。谁传了短 goal/短结论就如实用，没有才按句收尾截断。
export function renderCompactReturnMessage(projectKey, taskId, businessResult = null, facts = null) {
  if (!PROJECT_RE.test(projectKey || '') || !TASK_RE.test(taskId || '')) {
    throw new TypeError('invalid_return_identity');
  }
  const review = facts?.review === true;
  const attention = isAttentionResult(businessResult);
  const header = review ? RETURN_HEADER_REVIEW : attention ? RETURN_HEADER_ATTENTION : RETURN_HEADER_NORMAL;
  const lines = [`${header}项目：${projectKey}，任务：${taskId}。`];
  // 目的：默认一句（约 60 字）。显式 goal 原样用（调用方已经精炼过）；没有才
  // 从 prompt 取第一句。超长按句收尾——不机械截断用户意图，也不复制整段。
  const goal = typeof facts?.goal === 'string' ? facts.goal.trim() : '';
  lines.push(`目的：${finishOnSentence(firstMeaningfulSentence(goal || facts?.prompt), GOAL_LINE_MAX)}`);
  // 成果：结构化短结果（R2）。事实证据优先（交付物数量/失败工具），Agent 自报
  // 如实标注「Agent 自报」——不把自报当已核实事实，也不复制整段 summary。
  const results = compactResultLines(businessResult, facts);
  for (const line of results) lines.push(line);
  // 遗留：关键异常/未完成项，仅必要时一行。
  const anomaly = compactAnomalyLine(businessResult, facts);
  if (anomaly) lines.push(`遗留：${anomaly}`);
  if (review) lines.push(RETURN_REVIEW_FINAL_LINE);
  return lines.join('\n');
}

/** 目的行默认上限：约 60 字（一行能扫完，超出部分 get_task 可读）。 */
const GOAL_LINE_MAX = 60;
/** 成果行自报摘录默认上限：约 100 字。 */
const RESULT_LINE_MAX = 100;

/**
 * 取第一句有实质内容的话：按句末标点切，第一句过短（<12 字，多为「好的」
 * 「收到」类客套）就续到下一句。没有句末标点且超长时退回原文（交给
 * finishOnSentence 按句收尾）。全角。？！本身即句界；半角 . 后跟空白/结尾
 * 才算（避免 3.14、文件名被切碎）。
 */
function firstMeaningfulSentence(text) {
  const flat = typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim() : '';
  if (!flat) return '';
  const cut = sentenceEndIndex(flat);
  if (cut < 0) return flat;
  const first = flat.slice(0, cut + 1).trim();
  if (first.length >= 12) return first;
  const second = flat.slice(cut + 1);
  const cut2 = sentenceEndIndex(second);
  if (cut2 < 0) return first;
  return `${first}${second.slice(0, cut2 + 1).trim()}`;
}

/** 句末标点位置：全角。？！直接算句界；半角 . 须后跟空白或结尾。 */
function sentenceEndIndex(text) {
  const match = text.match(/[。？！]|\.(\s|$)/u);
  return match ? match.index : -1;
}

/**
 * 成果行的结论句：跳过裸完成句（「X 完成。」「本回合结束。」——允许任务名/
 * 轮次前缀），取第一句带信息量的话。整段都是空话 → 返回空串，由调用方如实
 * 降级。句子按句末标点切；切不出句号时整段交给空话判断。
 */
function firstSubstantiveSentence(text) {
  const flat = typeof text === 'string' ? text.trim() : '';
  if (!flat) return '';
  // 逐句扫描，最多看前 6 句（后面不太可能是结论）。
  const sentences = [];
  let rest = flat;
  while (rest.length > 0 && sentences.length < 6) {
    const cut = sentenceEndIndex(rest);
    if (cut < 0) { sentences.push(rest); break; }
    sentences.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  for (const sentence of sentences) {
    if (!EMPTY_TALK_SENTENCE_RE.test(sentence)) return sentence;
  }
  return '';
}

/** 裸完成句：只含「完成/结束/done」语义 + 可选任务名/轮次前缀，无实质信息。 */
const EMPTY_TALK_SENTENCE_RE = /^(?:[\w.\-\s—：:/、（）()]*?)?(?:本回合|本轮|回合)?(?:已?完成|结束|done)[。.！!？?]?\s*$/iu;

/**
 * 成果行（R2 结构化短结果，R3 收口到一句约 100 字）：优先实质结论，过滤空话。
 *
 * 优先级：
 *   1. 事实证据：artifacts 数量（可核验的结构化事实，不是自报）。
 *   2. Agent 自报：summary 第一句实质结论，措辞标明来源——自报不等于核实。
 *   3. 都没有：如实说没有可读结果。
 * 空话过滤（R3 按句判断）：R2 只滤整段「本回合结束」，实测台账里出现
 * 「api-error-recovery-r2 完成。」这种带任务名前缀的空话首句，整段匹配滤不掉，
 * 摘录就停在「完成」上。现在逐句判断：裸完成句（允许任务名/轮次前缀）不作为
 * 结论句，续接下一句；全是空话才降级为「没有实质结果陈述」。
 */
function compactResultLines(businessResult, facts) {
  const lines = [];
  const artifacts = Array.isArray(facts?.artifacts) ? facts.artifacts : [];
  const summary = compactResultExcerpt(facts?.summary);
  const excerpt = firstSubstantiveSentence(summary);
  if (artifacts.length > 0 && excerpt) {
    lines.push(`成果：${artifacts.length} 个交付物已登记；Agent 自报：${finishOnSentence(excerpt, RESULT_LINE_MAX)}`);
  } else if (artifacts.length > 0) {
    lines.push(`成果：${artifacts.length} 个交付物已登记（清单用 get_task 查看）。`);
  } else if (excerpt) {
    lines.push(`成果（Agent 自报，未独立核实）：${finishOnSentence(excerpt, RESULT_LINE_MAX)}`);
  } else if (summary) {
    lines.push('成果：Agent 自报完成，但没有实质结果陈述；详情用 get_task 核实。');
  } else {
    lines.push('成果：本轮没有可读的结果陈述；详情用 get_task 核实。');
  }
  return lines;
}

/**
 * 结果行的摘录来源：取 summary 的第一个内容段。
 * summary 通常是 Markdown：跳过 `#` 标题行、`|`/`-` 表格行、``` 围栏与空行，
 * 取第一段连续正文（到下一个空行/标题为止），再压平空白。找不到（全是表格
 * 或全空）就退回整个 summary 压平，让 finishOnSentence 兜底。
 */
function compactResultExcerpt(summary) {
  const text = typeof summary === 'string' ? summary.trim() : '';
  if (!text) return '';
  const rawLines = text.split('\n');
  const bodyLines = [];
  let inFence = false;
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (!trimmed) {
      if (bodyLines.length > 0) break; // 第一段结束
      continue;
    }
    if (/^#{1,6}\s/u.test(trimmed) || /^[|\-+\s:=]+$/u.test(trimmed)) {
      if (bodyLines.length > 0) break;
      continue;
    }
    // 只剩标点/冒号的残行（真实台账里出现过 summary 以「：」开头的任务）不算
    // 内容段：跳过它继续找，找不到就退回整段压平。
    if (/^[^\w\u4e00-\u9fff]+$/u.test(trimmed)) {
      if (bodyLines.length > 0) break;
      continue;
    }
    bodyLines.push(trimmed);
  }
  const picked = bodyLines.length > 0 ? bodyLines.join(' ') : text;
  return picked.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

/** 超长时按最后一个完整句号/问号/叹号收尾，绝不切在词中间。 */
function finishOnSentence(text, max) {  const flat = typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim() : '';
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const lastBreak = Math.max(
    cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'),
    cut.lastIndexOf('.'), cut.lastIndexOf(';'),
  );
  const body = lastBreak > max * 0.5 ? cut.slice(0, lastBreak + 1) : cut;
  return `${body}……（其余见 get_task）`;
}

/** 关键异常行：只认结构化证据，一句话；没有就返回 null（整行省略）。 */
function compactAnomalyLine(businessResult) {
  if (!businessResult) return null;
  if (isAttentionResult(businessResult)) {
    return `业务结果被标记为 ${oneLine(businessResult?.code, 40) || 'attention_required'}，需要人工确认；详情用 get_task。`;
  }
  const failed = Array.isArray(businessResult?.failed_tools) ? businessResult.failed_tools : [];
  if (failed.length > 0) {
    return `有 ${failed.length} 个工具调用以失败结束；详情用 get_task 的 aionui_turn_tools。`;
  }
  return null;
}

/** 第一行：`【Bridge 自动回传】项目：<slug>，任务：<id>。` */
export function firstLineOf(projectKey, taskId, businessResult = null, { review = false } = {}) {
  const header = review ? RETURN_HEADER_REVIEW
    : isAttentionResult(businessResult) ? RETURN_HEADER_ATTENTION : RETURN_HEADER_NORMAL;
  return `${header}项目：${projectKey}，任务：${taskId}。`;
}

/**
 * 这条正文是不是「Bridge 为这个项目、这个任务生成的回传」。
 *
 * 不是逐字比对（扩展不该、也不需要重算一份正文），但也不是宽松的「像不像」：
 * 第一行身份必须精确相等，八项必须齐全且顺序固定，最后一行必须是固定那段话。
 * 这样事件里即使被塞进任意正文，也无法把无关指令送进用户对话。
 */
export function isReturnMessage(text, projectKey, taskId) {
  if (typeof text !== 'string') return false;
  if (!PROJECT_RE.test(projectKey || '') || !TASK_RE.test(taskId || '')) return false;
  const lines = text.split('\n');
  const first = lines[0];
  const identityOk = first === firstLineOf(projectKey, taskId)
    || first === firstLineOf(projectKey, taskId, { status: 'attention_required' })
    || first === firstLineOf(projectKey, taskId, null, { review: true });
  if (!identityOk) return false;
  const isReview = first === firstLineOf(projectKey, taskId, null, { review: true });
  // 精简格式（communication-compact-r1/r2）：身份行 + 自然正文行。
  // 中间行只认已知标签（目的/成果/结果/遗留/异常——r2 把「结果」改「成果」、
  // 「异常」改「遗留」，两种历史正文都要认）。
  // 末行：审查版必须是固定审查契约行；普通版 r2 起无固定末行（r1 过渡期正文
  // 带普通固定末行，也接受——已在途/已 sent 的 r1 正文仍要能通过校验）。
  if (lines.length >= 2 && lines.length <= 6 && !lines[1].startsWith('1 目标：')) {
    const body = lines.slice(1);
    const finalLine = body[body.length - 1];
    const isFinalLine = finalLine === RETURN_FINAL_LINE || finalLine === RETURN_REVIEW_FINAL_LINE;
    const middle = isFinalLine ? body.slice(0, -1) : body;
    if (middle.length === 0) return false;
    for (const line of middle) {
      if (!/^(目的|成果|结果|遗留|异常)(（[^）]*）)?：/u.test(line)) return false;
    }
    if (isReview) return isFinalLine && finalLine === RETURN_REVIEW_FINAL_LINE;
    return true;
  }
  // 旧八项格式：原样校验（历史 sent 事件、正在投递中的旧正文都靠它）。
  if (lines.length !== 9) return false;
  for (let index = 0; index < LINE_PREFIXES.length; index += 1) {
    if (!lines[index + 1].startsWith(LINE_PREFIXES[index])) return false;
  }
  if (isReview) {
    return lines[8] === RETURN_REVIEW_FINAL_LINE;
  }
  return lines[8] === RETURN_FINAL_LINE;
}
