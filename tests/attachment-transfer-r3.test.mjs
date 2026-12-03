// attachment-transfer-r3：import_attachment（平台附件直达工具）的确定性测试。
//
// 链路：平台把用户上传的附件作为 file 参数注入 tools/call（download_url +
// file_id，OpenAI「Define file inputs」的 openai/fileParams 约定）→ Bridge
// 安全下载（src/file-fetch.mjs：HTTPS-only、公网地址、逐跳重校验、重定向/
// 大小/超时上限、签名 URL 不落任何记录）→ FileTransferStore（与
// upload_artifact_* 同一套台账）→ submit_task input_files 引用。
//
// 全部用注入的假 get/lookup 编排，真实 HTTPS 不在本测试范围（真实 JPG 验收
// 留待部署后用 ChatGPT 实际 tunnel 验证——本地无法证明平台会传 file 参数）。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TaskManager } from '../src/tasks.mjs';
import { MCP_TOOLS, callTool, handleRpc } from '../src/mcp.mjs';
import { deriveAttachmentFilename, isPublicIp } from '../src/file-fetch.mjs';

const CHAT = 'chatgpt_conversation_att3001';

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
    this.transfers = this.manager.transfers;
  }
  get(id) { return this.manager.store.get(id); }
  put(task) { this.manager.store.save(task); }
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-r3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const cfg = { dataDir: path.join(root, 'data'), workspace };
  const manager = new FakeManager(cfg);
  // 绑定台账：这条对话绑定到 fixture 工作目录的会话（与生产 resolveTarget 同形）。
  manager.transfers.resolveTarget = (chatId) => {
    if (chatId !== CHAT) return { ok: false, code: 'chatgpt_conversation_not_bound' };
    return {
      ok: true,
      conversation_id: 'conv_attach30001',
      workspace,
      binding_id: 'bind_attach_r3_01',
      binding_revision: 1,
    };
  };
  const ctx = { manager, cfg };
  return { root, cfg, workspace, manager, ctx, transfers: manager.transfers };
}

/** 假下载源：按 URL 注册响应（状态/头/字节），记录收到的请求（不含密钥）。 */
function fakeGet(routes, log = []) {
  return async function get(urlString) {
    const url = new URL(urlString);
    log.push({ host: url.host, pathname: url.pathname });
    const route = routes.get(url.host);
    if (!route) throw Object.assign(new Error('no route'), { code: 'download_failed' });
    const hit = typeof route === 'function' ? route(url) : route;
    if (hit instanceof Error) throw hit;
    return {
      status: hit.status ?? 200,
      headers: { ...(hit.headers || {}) },
      body: hit.body ?? Buffer.from(hit.bytes ?? ''),
    };
  };
}

/** 假 DNS：任何主机名都解析到一个公网地址（主机名合法性由用例自行控制）。 */
const PUBLIC_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];

/** 带假 DNS 的调用上下文：真实网络全程零接触。 */
function ctxWithDownload(f, routes, log) {
  return {
    ...f.ctx,
    downloadAttachment: fakeGet(routes, log),
    downloadAttachmentLookup: PUBLIC_LOOKUP,
  };
}

// ---- 1. schema 与元数据 ----

test('import_attachment descriptor carries openai/fileParams meta and required file shape', () => {
  const tool = MCP_TOOLS.find((item) => item.name === 'import_attachment');
  assert.ok(tool, '工具已注册');
  assert.deepEqual(tool._meta, { 'openai/fileParams': ['file'] }, '描述符必须带 fileParams 元数据');
  const file = tool.inputSchema.properties.file;
  assert.ok(file, '顶层 file 对象存在');
  assert.deepEqual(file.required, ['download_url', 'file_id'], 'download_url 与 file_id 必填');
  for (const prop of ['download_url', 'file_id', 'mime_type', 'file_name']) {
    assert.ok(file.properties[prop], `file.${prop} 已声明`);
  }
  assert.deepEqual(tool.inputSchema.required, ['file']);
  assert.equal(tool.inputSchema.additionalProperties, false);
});

