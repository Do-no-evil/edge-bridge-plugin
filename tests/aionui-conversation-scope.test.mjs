import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  conversationScopeCovers,
  isPinnedScopeRoot,
  parseAionUiConversationDir,
} from '../src/aionui-conversation-scope.mjs';
import { isWorkspaceAllowed } from '../src/config.mjs';
import { snapshotWorkspaceFiles } from '../src/artifacts.mjs';
import {
  grantConversationScope,
  inspectConversationScopeGrant,
  revokeConversationScope,
  verifyConversationScopeAnchor,
} from '../src/workspace-allowlist.mjs';

// AionUi 给普通会话自动建的工作目录每天每会话一个新目录。范围授权要解决的是
// 「一次授权这个用户的会话目录范围」，同时不能变成放开家目录。这里钉住四件事：
// 形状固定、用户固定、真实路径固定、外部目录仍然只认白名单。

// AionUi 报的配对用户 ID 带 `user_` 前缀，它建目录时用的名字不带。真机上就是
// 这两种写法：`/api/auth/user` → `user_01a1…`，目录 → `01a1…`。
const DIR_USER = '01a1ae7c-22d7-7392-93cd-77ce65b10632';
const UID = `user_${DIR_USER}`;

function scratch(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'conv-scope-')));
  const conversations = path.join(base, 'aionui', 'conversations');
  const userRoot = path.join(conversations, 'users', DIR_USER);
  const day = path.join(userRoot, '2026', '11', '24');
  fs.mkdirSync(day, { recursive: true });
  const workspace = path.join(day, 'claude-temp-abcd1234');
  fs.mkdirSync(workspace);
  const configFile = path.join(base, 'bridge.config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    host: '127.0.0.1',
    allowedWorkspaceRoots: [path.join(base, 'works')],
    auth: { token: 'keep-me' },
  }, null, 2));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, userRoot, day, workspace, configFile };
}

function scopeFor(s) {
  return {
    version: 1,
    user_id: UID,
    root: s.userRoot,
    real_root: fs.realpathSync(s.userRoot),
  };
}

test('parsing accepts exactly the AionUi auto-created conversation shape', (t) => {
  const s = scratch(t);
  const parsed = parseAionUiConversationDir(s.workspace);
  assert.equal(parsed.user_id, UID);
  assert.equal(parsed.dir_user, DIR_USER);
  assert.equal(parsed.root, s.userRoot);
  assert.equal(parsed.backend, 'claude');
  assert.equal(parsed.conversation_id, 'abcd1234');
  assert.equal(parsed.tail, path.join('2026', '11', '24', 'claude-temp-abcd1234'));

  const codex = path.join(s.day, 'codex-temp-9b8d66ec');
  fs.mkdirSync(codex);
  assert.equal(parseAionUiConversationDir(codex).backend, 'codex');

  // 不是这条形状的一律不认：普通项目、浅一层、深一层、错误日期、其他后端。
  assert.equal(parseAionUiConversationDir(s.day), null);
  assert.equal(parseAionUiConversationDir(s.userRoot), null);
  assert.equal(parseAionUiConversationDir(path.join(s.day, 'claude-temp-abcd1234', 'sub')), null);
  assert.equal(parseAionUiConversationDir(path.join(s.day, 'aionrs-temp-b1528579')), null);
  assert.equal(parseAionUiConversationDir(path.join(s.day, 'claude-temp-ab')), null);
  assert.equal(parseAionUiConversationDir(path.join(s.userRoot, '2026', '13', '24', 'claude-temp-abcd1234')), null);
  assert.equal(parseAionUiConversationDir(`${s.workspace}${path.sep}`), null, '末尾斜杠不是规范形式');
  assert.equal(parseAionUiConversationDir(`${s.workspace}${path.sep}..${path.sep}claude-temp-abcd1234`), null);
  assert.equal(parseAionUiConversationDir('relative/claude-temp-abcd1234'), null);
  assert.equal(parseAionUiConversationDir(`${s.workspace}\u0000`), null);
});

test('the scope root must stop at conversations/users/<uid>', (t) => {
  const s = scratch(t);
  assert.equal(isPinnedScopeRoot(fs.realpathSync(s.userRoot), UID), true);
  assert.equal(isPinnedScopeRoot(fs.realpathSync(s.base), UID), false);
  assert.equal(isPinnedScopeRoot(os.homedir(), UID), false);
  assert.equal(isPinnedScopeRoot(path.parse(s.base).root, UID), false);
  assert.equal(isPinnedScopeRoot(fs.realpathSync(s.userRoot), 'user_other'), false);
  assert.equal(isPinnedScopeRoot(fs.realpathSync(s.userRoot), 'other'), false);
  assert.equal(isPinnedScopeRoot(`${fs.realpathSync(s.userRoot)}${path.sep}..`, UID), false);
});

