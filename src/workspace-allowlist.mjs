import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, readJsonSafe } from './util.mjs';
import { ROOT, resolvePath } from './config.mjs';
import { isPinnedScopeRoot, parseAionUiConversationDir } from './aionui-conversation-scope.mjs';

/**
 * 显式登记 / 撤销一个 AionUi 工作目录的派发授权。
 *
 * 为什么需要这个模块：Bridge 的派发白名单（`allowedWorkspaceRoots`）是安全
 * 边界，不能因为「用户在 AionUi 里建了个项目」就自动放宽。但用户的合法会话
 * 确实可能在白名单之外——AionUi 的临时项目落在 `~/.aionui/...`，普通项目落在
 * `~/Documents/...`。过去这些会话在扩展里只能看到「工作目录不在允许范围」，
 * 用户没有既不手工编辑配置、又不关闭白名单的授权入口。
 *
 * 这里提供的是一步明确的、由用户在终端里亲自执行的授权动作：先打印将要写入
 * 的绝对路径、真实路径和当前状态，只有带 `--yes` 才真正写盘。它不猜测、不
 * 批量授权、不接受 `/` 这种等于关闭白名单的根目录，也不改动任何其它配置项。
 */

const MIN_DEPTH = 2;

function defaultConfigFile() {
  return path.join(ROOT, 'bridge.config.json');
}

function normalizeTarget(dir) {
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('missing_directory');
  const trimmed = dir.trim();
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) throw new Error('invalid_directory');
  if (!path.isAbsolute(trimmed)) throw new Error('directory_must_be_absolute');
  const absolute = path.resolve(trimmed);
  if (absolute === path.parse(absolute).root) throw new Error('refusing_filesystem_root');
  if (absolute.split(path.sep).filter(Boolean).length < MIN_DEPTH) {
    throw new Error('refusing_shallow_directory');
  }
  return absolute;
}

function realOf(abs) {
  try {
    return fs.realpathSync(abs);
  } catch {
    return null;
  }
}

function describeTarget(abs) {
  // 授权的是用户写的那条路径（AionUi 报回来的工作目录就是它），所以不能悄悄
  // 换成真实路径——换了之后前缀比对就对不上了。但用户有权知道这条路径背后
  // 是哪个真实目录。
  const real = realOf(abs);
  let isDirectory = false;
  if (real) {
    try { isDirectory = fs.statSync(real).isDirectory(); } catch { isDirectory = false; }
  }
  return {
    path: abs,
    real_path: real,
    symlinked: Boolean(real && real !== abs),
    exists: Boolean(real && isDirectory),
  };
}

