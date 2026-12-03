/**
 * 回传投递的结构化诊断记录。
 *
 * 一条回传从「Bridge 交出来」到「页面上出现 ChatGPT 的新回复」要经过 11 个环节。
 * 过去这条路只在最后给一个状态码（`prepared` / `uncertain` …），出了事没法回答
 * 「卡在哪一环」。这里每一环写一条事实：环节名、task_id、事件、时间、结果、
 * 可选的原因码。只写这些——正文、对话内容、设备 token、标签页标题一律不写。
 *
 * 存储键与投递台账分开（`deliveryDiagnostics`），因为它只用于诊断，不影响任何
 * 投递判定；写失败也不该让投递失败。
 */

const KEY = 'deliveryDiagnostics';
const MAX_RECORDS = 400;
/** 无事件的空转记录同一种结果在这个窗口内只留一条。见 `_append` 的说明。 */
const NOISE_WINDOW_MS = 10 * 60_000;
/**
 * 可以折叠的「中间态」。这些结果说的都是「还没到，下一轮再看一眼」，同一事件
 * 连续重复同一个值不承载新事实。`complete`、`seen`、`filled`、`clicked_*`
 * 这类真正的状态转换不在内，一次就是一次。
 */
const FOLDABLE_OUTCOMES = new Set(['streaming', 'deferred', 'no_page_response']);

/** 11 个环节的固定名字。改名字等于改诊断口径，测试盯着这份清单。 */
export const DELIVERY_STAGES = Object.freeze([
  'event_received',        // 1 后台收到一条可投递的回传事件
  'tab_verified',          // 2 目标标签页与对话身份核对
  'policy_decided',        // 3 自动发送策略判定（两侧开关）
  'editor_located',        // 4 输入框定位
  'draft_written',         // 5 草稿写入
  'input_event',           // 6 前端输入事件处理（回读核对）
  'send_button',           // 7 发送按钮定位及可用状态
  'send_action',           // 8 发送动作执行
  'user_message',          // 9 页面出现这条用户消息
  'reply_observed',        // 10 ChatGPT 新响应出现
  'failure',               // 11 失败原因与重试结果
]);

function stage(event) {
  return event?.stage === 'failure' ? 'failure' : event?.stage;
}

export class DeliveryDiagnostics {
  constructor(chromeApi, { now = () => Date.now(), max = MAX_RECORDS } = {}) {
    this.chrome = chromeApi;
    this.now = now;
    this.max = max;
    this.chain = Promise.resolve();
  }

  /**
   * 记一条。字段只允许这几种：stage / event_id / task_id / outcome / reason / chat。
   * 任何多余键都会被丢掉——诊断通道不能变成第二个正文落盘点。
   *
   * `chat` 只给「没有事件可投」的那些记录用。2026-11-26 午休那段，扩展每分钟都
   * 在轮询，留下的是交替出现的 no_tab / no_receiver，却没有任何一条说得出这是
   * 哪条绑定——几条早已关掉的对话和真正被卡住的那条混在一起，事后无法归因。
   */
  record({ stage: name, eventId = null, taskId = null, outcome = 'ok', reason = null, chat = null } = {}) {
    const allowed = DELIVERY_STAGES.includes(name);
    if (!allowed) return Promise.resolve();
    const entry = {
      stage: stage({ stage: name }),
      event_id: typeof eventId === 'string' ? eventId.slice(0, 48) : null,
      task_id: typeof taskId === 'string' ? taskId.slice(0, 64) : null,
      outcome: String(outcome).slice(0, 32),
      ...(reason ? { reason: String(reason).slice(0, 64) } : {}),
      // 对话 ID 是标识，不是正文；它已经在绑定表里落地，这里只是让失败可归因。
      ...(chat ? { chat: String(chat).slice(0, 64) } : {}),
      at: new Date(this.now()).toISOString(),
    };
    // 写入串行：这条通道和台账一样是「读整表 → 改 → 写回」，并发写会互相覆盖。
    const run = this.chain.then(() => this._append(entry), () => this._append(entry));
    this.chain = run.then(() => {}, () => {});
    return run;
  }