test('a granted scope covers this user future conversation dirs and nothing else', (t) => {
  const s = scratch(t);
  const scope = scopeFor(s);
  assert.equal(conversationScopeCovers(scope, s.workspace), true);

  // 明天新建的会话：同一个用户范围，不需要再授权。
  const tomorrow = path.join(s.userRoot, '2026', '11', '25', 'codex-temp-11112222');
  fs.mkdirSync(tomorrow, { recursive: true });
  assert.equal(conversationScopeCovers(scope, tomorrow), true);

  // 范围外：别的用户的目录、范围根本身、范围内的非会话目录、外部项目。
  const otherUser = path.join(s.base, 'aionui', 'conversations', 'users', 'user_ffffffff', '2026', '11', '24', 'claude-temp-abcd1234');
  fs.mkdirSync(otherUser, { recursive: true });
  assert.equal(conversationScopeCovers(scope, otherUser), false);
  assert.equal(conversationScopeCovers(scope, s.userRoot), false);
  assert.equal(conversationScopeCovers(scope, s.day), false);
  const stray = path.join(s.userRoot, 'notes');
  fs.mkdirSync(stray);
  assert.equal(conversationScopeCovers(scope, stray), false);
  const external = path.join(s.base, 'works');
  fs.mkdirSync(external, { recursive: true });
  assert.equal(conversationScopeCovers(scope, external), false);
});

test('a malformed or stale scope grants nothing', (t) => {
  const s = scratch(t);
  const scope = scopeFor(s);
  // 版本、用户、根格式、真实根缺一不可。
  assert.equal(conversationScopeCovers({ ...scope, version: 2 }, s.workspace), false);
  assert.equal(conversationScopeCovers({ ...scope, user_id: undefined }, s.workspace), false);
  assert.equal(conversationScopeCovers({ ...scope, real_root: undefined }, s.workspace), false);
  assert.equal(conversationScopeCovers({ ...scope, root: path.relative(process.cwd(), s.userRoot) }, s.workspace), false);
  assert.equal(conversationScopeCovers({ ...scope, root: os.homedir(), real_root: os.homedir() }, s.workspace), false);
  assert.equal(conversationScopeCovers(null, s.workspace), false);
  assert.equal(conversationScopeCovers(scope, null), false);

  // 授权后根被指向别处：真实根不再是记录的路径，整条失效。
  const moved = path.join(s.base, 'moved-root');
  fs.mkdirSync(moved);
  const stale = { ...scope, root: path.join(s.base, 'link-root'), real_root: fs.realpathSync(s.userRoot) };
  fs.symlinkSync(moved, path.join(s.base, 'link-root'));
  assert.equal(conversationScopeCovers(stale, s.workspace), false);
});

test('a symlinked conversation dir or intermediate segment cannot ride the scope out', (t) => {
  const s = scratch(t);
  const outside = path.join(s.base, 'outside');
  fs.mkdirSync(outside);

  // 会话目录本身是指向区外的链接：字面形状对，真实路径不在范围内。
  const linkedLeaf = path.join(s.day, 'claude-temp-ffff0000');
  fs.symlinkSync(outside, linkedLeaf);
  assert.equal(conversationScopeCovers(scopeFor(s), linkedLeaf), false);

  // 中间层被换成链接：2026 指向区外的一棵树。
  const day2 = path.join(s.userRoot, '2027');
  fs.symlinkSync(outside, day2);
  const viaLinkedYear = path.join(day2, '11', '24', 'claude-temp-ffff0000');
  assert.equal(conversationScopeCovers(scopeFor(s), viaLinkedYear), false);
});

test('a symlinked parent such as ~/.aionui still works, because both sides share it', (t) => {
  // 真机上 `~/.aionui` 就是指向 `~/Library/Application Support/AionUi/aionui` 的
  // 符号链接，AionUi 报回来的工作目录带着这条字面路径。它不能被当成越界。
  const s = scratch(t);
  const alias = path.join(s.base, 'alias-aionui');
  fs.symlinkSync(path.join(s.base, 'aionui'), alias);
  const viaAlias = path.join(alias, 'conversations', 'users', DIR_USER, '2026', '11', '24', 'claude-temp-abcd1234');
  assert.equal(parseAionUiConversationDir(viaAlias).root,
    path.join(alias, 'conversations', 'users', DIR_USER));
  assert.equal(conversationScopeCovers(scopeFor(s), viaAlias), true);

  // 通过别名授权与通过真实路径授权等价：真实根相同，判定互相覆盖。
  const granted = inspectConversationScopeGrant({ userId: UID, workspace: viaAlias, configFile: s.configFile });
  assert.equal(granted.real_root, fs.realpathSync(s.userRoot));
  assert.equal(granted.root, path.join(alias, 'conversations', 'users', DIR_USER));
  const scope = { version: 1, user_id: UID, root: granted.root, real_root: granted.real_root };
  assert.equal(conversationScopeCovers(scope, s.workspace), true);
});

