import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AIONUI_SESSION_STALE,
  inspectPairedConversationIdentities,
  listPairedAionUiConversations,
  listPairedAionUiProjects,
  listPairedAionUiSidebar,
  resetProjectNameCache,
} from '../src/aionui-conversation-directory.mjs';

// 这条读取路径只为一个场景存在：用户把 AionUi 会话归档之后，/api/sidebar 不再
// 列出它，但会话本身和它的 Agent 归属都没变。派发解析器如果只信侧边栏，就会把
// 用户现有的绑定判成「身份无法确认」而拒绝派发。
//
// 这里守住两条：读到的身份必须来自 AionUi 详情元数据本身；读不到就如实返回
// 空结果，绝不按名字或项目推一个 Agent 出来。

function fakeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aionui-ident-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(dir, 0o700);
  const filePath = path.join(dir, 'session.json');
  fs.writeFileSync(filePath, '{}', { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
  const cookies = [
    { name: 'aionui-webhost-session', value: 'v1', path: '/', secure: false, expiresAt: null },
    { name: 'aionui-session', value: 'v2', path: '/', secure: false, expiresAt: null },
  ];
  return {
    filePath,
    async load() { return { version: 1, cookies }; },
  };
}

function fetchStub(details, seen = []) {
  return async (url) => {
    const id = decodeURIComponent(String(url).split('/api/conversations/')[1] || '');
    seen.push(id);
    const detail = details[id];
    if (!detail) return { status: 404, async json() { return {}; } };
    return { status: 200, async json() { return { success: true, data: detail }; } };
  };
}

test('reads agent identity from the conversation detail, not from any name', async (t) => {
  const store = fakeStore(t);
  const fetchImpl = fetchStub({
    ff1b64aa: {
      id: 'ff1b64aa',
      name: '随便什么名字',
      type: 'acp',
      project_id: 'project_01a1ce7a-1076-73e2-b546-603f89eff13e',
      extra: { backend: 'claude', agent_id: '2d23ff1c', workspace: '/Users/example/chatgpt-aion-bridge' },
    },
  });
  const result = await inspectPairedConversationIdentities({
    conversationIds: ['ff1b64aa'], fetchImpl, store,
  });
  assert.equal(result.available, true);
  assert.equal(result.conversations.length, 1);
  const [entry] = result.conversations;
  assert.equal(entry.id, 'ff1b64aa');
  assert.equal(entry.backend, 'claude');
  assert.equal(entry.agent_id, '2d23ff1c');
  assert.equal(entry.workspace, '/Users/example/chatgpt-aion-bridge');
  assert.equal(entry.live, true);
});

test('a detail whose id does not echo the request is discarded', async (t) => {
  const store = fakeStore(t);
  const fetchImpl = fetchStub({
    aaaabbbb: { id: 'ccccdddd', type: 'acp', extra: { backend: 'codex', workspace: '/x' } },
  });
  const result = await inspectPairedConversationIdentities({
    conversationIds: ['aaaabbbb'], fetchImpl, store,
  });
  assert.equal(result.available, true);
  assert.deepEqual(result.conversations, [], 'mismatched detail must not become an identity');
});

test('an unknown or non-native backend yields a null agent, never a guess', async (t) => {
  const store = fakeStore(t);
  const fetchImpl = fetchStub({
    aaaabbbb: { id: 'aaaabbbb', type: 'acp', extra: { backend: 'some-new-agent', workspace: '/x' } },
  });
  const result = await inspectPairedConversationIdentities({
    conversationIds: ['aaaabbbb'], fetchImpl, store,
  });
  assert.equal(result.conversations[0].backend, null);
});

test('a missing conversation is absent from the result rather than invented', async (t) => {
  const store = fakeStore(t);
  const fetchImpl = fetchStub({});
  const result = await inspectPairedConversationIdentities({
    conversationIds: ['aaaabbbb', 'ccccdddd'], fetchImpl, store,
  });
  assert.equal(result.available, true);
  assert.deepEqual(result.conversations, []);
});

test('an unpaired session reports unavailable so callers can keep their previous snapshot', async (t) => {
  const store = fakeStore(t);
  store.load = async () => null;
  const result = await inspectPairedConversationIdentities({
    conversationIds: ['aaaabbbb'], fetchImpl: fetchStub({}), store,
  });
  assert.equal(result.available, false);
  assert.equal(result.reason, 'not_paired');
});

test('no conversation ids means no request at all', async (t) => {
  const store = fakeStore(t);
  const seen = [];
  const result = await inspectPairedConversationIdentities({
    conversationIds: [], fetchImpl: fetchStub({}, seen), store,
  });
  assert.deepEqual(result, { available: true, conversations: [] });
  assert.deepEqual(seen, []);
});

// 以下是 /api/sidebar 解析器本身的测试。候选列表的其它测试都从 sidebarDirectory
// 这个接缝注入假数据，碰不到真实解析逻辑——所以解析器里的 Team 丢弃、分组重复、
// 字段位置变更，只有在这层才能被抓住。

function sidebarFetch(groups, seen = []) {
  return async (url, options) => {
    seen.push({ url: String(url), cookie: options?.headers?.Cookie ?? null });
    return { status: 200, async json() { return { success: true, data: { groups } }; } };
  };
}

function projectGroup(projectId, name, workspace, items) {
  return {
    type: 'project',
    scope: { type: 'project', project_id: projectId, name, workspace },
    items,
  };
}

function conversationItem(id, name, extra = {}) {
  return { type: 'conversation', conversation: { id, name, extra, modified_at: 1 } };
}

test('the sidebar parser keeps Team items in their own bucket and never as a bindable conversation', async (t) => {
  const store = fakeStore(t);
  const result = await listPairedAionUiSidebar({
    store,
    fetchImpl: sidebarFetch([
      projectGroup('project_01a1af63-d05c-7ab2-ab6e-06935ac31a51', 'HAW', 'file:///Users/example/Documents/HAW', [
        {
          type: 'team',
          team: {
            team_id: 'team0001',
            name: 'HAW 团队',
            member_conversation_ids: ['00e0314e', 'e9cfa092'],
          },
        },
        conversationItem('00e0314e', 'HAW lead', { backend: 'codex', workspace: '/Users/example/Documents/HAW' }),
      ]),
    ]),
  });

  assert.equal(result.available, true);
  assert.deepEqual(result.conversations.map((entry) => entry.id), ['00e0314e'],
    'a Team member conversation is listed once, as a conversation');
  assert.equal(result.teams.length, 1);
  assert.deepEqual(result.teams[0], {
    team_id: 'team0001',
    name: 'HAW 团队',
    project_id: 'project_01a1af63-d05c-7ab2-ab6e-06935ac31a51',
    project_name: 'HAW',
    member_conversation_ids: ['00e0314e', 'e9cfa092'],
  }, 'dropping Team items is exactly the bug that makes both lists disagree');
  assert.equal(result.projects.length, 1);
  assert.equal(result.projects[0].workspace, '/Users/example/Documents/HAW',
    'a file:// workspace prefix must be stripped before dispatch uses it');
});

test('the sidebar parser collapses a conversation that appears in several groups, keeping the project context', async (t) => {
  const store = fakeStore(t);
  const result = await listPairedAionUiSidebar({
    store,
    fetchImpl: sidebarFetch([
      { type: 'pinned', items: [conversationItem('3e6bee0b', 'ChatGPT–AionUi Bridge 双向闭环')] },
      { type: 'chats', items: [conversationItem('3e6bee0b', 'ChatGPT–AionUi Bridge 双向闭环', { backend: 'claude' })] },
      projectGroup('project_0aaa', 'claude-temp-3e6bee0b', 'file:///x', [
        conversationItem('3e6bee0b', 'ChatGPT–AionUi Bridge 双向闭环', {
          backend: 'claude', agent_id: 'abc12345', workspace: '/x',
        }),
        conversationItem('c76de774', '报告转飞书文档', { backend: 'claude', workspace: '/y' }),
      ]),
    ]),
  });

  assert.equal(result.available, true);
  assert.equal(result.conversations.filter((entry) => entry.id === '3e6bee0b').length, 1);
  const merged = result.conversations.find((entry) => entry.id === '3e6bee0b');
  assert.equal(merged.project_id, 'project_0aaa');
  assert.equal(merged.project_name, 'claude-temp-3e6bee0b');
  assert.equal(merged.workspace, '/x', 'the project-context record carries the workspace');
  assert.equal(merged.agent_id, 'abc12345');
  assert.equal(result.duplicates, 2, 'both earlier copies are counted as duplicates');
  assert.deepEqual(result.conversations.map((entry) => entry.id).sort(), ['3e6bee0b', 'c76de774']);
});

test('the sidebar parser accepts a flat group shape and drops unusable conversation items', async (t) => {
  const store = fakeStore(t);
  const result = await listPairedAionUiSidebar({
    store,
    fetchImpl: sidebarFetch([
      {
        type: 'project',
        project_id: 'project_0bbb',
        name: 'flattened',
        items: [
          conversationItem('aaaabbbb', '正常会话', { backend: 'codex' }),
          { type: 'conversation', conversation: { id: 'x' } },
          { type: 'conversation' },
          null,
          { type: 'message', id: 'not-a-conversation' },
        ],
      },
    ]),
  });

  assert.equal(result.available, true);
  assert.deepEqual(result.conversations.map((entry) => entry.id), ['aaaabbbb']);
  assert.equal(result.projects[0].project_id, 'project_0bbb',
    'scope flattened onto the group itself must still be read');
});

test('an invalid sidebar payload is unavailable rather than an empty visible list', async (t) => {
  const store = fakeStore(t);
  const result = await listPairedAionUiSidebar({
    store,
    fetchImpl: async () => ({ status: 200, async json() { return { success: true, data: {} }; } }),
  });
  assert.equal(result.available, false);
  assert.equal(result.reason, 'invalid_response');
});

test('AionUi rejecting the stored pairing credentials is reported as a stale session, not as unpaired', async (t) => {
  // 真实故障：本机配对文件还在，但 AionUi 那边已经认不出它（重新配对过、
  // web-host session 过期、Core JWT 的 session_generation 被顶掉）。这时
  // 正确处置是“去 AionUi 重新配对”，而不是“先配对 AionUi”——后者会让用户
  // 以为从来没配过。401/403 必须与 not_paired 分开。
  const store = fakeStore(t);
  for (const status of [401, 403]) {
    const sidebar = await listPairedAionUiSidebar({
      store, fetchImpl: async () => ({ status, async json() { return {}; } }),
    });
    assert.equal(sidebar.available, false);
    assert.equal(sidebar.reason, AIONUI_SESSION_STALE, `sidebar ${status}`);
    const conversations = await listPairedAionUiConversations({
      store, fetchImpl: async () => ({ status, async json() { return {}; } }),
    });
    assert.equal(conversations.available, false);
    assert.equal(conversations.reason, AIONUI_SESSION_STALE, `conversations ${status}`);
  }
  // 网络完全不通是另一回事：先确认 AionUi 是否在运行。
  const offline = await listPairedAionUiSidebar({
    store, fetchImpl: async () => { throw new TypeError('fetch failed'); },
  });
  assert.equal(offline.reason, 'unavailable');
});

test('an unpaired session never fabricates a sidebar', async (t) => {
  const store = fakeStore(t);
  store.load = async () => null;
  const result = await listPairedAionUiSidebar({ store, fetchImpl: sidebarFetch([]) });
  assert.equal(result.available, false);
  assert.equal(result.reason, 'not_paired');
});

// ---------------------------------------------------------------------------
// 项目目录：/api/sidebar 只在有会话可分组的项目上产生 project 分组，所以「新建
// 但还没有会话」的项目在那里根本不存在。AionUi 又没有 `GET /api/projects`，
// 唯一能列出全部项目的是它自己的 SQLite。这些测试守住那条读取路径的关键取舍。

/** 一个真实存在的占位文件：实现会先 stat 数据库路径，不存在就当 “database_missing”。 */
function databaseFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aionui-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'aionui-backend.db');
  fs.writeFileSync(file, '');
  return file;
}

