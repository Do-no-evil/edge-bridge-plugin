/**
 * AionUi 会话的权限模式（Permission Mode）读写。
 *
 * 背景：在 AionUi 界面里手动开的 Claude 会话和 Codex 会话，用户通常已经设成
 * 较宽松的模式；而 Bridge 新建的会话 `session_mode` 是空的，等于走 agent 的
 * 出厂默认——Claude 逐个命令问、Codex 只读。于是同样的活，在 AionUi 里点两下
 * 就干完，经 ChatGPT 派发却要一条条批准。
 *
 * 这里不改变任何安全边界：模式是用户自己的选择，和他在 AionUi 界面里点
 * 「授权模式」下拉是同一个后端字段。Bridge 只负责把用户选定的模式落到会话上。
 */

const BASE_URL = 'http://127.0.0.1:25808';
const SESSION_COOKIE_NAMES = ['aionui-webhost-session', 'aionui-session'];
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/u;
const CSRF_VALUE = /^[a-f0-9]{64}$/iu;

/**
 * 用户可见的两档权限预设。
 *
 * AionUi 每个后端暴露的模式值不一样（claude 有 default/acceptEdits/plan/
 * dontAsk/bypassPermissions；codex 有 read-only/auto/full-access），所以这里
 * 用「档位」抽象，落盘时再按会话实际协商出来的 option 列表翻译。
 */
export const PERMISSION_PRESETS = Object.freeze({
  read: 'read',
  full: 'full',
});

/**
 * 每一档按后端映射到具体模式值。
 *
 * - `read`（默认）：本地读取不问，写入/执行仍要批。
 *   Claude 对应 `default`——它本来就不拦本地读，只在写文件、跑非常规命令时问。
 *   Codex 对应 `read-only`——官方描述就是「可读当前工作区，改文件或访问互联网
 *   需要批准」，语义完全对得上。
 *
 * - `full`：完全不问。
 *
 * **能力边界（必须如实告知，不能假装 `read` 什么都能读）**：
 * 读飞书文档要走网络。Codex 的 `read-only` / `auto` 对「访问互联网」一律要求
 * 批准，Claude 的 `default` 对外部命令同样会问——两个后端都没有「只免网络读取、
 * 不免网络写入」的模式。所以 `read` 解决的是本地文件读取的连环审批；凡是要
 * 出网的操作（读飞书、调外部接口），只有 `full` 才不问。
 *
 * **实测补充（2026-11-19，claude 后端，真实 AionUi）**：审批弹窗里那个
 * 「总是允许」（`allow_always` / `proceed_always_tool`）**不是**跨请求生效的
 * 授权。一个任务里让 agent 连写 3 个文件，第 1 个点「总是允许」之后，第 2、3
 * 个仍然各弹一次；换到 `full`（claude 的 `bypassPermissions`）后，后续写入
 * 0 次追问。所以「19 个飞书文档被逐个要求授权」这类场景，靠点「总是允许」是
 * 解决不了的，只有 `full` 能解决。卡片上的文案必须照这个说法，不能暗示
 * 「总是允许」此后不再问。
 */
const PRESET_MODES = Object.freeze({
  claude: { read: 'default', full: 'bypassPermissions' },
  codex: { read: 'read-only', full: 'full-access' },
});

/**
 * 默认档位。
 *
 * 2026-11-19 用户明确选择：默认「全部放开」。理由是实测确认「总是允许」
 * （`allow_always`）对 claude 后端不跨请求生效，读一批飞书文档会变成逐个文件
 * 审批（现场是 19 次）。只有 `full` 能真正免掉连环审批。
 *
 * 注意这**不是**给远端模型的自助开关：MCP 的 `submit_task` 不接受
 * `permission_preset`，远端模型无法自己把档位调到 full。默认值只在扩展绑定
 * 或用户显式选择时落到会话上。
 */
export const DEFAULT_PERMISSION_PRESET = PERMISSION_PRESETS.full;

const FALLBACK_CLAUDE_MODES = new Set(['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']);
const FALLBACK_CODEX_MODES = new Set(['read-only', 'auto', 'full-access']);