test('tools/list preserves the fileParams metadata verbatim (tools/list 保留元数据)', async () => {
  const listed = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, {});
  const tool = listed.result.tools.find((item) => item.name === 'import_attachment');
  assert.ok(tool, 'tools/list 含 import_attachment');
  assert.deepEqual(tool._meta, { 'openai/fileParams': ['file'] }, '元数据原样透传，不被剥离');
});

// ---- 2. mock 下载 → 台账 → input_files 引用 ----

test('mock download: bytes land in bound workspace inbox, hash-verified, usable as input_files ref', async (t) => {
  const f = await fixture(t);
  // 非平凡字节序列：非 8 对齐长度覆盖 base64/分块边界。
  const original = crypto.randomBytes(243_845);
  const routes = new Map([['files.platform.example', { bytes: original, headers: { 'content-type': 'image/jpeg' } }]]);
  const ctx = ctxWithDownload(f, routes);
  const result = await callTool('import_attachment', {
    file: {
      download_url: 'https://files.platform.example/signed/abc123?exp=9999',
      file_id: 'file_att3001',
      file_name: 'A.review.jpg',
    },
    chatgpt_conversation_id: CHAT,
  }, ctx);
  assert.equal(result.isError, false, result.structuredContent?.error || '');
  const payload = result.structuredContent;
  assert.equal(payload.ok, true);
  assert.equal(payload.file_id, 'file_att3001');
  assert.equal(payload.sha256, sha256(original));
  assert.equal(payload.size, 243_845);
  assert.equal(payload.filename, 'A.review.jpg', 'file_name 优先作为落盘名');
  assert.ok(payload.destination.startsWith(path.join(f.workspace, '.bridge', 'inbox')), payload.destination);
  // 字节逐一保真。
  assert.ok(fs.readFileSync(payload.destination).equals(original), '落盘字节与下载字节完全一致');
  // 下游可用：resolveFileRefs（submit_task input_files 的实际路径）认这个引用。
  const resolved = f.transfers.resolveFileRefs({
    chatId: CHAT,
    conversationId: 'conv_attach30001',
    workspace: f.workspace,
    fileRefs: [payload.transfer_id],
    bindingId: 'bind_attach_r3_01',
    bindingRevision: 1,
  });
  assert.equal(resolved.ok, true, resolved.message || '');
  assert.equal(resolved.files[0].sha256, sha256(original));
});

test('mime_type fallback derives filename when file_name is absent; content-type header fills in', async (t) => {
  const f = await fixture(t);
  const bytes = crypto.randomBytes(2048);
  const routes = new Map([['files.platform.example', { bytes, headers: { 'content-type': 'image/png; charset=binary' } }]]);
  const ctx = ctxWithDownload(f, routes);
  const result = await callTool('import_attachment', {
    file: { download_url: 'https://files.platform.example/x', file_id: 'file_mime0001' },
    chatgpt_conversation_id: CHAT,
  }, ctx);
  assert.equal(result.structuredContent.ok, true, result.structuredContent?.error || '');
  // 响应头 content-type 先于参数缺失的 mime_type；两者都没有时退 attachment.bin
  assert.equal(result.structuredContent.filename, 'attachment.png');
});

test('duplicate import of identical content reuses the committed transfer', async (t) => {
  const f = await fixture(t);
  const bytes = crypto.randomBytes(4096);
  const routes = new Map([['files.platform.example', { bytes }]]);
  const ctx = ctxWithDownload(f, routes);
  const args = {
    file: { download_url: 'https://files.platform.example/same', file_id: 'file_dup00001', file_name: 'same.bin' },
    chatgpt_conversation_id: CHAT,
  };
  const first = await callTool('import_attachment', args, ctx);
  const second = await callTool('import_attachment', args, ctx);
  assert.equal(first.structuredContent.duplicate, false);
  assert.equal(second.structuredContent.duplicate, true);
  assert.equal(second.structuredContent.transfer_id, first.structuredContent.transfer_id);
});

