import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { FileTransferStore, describeInputFiles, safeRelativePath } from '../src/file-transfer.mjs';

const CHAT = 'chat_abcdef123456';
const CONV = 'conv_abcdef123456';

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function fixture(t, { workspaceName = 'ws' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-xfer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, workspaceName);
  fs.mkdirSync(workspace, { recursive: true });
  const cfg = { dataDir: path.join(root, 'data') };
  const store = new FileTransferStore({
    cfg,
    resolveTarget: () => ({ ok: true, conversation_id: CONV, workspace, binding_id: 'bind_test' }),
  });
  return { root, workspace, cfg, store };
}

async function upload(store, buffer, options = {}) {
  const { filename = 'note.txt', chunkSize = 4096, replaces = null } = options;
  const init = await store.init({
    chatId: CHAT,
    filename,
    size: buffer.length,
    sha256: sha256(buffer),
    chunkSize,
    ...(replaces ? { replaces } : {}),
  });
  if (init.duplicate) return init;
  const id = init.transfer.transfer_id;
  const total = init.transfer.total_chunks;
  for (let index = 0; index < total; index += 1) {
    const part = buffer.subarray(index * chunkSize, index * chunkSize + chunkSize);
    store.writeChunk({ transferId: id, index, dataBase64: part.toString('base64') });
  }
  return store.commit({ transferId: id });
}

test('a small file round-trips byte for byte into the session workspace inbox', async (t) => {
  const { workspace, store } = await fixture(t);
  const bytes = Buffer.from('hello bridge\n');
  const result = await upload(store, bytes);

  assert.equal(result.ok, true);
  const file = result.transfer;
  assert.equal(file.status, 'committed');
  assert.equal(file.size, bytes.length);
  assert.equal(file.sha256, sha256(bytes));
  assert.equal(file.version, 1);
  assert.match(file.destination, /\.bridge[/\\]inbox[/\\]xfer_[A-Za-z0-9_]+[/\\]note\.txt$/u);
  assert.deepEqual(fs.readFileSync(file.destination), bytes);
  // 落盘位置必须在工作目录之内，且不是工作目录根部。
  assert.ok(path.relative(workspace, file.destination).startsWith('.bridge'));
});

test('multi-chunk assembly keeps order and reports real chunk accounting', async (t) => {
  const { store } = await fixture(t);
  const bytes = crypto.randomBytes(10_000);
  const init = await store.init({ chatId: CHAT, filename: 'blob.bin', size: bytes.length, sha256: sha256(bytes), chunkSize: 4096 });
  const id = init.transfer.transfer_id;
  assert.equal(init.transfer.total_chunks, 3);

  // 乱序上传：顺序不能靠到达顺序猜。
  for (const index of [2, 0, 1]) {
    const part = bytes.subarray(index * 4096, index * 4096 + 4096);
    store.writeChunk({ transferId: id, index, dataBase64: part.toString('base64') });
  }
  const committed = await store.commit({ transferId: id });
  assert.deepEqual(fs.readFileSync(committed.transfer.destination), bytes);
});

test('a missing chunk blocks commit and the file never reaches the agent', async (t) => {
  const { workspace, store } = await fixture(t);
  const bytes = crypto.randomBytes(9_000);
  const init = await store.init({ chatId: CHAT, filename: 'partial.bin', size: bytes.length, sha256: sha256(bytes), chunkSize: 4096 });
  const id = init.transfer.transfer_id;
  store.writeChunk({ transferId: id, index: 0, dataBase64: bytes.subarray(0, 4096).toString('base64') });

  await assert.rejects(() => store.commit({ transferId: id }), /还有 2 个分块未收到/u);
  const status = store.status({ transferId: id });
  assert.deepEqual(status.transfer.missing_chunks, [1, 2]);
  assert.equal(fs.existsSync(path.join(workspace, '.bridge', 'inbox')), false);
});