/** 假数据库：按 SQL 里的表名分派，不认识的一律抛错（逼着实现只用预期的查询）。 */
function fakeDatabase({ projects = [], teams = [], users = [], onClose } = {}) {
  const seen = [];
  return {
    seen,
    prepare(sql) {
      seen.push(sql);
      return {
        all(...args) {
          if (/FROM projects/u.test(sql)) return projects;
          if (/FROM teams/u.test(sql)) return teams;
          if (/FROM users/u.test(sql)) return users;
          throw new Error(`unexpected sql: ${sql}`);
        },
      };
    },
    close() { onClose?.(); },
  };
}

function projectRow(overrides = {}) {
  return {
    project_id: 'project_01a1f86a-07df-7e83-878e-c419fed0b334',
    name: 'claude-temp-9f6bc698',
    kind: 'temp',
    created_at: 1795169060831,
    workspace_canonical: 'file:///Users/example/.aionui/conversations/temp-9f6bc698',
    workspace_uri: 'file:///Users/example/.aionui/conversations/temp-9f6bc698',
    conversation_count: 0,
    archived_conversation_count: 0,
    ...overrides,
  };
}

const AUTH_USER = (id) => async (url) => String(url).endsWith('/api/auth/user')
  ? { status: 200, async json() { return { success: true, user: { id, username: 'me' } }; } }
  : { status: 404, async json() { return {}; } };

