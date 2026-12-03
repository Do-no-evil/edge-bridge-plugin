import { lstat, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';

// 只读本地 AionUi 桌面端已配对会话，取「界面里真实存在」的对话与项目名。
// 候选列表过去完全由任务历史拼出，导致列出早已删除的会话，且名字是把
// project_key 的 slug 拆成人话，与 AionUi 侧边栏对不上。
const BASE_URL = 'http://127.0.0.1:25808';
const ALLOWED_COOKIES = new Set(['aionui-webhost-session', 'aionui-session']);
const CONTROL_OR_SEPARATOR = /[\u0000-\u001f\u007f;,]/u;
const MAX_CONVERSATIONS = 200;
const PROJECT_CACHE_MS = 60_000;

const projectNames = new Map();

function pathMatches(cookiePath, requestPath) {
  if (cookiePath === requestPath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}

async function privateStoreReady(store) {
  if (typeof store?.filePath !== 'string' || !store.filePath) return false;
  const directory = path.dirname(store.filePath);
  let directoryInfo;
  try {
    directoryInfo = await lstat(directory);
  } catch {
    return false;
  }
  if (!directoryInfo.isDirectory() || (directoryInfo.mode & 0o7777) !== 0o700) return false;
  let fileInfo;
  try {
    fileInfo = await lstat(store.filePath);
  } catch {
    return false;
  }
  return fileInfo.isFile() && (fileInfo.mode & 0o7777) === 0o600;
}

function makeCookieHeader(session, requestPath) {
  if (session?.version !== 1 || !Array.isArray(session.cookies)) return null;
  const now = Date.now();
  const cookies = session.cookies.filter((cookie) => {
    if (!ALLOWED_COOKIES.has(cookie?.name)
      || typeof cookie.value !== 'string'
      || typeof cookie.path !== 'string'
      || !cookie.path.startsWith('/')
      || CONTROL_OR_SEPARATOR.test(cookie.value)
      || CONTROL_OR_SEPARATOR.test(cookie.path)
      || cookie.secure !== false
      || !(cookie.expiresAt === null || Number.isFinite(cookie.expiresAt))) {
      return false;
    }
    return (cookie.expiresAt === null || cookie.expiresAt > now)
      && pathMatches(cookie.path, requestPath);
  });
  const selected = new Map();
  for (const cookie of cookies.sort((a, b) => b.path.length - a.path.length)) {
    if (!selected.has(cookie.name)) selected.set(cookie.name, cookie);
  }
  if ([...ALLOWED_COOKIES].some((name) => !selected.has(name))) return null;
  return [...selected.values()].map(({ name, value }) => `${name}=${value}`).join('; ');
}

// 长文本按字符截断并加省略号；含有控制字符才判非法（那些不是正常标题）。
function clipText(value, max) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/**
 * `file://` URI → 本机绝对路径。解码要按路径段来：`~/.aionui` 是符号链接，
 * 它底下的临时项目目录里带用户 ID，路径本身没有需要转义的字符；但普通项目
 * 可能带中文（`~/Documents/工作总结`），整体 `decodeURIComponent` 一旦遇到
 * 非法 `%` 序列就会抛错，把一条本来可用的项目当成没有目录。
 */
function workspaceFromUri(value) {
  if (typeof value !== 'string' || !value.startsWith('file://')) return null;
  const raw = value.slice('file://'.length);
  let decoded;
  try { decoded = decodeURIComponent(raw); } catch { decoded = raw; }
  if (!decoded.startsWith('/')) return null;
  if (decoded.length > 1 && decoded.endsWith('/')) decoded = decoded.slice(0, -1);
  if (/[\u0000-\u001f\u007f]/u.test(decoded)) return null;
  return decoded;
}

function safeText(value, max) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  return trimmed;
}

// AionUi 用 401/403 拒绝本地配对凭据。这跟「没配对」是两回事：本地有配对
// 文件，但 AionUi 那边已经认不出它了（重新配对过、网页端 session 过期、
// Core JWT 的 session_generation 被顶掉）。处置方式也不同——前者要重新配对，
// 后者只需要点一次刷新。过去两种情况都被压成 `not_paired`，弹窗只能说
// 「读不到侧边栏」，用户无从下手。
export const AIONUI_SESSION_STALE = 'aionui_session_stale';

async function fetchJson(fetchImpl, route, cookie) {
  let response;
  try {
    response = await fetchImpl(`${BASE_URL}${route}`, {
      method: 'GET',
      headers: { Cookie: cookie, Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    return { status: 0, payload: null };
  }
  const status = Number(response?.status) || 0;
  if (status !== 200) return { status, payload: null };
  try {
    return { status, payload: await response.json() };
  } catch {
    return { status, payload: null };
  }
}

function readFailureReason(status) {
  if (status === 401 || status === 403) return AIONUI_SESSION_STALE;
  return status === 0 ? 'unavailable' : 'invalid_response';
}

async function getJson(fetchImpl, route, cookie) {
  return (await fetchJson(fetchImpl, route, cookie)).payload;
}

async function projectName(fetchImpl, cookie, projectId) {
  if (typeof projectId !== 'string' || !/^project_[A-Za-z0-9-]{1,80}$/u.test(projectId)) return null;
  const cached = projectNames.get(projectId);
  if (cached && cached.at > Date.now() - PROJECT_CACHE_MS) return cached.name;
  const payload = await getJson(fetchImpl, `/api/projects/${encodeURIComponent(projectId)}`, cookie);
  const name = safeText(payload?.data?.name, 80) || safeText(payload?.data?.display_name, 80);
  if (name) projectNames.set(projectId, { name, at: Date.now() });
  return name || null;
}

/**
 * 返回 AionUi 当前真实存在的对话（含项目名）。
 * 任一环节不可用时返回 available:false，调用方据此退回“仅按任务历史”的行为，
 * 绝不能把“读不到”误当成“对话都被删了”。
 */
export async function listPairedAionUiConversations({
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
  withProjectNames = true,
} = {}) {
  try {
    if (!await privateStoreReady(store)) return { available: false, reason: 'not_paired' };
    const session = await store.load();
    if (!session) return { available: false, reason: 'not_paired' };

    const route = `/api/conversations?limit=${MAX_CONVERSATIONS}`;
    const cookie = makeCookieHeader(session, '/api/conversations');
    if (!cookie) return { available: false, reason: 'not_paired' };

    const { status, payload } = await fetchJson(fetchImpl, route, cookie);
    const items = payload?.data?.items;
    if (!Array.isArray(items)) return { available: false, reason: readFailureReason(status) };

    const conversations = [];
    for (const item of items) {
      const id = safeText(item?.id, 64);
      const name = safeText(item?.name, 120);
      if (!id || !/^[A-Za-z0-9_-]{4,100}$/u.test(id) || !name) continue;
      const projectId = typeof item?.project_id === 'string' ? item.project_id : null;
      const pName = withProjectNames && projectId
        ? await projectName(fetchImpl, cookie, projectId) : null;
      conversations.push({
        id,
        name,
        project_id: projectId,
        project_name: pName,
        assistant_name: safeText(item?.assistant?.name, 80),
        modified_at: Number.isFinite(item?.modified_at) ? item.modified_at : null,
      });
    }
    return { available: true, conversations };
  } catch {
    // 不把文件、网络或解析错误外泄，统一视为不可用。
    return { available: false, reason: 'unavailable' };
  }
}

/**
 * 返回用户当前能在 AionUi 侧边栏看到的全部对话，按项目分组，含 Team。
 *
 * 与 listPairedAionUiConversations 的区别：那个是「扁平全量列表」，只用来过滤
 * 任务历史里是否还有效；这个是「界面上真实可见的结构」，用来当候选来源。
 * 只列 /api/conversations 会漏掉 Team（Team 由 /api/sidebar 提供），
 * 而且会把用户已经归档的对话也算进来。
 *
 * 三条硬规则，都是实测踩出来的：
 * 1. `/api/sidebar` 默认就过滤 `archived_at IS NULL`——归档会话不会出现在这里。
 *    所以「侧边栏没有」既可以表示已归档，也可以表示已删除，调用方不能把两者混为一谈。
 * 2. 同一个会话会同时出现在 `pinned` / `chats` / `project` 几个分组里，直接平铺会
 *    得到重复条目。这里按 id 去重，并优先保留带项目上下文的那个（它有 workspace）。
 * 3. Team 不是单个对话，不能当绑定目标；但也不能像过去那样直接丢掉——用户界面里
 *    看得见它，列表里没有就又是「两边对不上」。单独用 teams 字段返回。
 */
export async function listPairedAionUiSidebar({
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  try {
    if (!await privateStoreReady(store)) return { available: false, reason: 'not_paired' };
    const session = await store.load();
    if (!session) return { available: false, reason: 'not_paired' };

    const route = '/api/sidebar';
    const cookie = makeCookieHeader(session, route);
    if (!cookie) return { available: false, reason: 'not_paired' };

    const { status, payload } = await fetchJson(fetchImpl, route, cookie);
    const groups = payload?.data?.groups;
    if (!Array.isArray(groups)) return { available: false, reason: readFailureReason(status) };

    const projects = [];
    const projectIds = new Set();
    const conversations = [];
    const byId = new Map();
    const teams = [];
    const teamIds = new Set();
    let duplicates = 0;

    for (const group of groups) {
      // 分组信息可能在 group.scope 里，也可能直接摊在 group 上；两种都认。
      const scope = group?.scope && typeof group.scope === 'object' ? group.scope : group;
      if (!scope || typeof scope !== 'object') continue;
      const isProject = scope.type === 'project';
      const projectId = isProject && typeof scope.project_id === 'string' ? scope.project_id : null;
      const projectName = isProject ? safeText(scope.name, 80) : null;
      // 项目工作目录：`file://` URI 解成绝对路径；已经是绝对路径的原样用。
      // 解不出来就当没有——不把 `file:///...` 这种串当成目录往下传。
      const declared = isProject && typeof scope.workspace === 'string' ? scope.workspace : null;
      const workspace = declared === null ? null
        : declared.startsWith('file://') ? workspaceFromUri(declared)
          : (declared.startsWith('/') ? declared : null);
      if (isProject && projectId && projectName && !projectIds.has(projectId)) {
        projectIds.add(projectId);
        projects.push({ project_id: projectId, project_name: projectName, workspace });
      }
      for (const item of Array.isArray(group?.items) ? group.items : []) {
        if (item?.type === 'team') {
          // Team 单独收集：它有 team_id，没有可绑定的会话 ID。
          const entry = item.team && typeof item.team === 'object' ? item.team : item;
          const teamId = safeText(entry?.team_id ?? entry?.id ?? item?.team_id, 64);
          if (!teamId || teamIds.has(teamId)) continue;
          const members = Array.isArray(entry?.member_conversation_ids)
            ? entry.member_conversation_ids.filter((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{4,100}$/u.test(id))
            : [];
          teamIds.add(teamId);
          teams.push({
            team_id: teamId,
            name: safeText(entry?.name, 120),
            project_id: projectId,
            project_name: projectName,
            member_conversation_ids: members,
          });
          continue;
        }
        if (item?.type !== 'conversation') continue;
        const entry = item.conversation;
        const id = safeText(entry?.id, 64);
        // 会话名常常就是用户发的第一段 prompt：实测有一条 10102 字符。过去
        // safeText(name,120) 直接把它判成非法、返回 null，于是这条会话在列表里
        // 没有名字。名字是给人看的，截断就行，不该因为它长而丢掉。
        const name = clipText(entry?.name, 80);
        if (!id || !/^[A-Za-z0-9_-]{4,100}$/u.test(id) || !name) continue;
        const backend = safeText(entry?.extra?.backend, 32);
        const record = {
          id,
          name,
          project_id: projectId || (typeof entry?.project_id === 'string' ? entry.project_id : null),
          project_name: projectName,
          // 会话自己的 extra.backend 才是实际执行的 Agent，比项目名更可信。
          backend,
          agent_id: safeText(entry?.extra?.agent_id, 32),
          assistant_name: safeText(entry?.assistant?.name, 80),
          workspace: safeText(entry?.extra?.workspace, 400),
          // Team 成员的会话在元数据里带 teamId。它不是普通可绑定会话，
          // 调用方据此把它归到 Team，而不是混进普通候选。
          team_id: safeText(entry?.extra?.teamId, 64),
          modified_at: Number.isFinite(entry?.modified_at) ? entry.modified_at : null,
        };
        const existing = byId.get(id);
        if (existing) {
          duplicates += 1;
          // 置顶/最近分组里的条目没有项目上下文；项目分组里的才有 workspace。
          // 谁信息更全就保留谁。
          if (record.project_id && !existing.project_id) {
            byId.set(id, { ...record, name: record.name || existing.name });
            const index = conversations.findIndex((item) => item.id === id);
            if (index >= 0) conversations[index] = byId.get(id);
          }
          continue;
        }
        byId.set(id, record);
        conversations.push(record);
      }
    }
    return { available: true, projects, conversations, teams, duplicates };
  } catch {
    return { available: false, reason: 'unavailable' };
  }
}

export function resetProjectNameCache() {
  projectNames.clear();
  resetProjectDirectoryCache();
}

// ---------------------------------------------------------------------------
// 项目目录：AionUi 里全部项目，包括一个会话都没有的。
//
// 为什么不能靠 `/api/sidebar`：侧边栏是按「可见会话」聚合出来的分组，一个刚
// 建好、还没开过会话的项目根本不会产生 project 分组。实测新建
// claude-temp-9f6bc698（kind=temp）之后，侧边栏一个分组都没有，Bridge 的
// `/v1/projects` 因此完全看不到它——这是「用户在 AionUi 新建项目、插件里
// 找不到」的直接原因，不是某个项目名字的问题。
//
// AionCore 也没有“列出全部项目”的 HTTP 路由（只有 `GET /api/projects/{id}`
// 单条详情，没有 `GET /api/projects`），所以唯一能看到空项目的地方就是它自己
// 的 SQLite。这里按 aioncore 内嵌的权威 SQL 只读查询（projects ⋈
// project_explorer(role='workspace') ⋈ folders），并用 `/api/auth/user` 拿到
// 当前登录用户 ID 做范围限定。
//
// 硬约束：
// - 只读。`readOnly: true` 打开，绝不写 AionUi 的库。
// - 用户范围必须来自 AionUi 自己（`/api/auth/user`）。拿不到就返回
//   available:false，绝不猜一个用户 ID——猜错会把别人的项目当成本人的。
// - 读不到就如实不可用，由调用方退回侧边栏结果并说明「只能看到有会话的项目」。
const PROJECT_CACHE_MS_LOCAL = 5_000;
let projectDirectoryCache = null;

function resetProjectDirectoryCache() {
  projectDirectoryCache = null;
}

/** AionUi 桌面端数据库的默认位置（aioncore 自己用的 `aionui-backend.db`）。 */
function defaultAionUiDatabasePaths() {
  const home = os.homedir();
  const candidates = [
    process.env.AIONUI_DB_PATH,
    path.join(home, 'Library', 'Application Support', 'AionUi', 'aionui', 'aionui-backend.db'),
    path.join(home, '.config', 'AionUi', 'aionui', 'aionui-backend.db'),
    path.join(home, '.local', 'share', 'AionUi', 'aionui', 'aionui-backend.db'),
    path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'AionUi', 'aionui', 'aionui-backend.db'),
  ].filter((item) => typeof item === 'string' && item);
  return [...new Set(candidates)];
}

function currentUserId(payload) {
  // aioncore 返回 `{ success, user: { id, username } }`；只认这个形状，不猜。
  const id = payload?.user?.id ?? payload?.data?.user?.id;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{4,100}$/u.test(id)) return null;
  return id;
}

function workspaceFromRow(row) {
  // resource_uri 保留用户输入的大小写；resource_canonical 是 aioncore 的小写
  // 规范化形式。派发与白名单比对都用前者，读不到才退回后者。
  for (const value of [row?.workspace_uri, row?.workspace_canonical]) {
    const decoded = workspaceFromUri(value);
    if (decoded) return decoded;
  }
  return null;
}

/**
 * 与 aioncore 内嵌的权威查询同一条 SQL（见 crates/aionui-db 的 sqlite_project）。
 * 会话计数与原 SQL 无关，是为弹窗判断「这个项目能不能直接绑」补的，只读。
 */
const PROJECT_LIST_SQL = `
SELECT p.project_id AS project_id, p.name AS name, p.kind AS kind,
       p.created_at AS created_at,
       f.resource_canonical AS workspace_canonical, f.resource_uri AS workspace_uri,
       (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.project_id) AS conversation_count,
       (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.project_id
          AND c.archived_at IS NOT NULL) AS archived_conversation_count,
       (SELECT MAX(c.updated_at) FROM conversations c WHERE c.project_id = p.project_id) AS last_activity_at
FROM projects p
LEFT JOIN project_explorer pe ON pe.project_id = p.project_id AND pe.role = 'workspace'
LEFT JOIN folders f ON f.folder_id = pe.folder_id
WHERE p.user_id = ?
ORDER BY p.created_at ASC`;

// Team 在 AionUi 里也有一条 projects 记录（teams.project_id 指向它）。它出现在
// 项目列表里是对的——用户就是在那个项目下建的 Team——但绝不能当成普通项目：
// Team 的运行单元是多个成员会话，绑定单个会话没有意义。
const TEAM_LIST_SQL = `
SELECT id, name, project_id, archived_at FROM teams WHERE user_id = ?`;

/**
 * 会话行，用来把「项目里有哪些会话」也从同一个只读库读出来。
 *
 * 为什么不只靠侧边栏：`/api/sidebar` 需要有效的桌面端 HTTP 身份；身份失效时
 * 侧边栏是空的，而库里的会话还在。项目列表能读到、会话列表读不到，弹窗就会
 * 变成「有项目但一个会话都没有」——这正是用户看到的形态之一。
 * `extra` 是 AionUi 自己存的 JSON，里面有 `backend`、`workspace`、`teamId`。
 */
const CONVERSATION_LIST_SQL = `
SELECT c.id AS id, c.name AS name, c.project_id AS project_id, c.extra AS extra,
       c.type AS type, c.updated_at AS updated_at, c.archived_at AS archived_at
FROM conversations c
WHERE c.user_id = ?`;

function parseConversationExtra(extra) {
  if (typeof extra !== 'string' || !extra.startsWith('{')) return {};
  try {
    const parsed = JSON.parse(extra);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 读 AionUi 全部项目（含零会话项目）。
 *
 * 返回 `{ available:true, user_id, projects:[{project_id,name,kind,created_at,
 * workspace,conversation_count,archived_conversation_count,team}] }`。
 * 任何一环读不到都返回 `available:false`，调用方据此退回侧边栏并说明局限。
 */
export async function listPairedAionUiProjects({
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
  databasePaths = defaultAionUiDatabasePaths(),
  openDatabase = null,
  cacheMs = PROJECT_CACHE_MS_LOCAL,
  now = () => Date.now(),
} = {}) {
  if (projectDirectoryCache && projectDirectoryCache.at > now() - cacheMs) {
    // 缓存命中要如实标出来。弹窗遇到「刚在 AionUi 里新建了项目却看不到」时，
    // 需要能区分「这是几秒前的缓存」和「真的读不到」——两者的下一步动作不同。
    return {
      ...projectDirectoryCache.value,
      cache_hit: true,
      read_at: new Date(projectDirectoryCache.at).toISOString(),
    };
  }
  const cache = (value) => {
    const at = now();
    projectDirectoryCache = { at, value };
    return { ...value, cache_hit: false, read_at: new Date(at).toISOString() };
  };
  try {
    if (!await privateStoreReady(store)) return { available: false, reason: 'not_paired' };
    const session = await store.load();
    if (!session) return { available: false, reason: 'not_paired' };

    const route = '/api/auth/user';
    const cookie = makeCookieHeader(session, route);
    if (!cookie) return { available: false, reason: 'not_paired' };
    const me = await getJson(fetchImpl, route, cookie);
    let userId = currentUserId(me);

    let file = null;
    for (const candidate of databasePaths) {
      try {
        const info = await stat(candidate);
        if (info.isFile()) { file = candidate; break; }
      } catch {}
    }

    let database = null;
    let databaseFailed = false;
    try {
      database = file
        ? (openDatabase ? await openDatabase(file) : await openReadOnlyDatabase(file))
        : null;
    } catch {
      // 库存在但打不开（被锁、schema 变更、node:sqlite 不可用）：这是「库不可读」，
      // 不是「整个项目目录不可用」——调用方要能分开说。
      databaseFailed = true;
    }
    try {
      // HTTP 拿不到当前用户时（老版本没有 /api/auth/user，或这条路由临时失败），
      // 退回库里的用户表——但只接受「恰好一个非系统用户」这种无歧义的情形。
      // 0 个或多个都拒绝：那说明无法确定这些项目属于谁，猜错会把别人的项目
      // 当成用户的。
      if (!userId && database) userId = await soleDatabaseUser(database);
      // 「读不到当前用户」和「项目列表为空」是两件事，绝不能混成后者。
      if (!userId) return cache({ available: false, reason: 'user_unknown' });
      if (!file) return cache({ available: false, reason: 'database_missing' });
      if (databaseFailed || !database) return cache({ available: false, reason: 'database_unavailable' });
      const rows = typeof database.listProjects === 'function'
        ? await database.listProjects(userId)
        : database.prepare(PROJECT_LIST_SQL).all(userId);
      if (!Array.isArray(rows)) return cache({ available: false, reason: 'database_unavailable' });
      const teams = (() => {
        try {
          const teamRows = database.prepare(TEAM_LIST_SQL).all(userId);
          return Array.isArray(teamRows) ? teamRows : [];
        } catch {
          return [];
        }
      })();
      const teamByProject = new Map();
      for (const team of teams) {
        const projectId = typeof team?.project_id === 'string' ? team.project_id : null;
        if (!projectId) continue;
        const archived = Number.isFinite(team?.archived_at);
        const previous = teamByProject.get(projectId);
        // 同一项目下可能既有在用的 Team 也有归档的；只要有一个没归档就按 Team 展示。
        if (!previous || (previous.archived && !archived)) {
          teamByProject.set(projectId, {
            team_id: safeText(team.id, 80),
            name: safeText(team.name, 120),
            archived,
          });
        }
      }
      // 会话也从同一个库读，只取 AionUi 自己写的元数据。`extra.backend` 是
      // Agent 归属的唯一可靠来源；没有它就标 null，绝不按项目名或会话名去猜。
      // 读不到会话表不算项目目录失败——项目列表仍然有效，只是「这个项目里
      // 有哪些会话」这一层缺失，如实标 conversations_available:false。
      let conversations = null;
      try {
        const rows = database.prepare(CONVERSATION_LIST_SQL).all(userId);
        if (Array.isArray(rows)) {
          conversations = rows
            .filter((row) => safeText(row?.id, 80) && safeText(row?.project_id, 100))
            .map((row) => {
              const extra = parseConversationExtra(row.extra);
              return {
                aionui_conversation_id: safeText(row.id, 80),
                conversation_name: safeText(row.name, 200),
                project_id: safeText(row.project_id, 100),
                agent: ['codex', 'claude'].includes(extra.backend) ? extra.backend : null,
                raw_backend: safeText(extra.backend, 40),
                workspace: safeText(extra.workspace, 900),
                team_id: safeText(extra.teamId, 80),
                type: safeText(row.type, 40),
                updated_at: Number.isFinite(row.updated_at) ? row.updated_at : null,
                archived: Number.isFinite(row.archived_at),
              };
            });
        }
      } catch {
        conversations = null;
      }
      const projects = rows
        .filter((row) => safeText(row?.project_id, 100) && safeText(row?.name, 200))
        .map((row) => {
          const workspace = workspaceFromRow(row);
          const team = teamByProject.get(row.project_id) || null;
          return {
            project_id: safeText(row.project_id, 100),
            name: safeText(row.name, 200),
            kind: safeText(row.kind, 40) || 'unknown',
            created_at: Number.isFinite(row.created_at) ? row.created_at : null,
            workspace,
            workspace_uri: safeText(row.workspace_uri, 600),
            conversation_count: Number.isFinite(row.conversation_count) ? row.conversation_count : null,
            archived_conversation_count: Number.isFinite(row.archived_conversation_count)
              ? row.archived_conversation_count : null,
            // 最近一次会话活动时间。分类要用它判断「这个项目还在用吗」——
            // 不能用名字里有没有 `temp` 来判断，那只是 AionUi 内部命名。
            last_activity_at: Number.isFinite(row.last_activity_at) ? row.last_activity_at : null,
            // Team 与普通项目分开标识：前端据 team 字段单独展示，不混进可建会话的项目。
            team,
          };
        });
      return cache({
        available: true,
        user_id: userId,
        source: 'aionui_database',
        projects,
        teams,
        // 会话是否也来自同一个库。false 表示只能靠侧边栏，弹窗要说明这一点。
        conversations_available: Array.isArray(conversations),
        conversations: conversations || [],
      });
    } finally {
      try { database?.close?.(); } catch {}
    }
  } catch {
    return { available: false, reason: 'unavailable' };
  }
}

async function openReadOnlyDatabase(file) {
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(file, { readOnly: true });
}

/**
 * 库里恰好只有一个非系统用户时返回它，否则 null。
 *
 * 只在这一种无歧义的情形下使用：多用户库里「当前用户是谁」必须来自 AionUi
 * 自己的会话（`/api/auth/user`），不能从“项目最多的是谁”这种猜测推出来。
 */
async function soleDatabaseUser(database) {
  try {
    const rows = database.prepare(
      "SELECT id FROM users WHERE id <> 'system_default_user'",
    ).all();
    if (!Array.isArray(rows) || rows.length !== 1) return null;
    const id = rows[0]?.id;
    return typeof id === 'string' && /^[A-Za-z0-9_-]{4,100}$/u.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * 按会话 ID 读取 AionUi 会话详情里的身份字段（Agent、agent_id、工作目录）。
 *
 * 存在的理由：侧边栏只列「界面里当前可见」的会话。用户把会话归档后它就从
 * `/api/sidebar` 消失，但会话本身、它的 Agent 归属都没变，会话详情接口照样能读。
 * 只信侧边栏会把「已归档但仍可派发」的绑定误判成身份无法确认。
 *
 * 这里只做只读读取，不推断：详情里没有 backend 就返回 backend:null，由调用方
 * 决定拒绝派发，绝不按项目名或会话名猜 Agent。
 */
export async function inspectPairedConversationIdentities({
  conversationIds = [],
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  const ids = [...new Set(conversationIds.filter((id) => typeof id === 'string'
    && /^[A-Za-z0-9_-]{4,100}$/u.test(id)))].slice(0, 200);
  if (ids.length === 0) return { available: true, conversations: [] };
  try {
    if (!await privateStoreReady(store)) return { available: false, reason: 'not_paired' };
    const session = await store.load();
    if (!session) return { available: false, reason: 'not_paired' };

    const conversations = [];
    for (const id of ids) {
      const route = `/api/conversations/${encodeURIComponent(id)}`;
      const cookie = makeCookieHeader(session, route);
      if (!cookie) return { available: false, reason: 'not_paired' };
      const payload = await getJson(fetchImpl, route, cookie);
      const detail = payload?.success === true ? payload.data : null;
      // ID 必须原样回显，否则这条详情不属于我们问的那个会话，不能拿来当身份。
      if (!detail || detail.id !== id) continue;
      const backend = safeText(detail?.extra?.backend, 32);
      const projectId = typeof detail?.project_id === 'string' ? detail.project_id : null;
      conversations.push({
        id,
        backend: backend === 'codex' || backend === 'claude' ? backend : null,
        agent_id: safeText(detail?.extra?.agent_id, 32),
        workspace: safeText(detail?.extra?.workspace, 400),
        project_id: projectId && /^project_[A-Za-z0-9-]{1,80}$/u.test(projectId) ? projectId : null,
        type: safeText(detail?.type, 32),
        // 标记来源，便于回传与诊断时区分「侧边栏看得见」和「侧边栏看不见但仍存在」。
        live: true,
      });
    }
    return { available: true, conversations };
  } catch {
    return { available: false, reason: 'unavailable' };
  }
}