test('a chunk whose declared hash does not match is refused before it is written', async (t) => {
  const { store } = await fixture(t);
  const bytes = Buffer.from('payload-that-is-long-enough');
  const init = await store.init({ chatId: CHAT, filename: 'x.txt', size: bytes.length, sha256: sha256(bytes), chunkSize: 4096 });
  const id = init.transfer.transfer_id;
  assert.throws(() => store.writeChunk({
    transferId: id,
    index: 0,
    dataBase64: bytes.toString('base64'),
    sha256: sha256(Buffer.from('something else')),
  }), /SHA-256 与声明不一致/u);
  assert.deepEqual(store.status({ transferId: id }).transfer.missing_chunks, [0]);
});

test('a wrong per-chunk length is refused: sizes are derived, not trusted', async (t) => {
  const { store } = await fixture(t);
  const bytes = crypto.randomBytes(8_192);
  const init = await store.init({ chatId: CHAT, filename: 'y.bin', size: bytes.length, sha256: sha256(bytes), chunkSize: 4096 });
  const id = init.transfer.transfer_id;
  assert.throws(() => store.writeChunk({
    transferId: id,
    index: 0,
    dataBase64: Buffer.from('short').toString('base64'),
  }), /应为 4096 字节/u);
});

test('a mismatched whole-file hash fails at commit and leaves nothing behind', async (t) => {
  const { workspace, store } = await fixture(t);
  const bytes = Buffer.from('the real bytes');
  // 声明一个与内容不符的哈希：分块能传完，但整份校验必须拦住。
  const init = await store.init({
    chatId: CHAT,
    filename: 'mismatch.txt',
    size: bytes.length,
    sha256: sha256(Buffer.from('a different file')),
    chunkSize: 4096,
  });
  const id = init.transfer.transfer_id;
  store.writeChunk({ transferId: id, index: 0, dataBase64: bytes.toString('base64') });

  await assert.rejects(() => store.commit({ transferId: id }), /SHA-256 与声明不一致/u);
  assert.equal(store.status({ transferId: id }).transfer.status, 'open');
  assert.equal(fs.existsSync(path.join(workspace, '.bridge', 'inbox')), false);
});

test('re-uploading the same content reuses the committed transfer instead of writing twice', async (t) => {
  const { store } = await fixture(t);
  const bytes = Buffer.from('same content');
  const first = await upload(store, bytes);
  const second = await upload(store, bytes);
  assert.equal(second.duplicate, true);
  assert.equal(second.transfer.transfer_id, first.transfer.transfer_id);
  assert.equal(store.list({ chatId: CHAT }).count, 1);
});

test('replaces archives the previous file and bumps the version', async (t) => {
  const { store } = await fixture(t);
  const v1 = await upload(store, Buffer.from('version one'));
  const v2 = await upload(store, Buffer.from('version two'), { replaces: v1.transfer.transfer_id });

  assert.equal(v2.transfer.version, 2);
  assert.equal(v2.transfer.previous_file_ref, v1.transfer.transfer_id);
  assert.equal(fs.readFileSync(v2.transfer.destination, 'utf8'), 'version two');
  // 旧内容不再被引用，但确实被归档而不是删掉。
  const archived = path.join(path.dirname(path.dirname(v1.transfer.destination)), '_archive', v1.transfer.transfer_id, 'note.txt');
  assert.equal(fs.readFileSync(archived, 'utf8'), 'version one');
});

test('a relative path that escapes the transfer directory is refused', async (t) => {
  const { store } = await fixture(t);
  const bytes = Buffer.from('x');
  for (const relativePath of ['../escape.txt', '/abs.txt', 'a/../../b.txt', '.hidden/x.txt', 'a\\b.txt']) {
    await assert.rejects(() => store.init({
      chatId: CHAT,
      filename: 'x.txt',
      relativePath,
      size: bytes.length,
      sha256: sha256(bytes),
    }), /relative_path/u, `应拒绝 ${relativePath}`);
  }
  assert.equal(safeRelativePath('reports/2026/a.md'), 'reports/2026/a.md');
});