test('a project with zero conversations is returned, not dropped', async (t) => {
  // 这就是用户报的那条：在 AionUi 新建项目后插件里看不到。侧边栏没有它的分组，
  // 项目目录必须把它读出来。
  const store = fakeStore(t);
  resetProjectNameCache();
  const database = fakeDatabase({ projects: [projectRow()] });
  const result = await listPairedAionUiProjects({
    store,
    fetchImpl: AUTH_USER('user_01a1ae7c-22d7-7392-93cd-77ce65b10632'),
    databasePaths: [databaseFile(t)],
    openDatabase: async () => database,
    cacheMs: 0,
  });
  assert.equal(result.available, true, JSON.stringify(result));
  assert.equal(result.source, 'aionui_database');
  assert.equal(result.projects.length, 1);
  const [project] = result.projects;
  assert.equal(project.project_id, 'project_01a1f86a-07df-7e83-878e-c419fed0b334');
  assert.equal(project.name, 'claude-temp-9f6bc698');
  assert.equal(project.conversation_count, 0);
  assert.equal(project.workspace, '/Users/example/.aionui/conversations/temp-9f6bc698');
  // 只读打开；查完关闭，不占着 AionUi 的库。
  assert.ok(database.seen.some((sql) => /FROM projects/u.test(sql)));
});