/**
 * 各模式的宽严次序，用来回答一个问题：会话现在的模式，是不是已经比用户
 * 选的这一档更宽？
 *
 * 这很重要，因为用户抱怨的正是「在 AionUi 里明明能直接干，走 ChatGPT 就要
 * 一条条批」。他在 AionUi 里手工开的会话往往已经是 bypassPermissions；此时
 * 如果我们按默认档位把它写回 default，等于把他自己调好的设置改严了——这不
 * 是修问题，是制造问题。所以默认档位只负责「不低于只读」，不负责「压到只读」。
 */
const PERMISSIVENESS = Object.freeze({
  claude: { plan: 0, default: 1, acceptEdits: 2, dontAsk: 3, bypassPermissions: 4 },
  codex: { 'read-only': 0, auto: 2, 'full-access': 4 },
});

function rank(backend, mode) {
  if (typeof mode !== 'string') return null;
  const table = PERMISSIVENESS[backend];
  if (!table) return null;
  return Object.prototype.hasOwnProperty.call(table, mode) ? table[mode] : null;
}

/** 会话当前模式是否已经比目标模式更宽（更不需要审批）。 */
export function isLooserThan({ backend, current, mode }) {
  const currentRank = rank(backend, current);
  const targetRank = rank(backend, mode);
  if (currentRank === null || targetRank === null) return false;
  return currentRank > targetRank;
}

function validConversationId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && /^[A-Za-z0-9_-]+$/u.test(value);
}

function pairedCookieHeader(session) {
  if (session?.version !== 1 || !Array.isArray(session.cookies)) return null;
  const values = [];
  for (const cookie of session.cookies) {
    if (!SESSION_COOKIE_NAMES.includes(cookie?.name)) continue;
    if (typeof cookie.value !== 'string' || !COOKIE_VALUE.test(cookie.value)) continue;
    values.push(`${cookie.name}=${cookie.value}`);
  }
  return values.length ? values.join('; ') : null;
}

async function readCsrf(fetchImpl, cookie) {
  const response = await fetchImpl(`${BASE_URL}/api/conversations`, {
    method: 'GET',
    headers: { cookie },
  });
  if (!response?.ok) return null;
  const list = typeof response.headers?.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [];
  for (const raw of list) {
    const match = String(raw).match(/^aionui-csrf-token=([^;]+)/u);
    if (match && CSRF_VALUE.test(match[1])) return match[1];
  }
  return null;
}

/** 把用户选的档位翻译成该后端的一个合法模式值；不认识就返回 null。 */
export function resolvePresetMode({ preset, backend, availableModes = null }) {
  if (!Object.values(PERMISSION_PRESETS).includes(preset)) return null;
  const table = PRESET_MODES[backend];
  if (!table) return null;
  const wanted = table[preset];
  if (!wanted) return null;
  // 运行时协商出来的选项才是权威；后端升级改了名字时宁可放弃，也不猜。
  if (Array.isArray(availableModes) && availableModes.length > 0) {
    if (!availableModes.includes(wanted)) return null;
  } else {
    const known = backend === 'claude' ? FALLBACK_CLAUDE_MODES : FALLBACK_CODEX_MODES;
    if (!known.has(wanted)) return null;
  }
  return wanted;
}

/**
 * 读取会话实际协商出来的模式选项与当前值。
 *
 * 注意：AionUi 的 `POST /runtime/ensure` 也要求 CSRF（实测 403 CSRF_INVALID），
 * 所以这里必须先取 token 再调用，不能像 GET 那样只带 cookie。
 *
 * **`current` 不是无条件可信的（2026-11-20 实测）**：对运行时还没起来的会话，
 * `runtime/ensure` 报的是「界面上那个下拉的预设值」，不是会话真正会用的值。
 *
 * - 新建会话不带 `extra.session_mode`：ensure 报 `bypassPermissions`，但第一次
 *   真正发消息后 `acp_session.session_config.runtime.current_mode_id` 落成
 *   `default`（agent 出厂默认）——也就是说那一轮是按 `default` 跑的，本该写文件
 *   的步骤就会逐个弹审批。这正是「桥里选了全部放开却还要一条条批」的一个来源。
 * - 新建会话带 `extra.session_mode: 'default'`：ensure 报 `default`，落盘也是
 *   `default`；带 `'bypassPermissions'` 时两者也都是 `bypassPermissions`。
 * - 运行时已经起过的会话（ensure 回 `recovered: true`，且随后 `false`），
 *   ensure 报的就是落盘值，可信（`28d2ba5d`/`6aad721e` 实测一致）。
 *
 * 所以这里多返回一个 `optimistic`：`true` 表示「这个 current 只是预设回显，不
 * 代表会话真值」。调用方在 optimistic 时不能拿 `current === 目标值` 直接判定
 * 「已经设好了」，必须做一次幂等写入再回读确认。
 *
 * 返回 `{ ok, backend, current, modes, optimistic }`；读不到就 `ok: false` 带
 * `reason`，上层据此退回「不改模式」而不是瞎设一个值。
 */