test('commit is refused when the binding now points at another conversation', async (t) => {
  const { workspace, store } = await fixture(t);
  const bytes = Buffer.from('bound bytes');
  const init = await store.init({ chatId: CHAT, filename: 'b.txt', size: bytes.length, sha256: sha256(bytes) });
  const id = init.transfer.transfer_id;
  store.writeChunk({ transferId: id, index: 0, dataBase64: bytes.toString('base64') });

  store.resolveTarget = () => ({ ok: true, conversation_id: 'conv_other_9999', workspace, binding_id: 'bind_test' });
  await assert.rejects(() => store.commit({ transferId: id }), /绑定或工作目录已变化/u);
  assert.equal(fs.existsSync(path.join(workspace, '.bridge', 'inbox')), false);
});

test('commit is refused when the session workspace moved', async (t) => {
  const { workspace, store, root } = await fixture(t);
  const bytes = Buffer.from('moving');
  const init = await store.init({ chatId: CHAT, filename: 'm.txt', size: bytes.length, sha256: sha256(bytes) });
  const id = init.transfer.transfer_id;
  store.writeChunk({ transferId: id, index: 0, dataBase64: bytes.toString('base64') });

  const moved = path.join(root, 'elsewhere');
  fs.mkdirSync(moved);
  store.resolveTarget = () => ({ ok: true, conversation_id: CONV, workspace: moved, binding_id: 'bind_test' });
  await assert.rejects(() => store.commit({ transferId: id }), /绑定或工作目录已变化/u);
  assert.equal(fs.existsSync(path.join(workspace, '.bridge', 'inbox')), false);
});

test('an unbound chat cannot start a transfer at all', async (t) => {
  const { store } = await fixture(t);
  store.resolveTarget = () => ({ ok: false, code: 'chatgpt_conversation_not_bound' });
  const bytes = Buffer.from('nope');
  await assert.rejects(() => store.init({
    chatId: CHAT,
    filename: 'n.txt',
    size: bytes.length,
    sha256: sha256(bytes),
  }), /没有可用绑定/u);
});

test('file refs are scoped to the chat, the conversation and the workspace', async (t) => {
  const { workspace, store } = await fixture(t);
  const committed = await upload(store, Buffer.from('scoped'));
  const ref = committed.transfer.transfer_id;

  const good = store.resolveFileRefs({ chatId: CHAT, conversationId: CONV, workspace, fileRefs: [ref] });
  assert.equal(good.ok, true);
  assert.equal(good.files[0].file_ref, ref);
  assert.equal(good.files[0].relative_path, '.bridge/inbox/' + ref + '/note.txt');

  const otherChat = store.resolveFileRefs({ chatId: 'chat_other_12345', conversationId: CONV, workspace, fileRefs: [ref] });
  assert.equal(otherChat.ok, false);
  assert.equal(otherChat.code, 'file_ref_wrong_chat');

  const otherConv = store.resolveFileRefs({ chatId: CHAT, conversationId: 'conv_other_9999', workspace, fileRefs: [ref] });
  assert.equal(otherConv.ok, false);
  assert.equal(otherConv.code, 'file_ref_wrong_conversation');

  const otherWs = store.resolveFileRefs({ chatId: CHAT, conversationId: CONV, workspace: path.join(workspace, 'sub'), fileRefs: [ref] });
  assert.equal(otherWs.ok, false);
  assert.equal(otherWs.code, 'file_ref_wrong_workspace');
});

