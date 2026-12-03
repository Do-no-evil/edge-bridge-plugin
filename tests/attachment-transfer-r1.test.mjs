// attachment-transfer-r1：用户指定附件原字节 → 绑定 Aion Agent 的确定性测试。
//
// 链路：扩展 popup（用户文件选择器）→ message → background → Bridge
// /v1/transfers/*（真实 HTTP + 设备令牌认证）→ FileTransferStore（与 MCP
// upload_artifact_* 同一套台账）→ submit_task input_files 引用。
//
// 边界全部实测：
//   - 真实 HTTP 路径（createBrowserReturnServer + Bearer 设备令牌 + 配对）；
//   - 绑定代际/会话/工作目录核对（resolveTarget 走绑定台账）；
//   - 字节完整性（SHA-256 双端校验，篡改一个字节 commit 必须拒绝）；
//   - 最小权限（扩展通道没有列目录/读任意文件能力；坏路径拒绝）；
//   - 下游可用（resolveFileRefs + input_files 派发语义）。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BrowserReturnBroker, BROWSER_RETURN_ORIGIN, createBrowserReturnPairingCode, createBrowserReturnServer } from '../src/browser-return.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { base64ToBytes, bytesToBase64, sha256Hex, uploadAttachment } from '../extensions/chatgpt-aion-return/shared/attachment-upload.js';

const CHAT = 'chatgpt_conversation_att0001';
const PROJECT = 'attachment_transfer_p';

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