export async function readConversationPermission({ store, conversationId, fetchImpl = globalThis.fetch }) {
  if (!validConversationId(conversationId)) return { ok: false, reason: 'invalid_conversation_id' };
  let session;
  try {
    session = await store?.load?.();
  } catch {
    return { ok: false, reason: 'session_unavailable' };
  }
  const cookie = pairedCookieHeader(session);
  if (!cookie) return { ok: false, reason: 'not_paired' };
  const csrf = await readCsrf(fetchImpl, cookie);
  if (!csrf) return { ok: false, reason: 'csrf_unavailable' };
  try {
    const response = await fetchImpl(`${BASE_URL}/api/conversations/${conversationId}/runtime/ensure`, {
      method: 'POST',
      headers: {
        cookie: `${cookie}; aionui-csrf-token=${csrf}`,
        'content-type': 'application/json',
        'x-csrf-token': csrf,
      },
      body: JSON.stringify({}),
    });
    if (!response?.ok) return { ok: false, reason: 'runtime_unavailable' };
    const payload = await response.json();
    const data = payload?.success === true ? payload.data : null;
    const option = (data?.config_options || []).find((item) => item?.category === 'mode');
    if (!option) return { ok: false, reason: 'mode_option_unavailable' };
    return {
      ok: true,
      current: typeof option.current_value === 'string' ? option.current_value : null,
      modes: (option.options || []).map((item) => item?.value).filter((value) => typeof value === 'string'),
      // 见函数头：`recovered: true` 表示运行时是这一次才拉起来的，报上来的
      // current 只是预设回显。缺字段时按不可信处理——宁可多写一次幂等的模式值，
      // 也不要因为一个乐观值把 full 档位留在纸面上。
      optimistic: data?.recovered !== false,
    };
  } catch {
    return { ok: false, reason: 'runtime_unavailable' };
  }
}

/** 读取会话本身属于哪个后端（claude/codex），用于把档位翻成具体模式值。 */
export async function readConversationBackend({ store, conversationId, fetchImpl = globalThis.fetch }) {
  if (!validConversationId(conversationId)) return null;
  let session;
  try {
    session = await store?.load?.();
  } catch {
    return null;
  }
  const cookie = pairedCookieHeader(session);
  if (!cookie) return null;
  try {
    const response = await fetchImpl(`${BASE_URL}/api/conversations/${conversationId}`, {
      headers: { cookie },
    });
    if (!response?.ok) return null;
    const payload = await response.json();
    const backend = payload?.data?.extra?.backend;
    return typeof backend === 'string' && (backend === 'claude' || backend === 'codex') ? backend : null;
  } catch {
    return null;
  }
}

/**
 * 把会话权限设成用户选定的档位。
 *
 * 只写 `mode` 这一个 config option——这正是 AionUi 界面里那个下拉的行为。
 * 失败一律如实返回，调用方不得把「没设上」当成「已放开」。
 *
 * `exact` 决定 `read` 这次是「下限」还是「就是这个值」：
 * - 默认（`exact: false`）：`read` 只是下限，会话已经更宽就保留。适用于
 *   Bridge 自己顺手带上的场景（绑定新建、任务沿用绑定档位），那里用户并没有
 *   在要求「收紧」，替他改严反而制造新的审批。
 * - `exact: true`：用户在弹窗里主动把档位改成某一档，就按这一档写死，包括
 *   从「全部放开」收回「只读」。否则下拉会显示只读、会话却仍然全放开——这
 *   是最危险的一种不一致。
 */