test('a file modified after commit is refused rather than handed to the agent', async (t) => {
  const { workspace, store } = await fixture(t);
  const committed = await upload(store, Buffer.from('original'));
  fs.writeFileSync(committed.transfer.destination, 'tampered');

  const result = store.resolveFileRefs({
    chatId: CHAT,
    conversationId: CONV,
    workspace,
    fileRefs: [committed.transfer.transfer_id],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'file_ref_hash_mismatch');
});

test('a superseded file ref is refused and the new one is accepted', async (t) => {
  const { workspace, store } = await fixture(t);
  const v1 = await upload(store, Buffer.from('version one'));
  const v2 = await upload(store, Buffer.from('version two'), { replaces: v1.transfer.transfer_id });

  const old = store.resolveFileRefs({ chatId: CHAT, conversationId: CONV, workspace, fileRefs: [v1.transfer.transfer_id] });
  assert.equal(old.ok, false);
  assert.equal(old.code, 'file_ref_superseded');

  const fresh = store.resolveFileRefs({ chatId: CHAT, conversationId: CONV, workspace, fileRefs: [v2.transfer.transfer_id] });
  assert.equal(fresh.ok, true);
});

test('an unparsable ledger is never overwritten', async (t) => {
  const { store } = await fixture(t);
  fs.writeFileSync(store.indexFile, '{not json');
  await assert.rejects(() => store.init({
    chatId: CHAT,
    filename: 'a.txt',
    size: 1,
    sha256: sha256(Buffer.from('a')),
  }), /不可读/u);
  assert.equal(fs.readFileSync(store.indexFile, 'utf8'), '{not json');
});

test('the input-file prefix states real paths and hashes, without inventing instructions', () => {
  const prefix = describeInputFiles([
    { relative_path: '.bridge/inbox/xfer_1/a.md', size: 12, sha256: 'a'.repeat(64) },
  ]);
  assert.match(prefix, /^\[BRIDGE INPUT FILES\]/u);
  assert.match(prefix, /\.bridge\/inbox\/xfer_1\/a\.md（12 字节/u);
  assert.match(prefix, /a{64}/u);
  assert.equal(describeInputFiles([]), '');
});

test('an abandoned open transfer is pruned on the next init, while committed ones survive', async (t) => {
  const { store, workspace } = await fixture(t);
  const abandoned = await store.init({
    chatId: CHAT,
    filename: 'abandoned.txt',
    size: 10,
    sha256: sha256(Buffer.from('0123456789')),
  });
  const id = abandoned.transfer.transfer_id;
  assert.equal(fs.existsSync(path.join(workspace, '.bridge', 'inbox', id)), false,
    '未提交的传输不该出现在 inbox 里');

  // 把它做旧到保留期之外，再发起一次新传输：过期目录应被清掉。
  const index = store._readIndex();
  index.transfers[id].created_at = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(store.indexFile, JSON.stringify(index));

  const kept = await upload(store, Buffer.from('kept file body'));
  await store.init({
    chatId: CHAT,
    filename: 'second.txt',
    size: 3,
    sha256: sha256(Buffer.from('abc')),
  });

  assert.equal(store._readIndex().transfers[id], undefined, '过期未提交的传输记录应被删除');
  assert.equal(fs.existsSync(store._transferDir(id)), false, '过期传输目录应被删除');
  assert.ok(store._readIndex().transfers[kept.transfer.transfer_id], '已提交的传输不能被顺手清掉');
});

test('pruneOpenTransfers clears only expired open records and reports how many', async (t) => {
  const { store } = await fixture(t);
  const { pruneOpenTransfers } = await import('../src/file-transfer.mjs');
  const fresh = await store.init({ chatId: CHAT, filename: 'fresh.txt', size: 1, sha256: sha256(Buffer.from('a')) });
  const stale = await store.init({ chatId: CHAT, filename: 'stale.txt', size: 1, sha256: sha256(Buffer.from('b')) });

  const index = store._readIndex();
  index.transfers[stale.transfer.transfer_id].created_at = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(store.indexFile, JSON.stringify(index));

  assert.equal(pruneOpenTransfers(store), 1);
  const left = store._readIndex().transfers;
  assert.equal(left[stale.transfer.transfer_id], undefined);
  assert.ok(left[fresh.transfer.transfer_id], '未过期的 open 传输要留着，断点续传还要用');
});

// ---- R1 新增：工作区授权、符号链接、落盘竞态 ------------------------------
//
// 这三点都不是「路径字符串看起来对」能证明的：绑定台账里的工作目录可能来自
// 过期快照；`.bridge` 可能是符号链接；目标文件可能在「检查」与「写入」之间
// 被别人创建。前两条靠真实路径判定，第三条交给 link 的 EEXIST。

test('a workspace outside the dispatch allowlist refuses the transfer', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-xfer-denied-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'outside');
  fs.mkdirSync(workspace);
  const allowed = path.join(root, 'allowed');
  fs.mkdirSync(allowed);
  const store = new FileTransferStore({
    cfg: { dataDir: path.join(root, 'data') },
    allowedRoots: [allowed],
    resolveTarget: () => ({ ok: true, conversation_id: CONV, workspace }),
  });
  const bytes = Buffer.from('x');
  await assert.rejects(
    () => store.init({ chatId: CHAT, filename: 'a.txt', size: 1, sha256: sha256(bytes) }),
    (error) => error.code === 'workspace_not_allowed',
  );
  assert.equal(fs.existsSync(path.join(workspace, '.bridge')), false, '一个字节都没落盘');
});

