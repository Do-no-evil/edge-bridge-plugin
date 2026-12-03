import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * AionUi 原生会话目录的「范围授权」判据。
 *
 * 背景：AionUi 给普通会话自动建的工作目录是
 *   ~/.aionui/conversations/users/<userId>/<YYYY>/<MM>/<DD>/<backend>-temp-<convId>
 * 每新建一条会话就多一个新目录，逐个加进 `allowedWorkspaceRoots` 是打地鼠。
 * 用户要的是「一次授权这个用户的会话目录范围」，不是逐个目录批，也不是放开
 * 整个家目录。
 *
 * 这个模块只回答一个问题：某条路径是否落在那次授权覆盖的范围内。它不写配置、
 * 不读 AionUi 身份——授权动作在 `workspace-allowlist.mjs`，那里才核验配对用户
 * 与真实会话归属。
 *
 * 边界（逐条有测试）：
 * - 只认 `<...>/conversations/users/<uid>/<YYYY>/<MM>/<DD>/<claude|codex>-temp-<id>`
 *   这一种形状；深度、日期段、后端名、会话号格式全部固定。
 * - 用户 ID 必须与授权时配对到的用户一致。
 * - 按真实路径判定：工作目录的 realpath 必须落在授权时记下的真实根内，且真实
 *   相对路径与字面相对路径完全相同。任何一层是指向区外的符号链接都会让两者
 *   不一致而被拒。
 * - 授权时记下的真实根必须仍然是同一个 `<uid>` 目录；根被重新指向别处即失效。
 * - 根固定为 `.../conversations/users/<uid>`，不可能是家目录或文件系统根。
 */

const USER_ID = /^[A-Za-z0-9_-]{4,100}$/u;
const YEAR = /^\d{4}$/u;
const MONTH = /^(?:0[1-9]|1[0-2])$/u;
const DAY = /^(?:0[1-9]|[12]\d|3[01])$/u;
const CONVERSATION_DIR = /^(claude|codex)-temp-([A-Za-z0-9_-]{4,100})$/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;

/**
 * AionUi 的配对用户 ID（`user_01a1…`）与它建目录时用的名字（`01a1…`）只差一个
 * `user_` 前缀：实测 `~/.aionui/conversations/users/<目录名>` 里没有前缀。这里
 * 只做这一条确定性映射，不猜别的写法；映射结果不是合法目录名就返回 null。
 */
export function conversationDirUserName(userId) {
  if (typeof userId !== 'string' || !/^[A-Za-z0-9_-]{4,100}$/u.test(userId)) return null;
  const stripped = userId.replace(/^user_/u, '');
  return USER_ID.test(stripped) ? stripped : null;
}

/** 目录名 → 配对用户 ID。目录名可能带也可能不带 `user_` 前缀，两种都认。 */
function pairedUserIdFromDirName(dirUser) {
  return dirUser.startsWith('user_') ? dirUser : `user_${dirUser}`;
}

/**
 * 解析 AionUi 自动创建的会话工作目录。
 *
 * 返回 `{ path, user_id, root, backend, conversation_id, tail }`；形状不符一律
 * 返回 null。`path.resolve(value) !== value` 这一条同时挡掉 `..`、重复分隔符和
 * 末尾斜杠——授权与判定都只接受规范形式，不做「差不多也算」的宽松匹配。
 */
export function parseAionUiConversationDir(value) {
  if (typeof value !== 'string') return null;
  const dir = value.trim();
  if (!dir || CONTROL.test(dir)) return null;
  if (!path.isAbsolute(dir)) return null;
  if (path.resolve(dir) !== dir) return null;
  const segments = dir.split(path.sep).filter((part, index) => index > 0 || part !== '');
  if (segments.length < 8) return null;
  const n = segments.length;
  const leaf = segments[n - 1];
  const day = segments[n - 2];
  const month = segments[n - 3];
  const year = segments[n - 4];
  const userId = segments[n - 5];
  const users = segments[n - 6];
  const conversations = segments[n - 7];
  if (conversations !== 'conversations' || users !== 'users') return null;
  if (!USER_ID.test(userId)) return null;
  if (!YEAR.test(year) || !MONTH.test(month) || !DAY.test(day)) return null;
  const match = CONVERSATION_DIR.exec(leaf);
  if (!match) return null;
  const rootSegments = segments.slice(0, n - 4);
  if (rootSegments.length < 4) return null;
  return {
    path: dir,
    // 目录里的名字（`01a1…`），与 AionUi 的配对用户 ID（`user_01a1…`）差一个前缀。
    dir_user: userId,
    user_id: pairedUserIdFromDirName(userId),
    root: path.join(path.sep, ...rootSegments),
    backend: match[1],
    conversation_id: match[2],
    tail: segments.slice(n - 4).join(path.sep),
  };
}

/** 真实根必须恰好停在 `<...>/conversations/users/<uid>`，不接受家目录或更浅的路径。 */
export function isPinnedScopeRoot(realRoot, userId) {
  if (typeof realRoot !== 'string' || !realRoot || !path.isAbsolute(realRoot)) return false;
  if (path.resolve(realRoot) !== realRoot) return false;
  const dirUser = conversationDirUserName(userId);
  if (!dirUser) return false;
  if (realRoot === path.parse(realRoot).root || realRoot === os.homedir()) return false;
  const parts = realRoot.split(path.sep).filter(Boolean);
  if (parts.length < 4) return false;
  return parts[parts.length - 1] === dirUser
    && parts[parts.length - 2] === 'users'
    && parts[parts.length - 3] === 'conversations';
}

/**
 * 这条工作目录是否被范围授权覆盖。
 *
 * 纯判定，不写盘、不改状态；配置里没有 scope 就一律 false，外部自定义目录仍走
 * `allowedWorkspaceRoots`。
 */
export function conversationScopeCovers(scope, workspace) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return false;
  if (scope.version !== 1) return false;
  const userId = scope.user_id;
  if (typeof scope.root !== 'string' || !scope.root || !path.isAbsolute(scope.root)) return false;
  if (!isPinnedScopeRoot(scope.real_root, userId)) return false;
  const parsed = parseAionUiConversationDir(workspace);
  if (!parsed || parsed.user_id !== userId) return false;

  let currentRoot;
  let currentWorkspace;
  try {
    currentRoot = fs.realpathSync(scope.root);
    currentWorkspace = fs.realpathSync(parsed.path);
  } catch {
    return false;
  }
  // 授权后根被换成指向别处的链接：授权失效，不再解释成「同一个范围」。
  if (currentRoot !== scope.real_root) return false;
  const relative = path.relative(scope.real_root, currentWorkspace);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return false;
  }
  // 真实相对路径必须与字面相对路径相同。目录里任何一层被替换成指向区外的符号
  // 链接，这两者就会不同；`~/.aionui` 本身是链接时两者仍然相同。
  return relative === parsed.tail;
}