test('the project query keeps the user scope and reads the workspace through project_explorer', async (t) => {
  // 与 aioncore 内嵌 SQL 同构：漏掉 user_id 限定会把别人的项目当成本人的，
  // 漏掉 project_explorer/folders 的 join 就读不到工作目录。
  const store = fakeStore(t);
  resetProjectNameCache();
  const database = fakeDatabase({ projects: [projectRow()] });
  await listPairedAionUiProjects({
    store,
    fetchImpl: AUTH_USER('user_01a1ae7c-22d7-7392-93cd-77ce65b10632'),
    databasePaths: [databaseFile(t)],
    openDatabase: async () => database,
    cacheMs: 0,
  });
  const sql = database.seen.find((statement) => /FROM projects/u.test(statement));
  assert.match(sql, /WHERE p\.user_id = \?/u);
  assert.match(sql, /project_explorer/u);
  assert.match(sql, /role = 'workspace'/u);
  assert.match(sql, /folders/u);
  assert.match(sql, /resource_canonical/u);
});

test('a project that is a Team is reported as a Team, not as an ordinary project', async (t) => {
  const store = fakeStore(t);
  resetProjectNameCache();
  const database = fakeDatabase({
    projects: [projectRow({ project_id: 'project_team', name: 'HAW', kind: 'standard' })],
    teams: [{ id: 'team0001', name: 'HAW 团队', project_id: 'project_team', archived_at: null }],
  });
  const result = await listPairedAionUiProjects({
    store,
    fetchImpl: AUTH_USER('user_01a1ae7c-22d7-7392-93cd-77ce65b10632'),
    databasePaths: [databaseFile(t)],
    openDatabase: async () => database,
    cacheMs: 0,
  });
  assert.equal(result.available, true);
  assert.deepEqual(result.projects[0].team, { team_id: 'team0001', name: 'HAW 团队', archived: false });
});