test('a workspace reached through a symlinked allowed root is accepted by real path', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-xfer-linkroot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const real = path.join(root, 'real');
  fs.mkdirSync(real);
  // 白名单给的是符号链接路径；真实目录在别处但同属允许的树。
  const link = path.join(root, 'link');
  fs.symlinkSync(real, link);
  const store = new FileTransferStore({
    cfg: { dataDir: path.join(root, 'data') },
    allowedRoots: [link],
    resolveTarget: () => ({ ok: true, conversation_id: CONV, workspace: real }),
  });
  const bytes = Buffer.from('ok');
  const result = await upload(store, bytes);
  assert.equal(result.transfer.status, 'committed', '真实路径在白名单内就该通过');
});

test('a .bridge directory swapped for a symlink is refused at commit', async (t) => {
  const { workspace, store } = await fixture(t);
  const bytes = Buffer.from('payload');
  const init = await store.init({ chatId: CHAT, filename: 'a.txt', size: bytes.length, sha256: sha256(bytes), chunkSize: 4096 });
  const id = init.transfer.transfer_id;
  store.writeChunk({ transferId: id, index: 0, dataBase64: bytes.toString('base64') });

  // 工作目录里的 .bridge 被换成指向别处的链接：路径字符串仍然在工作目录下，
  // 实际写入却会跑到链接目标。
  const outside = path.join(path.dirname(workspace), 'elsewhere');
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(workspace, '.bridge'));

  await assert.rejects(
    () => store.commit({ transferId: id }),
    (error) => error.code === 'unsafe_destination',
  );
  assert.equal(fs.existsSync(path.join(outside, 'inbox')), false, '没有写到链接指向的地方');
});

test('a file created at the destination between check and write is not overwritten', async (t) => {
  const { workspace, store } = await fixture(t);
  const bytes = Buffer.from('mine');
  const init = await store.init({ chatId: CHAT, filename: 'a.txt', size: bytes.length, sha256: sha256(bytes), chunkSize: 4096 });
  const id = init.transfer.transfer_id;
  store.writeChunk({ transferId: id, index: 0, dataBase64: bytes.toString('base64') });

  // 预先在目标路径放一份「别人的」文件：commit 必须拒绝，且不覆盖它。
  const destinationDir = path.join(workspace, '.bridge', 'inbox', id);
  fs.mkdirSync(destinationDir, { recursive: true });
  const destination = path.join(destinationDir, 'a.txt');
  fs.writeFileSync(destination, 'someone else');

  await assert.rejects(
    () => store.commit({ transferId: id }),
    (error) => error.code === 'destination_exists',
  );
  assert.equal(fs.readFileSync(destination, 'utf8'), 'someone else', '原文件未被覆盖');
});

test('binary round-trip is byte exact: PNG-like and ZIP-like payloads', async (t) => {
  const { store } = await fixture(t);
  // 不解析格式，只保证原始字节原样到达。PNG 头 + 随机体；ZIP 本地文件头 + 随机体。
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(5_000)]);
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), crypto.randomBytes(7_000)]);
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(3_000)]);
  for (const [name, bytes] of [['image.png', png], ['bundle.zip', zip], ['doc.pdf', pdf]]) {
    const result = await upload(store, bytes, { filename: name });
    assert.equal(result.transfer.status, 'committed');
    assert.deepEqual(fs.readFileSync(result.transfer.destination), bytes, `${name} 必须逐字节相同`);
  }
});