// ---- 3. 拒绝非法地址（SSRF 与下载边界） ----

async function expectImportError(ctx, file, expectedCode) {
  const result = await callTool('import_attachment', {
    file,
    chatgpt_conversation_id: CHAT,
  }, ctx);
  assert.equal(result.isError, true, `应拒绝：${expectedCode}`);
  const payload = result.structuredContent;
  assert.equal(payload.ok, false);
  assert.equal(payload.code, expectedCode, `错误码：${payload.code} / ${payload.error}`);
  // 签名 URL 绝不出现在任何应答文本里。
  const text = JSON.stringify(result);
  assert.ok(!text.includes('secret-token'), '应答不得携带签名 URL 中的密钥片段');
  assert.ok(!text.includes(String(file.download_url)), '应答不得回显完整 URL');
  return payload;
}

const SSRF_CASES = [
  ['http://files.platform.example/x', 'url_scheme_not_https', '明文 HTTP'],
  ['https://user:pw@files.platform.example/x', 'url_credentials_not_allowed', '带凭据'],
  ['https://localhost/x?sig=secret-token', 'url_host_not_allowed', 'localhost'],
  ['https://metadata.local/x', 'url_host_not_allowed', '.local'],
  ['https://svc.internal/x', 'url_host_not_allowed', '.internal'],
  ['https://127.0.0.1/x', 'ssrf_private_address', '回环 IPv4'],
  ['https://169.254.169.254/latest/meta-data', 'ssrf_private_address', '云元数据地址'],
  ['https://10.1.2.3/x', 'ssrf_private_address', '私有 10/8'],
  ['https://192.168.1.5/x', 'ssrf_private_address', '私有 192.168'],
  ['https://[::1]/x', 'ssrf_private_address', '回环 IPv6'],
  ['https://[fe80::1]/x', 'ssrf_private_address', '链路本地 IPv6'],
  ['https://[fd00::1]/x', 'ssrf_private_address', 'ULA IPv6'],
];

test('rejects illegal download addresses before any network activity (SSRF 面)', async (t) => {
  const f = await fixture(t);
  let networkTouched = 0;
  const ctx = {
    ...f.ctx,
    downloadAttachment: () => { networkTouched += 1; return { status: 200, headers: {}, body: Buffer.from('leak') }; },
    downloadAttachmentLookup: PUBLIC_LOOKUP,
  };
  for (const [url, code, label] of SSRF_CASES) {
    await expectImportError(ctx, { download_url: url, file_id: 'file_ssrf0001' }, code);
  }
  assert.equal(networkTouched, 0, '全部在发起下载前拒绝，网络层零接触');
  // 台账无任何传输产生。
  assert.equal(f.transfers.list({ chatId: CHAT }).count, 0, '被拒绝的导入不产生传输');
});

test('DNS resolving to a private address is rejected; public resolution passes through the fake transport', async (t) => {
  const f = await fixture(t);
  const lookups = [];
  const fakeLookup = async (host) => {
    lookups.push(host);
    if (host === 'evil.example') return [{ address: '10.9.8.7', family: 4 }];
    return [{ address: '93.184.216.34', family: 4 }];
  };
  // 通过真实编排层（downloadAttachmentFile）验证 DNS 侧判定。
  const { downloadAttachmentFile } = await import('../src/file-fetch.mjs');
  const requests = [];
  const fakeGet = async (urlString, opts) => {
    requests.push({ urlString, addresses: opts.addresses });
    return { status: 200, headers: {}, body: Buffer.from('ok') };
  };
  // 私有解析 → 拒绝（编排层先解析、逐地址复核，再交给传输层）。
  await assert.rejects(
    () => downloadAttachmentFile('https://evil.example/x?sig=secret-token', { lookup: fakeLookup, get: fakeGet }),
    (error) => error.code === 'ssrf_private_address',
  );
  assert.equal(requests.length, 0, '解析失败时不发起任何传输');
  // 公网解析 → 传输层收到已核验的地址列表。
  const bytes = await downloadAttachmentFile('https://good.example/x', { lookup: fakeLookup, get: fakeGet });
  assert.equal(bytes.bytes.toString(), 'ok');
  assert.deepEqual(requests[0].addresses, [{ address: '93.184.216.34', family: 4 }],
    '传输层拿到的是解析并复核过的地址（钉址依据）');
});