test('granting writes only the scope key and leaves the allowlist untouched', (t) => {
  const s = scratch(t);
  const inspection = inspectConversationScopeGrant({ userId: UID, workspace: s.workspace, configFile: s.configFile });
  assert.equal(inspection.user_id, UID);
  assert.equal(inspection.root, s.userRoot);
  assert.equal(inspection.real_root, fs.realpathSync(s.userRoot));
  assert.equal(inspection.already_granted, false);
  assert.equal(fs.readFileSync(s.configFile, 'utf8').includes('aionuiConversationScope'), false, '预检不写盘');

  const result = grantConversationScope({ userId: UID, workspace: s.workspace, configFile: s.configFile });
  assert.equal(result.changed, true);
  const written = JSON.parse(fs.readFileSync(s.configFile, 'utf8'));
  assert.deepEqual(written.allowedWorkspaceRoots, [path.join(s.base, 'works')]);
  assert.deepEqual(written.auth, { token: 'keep-me' });
  assert.equal(written.aionuiConversationScope.version, 1);
  assert.equal(written.aionuiConversationScope.user_id, UID);
  assert.equal(written.aionuiConversationScope.root, s.userRoot);
  assert.equal(written.aionuiConversationScope.real_root, fs.realpathSync(s.userRoot));
  assert.equal(written.aionuiConversationScope.anchor.conversation_id, 'abcd1234');

  // 再授权一次不重复写、也不谎称改过。
  const again = grantConversationScope({ userId: UID, workspace: s.workspace, configFile: s.configFile });
  assert.equal(again.changed, false);
  assert.equal(again.already_granted, true);

  const revoked = revokeConversationScope({ configFile: s.configFile });
  assert.equal(revoked.removed, true);
  const afterRevoke = JSON.parse(fs.readFileSync(s.configFile, 'utf8'));
  assert.equal(afterRevoke.aionuiConversationScope, undefined);
  assert.deepEqual(afterRevoke.allowedWorkspaceRoots, [path.join(s.base, 'works')]);
  assert.equal(revokeConversationScope({ configFile: s.configFile }).removed, false);
});

test('granting refuses an unverified user, a foreign conversation, and a symlinked dir', (t) => {
  const s = scratch(t);
  const before = fs.readFileSync(s.configFile, 'utf8');
  assert.throws(() => inspectConversationScopeGrant({ userId: '', workspace: s.workspace, configFile: s.configFile }),
    /paired_user_unverified/u);
  assert.throws(() => inspectConversationScopeGrant({ userId: 'user_other', workspace: s.workspace, configFile: s.configFile }),
    /conversation_not_owned_by_paired_user/u);
  assert.throws(() => inspectConversationScopeGrant({ userId: UID, workspace: s.day, configFile: s.configFile }),
    /not_an_aionui_conversation_dir/u);
  assert.throws(() => inspectConversationScopeGrant({ userId: UID, workspace: path.join(s.day, 'claude-temp-0000aaaa'), configFile: s.configFile }),
    /conversation_workspace_missing/u);

  const linkedLeaf = path.join(s.day, 'claude-temp-ffff0000');
  fs.symlinkSync(path.join(s.base, 'outside'), linkedLeaf, 'dir');
  assert.throws(() => grantConversationScope({ userId: UID, workspace: linkedLeaf, configFile: s.configFile }),
    /conversation_workspace_missing|conversation_workspace_escapes_scope/u);
  assert.equal(fs.readFileSync(s.configFile, 'utf8'), before, '被拒之后配置原样不动');
});