// ---- R1 新增：附件在派发前的校验 ------------------------------------------
//
// 任务侧真正发出去之前会再核一次哈希（`_withInputFiles` → `verifyFiles`）。
// 这里直接测那一层：文件在提交后被改过，就不能带着一条「文件在这里」的说明
// 把 Agent 启动起来。

test('a committed file tampered after commit is refused by verifyFiles, blocking dispatch', async (t) => {
  const { store } = await fixture(t);
  const bytes = Buffer.from('original content');
  const result = await upload(store, bytes);
  const [file] = (await store.resolveFileRefs({
    chatId: CHAT, conversationId: CONV, fileRefs: [result.transfer.transfer_id],
  })).files;

  assert.equal(store.verifyFiles([file]), null, '原始文件应当通过');

  fs.writeFileSync(file.path, 'tampered content');
  const problem = store.verifyFiles([file]);
  assert.ok(problem, '改过的文件必须被拒绝');
  assert.match(problem, /不一致/u);
});

test('an open transfer can never be referenced by a task', async (t) => {
  const { store } = await fixture(t);
  const bytes = Buffer.from('pending');
  const init = await store.init({ chatId: CHAT, filename: 'p.txt', size: bytes.length, sha256: sha256(bytes), chunkSize: 4096 });
  const resolved = store.resolveFileRefs({ chatId: CHAT, conversationId: CONV, fileRefs: [init.transfer.transfer_id] });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, 'file_ref_not_committed', '未提交的传输对 Agent 不可见');
});

test('no input_files means no prefix and no behaviour change', () => {
  assert.equal(describeInputFiles([]), '');
  assert.equal(describeInputFiles(undefined), '');
});

// ---- R2 新增：绑定代际、链接跟随、范围授权 --------------------------------
//
// 这三组的共同点：路径字符串、哈希、chat/conversation/workspace 三重比对全都
// 「通过」，实际交出去的东西却不对。前两组是解绑重绑后继续可用旧引用，第二组
// 是提交后把落盘文件换成同内容的链接去读工作目录外的数据。