test('redirect to a private address is rejected at the hop (每一跳重校验)', async (t) => {
  const f = await fixture(t);
  const routes = new Map([
    ['files.platform.example', { status: 302, headers: { location: 'https://169.254.169.254/latest' } }],
  ]);
  const ctx = ctxWithDownload(f, routes);
  await expectImportError(
    ctx,
    { download_url: 'https://files.platform.example/hop', file_id: 'file_redir001' },
    'ssrf_private_address',
  );
  assert.equal(f.transfers.list({ chatId: CHAT }).count, 0);
});

test('redirect loop hits the cap; plain redirect to public host is followed', async (t) => {
  const f = await fixture(t);
  // 成路径环：永远 302 到自己 → 重定向上限拒绝。
  const loop = new Map([
    ['loop.platform.example', { status: 302, headers: { location: 'https://loop.platform.example/again' } }],
  ]);
  await expectImportError(
    { ...f.ctx, downloadAttachment: fakeGet(loop), downloadAttachmentLookup: PUBLIC_LOOKUP },
    { download_url: 'https://loop.platform.example/start', file_id: 'file_loop001' },
    'too_many_redirects',
  );
  // 正常跳转：公网目标跟随后取到字节。
  const bytes = crypto.randomBytes(1024);
  const chained = new Map([
    ['old.platform.example', { status: 301, headers: { location: 'https://new.platform.example/final' } }],
    ['new.platform.example', { bytes }],
  ]);
  const ctx = { ...f.ctx, downloadAttachment: fakeGet(chained), downloadAttachmentLookup: PUBLIC_LOOKUP };
  const result = await callTool('import_attachment', {
    file: { download_url: 'https://old.platform.example/start', file_id: 'file_chain01', file_name: 'chain.bin' },
    chatgpt_conversation_id: CHAT,
  }, ctx);
  assert.equal(result.structuredContent.ok, true, result.structuredContent?.error || '');
  assert.equal(result.structuredContent.sha256, sha256(bytes));
});

test('size and status boundaries: oversized header, oversized body, HTTP error, timeout', async (t) => {
  const f = await fixture(t);
  const big = Buffer.alloc(513 * 1024 * 1024, 0x41);
  const routes = new Map([
    ['big.platform.example', { bytes: big, headers: { 'content-length': String(big.length) } }],
    ['grow.platform.example', { bytes: big, headers: {} }],
    ['err.platform.example', { status: 403, body: Buffer.from('forbidden') }],
  ]);
  const ctx = ctxWithDownload(f, routes);
  await expectImportError(ctx, { download_url: 'https://big.platform.example/x', file_id: 'f1' }, 'response_too_large');
  await expectImportError(ctx, { download_url: 'https://grow.platform.example/x', file_id: 'f2' }, 'response_too_large');
  await expectImportError(ctx, { download_url: 'https://err.platform.example/x', file_id: 'f3' }, 'http_status_error');
  // 超时：注入带 deadline 语义的假 get（直接抛 timeout），错误码如实透出。
  const timeoutCtx = {
    ...f.ctx,
    downloadAttachment: async () => { throw Object.assign(new Error('下载超时；未取得文件字节。'), { code: 'download_timeout' }); },
    downloadAttachmentLookup: PUBLIC_LOOKUP,
  };
  await expectImportError(timeoutCtx, { download_url: 'https://slow.platform.example/x', file_id: 'f4' }, 'download_timeout');
  // 真实编排层的 deadline 超时：用字面量公网 IP（无需解析）让请求挂在假 get 上。
  const { downloadAttachmentFile } = await import('../src/file-fetch.mjs');
  await assert.rejects(
    () => downloadAttachmentFile('https://93.184.216.34/slow', {
      timeoutMs: 50,
      get: () => new Promise(() => {}),
    }),
    (error) => error.code === 'download_timeout',
  );
});