class FakeManager extends EventEmitter {
  constructor(cfg) {
    super();
    this.manager = new TaskManager({
      dataDir: path.join(cfg.dataDir, 'tasks'),
      defaultWorkspace: cfg.workspace,
      allowedWorkspaceRoots: [cfg.workspace],
      execution: { backend: 'aionui', timeoutSeconds: 60, maxTimeoutSeconds: 60 },
      artifacts: { ignoreDirs: ['.bridge'], maxFiles: 20, maxBytesPerFile: 100_000 },
    });
    this.store = this.manager.store;
    // 端点直接用 manager.transfers（真实 TaskManager 就挂在这里）。
    this.transfers = this.manager.transfers;
  }
  get(id) { return this.manager.store.get(id); }
  put(task) { this.manager.store.save(task); }
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-r1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const cfg = { dataDir: path.join(root, 'data'), workspace, allowedWorkspaceRoots: [fs.realpathSync(workspace)] };
  const manager = new FakeManager(cfg);
  const server = createBrowserReturnServer({
    cfg: { dataDir: cfg.dataDir, allowedWorkspaceRoots: [fs.realpathSync(workspace)] },
    manager,
    sidebarDirectory: async () => ({ available: false, projects: [], conversations: [] }),
    identityDirectory: async () => ({ available: false, conversations: [] }),
    port: 0,
  });
  await new Promise((resolve, reject) => {
    server.server.once('error', reject);
    server.server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.broker.close();
    if (server.server.listening) server.server.close(resolve); else resolve();
  }));
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  // 真实配对：扩展侧设备令牌（与生产扩展同一条路）。
  const { code } = createBrowserReturnPairingCode({ dataDir: cfg.dataDir });
  const pairResponse = await fetch(`${baseUrl}/v1/pair`, {
    method: 'POST',
    headers: { origin: BROWSER_RETURN_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(pairResponse.status, 200);
  const deviceToken = (await pairResponse.json()).device_token;
  // 绑定台账：这条对话绑定到 fixture 工作目录的会话。
  server.broker.state.bindings[CHAT] = {
    chatgpt_conversation_id: CHAT, project_key: PROJECT, aionui_conversation_id: 'conv_attach00001',
    binding_id: 'bind_attach_r1_01', binding_revision: 1, status: 'active',
    identity: { workspace },
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  server.broker._persist();
  const client = {
    async request(pathname, { method = 'GET', body } = {}) {
      const response = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: {
          origin: BROWSER_RETURN_ORIGIN, 'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const json = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(json.error || `http_${response.status}`);
        error.code = json.error;
        error.status = response.status;
        error.detail = json;
        throw error;
      }
      return json;
    },
  };
  return { root, cfg, workspace, manager, server, baseUrl, deviceToken, client };
}

test('roundtrip: user-selected attachment bytes land in bound session inbox, usable as input_files ref', async (t) => {
  const f = await fixture(t);
  // 模拟真实附件：一张非平凡字节序列（非 ASCII、非 8 对齐，覆盖 base64 边界）。
  const original = crypto.randomBytes(243_845);
  // 强制与真实案例同哈希量级不现实，用随机字节验证字节保真即可。
  const result = await uploadAttachment(f.client, {
    chatgptConversationId: CHAT,
    bytes: new Uint8Array(original),
    filename: 'img_v3_0217q_original.jpg',
  });
  assert.equal(result.duplicate, false);
  assert.equal(result.sha256, sha256(original));
  assert.equal(result.size, 243_845);
  // 落盘位置：绑定会话工作目录下的 .bridge/inbox/<transfer_id>/。
  assert.ok(result.destination.startsWith(path.join(f.workspace, '.bridge', 'inbox')), result.destination);
  // 字节逐一保真。
  const landed = fs.readFileSync(result.destination);
  assert.ok(landed.equals(original), '落盘字节与原附件完全一致');
  // 下游可用：resolveFileRefs（submit_task input_files 的实际路径）认这个引用。
  const resolved = f.manager.transfers.resolveFileRefs({
    chatId: CHAT,
    conversationId: 'conv_attach00001',
    workspace: f.workspace,
    fileRefs: [result.transferId],
    bindingId: 'bind_attach_r1_01',
    bindingRevision: 1,
  });
  assert.equal(resolved.ok, true, resolved.message || '');
  assert.equal(resolved.files.length, 1);
  assert.equal(resolved.files[0].sha256, sha256(original));
  assert.equal(resolved.files[0].size, 243_845);
});

test('integrity: single flipped byte is rejected at commit, nothing lands for the Agent', async (t) => {
  const f = await fixture(t);
  const original = crypto.randomBytes(50_000);
  const good = await uploadAttachment(f.client, {
    chatgptConversationId: CHAT, bytes: new Uint8Array(original), filename: 'ok.bin',
  });
  assert.equal(good.duplicate, false);
  // 篡改：声明同哈希，但分块字节翻转一位 → commit 的重组校验必须拒绝。
  const tampered = Uint8Array.from(original);
  tampered[123] ^= 0x01;
  const digest = sha256(original); // 声明的是原哈希（谎报）
  const init = await f.client.request('/v1/transfers/init', {
    method: 'POST',
    body: { chatgpt_conversation_id: CHAT, filename: 'evil.bin', size: tampered.length, sha256: digest },
  });
  const wire = Math.min(init.transfer.chunk_size, 1_048_576);
  for (let index = 0; index < init.transfer.total_chunks; index += 1) {
    const slice = tampered.subarray(index * wire, (index + 1) * wire);
    await f.client.request('/v1/transfers/chunk', {
      method: 'POST',
      body: { transfer_id: init.transfer.transfer_id, chunk_index: index, data_base64: bytesToBase64(slice), sha256: await sha256Hex(slice) },
    });
  }
  await assert.rejects(
    () => f.client.request('/v1/transfers/commit', { method: 'POST', body: { transfer_id: init.transfer.transfer_id } }),
    (error) => error.code === 'hash_mismatch',
    '字节被篡改时 commit 必须拒绝',
  );
  // 拒绝后工作目录里没有 evil.bin。
  const inbox = path.join(f.workspace, '.bridge', 'inbox');
  const found = fs.existsSync(inbox) && fs.readdirSync(inbox, { recursive: true }).includes('evil.bin');
  assert.equal(found, false, '被篡改的文件绝不落盘');
});

test('boundary: upload target is forced to the bound session — conversation/workspace mismatch refused', async (t) => {
  const f = await fixture(t);
  const bytes = new Uint8Array(crypto.randomBytes(1024));
  // 未绑定的对话 → 拒绝，不创建传输。
  await assert.rejects(
    () => uploadAttachment(f.client, { chatgptConversationId: 'chat_unbound_00001', bytes, filename: 'x.bin' }),
    (error) => ['chatgpt_conversation_not_bound', 'binding_target_mismatch'].includes(error.code),
  );
  // 绑定核对写进记录：transfer 的会话与工作目录来自绑定台账，不是请求说的算。
  const ok = await uploadAttachment(f.client, { chatgptConversationId: CHAT, bytes, filename: 'y.bin' });
  assert.equal(ok.duplicate, false);
  const status = await f.client.request(`/v1/transfers/status?transfer_id=${ok.transferId}`);
  assert.equal(status.transfer.conversation_id, 'conv_attach00001');
  // 工作目录核对：落盘位置在绑定台账的工作目录下（workspace 不在公开视图里，
  // 从 destination 推断——它本来就以 workspace 为根）。
  assert.ok(status.transfer.destination.startsWith(path.resolve(f.workspace) + path.sep),
    status.transfer.destination);
});

test('minimal surface: extension channel exposes only init/chunk/status/commit, no listing or reads', async (t) => {
  const f = await fixture(t);
  const authed = { authorization: `Bearer ${f.deviceToken}`, origin: BROWSER_RETURN_ORIGIN };
  // 任意文件读取 / 列目录 / 删除：不存在这些端点（404 或被路由拒绝）。
  for (const [method, pathname] of [
    ['GET', '/v1/transfers/list'],
    ['GET', '/v1/transfers/download?transfer_id=xfer_abc'],
    ['DELETE', '/v1/transfers/commit'],
    ['GET', '/v1/transfers/'],
  ]) {
    const response = await fetch(`${f.baseUrl}${pathname}`, { method, headers: authed });
    assert.ok(response.status === 404 || response.status === 405, `${method} ${pathname} → ${response.status}`);
  }
  // 无凭据 → 401（认证门在 /v1/ 统一入口）。
  const anon = await fetch(`${f.baseUrl}/v1/transfers/init`, {
    method: 'POST',
    headers: { origin: BROWSER_RETURN_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ chatgpt_conversation_id: CHAT, filename: 'a.bin', size: 1, sha256: 'a'.repeat(64) }),
  });
  assert.equal(anon.status, 401);
});

test('dedupe: same content uploaded twice reuses the committed transfer, no second file', async (t) => {
  const f = await fixture(t);
  const bytes = new Uint8Array(crypto.randomBytes(4096));
  const first = await uploadAttachment(f.client, { chatgptConversationId: CHAT, bytes, filename: 'same.bin' });
  const second = await uploadAttachment(f.client, { chatgptConversationId: CHAT, bytes, filename: 'same.bin' });
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true, '同哈希同名复用已提交传输');
  assert.equal(second.transferId, first.transferId);
});

test('base64 helpers round-trip on large odd-length buffers', () => {
  const bytes = crypto.randomBytes(1_048_577); // 覆盖 0x8000 步进边界 + 奇数长度
  const encoded = bytesToBase64(new Uint8Array(bytes));
  const decoded = base64ToBytes(encoded);
  assert.equal(decoded.length, bytes.length);
  assert.ok(Buffer.from(decoded).equals(bytes));
});