test('a file uploaded under an older binding generation is refused after rebinding the same session', async (t) => {
  const { workspace, store } = await fixture(t);
  store.resolveTarget = () => ({
    ok: true, conversation_id: CONV, workspace, binding_id: 'bind_test', binding_revision: 1,
  });
  const committed = await upload(store, Buffer.from('generation one'));
  const ref = committed.transfer.transfer_id;
  assert.equal(store._readIndex().transfers[ref].binding_revision, 1);

  // 同一份内容在解绑重绑之后重新发起：旧记录属于上一代，不能被当成本次上传。
  store.resolveTarget = () => ({
    ok: true, conversation_id: CONV, workspace, binding_id: 'bind_test', binding_revision: 2,
  });
  const again = await store.init({
    chatId: CHAT, filename: 'note.txt', size: 14, sha256: sha256(Buffer.from('generation one')), chunkSize: 4096,
  });
  assert.equal(again.duplicate, false, '跨代不能再复用上一代已提交的传输');
  assert.notEqual(again.transfer.transfer_id, ref, '新代必须产生自己的传输');

  // 直接引用上一代的 ID：拒绝。
  const stale = store.resolveFileRefs({
    chatId: CHAT, conversationId: CONV, workspace, fileRefs: [ref], bindingId: 'bind_test', bindingRevision: 2,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'file_ref_wrong_generation');

  // 同一代内仍然可用。
  const sameGen = store.resolveFileRefs({
    chatId: CHAT, conversationId: CONV, workspace, fileRefs: [ref], bindingId: 'bind_test', bindingRevision: 1,
  });
  assert.equal(sameGen.ok, true);
});

test('commit after a rebind to the same session is refused by the generation check', async (t) => {
  const { workspace, store } = await fixture(t);
  store.resolveTarget = () => ({
    ok: true, conversation_id: CONV, workspace, binding_id: 'bind_test', binding_revision: 3,
  });
  const bytes = Buffer.from('half way');
  const init = await store.init({ chatId: CHAT, filename: 'g.txt', size: bytes.length, sha256: sha256(bytes), chunkSize: 4096 });
  const id = init.transfer.transfer_id;
  store.writeChunk({ transferId: id, index: 0, dataBase64: bytes.toString('base64') });

  // 解绑重绑同一条会话：binding_id 与 workspace 都没变，只有代际变了。
  store.resolveTarget = () => ({
    ok: true, conversation_id: CONV, workspace, binding_id: 'bind_test', binding_revision: 4,
  });
  await assert.rejects(() => store.commit({ transferId: id }), /绑定或工作目录已变化/u);
  assert.equal(fs.existsSync(path.join(workspace, '.bridge', 'inbox')), false);
});

test('a committed file swapped for a symlink with identical bytes is refused, not read through', async (t) => {
  const { root, workspace, store } = await fixture(t);
  const bytes = Buffer.from('same bytes, different file');
  const committed = await upload(store, bytes);
  const ref = committed.transfer.transfer_id;

  // 工作目录外放一份内容完全相同的文件，再把落盘文件换成指向它的链接。
  // 只看大小与哈希的话，这次「校验」会通过，Agent 读到的却是区外那份。
  const outside = path.join(root, 'outside-secret.txt');
  fs.writeFileSync(outside, bytes);
  fs.rmSync(committed.transfer.destination);
  fs.symlinkSync(outside, committed.transfer.destination);

  const resolved = store.resolveFileRefs({
    chatId: CHAT, conversationId: CONV, workspace, fileRefs: [ref],
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, 'file_ref_symlink');
  assert.equal(resolved.files, undefined, '不得把链接路径交给 Agent');
});

test('a parent directory swapped for a symlink after commit is refused at read time', async (t) => {
  const { root, workspace, store } = await fixture(t);
  const bytes = Buffer.from('body');
  const committed = await upload(store, bytes, { filename: 'sub.txt' });
  const ref = committed.transfer.transfer_id;

  // 把 inbox 下的传输目录换成指向区外的链接，文件本体也搬到那里。
  const transferDir = path.dirname(committed.transfer.destination);
  const outside = path.join(root, 'outside-dir');
  fs.mkdirSync(outside);
  fs.renameSync(committed.transfer.destination, path.join(outside, 'sub.txt'));
  fs.rmdirSync(transferDir);
  fs.symlinkSync(outside, transferDir);

  const resolved = store.resolveFileRefs({ chatId: CHAT, conversationId: CONV, workspace, fileRefs: [ref] });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, 'file_ref_outside_workspace');
});

test('verifyFiles refuses a symlinked input file and a workspace that moved away', async (t) => {
  const { root, workspace, store } = await fixture(t);
  const bytes = Buffer.from('dispatch guard');
  const committed = await upload(store, bytes);
  const [file] = store.resolveFileRefs({ chatId: CHAT, conversationId: CONV, fileRefs: [committed.transfer.transfer_id] }).files;

  assert.equal(store.verifyFiles([file], { workspace }), null, '原始文件应通过');

  const outside = path.join(root, 'elsewhere.txt');
  fs.writeFileSync(outside, bytes);
  fs.rmSync(file.path);
  fs.symlinkSync(outside, file.path);
  const problem = store.verifyFiles([file], { workspace });
  assert.ok(problem);
  assert.match(problem, /符号链接|越出工作目录/u);
});

test('a workspace outside the allowlist but covered by the AionUi conversation scope is accepted', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-xfer-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 造一个形状合规的 AionUi 会话目录，并给出对应的范围授权。
  const userId = 'user_0123456789abcdef';
  const scopeRoot = path.join(root, 'conversations', 'users', '0123456789abcdef');
  const day = path.join(scopeRoot, '2026', '11', '26');
  const workspace = path.join(day, 'claude-temp-abcd1234');
  fs.mkdirSync(workspace, { recursive: true });
  const scope = {
    version: 1,
    user_id: userId,
    root: scopeRoot,
    real_root: fs.realpathSync(scopeRoot),
    backend: 'claude',
    conversation_id: 'abcd1234',
    conversation_workspace: workspace,
  };
  const allowed = path.join(root, 'allowed');
  fs.mkdirSync(allowed);
  const store = new FileTransferStore({
    cfg: { dataDir: path.join(root, 'data'), aionuiConversationScope: scope },
    allowedRoots: [allowed],
    resolveTarget: () => ({ ok: true, conversation_id: 'abcd1234', workspace }),
  });
  const result = await upload(store, Buffer.from('scoped upload'));
  assert.equal(result.transfer.status, 'committed', '范围授权覆盖的会话目录与派发侧同样放行');
});