test('missing file fields are refused without touching the download layer', async (t) => {
  const f = await fixture(t);
  let touched = 0;
  const ctx = { ...f.ctx, downloadAttachment: () => { touched += 1; return { status: 200, headers: {}, body: Buffer.alloc(0) }; }, downloadAttachmentLookup: PUBLIC_LOOKUP };
  const noFile = await callTool('import_attachment', {}, ctx);
  assert.equal(noFile.isError, true);
  const noUrl = await callTool('import_attachment', { file: { file_id: 'x' } }, ctx);
  assert.equal(noUrl.isError, true);
  assert.match(noUrl.structuredContent.error, /download_url/u);
  const noId = await callTool('import_attachment', { file: { download_url: 'https://files.platform.example/x' } }, ctx);
  assert.equal(noId.isError, true);
  assert.match(noId.structuredContent.error, /file_id/u);
  assert.equal(touched, 0, '参数不完整时不发起任何下载');
  assert.equal(f.transfers.list({ chatId: CHAT }).count, 0);
});

// ---- 4. 绑定隔离 ----

test('binding isolation: unbound conversation refused; bytes only land in the bound workspace', async (t) => {
  const f = await fixture(t);
  const bytes = crypto.randomBytes(512);
  const routes = new Map([['files.platform.example', { bytes }]]);
  const ctx = ctxWithDownload(f, routes);
  // 未绑定对话 → resolveTarget 拒绝，不产生传输，不落盘。
  const refused = await callTool('import_attachment', {
    file: { download_url: 'https://files.platform.example/x', file_id: 'file_unbound1', file_name: 'x.bin' },
    chatgpt_conversation_id: 'chat_unbound_r3001',
  }, ctx);
  assert.equal(refused.isError, true);
  assert.equal(f.transfers.list({ chatId: CHAT }).count, 0);
  const otherInbox = path.join(f.workspace, '.bridge', 'inbox');
  const landed = fs.existsSync(otherInbox) ? fs.readdirSync(otherInbox, { recursive: true }) : [];
  assert.equal(landed.filter((name) => name === 'x.bin').length, 0, '拒绝后无文件落进工作目录');
  // 绑定对话 → 落盘位置在绑定台账给出（而非调用方指定）的工作目录。
  const ok = await callTool('import_attachment', {
    file: { download_url: 'https://files.platform.example/x', file_id: 'file_bound001', file_name: 'y.bin' },
    chatgpt_conversation_id: CHAT,
  }, ctx);
  assert.equal(ok.structuredContent.ok, true, ok.structuredContent?.error || '');
  assert.ok(ok.structuredContent.destination.startsWith(path.resolve(f.workspace) + path.sep));
  // 绑定代际进记录：跨代引用会被 resolveFileRefs 拒（沿用既有语义）。
  const resolved = f.transfers.resolveFileRefs({
    chatId: CHAT,
    conversationId: 'conv_attach30001',
    workspace: f.workspace,
    fileRefs: [ok.structuredContent.transfer_id],
    bindingId: 'bind_attach_r3_01',
    bindingRevision: 1,
  });
  assert.equal(resolved.ok, true);
  const stale = f.transfers.resolveFileRefs({
    chatId: CHAT,
    conversationId: 'conv_attach30001',
    workspace: f.workspace,
    fileRefs: [ok.structuredContent.transfer_id],
    bindingId: 'bind_attach_r3_01',
    bindingRevision: 2,
  });
  assert.equal(stale.ok, false, '新代绑定不能引用旧代上传的文件');
});