test('isWorkspaceAllowed accepts scoped conversation dirs and keeps external dirs on the allowlist', (t) => {
  const s = scratch(t);
  grantConversationScope({ userId: UID, workspace: s.workspace, configFile: s.configFile });
  const written = JSON.parse(fs.readFileSync(s.configFile, 'utf8'));
  const cfg = {
    allowedWorkspaceRoots: [path.join(s.base, 'works')],
    aionuiConversationScope: written.aionuiConversationScope,
  };
  assert.equal(isWorkspaceAllowed(cfg, s.workspace), true);
  const newConv = path.join(s.userRoot, '2026', '11', '25', 'claude-temp-99998888');
  fs.mkdirSync(path.dirname(newConv), { recursive: true });
  fs.mkdirSync(newConv);
  assert.equal(isWorkspaceAllowed(cfg, newConv), true, '之后新建的会话不用再授权');

  // 外部自定义目录不受范围授权影响，仍要显式加入白名单。
  const external = path.join(s.base, 'Documents', 'HAW');
  fs.mkdirSync(external, { recursive: true });
  assert.equal(isWorkspaceAllowed(cfg, external), false);
  assert.equal(isWorkspaceAllowed({ ...cfg, allowedWorkspaceRoots: [external] }, external), true);

  // 范围之外的同一棵树也不放行：别的用户、会话目录的父目录。
  const otherUser = path.join(s.base, 'aionui', 'conversations', 'users', 'user_ffffffff', '2026', '11', '24', 'claude-temp-abcd1234');
  fs.mkdirSync(otherUser, { recursive: true });
  assert.equal(isWorkspaceAllowed(cfg, otherUser), false);
  assert.equal(isWorkspaceAllowed(cfg, s.day), false);
  assert.equal(isWorkspaceAllowed({ allowedWorkspaceRoots: [] }, s.workspace), false, '没有范围授权就整条不生效');
});

test('the anchor verification requires the paired user and a matching conversation detail', async (t) => {
  const s = scratch(t);
  const directory = {
    available: true,
    user_id: UID,
    conversations: [
      { workspace: path.join(s.day, 'aionrs-temp-b1528579'), updated_at: 900 },
      { workspace: s.workspace, updated_at: 1000, aionui_conversation_id: 'abcd1234' },
    ],
  };
  const identitiesOk = async ({ conversationIds }) => ({
    available: true,
    conversations: conversationIds.map((id) => ({ id, workspace: s.workspace })),
  });
  const verified = await verifyConversationScopeAnchor({ directory, inspectIdentities: identitiesOk });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.user_id, UID);
  assert.equal(verified.workspace, s.workspace);
  assert.equal(verified.conversation_id, 'abcd1234');
  assert.equal(verified.backend, 'claude');

  // aionrs 目录不是可派发后端，不会成为锚点；这里最近一条是 claude，选它。
  const identityMissing = async () => ({ available: true, conversations: [] });
  assert.equal((await verifyConversationScopeAnchor({ directory, inspectIdentities: identityMissing })).reason,
    'conversation_not_found');
  const identityMismatch = async ({ conversationIds }) => ({
    available: true,
    conversations: conversationIds.map((id) => ({ id, workspace: path.join(s.day, 'claude-temp-ffff0000') })),
  });
  assert.equal((await verifyConversationScopeAnchor({ directory, inspectIdentities: identityMismatch })).reason,
    'conversation_workspace_mismatch');
  const identityUnavailable = async () => ({ available: false, reason: 'aionui_session_stale' });
  assert.equal((await verifyConversationScopeAnchor({ directory, inspectIdentities: identityUnavailable })).reason,
    'aionui_session_stale');

  // 未配对、没有用户、名下没有自动会话目录：都拒绝，且不猜用户。
  assert.equal((await verifyConversationScopeAnchor({
    directory: { available: false, reason: 'not_paired' }, inspectIdentities: identitiesOk,
  })).reason, 'not_paired');
  assert.equal((await verifyConversationScopeAnchor({
    directory: { available: true, conversations: [directory.conversations[1]] }, inspectIdentities: identitiesOk,
  })).reason, 'user_unknown');
  assert.equal((await verifyConversationScopeAnchor({
    directory: { available: true, user_id: UID, conversations: [{ workspace: path.join(s.base, 'works') }] },
    inspectIdentities: identitiesOk,
  })).reason, 'no_conversation_dir');
});

test('artifact collection uses the same scope as binding', (t) => {
  // 会话能绑定、能跑，产物却读不到，是「绑上了但什么都没回来」的另一种形态。
  // 目录判据必须同源。
  const s = scratch(t);
  const cfg = { allowedWorkspaceRoots: [path.join(s.base, 'works')], aionuiConversationScope: scopeFor(s) };
  assert.equal(snapshotWorkspaceFiles({ workspace: s.workspace, cfg }).status, 'complete');

  const external = path.join(s.base, 'Documents');
  fs.mkdirSync(external, { recursive: true });
  assert.equal(snapshotWorkspaceFiles({ workspace: external, cfg }).status, 'unavailable');
  assert.equal(snapshotWorkspaceFiles({ workspace: s.day, cfg }).status, 'unavailable');
});