function readRawConfig(configFile) {
  if (!fs.existsSync(configFile)) throw new Error('config_missing');
  const raw = readJsonSafe(configFile, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config_unreadable');
  return raw;
}

function currentRoots(cfg) {
  return Array.isArray(cfg?.allowedWorkspaceRoots) ? cfg.allowedWorkspaceRoots.map((p) => resolvePath(p)) : [];
}

function covers(root, target) {
  const resolvedRoot = path.resolve(root);
  return target === resolvedRoot || target.startsWith(resolvedRoot + path.sep);
}

/** 只读预检：这条目录现在是否已被覆盖、授权时实际会写入什么。 */
export function inspectWorkspaceGrant(cfg, dir, { configFile = defaultConfigFile() } = {}) {
  const target = normalizeTarget(dir);
  const roots = currentRoots(cfg);
  const coveredBy = roots.find((root) => covers(root, target)) || null;
  return {
    ...describeTarget(target),
    config_file: configFile,
    allowed_workspace_roots: roots,
    already_allowed: coveredBy !== null,
    covered_by: coveredBy,
  };
}

/**
 * 写入授权。调用方必须先展示 `inspectWorkspaceGrant` 的结果并得到用户同意。
 *
 * 只追加不覆盖：已有的根目录原样保留。已经在覆盖范围内的目录不重复写入，
 * 但会如实返回 `already_allowed: true`，让调用方不要声称「刚刚授权」。
 */
export function grantWorkspaceRoot(cfg, dir, { configFile = defaultConfigFile() } = {}) {
  const inspection = inspectWorkspaceGrant(cfg, dir, { configFile });
  if (!inspection.exists) throw new Error('directory_missing');
  if (inspection.already_allowed) return { ...inspection, changed: false };
  const raw = readRawConfig(configFile);
  const existing = Array.isArray(raw.allowedWorkspaceRoots)
    ? raw.allowedWorkspaceRoots.filter((item) => typeof item === 'string' && item)
    : [];
  raw.allowedWorkspaceRoots = [...existing, inspection.path];
  atomicWriteJson(configFile, raw);
  return {
    ...inspection,
    allowed_workspace_roots: [...inspection.allowed_workspace_roots, inspection.path],
    changed: true,
  };
}

/**
 * AionUi 自动创建的会话目录：一次授权整个「这个用户的会话目录范围」。
 *
 * 逐个目录授权是打地鼠：AionUi 每新建一条普通会话就生成一个新的
 * `claude-temp-*` / `codex-temp-*` 目录，用户刚授权完又出现下一个。
 *
 * 这里写入的是范围，不是通配。写盘前必须同时满足：
 *  1. 配对用户已核验——`userId` 只能来自 AionUi 自己（`/api/auth/user` 或库里
 *     唯一的非系统用户），调用方不得凭空传；
 *  2. 会话归属已核验——`workspace` 必须是该用户在 AionUi 库/侧边栏里真实存在
 *     的一条会话的工作目录（由调用方查过再传进来；这里再验一遍形状）；
 *  3. 路径已规范化——必须是
 *     `<根>/conversations/users/<uid>/<YYYY>/<MM>/<DD>/<backend>-temp-<id>`，
 *     且真实相对路径与字面相对路径一致，即没有被符号链接改道。
 *
 * 记下的 `root` 固定为 `.../conversations/users/<uid>`，`real_root` 是它的真实
 * 路径；判定时（`conversationScopeCovers`）两者都要对得上，所以家目录、文件
 * 系统根、或事后被指向别处的根都不会成为授权。
 */
const SCOPE_KEY = 'aionuiConversationScope';

/**
 * 核验「哪个范围可以授权」：配对用户 + 真实会话归属 + 规范化路径。
 *
 * 三步缺一不可，任何一步失败都返回 `ok:false`，调用方不得继续写盘：
 *  1. `directory` 必须来自 AionUi 自己的读取（`listPairedAionUiProjects`），并
 *     且带 `user_id`；这里不接受调用方另传一个用户 ID。
 *  2. 锚点必须是该用户名下、形状合规的自动会话目录，然后由详情接口核验：ID
 *     原样回显、工作目录与列表一致。只信列表一行不算核验。
 *  3. 规范化路径由 `inspectConversationScopeGrant` 再验一遍，包括真实路径没有
 *     被符号链接改道。
 *
 * `inspectIdentities` 可注入，测试里不读本机 AionUi。
 */
export async function verifyConversationScopeAnchor({
  directory,
  inspectIdentities,
} = {}) {
  if (!directory || directory.available !== true) {
    return { ok: false, reason: directory?.reason || 'user_unknown' };
  }
  const userId = directory.user_id;
  if (typeof userId !== 'string' || !/^[A-Za-z0-9_-]{4,100}$/u.test(userId)) {
    return { ok: false, reason: 'user_unknown' };
  }
  const candidates = (Array.isArray(directory.conversations) ? directory.conversations : [])
    .map((item) => ({ item, parsed: parseAionUiConversationDir(item?.workspace) }))
    .filter(({ parsed }) => parsed && parsed.user_id === userId)
    .sort((a, b) => (Number(b.item.updated_at) || 0) - (Number(a.item.updated_at) || 0));
  if (candidates.length === 0) return { ok: false, reason: 'no_conversation_dir', user_id: userId };
  const { item: anchor, parsed } = candidates[0];

  const identities = await inspectIdentities({ conversationIds: [parsed.conversation_id] });
  if (!identities?.available) return { ok: false, reason: identities?.reason || 'identity_unavailable', user_id: userId };
  const identity = (identities.conversations || []).find((entry) => entry?.id === parsed.conversation_id);
  if (!identity) return { ok: false, reason: 'conversation_not_found', user_id: userId };
  if (identity.workspace !== anchor.workspace) {
    return { ok: false, reason: 'conversation_workspace_mismatch', user_id: userId };
  }
  return {
    ok: true,
    user_id: userId,
    workspace: anchor.workspace,
    conversation_id: parsed.conversation_id,
    backend: parsed.backend,
    source: 'aionui_database+conversation_detail',
  };
}

function scopeReport(scope, extra = {}) {
  return {
    version: 1,
    user_id: scope.user_id,
    root: scope.root,
    real_root: scope.real_root,
    backend: scope.backend,
    conversation_id: scope.conversation_id,
    conversation_workspace: scope.conversation_workspace,
    ...extra,
  };
}

/** 只读预检：会不会写、写到哪、覆盖谁。 */
export function inspectConversationScopeGrant({ userId, workspace, configFile = defaultConfigFile() } = {}) {
  if (typeof userId !== 'string' || !/^[A-Za-z0-9_-]{4,100}$/u.test(userId)) {
    throw new Error('paired_user_unverified');
  }
  const parsed = parseAionUiConversationDir(workspace);
  if (!parsed) throw new Error('not_an_aionui_conversation_dir');
  if (parsed.user_id !== userId) throw new Error('conversation_not_owned_by_paired_user');

  const rootReal = realOf(parsed.root);
  if (!rootReal) throw new Error('conversation_root_missing');
  let rootIsDirectory = false;
  try { rootIsDirectory = fs.statSync(rootReal).isDirectory(); } catch { rootIsDirectory = false; }
  if (!rootIsDirectory) throw new Error('conversation_root_missing');
  if (!isPinnedScopeRoot(rootReal, userId)) throw new Error('conversation_root_not_pinned');

  const workspaceReal = realOf(parsed.path);
  let workspaceIsDirectory = false;
  if (workspaceReal) {
    try { workspaceIsDirectory = fs.statSync(workspaceReal).isDirectory(); } catch { workspaceIsDirectory = false; }
  }
  if (!workspaceIsDirectory) throw new Error('conversation_workspace_missing');
  // 任何一层是指向区外的符号链接，真实相对路径就不再等于字面相对路径。
  if (path.relative(rootReal, workspaceReal) !== parsed.tail) throw new Error('conversation_workspace_escapes_scope');

  const raw = fs.existsSync(configFile) ? readRawConfig(configFile) : {};
  const existing = raw?.[SCOPE_KEY] && typeof raw[SCOPE_KEY] === 'object' ? raw[SCOPE_KEY] : null;
  const scope = {
    version: 1,
    user_id: userId,
    root: parsed.root,
    real_root: rootReal,
    backend: parsed.backend,
    conversation_id: parsed.conversation_id,
    conversation_workspace: parsed.path,
  };
  return {
    ...scopeReport(scope),
    config_file: configFile,
    scope_key: SCOPE_KEY,
    already_granted: Boolean(existing
      && existing.user_id === userId && existing.root === parsed.root
      && existing.real_root === rootReal),
    previous_user_id: typeof existing?.user_id === 'string' ? existing.user_id : null,
  };
}

/** 写入范围授权。调用方必须先把预检结果展示给用户并取得同意。 */
export function grantConversationScope({ userId, workspace, configFile = defaultConfigFile() } = {}) {
  const inspection = inspectConversationScopeGrant({ userId, workspace, configFile });
  if (inspection.already_granted) return { ...inspection, changed: false };
  const raw = readRawConfig(configFile);
  raw[SCOPE_KEY] = {
    version: 1,
    user_id: inspection.user_id,
    root: inspection.root,
    real_root: inspection.real_root,
    granted_at: new Date().toISOString(),
    anchor: {
      backend: inspection.backend,
      conversation_id: inspection.conversation_id,
      workspace: inspection.conversation_workspace,
    },
  };
  atomicWriteJson(configFile, raw);
  return { ...inspection, changed: true };
}

/** 撤销范围授权。外部目录的 `allowedWorkspaceRoots` 条目一条都不动。 */
export function revokeConversationScope({ configFile = defaultConfigFile() } = {}) {
  if (!fs.existsSync(configFile)) return { removed: false, scope: null };
  const raw = readRawConfig(configFile);
  if (!raw[SCOPE_KEY]) return { removed: false, scope: null };
  const previous = raw[SCOPE_KEY];
  delete raw[SCOPE_KEY];
  atomicWriteJson(configFile, raw);
  return {
    removed: true,
    scope: typeof previous?.user_id === 'string'
      ? { user_id: previous.user_id, root: previous.root || null }
      : null,
  };
}

/**
 * 撤销一条授权。只删与目标路径完全相同的条目；不删「覆盖了目标」的父目录——
 * 那会影响其它会话，必须由用户自己决定。撤销后如果某条已绑定会话因此越界，
 * 派发会在提交阶段拒绝对应任务，不会被静默放行。
 */
export function revokeWorkspaceRoot(cfg, dir, { configFile = defaultConfigFile() } = {}) {
  const target = normalizeTarget(dir);
  const raw = readRawConfig(configFile);
  const existing = Array.isArray(raw.allowedWorkspaceRoots) ? raw.allowedWorkspaceRoots : [];
  const kept = existing.filter((item) => typeof item !== 'string' || path.resolve(resolvePath(item)) !== target);
  if (kept.length === existing.length) {
    return { path: target, changed: false, removed: false, allowed_workspace_roots: currentRoots(cfg) };
  }
  raw.allowedWorkspaceRoots = kept;
  atomicWriteJson(configFile, raw);
  return { path: target, changed: true, removed: true, allowed_workspace_roots: kept.map((p) => resolvePath(p)) };
}
