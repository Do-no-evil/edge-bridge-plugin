/**
 * 从 ChatGPT 的回复里取审查结论。
 *
 * 边界先说清楚：Bridge 不能读 ChatGPT 的消息流，也没有平台提供的「工具调用」
 * 通道可以从模型侧主动回写决策。所以这里唯一的证据来源是浏览器扩展用 DOM
 * 观察到的、**属于我们那条回传之后**的那条 assistant 回复（`reply_observation`）。
 * 平台没有暴露会话级消息 ID 的授权读取接口，因此 `reply_message_id` 只作为
 * 扩展侧 DOM 属性原样记录，不声称它是 ChatGPT 官方消息 ID。
 *
 * 读取结论本身用的是回复里的结构化工件：一段内容为 JSON 的代码块。这与
 * 「解析自然语言」不同：格式固定、字段固定、没有则判定为「没有结论」。回退到
 * 自然语言猜测会让「看起来像同意」的一句话触发自动续派，正是需求禁止的做法。
 *
 * 真实页面上的代码块长什么样（2026-11-23 在真实 ChatGPT 页面只读测量）：
 * markdown 围栏被渲染成 `<pre><code class="language-xxx">`，三根反引号是语法、
 * 渲染时被消费掉了，`innerText` 里根本没有 ```。语言名只出现在 class 里，而且
 * 未知语言名是否被原样保留取决于平台实现，未实测。所以判定侧不认语言名：
 * 观察器交出 `reply_code_blocks`（每块的 DOM 正文与语言名），这里按「代码块
 * 内容本身是一个符合契约的 JSON 对象」识别工件。DOM 节点证明它是代码块，
 * schema 证明它是我们的工件，两步都是结构性的。
 *
 * 判定规则（任何一条不满足都返回 `decision: null`，调用方停在 REVIEW_PENDING）：
 *   - 候选来源依次是：观察器的代码块 → 正文里的围栏文本（旧版观察器 / 无代码块）
 *   - 全文只能有一个候选；多个候选=歧义，不猜
 *   - JSON 必须且只能有 decision / reason / next_task 三个键（可选 target_task_id）
 *   - decision ∈ ACCEPT / REVISE / BLOCKED
 *   - REVISE 必须有非空 next_task；ACCEPT / BLOCKED 的 next_task 必须为空
 *   - 出现明确的「基于原始目标复核」标记 target_task_id，且与事件任务不一致 → 不认
 */

const DECISIONS = new Set(['ACCEPT', 'REVISE', 'BLOCKED']);

/**
 * 回传正文里那段示例 JSON 的占位记号。
 *
 * 示例本身要能读，就得写成 `{"decision":"ACCEPT|REVISE|BLOCKED",…}`。模型把示例
 * **原样**抄进代码块时，`decision` 是 `"ACCEPT|REVISE|BLOCKED"` 这个字符串，不在
 * 允许集合里，会被判成 schema 不合法——这条路已经堵住。真正漏掉的是下一层：
 * 模型把 decision 换成真值、却把 `reason` / `next_task` 的示例内容一并抄下来。
 * 那样的 REPLY 只证明「它读到了格式要求」，不证明「它读了这一轮结果」，
 * 尤其 REVISE 会带着一句示例要求派出下一轮。
 *
 * 第一版用「一句话结论」这类中文句子做示例，判定侧按**完全相等**拒绝。实测有
 * 三种自然变形能绕过：加句号（`一句话结论。`）、改一个字、加前缀。所以示例改成
 * `__REASON__` / `__NEXT_TASK__` 这种记号：加任何标点、任何前缀，它仍然是记号，
 * 按**包含**匹配就能拒，不会误伤正常中文结论。
 *
 * 旧的三种中文示例仍保留在列表里，做去标点后的整值比较——它们只会出现在
 * 旧版回传的回复里，做兜底用。记号必须与 `return-template.mjs` 的
 * `RETURN_REVIEW_FINAL_LINE` 保持一致；测试会同时盯住两边。
 */
export const ARTIFACT_PLACEHOLDERS = Object.freeze([
  '__REASON__',
  '__NEXT_TASK__',
]);

// 只认模板里实际出现的两个记号（大小写不敏感，前后可能有 `**` 之类的强调符号）。
// 不写成泛化的 `__[A-Z_]+__`，否则一条真实结论里出现 `__dirname`、`__DEV__`
// 这类词也会被误判成占位。
const TOKEN_PLACEHOLDER = /__(?:REASON|NEXT_TASK)__/iu;