// ---- 5. 派发语义（input_files 引用可直接进入 submit 路径） ----

test('downloaded transfer id flows into submit_task input_files resolution', async (t) => {
  const f = await fixture(t);
  const bytes = crypto.randomBytes(1000);
  const ctx = ctxWithDownload(f, new Map([['files.platform.example', { bytes }]]));
  const imported = await callTool('import_attachment', {
    file: { download_url: 'https://files.platform.example/x', file_id: 'file_flow001', file_name: 'flow.bin' },
    chatgpt_conversation_id: CHAT,
  }, ctx);
  assert.equal(imported.structuredContent.ok, true, imported.structuredContent?.error || '');
  const transferId = imported.structuredContent.transfer_id;
  // 与 submit_task 内部同一解析入口（绑定代际核对后放行）。
  const resolved = f.transfers.resolveFileRefs({
    chatId: CHAT,
    conversationId: 'conv_attach30001',
    workspace: f.workspace,
    fileRefs: [transferId],
    bindingId: 'bind_attach_r3_01',
    bindingRevision: 1,
  });
  assert.equal(resolved.ok, true, resolved.message || '');
  assert.equal(resolved.files[0].relative_path, path.join('.bridge', 'inbox', transferId, 'flow.bin').split(path.sep).join('/'));
});

// ---- 6. 辅助函数 ----

test('deriveAttachmentFilename: sanitizes path segments, rejects illegal names, falls back by mime', () => {
  assert.equal(deriveAttachmentFilename({ file_name: 'a/b/c.jpg' }), 'c.jpg');
  assert.equal(deriveAttachmentFilename({ file_name: '..\\evil' }), 'evil');
  assert.equal(deriveAttachmentFilename({ mime_type: 'image/jpeg' }), 'attachment.jpg');
  assert.equal(deriveAttachmentFilename({ mime_type: 'application/pdf' }), 'attachment.pdf');
  assert.equal(deriveAttachmentFilename({}), 'attachment.bin');
  assert.equal(deriveAttachmentFilename({ file_name: 'x'.repeat(200) }), 'attachment.bin', '超长非法名不采纳');
  assert.equal(deriveAttachmentFilename({ file_name: 'ok.bin' }), 'ok.bin');
});

test('isPublicIp: boundary table for v4 and v6', () => {
  assert.equal(isPublicIp('93.184.216.34'), true);
  assert.equal(isPublicIp('8.8.8.8'), true);
  assert.equal(isPublicIp('0.0.0.0'), false);
  assert.equal(isPublicIp('10.0.0.1'), false);
  assert.equal(isPublicIp('100.64.1.1'), false);
  assert.equal(isPublicIp('169.254.169.254'), false);
  assert.equal(isPublicIp('172.15.255.255'), true);
  assert.equal(isPublicIp('172.16.0.1'), false);
  assert.equal(isPublicIp('172.31.255.255'), false);
  assert.equal(isPublicIp('172.32.0.1'), true);
  assert.equal(isPublicIp('192.168.0.1'), false);
  assert.equal(isPublicIp('198.18.0.1'), false);
  assert.equal(isPublicIp('198.20.0.1'), true);
  assert.equal(isPublicIp('224.0.0.1'), false);
  assert.equal(isPublicIp('255.255.255.255'), false);
  assert.equal(isPublicIp('::'), false);
  assert.equal(isPublicIp('::1'), false);
  assert.equal(isPublicIp('::ffff:127.0.0.1'), false);
  assert.equal(isPublicIp('::ffff:8.8.8.8'), true);
  assert.equal(isPublicIp('fe80::1'), false);
  assert.equal(isPublicIp('fd12::1'), false);
  assert.equal(isPublicIp('ff02::1'), false);
  assert.equal(isPublicIp('2606:4700::6810:84e5'), true);
});