test('a live Team wins over an archived Team on the same project', async (t) => {
  const store = fakeStore(t);
  resetProjectNameCache();
  const database = fakeDatabase({
    projects: [projectRow({ project_id: 'project_team', name: 'HAW', kind: 'standard' })],
    teams: [
      { id: 'team_old', name: '旧团队', project_id: 'project_team', archived_at: 1 },
      { id: 'team_new', name: '在用团队', project_id: 'project_team', archived_at: null },
    ],
  });
  const result = await listPairedAionUiProjects({
    store,
    fetchImpl: AUTH_USER('user_01a1ae7c-22d7-7392-93cd-77ce65b10632'),
    databasePaths: [databaseFile(t)],
    openDatabase: async () => database,
    cacheMs: 0,
  });
  assert.equal(result.projects[0].team.team_id, 'team_new');
  assert.equal(result.projects[0].team.archived, false);
});

test('when AionUi does not report the current user, exactly one non-system user in the database is accepted', async (t) => {
  // 实测环境：配对凭据还在，但 /api/auth/user 已经 401。这时候只要库里恰好只有
  // 一个真实用户，用户身份就是无歧义的；这不是猜，是排除法。
  const store = fakeStore(t);
  resetProjectNameCache();
  const database = fakeDatabase({
    projects: [projectRow()],
    users: [{ id: 'user_01a1ae7c-22d7-7392-93cd-77ce65b10632' }],
  });
  const result = await listPairedAionUiProjects({
    store,
    fetchImpl: async () => ({ status: 401, async json() { return {}; } }),
    databasePaths: [databaseFile(t)],
    openDatabase: async () => database,
    cacheMs: 0,
  });
  assert.equal(result.available, true, JSON.stringify(result));
  assert.equal(result.user_id, 'user_01a1ae7c-22d7-7392-93cd-77ce65b10632');
});

test('two non-system users with no HTTP identity is user_unknown, never a guess', async (t) => {
  const store = fakeStore(t);
  resetProjectNameCache();
  const database = fakeDatabase({ users: [{ id: 'user_aaa' }, { id: 'user_bbb' }] });
  const result = await listPairedAionUiProjects({
    store,
    fetchImpl: async () => ({ status: 401, async json() { return {}; } }),
    databasePaths: [databaseFile(t)],
    openDatabase: async () => database,
    cacheMs: 0,
  });
  assert.equal(result.available, false);
  assert.equal(result.reason, 'user_unknown');
});

test('an unreadable database is unavailable, not an empty project list', async (t) => {
  const store = fakeStore(t);
  resetProjectNameCache();
  const result = await listPairedAionUiProjects({
    store,
    fetchImpl: AUTH_USER('user_01a1ae7c-22d7-7392-93cd-77ce65b10632'),
    databasePaths: [databaseFile(t)],
    openDatabase: async () => { throw new Error('SQLITE_CANTOPEN'); },
    cacheMs: 0,
  });
  assert.equal(result.available, false);
  assert.equal(result.reason, 'database_unavailable');
});

test('an unpaired session never fabricates a project directory', async (t) => {
  const store = fakeStore(t);
  resetProjectNameCache();
  store.load = async () => null;
  const result = await listPairedAionUiProjects({
    store,
    fetchImpl: AUTH_USER('user_x'),
    databasePaths: [],
    cacheMs: 0,
  });
  assert.equal(result.available, false);
  assert.equal(result.reason, 'not_paired');
});