export async function applyConversationPermission({
  store,
  conversationId,
  preset,
  exact = false,
  fetchImpl = globalThis.fetch,
}) {
  if (!validConversationId(conversationId)) return { ok: false, reason: 'invalid_conversation_id' };
  if (!Object.values(PERMISSION_PRESETS).includes(preset)) return { ok: false, reason: 'invalid_preset' };
  let session;
  try {
    session = await store?.load?.();
  } catch {
    return { ok: false, reason: 'session_unavailable' };
  }
  const cookie = pairedCookieHeader(session);
  if (!cookie) return { ok: false, reason: 'not_paired' };

  const backend = await readConversationBackend({ store, conversationId, fetchImpl });
  if (!backend) return { ok: false, reason: 'backend_unknown' };

  const observed = await readConversationPermission({ store, conversationId, fetchImpl });
  if (!observed.ok) return { ok: false, reason: observed.reason };

  const value = resolvePresetMode({ preset, backend, availableModes: observed.modes });
  if (!value) return { ok: false, reason: 'preset_unsupported_by_agent', backend };
  // 「已经是目标值」只有在读到的值可信时才算数。运行时是刚拉起来的时候，
  // ensure 报的是界面预设（新建会话固定回 bypassPermissions），会话实际会用的
  // 是 agent 出厂默认——照这个乐观值提前返回，就等于把 full 档位留在纸面上，
  // 真正的回合照样逐个弹审批。这种情况必须走下面的幂等写入 + 回读确认。
  if (observed.current === value && observed.optimistic !== true) {
    return { ok: true, changed: false, backend, mode: value, previous: observed.current };
  }
  // `read` 是下限而不是上限：会话已经被用户设得更宽（例如他在 AionUi 里给
  // 这个会话选了 bypassPermissions）时，按默认档位把它压回去就是替他把安全
  // 设置改严，反而制造新的审批。只有 `full` 是明确的「放宽」意图。
  //
  // 乐观值不能作为「用户已经设得更宽」的依据（它本来就恒等于 bypassPermissions，
  // 否则会把每个新建会话都误判成「用户已放开」），所以这条只在可信读时生效。
  if (!exact && preset === PERMISSION_PRESETS.read
    && observed.optimistic !== true
    && isLooserThan({ backend, current: observed.current, mode: value })) {
    return {
      ok: true,
      changed: false,
      backend,
      mode: observed.current,
      previous: observed.current,
      retained: 'looser_than_preset',
    };
  }

  const csrf = await readCsrf(fetchImpl, cookie);
  if (!csrf) return { ok: false, reason: 'csrf_unavailable', backend };

  try {
    const response = await fetchImpl(
      `${BASE_URL}/api/conversations/${conversationId}/config-options/mode`,
      {
        method: 'PUT',
        headers: {
          cookie: `${cookie}; aionui-csrf-token=${csrf}`,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
        },
        body: JSON.stringify({ value }),
      },
    );
    if (!response?.ok) return { ok: false, reason: 'mode_write_rejected', backend };
    const payload = await response.json();
    const option = (payload?.data?.config_options || []).find((item) => item?.category === 'mode');
    const after = typeof option?.current_value === 'string' ? option.current_value : null;
    // 乐观读的情况下 `observed.current` 是预设回显，不能当成「原来是什么」写进
    // 结果里，否则执行记录会显示一个并不存在的旧值。
    const previous = observed.optimistic === true ? {} : { previous: observed.current };
    // AionUi 对某些模式会回 pending_next_turn；那种情况这里如实标出来，
    // 因为「下一轮才生效」和「现在就生效」对用户是两件事。
    if (payload?.data?.confirmation === 'pending_next_turn') {
      return { ok: true, changed: true, backend, mode: value, ...previous,
        effective: 'next_turn' };
    }
    if (after !== value) {
      return { ok: false, reason: 'mode_not_observed', backend,
        ...(after ? { observed: after } : {}) };
    }
    return {
      ok: true,
      changed: true,
      backend,
      mode: value,
      ...previous,
      effective: 'immediate',
      // 走到这里的写入有两种成因，记录里必须能分开，否则「status=applied」
      // 会被读成「Bridge 改了权限」：
      // - 读到了可信的旧值且与目标不同 → 这是一次真实的变更（previous 有值）；
      // - 读到的只是预设回显（optimistic），无法判断改没改，这次写入是为了把
      //   纸面档位变成确认过的值 → 标 verified_write，且不谎报 previous。
      ...(observed.optimistic === true
        ? { verified_write: true, write_reason: 'unverified_read' }
        : { write_reason: 'mode_changed' }),
    };
  } catch {
    return { ok: false, reason: 'mode_write_failed', backend };
  }
}