/** 旧版示例里的中文占位：去掉「结论：」这类前缀后整值相等才算，避免误伤正常结论。 */
const LEGACY_PLACEHOLDERS = Object.freeze([
  '一句话结论',
  '一句话的结论',
  'revise时写清下一轮要求其余留空',
]);

// 「结论：…」「理由：…」这类前缀不改变一句话有没有内容，比较前去掉。
const REASON_LABEL = /^(?:结论|理由|审查结论|审批结论|reason|review|decision)[:：]?/iu;

function squeeze(value) {
  // 去空白与常见中英文标点：`一句话结论。` 和 `一句话结论` 归一到同一个串。
  // 拉丁字母转小写：`REVISE` 和 `Revise` 对「有没有内容」没有区别。
  return String(value ?? '')
    .replace(/[\s，。；：、,.;:!！?？"'“”‘’()（）[\]【】<>《》/\\|-]+/gu, '')
    .toLowerCase();
}

function isPlaceholder(value) {
  const text = String(value ?? '').trim();
  if (!text) return false;
  // 记号形占位：出现在任何位置都算，真实的结论不会带 `__REASON__`。
  if (TOKEN_PLACEHOLDER.test(text)) return true;
  const squeezed = squeeze(text);
  return LEGACY_PLACEHOLDERS.includes(squeezed.replace(REASON_LABEL, ''));
}
const FENCE = /```bridge-review\s*\r?\n([\s\S]*?)```/gu;
// 纵深防御：不同渲染版本的 DOM 取文本时可能把换行压平（` ```bridge-review {"…":…} ``` `），
// 此时上面那条按行结构的正则永远匹配不上，真实链路会把每一条裁决都判成「没有结论」。
// 这里额外接受「围栏之后紧跟 JSON 对象」的同一行形式，但要求内容确实是一个以 `{`
// 开头、`}` 结尾的对象，且中间不含第二道围栏——仍然是结构化判定，不是自然语言猜测，
// 两段压平的工件也照样判成歧义。
const FENCE_INLINE = /```bridge-review[ \t]*(\{(?:(?!```)[\s\S])*\})[ \t]*```/gu;

function readBlocks(text) {
  const structured = [...text.matchAll(FENCE)];
  if (structured.length > 0) return structured;
  return [...text.matchAll(FENCE_INLINE)];
}

function normalize(value) {
  // 只把不换行空格（U+00A0）换成普通空格：从 DOM 取 innerText 时，代码块里的
  // 缩进和空格常被渲染成 NBSP，JSON.parse 会因此失败。换行必须保留——这里
  // 只做字符替换，不压空白。
  return String(value ?? '').replace(/\u00a0/gu, ' ').trim();
}

/** 单个候选工件的完整校验。返回 `{ value }` 或 `{ code }`。 */
function readArtifact(value, { taskId } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { code: 'review_artifact_schema_invalid' };
  }
  // 三个必须有，一个可选；多出别的键说明不是我们约定的工件，不猜它的意思。
  const keys = Object.keys(value).sort();
  const required = ['decision', 'next_task', 'reason'];
  const allowed = new Set([...required, 'target_task_id']);
  if (required.some((key) => !keys.includes(key)) || keys.some((key) => !allowed.has(key))) {
    return { code: 'review_artifact_schema_invalid' };
  }
  if (!DECISIONS.has(value.decision)) return { code: 'review_artifact_schema_invalid' };
  if (typeof value.reason !== 'string' || !value.reason.trim() || value.reason.length > 2000) {
    return { code: 'review_artifact_schema_invalid' };
  }
  if (typeof value.next_task !== 'string' || value.next_task.length > 4000) {
    return { code: 'review_artifact_schema_invalid' };
  }
  const nextTask = value.next_task.trim();
  if (value.decision === 'REVISE' && !nextTask) return { code: 'review_artifact_schema_invalid' };
  if (value.decision !== 'REVISE' && nextTask) return { code: 'review_artifact_schema_invalid' };
  // 抄了回传里的占位文字：格式对、内容没有。判成「没给结论」，循环停在
  // REVIEW_PENDING 等一条真的回复，而不是拿占位要求去派下一轮。
  if (isPlaceholder(value.reason) || isPlaceholder(nextTask)) return { code: 'review_artifact_placeholder' };
  // 只有回复自己声明它复核的是哪条任务时才比对；没声明不因此拒绝——
  // 我们本来就是按「这条回传所在的那一轮」取的回复，锚点由观察器负责。
  if (value.target_task_id !== undefined && taskId && value.target_task_id !== taskId) {
    return { code: 'review_artifact_wrong_task' };
  }
  return { value: { ...value, next_task: nextTask } };
}

function readCodeBlockCandidates(codeBlocks, { taskId } = {}) {
  const candidates = [];
  const codes = new Set();
  // 结构上像工件（是 JSON 对象、带 decision/reason/next_task）就算「出现了工件」，
  // 哪怕内容被拒。诊断字段回答的是「回没回、按没按格式」，不回答「结论是什么」。
  let shaped = false;
  for (const block of Array.isArray(codeBlocks) ? codeBlocks : []) {
    if (!block || typeof block.text !== 'string' || !block.text.trim()) continue;
    let value;
    try { value = JSON.parse(normalize(block.text)); } catch { codes.add('review_artifact_not_json'); continue; }
    if (value && typeof value === 'object' && !Array.isArray(value) && 'decision' in value) shaped = true;
    const read = readArtifact(value, { taskId });
    if (read.value) candidates.push(read.value);
    else codes.add(read.code);
  }
  return { candidates, codes, shaped };
}

/** 回复里是否真的出现过审查工件（用于区分「还没回」「回了但没按格式给结论」）。 */
export function hasReviewArtifact(text, codeBlocks = null) {
  const fromBlocks = readCodeBlockCandidates(codeBlocks);
  if (fromBlocks.candidates.length > 0 || fromBlocks.shaped) return true;
  if (typeof text !== 'string' || !text) return false;
  return readBlocks(text).length > 0;
}

export function parseChatGptReview(text, { taskId = null, eventId = null, codeBlocks = null } = {}) {
  const fromBlocks = readCodeBlockCandidates(codeBlocks, { taskId });
  if (fromBlocks.candidates.length > 1) return { decision: null, code: 'review_artifact_ambiguous' };
  let value = fromBlocks.candidates[0] || null;

  if (!value) {
    if (typeof text !== 'string' || !text) {
      // 没有正文也没有代码块：连回复内容都没有。
      if (fromBlocks.codes.size === 0) return { decision: null, code: 'reply_text_missing' };
    } else {
      const blocks = readBlocks(text);
      if (blocks.length > 1) return { decision: null, code: 'review_artifact_ambiguous' };
      if (blocks.length === 1) {
        let parsed;
        try {
          parsed = JSON.parse(normalize(blocks[0][1]));
        } catch {
          return { decision: null, code: 'review_artifact_not_json' };
        }
        const read = readArtifact(parsed, { taskId });
        if (!read.value) return { decision: null, code: read.code };
        value = read.value;
      }
    }
  }
  if (!value) {
    // 有代码块但都不符合契约时，如实报「有块但结构不对」，而不是笼统的「没有工件」：
    // 这两种情况在排障时含义完全不同。
    const code = fromBlocks.codes.size > 0 ? [...fromBlocks.codes][0] : 'review_artifact_missing';
    return { decision: null, code };
  }
  return {
    decision: value.decision,
    reason: value.reason.trim(),
    next_task: value.next_task,
    code: 'ok',
    ...(eventId ? { event_id: eventId } : {}),
    ...(taskId ? { task_id: taskId } : {}),
  };
}

/**
 * 从一条完整的回复观察（浏览器回传里的 `reply_observation`）取裁决。
 *
 * 这是生产路径的入口：观察器把 `reply_code_blocks` 和 `reply_excerpt` 一起交上来，
 * 这里优先按代码块识别，再退回正文围栏。`has_artifact` 与 `decision` 用同一份
 * 判定，诊断字段因此不会自相矛盾。
 */
export function parseReviewFromObservation(observation, { taskId = null, eventId = null } = {}) {
  const codeBlocks = Array.isArray(observation?.reply_code_blocks) ? observation.reply_code_blocks : null;
  // 两个字段名都收：浏览器回传落盘时叫 reply_excerpt（有界摘要），观察器的
  // 原始输出叫 reply_text。两者是同一条回复的正文，不该因为调用方不同而失效。
  const text = typeof observation?.reply_excerpt === 'string' ? observation.reply_excerpt
    : typeof observation?.reply_text === 'string' ? observation.reply_text : null;
  const parsed = parseChatGptReview(text, { taskId, eventId, codeBlocks });
  return {
    ...parsed,
    has_artifact: hasReviewArtifact(text, codeBlocks)
      || parsed.decision !== null,
  };
}