  async _append(entry) {
    try {
      const stored = await this.chrome.storage.local.get(KEY);
      const list = Array.isArray(stored?.[KEY]) ? stored[KEY] : [];
      // 没有事件可投的那些轮（无标签页 / 无内容脚本 / 队列空）每分钟写好几条。
      // 它们轮流出现（no_tab → no_receiver → 队列空 → no_tab），所以「连续相同」
      // 挡不住；实测一条被挡住的对话一小时就把 400 条上限刷满，把第 1、2 轮真正
      // 的投递时间线整段挤掉。这类记录没有 event_id，不承载「哪条回传走到哪一步」，
      // 同一种结果十分钟内只留一条——仍然答得出「队列为什么不动」，但不再淹没时间线。
      // 有 event_id 的记录承载「哪条回传走到哪一步」，默认一律不折叠：同一条
      // 事件重试两次就是两次事实。唯一的例外是上面那段连续中间态折叠——它折叠
      // 的是「同一事件、同一个还没到的状态」，而不是任何一次真实的尝试或转换。
      if (entry.event_id === null) {
        const sig = `${entry.stage}|${entry.outcome}|${entry.reason || ''}|${entry.chat || ''}`;
        const at = Date.parse(entry.at);
        const index = list.findLastIndex((x) => x
          && x.event_id === null
          && `${x.stage}|${x.outcome}|${x.reason || ''}|${x.chat || ''}` === sig
          && Number.isFinite(at) && Number.isFinite(Date.parse(x.at))
          && Math.abs(at - Date.parse(x.at)) < NOISE_WINDOW_MS);
        // 折叠的是重复条目，不是重复事实。2026-11-26 午休那段 40 分钟里，轮询
        // 每分钟都在跑，却只留下四五条互不相连的 no_tab / no_receiver；事后无法
        // 判断「每分钟都试过」还是「十分钟才试一次」。次数和最后一次时刻必须留在
        // 同一条记录上，折叠才不丢信息。
        if (index !== -1) {
          list[index] = {
            ...list[index],
            count: (Number(list[index].count) || 1) + 1,
            last_at: entry.at,
          };
          await this.chrome.storage.local.set({ [KEY]: list });
          return;
        }
      } else if (FOLDABLE_OUTCOMES.has(entry.outcome)) {
        // 同一事件连续重复同一个中间态：只有「还在等」这一个事实，写 25 遍不会
        // 变成 25 个事实。2026-11-26 实测 407 条记录里 302 条是这种重复，
        // `reply_observed/streaming` 一个任务占了 25 条，400 条上限只剩 27 分钟。
        //
        // 折叠条件收得很紧，缺一不可：
        //   · 同一个 event_id（不是同一个任务、同一段文本）；
        //   · 同一个 stage、outcome，**且同一个 reason**——`deferred` 有
        //     `chatgpt_still_streaming` 与 `composer_has_user_draft` 两种，只看
        //     outcome 会把「换了一个原因继续等」折成一条，等于把转换抹掉；
        //   · 同一个 task_id 与 chat（同一事件本就同属一条任务，这里只是不让
        //     将来某个调用点漏传 task 时把两条不同任务折到一起）；
        //   · 且都属于可折叠的中间态；
        //   · **紧挨着的上一条**就是它——中间夹了任何别的记录（包括真正的状态
        //     转换）都不折叠，重试与转换的先后顺序因此完整保留。
        // 首条留在原位，`count` 与 `last_at` 补上次数和末次时刻，所以「等了多久、
        // 试了几次」仍然读得出来。
        const last = list.at(-1);
        if (last && last.event_id === entry.event_id
          && last.stage === entry.stage && last.outcome === entry.outcome
          && (last.reason || null) === (entry.reason || null)
          && (last.task_id || null) === (entry.task_id || null)
          && (last.chat || null) === (entry.chat || null)
          && FOLDABLE_OUTCOMES.has(last.outcome)) {
          list[list.length - 1] = {
            ...last,
            count: (Number(last.count) || 1) + 1,
            last_at: entry.at,
          };
          await this.chrome.storage.local.set({ [KEY]: list });
          return;
        }
      }
      const next = [...list, entry].slice(-this.max);
      await this.chrome.storage.local.set({ [KEY]: next });
    } catch { /* 诊断写失败不影响投递 */ }
  }

  /** 最近记录，按时间正序；`limit` 取尾部。 */
  async read({ limit = 100 } = {}) {
    try {
      const stored = await this.chrome.storage.local.get(KEY);
      const list = Array.isArray(stored?.[KEY]) ? stored[KEY] : [];
      return list.slice(-limit);
    } catch { return []; }
  }
}

export { KEY as DIAGNOSTICS_KEY };