test('the Bridge data directory is never accepted as a session workspace', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-xfer-data-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  // 白名单给的就是 root——dataDir 在它下面，只靠白名单会被放行。
  const store = new FileTransferStore({
    cfg: { dataDir },
    allowedRoots: [root],
    resolveTarget: () => ({ ok: true, conversation_id: CONV, workspace: dataDir }),
  });
  const bytes = Buffer.from('x');
  await assert.rejects(
    () => store.init({ chatId: CHAT, filename: 'a.txt', size: 1, sha256: sha256(bytes) }),
    (error) => error.code === 'workspace_not_allowed',
  );
  assert.equal(fs.existsSync(path.join(dataDir, '.bridge')), false);
});

// ---- R2 新增：崩溃遗留锁的回收 --------------------------------------------
//
// 持锁进程崩溃会留下一个没有主人的锁文件，之后每一次上传都报「正被写入」，
// 用户看到的是文件功能永久坏掉。回收必须只针对真的没人持有的锁：活进程的锁
// 不能被抢，pid 被复用、慢请求也不能被误判。

test('a legacy record without a generation cannot be proven current and is refused', async (t) => {
  const { workspace, store } = await fixture(t);
  const committed = await upload(store, Buffer.from('legacy bytes'));
  const ref = committed.transfer.transfer_id;
  // 升级前写入的记录没有 binding_revision：它只能证明「某次绑定期间上传过」。
  const index = store._readIndex();
  delete index.transfers[ref].binding_revision;
  fs.writeFileSync(store.indexFile, JSON.stringify(index));

  const resolved = store.resolveFileRefs({
    chatId: CHAT, conversationId: CONV, workspace, fileRefs: [ref], bindingId: 'bind_test', bindingRevision: 1,
  });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, 'file_ref_legacy_generation');
  // 调用方没有代际可比时（无绑定解析的路径）仍按原三重核对放行，不误伤。
  const loose = store.resolveFileRefs({ chatId: CHAT, conversationId: CONV, workspace, fileRefs: [ref] });
  assert.equal(loose.ok, true);
});

test('a lock left by a crashed process is reclaimed instead of blocking forever', async (t) => {
  const { store } = await fixture(t);
  fs.writeFileSync(store.lockFile, JSON.stringify({ pid: 2_147_483_646, token: 'dead', at: Date.now() - 86_400_000 }));
  const result = await upload(store, Buffer.from('after crash'));
  assert.equal(result.transfer.status, 'committed', '崩溃残留的锁应被回收，上传继续');
  assert.equal(fs.existsSync(store.lockFile), false, '回收后锁必须被清掉');
});

test('a lock held by a live process is respected, even when it is old', async (t) => {
  const { store } = await fixture(t);
  const bytes = Buffer.from('blocked');
  // 本进程「正持有」这把锁：不是残留，不能被抢。
  fs.writeFileSync(store.lockFile, JSON.stringify({ pid: process.pid, token: 'live', at: Date.now() }));
  await assert.rejects(
    () => store.init({ chatId: CHAT, filename: 'a.txt', size: bytes.length, sha256: sha256(bytes) }),
    (error) => error.code === 'transfer_busy',
  );
  // 另一个活进程持锁、且已持了一段时间：同样不能被当成残留。
  fs.rmSync(store.lockFile);
  fs.writeFileSync(store.lockFile, JSON.stringify({ pid: process.ppid, token: 'slow', at: Date.now() - 60_000 }));
  await assert.rejects(
    () => store.init({ chatId: CHAT, filename: 'a.txt', size: bytes.length, sha256: sha256(bytes) }),
    (error) => error.code === 'transfer_busy',
  );
});
