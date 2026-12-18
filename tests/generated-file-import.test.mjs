// generated-file-import-r1：ChatGPT 生成文件（ImageGen / Python 沙箱文件）→ 绑定 Agent。
//
// 链路：ChatGPT 调 import_generated_file（只带 file_id / sandbox_path）→ Bridge
// 登记请求 → 扩展 GET /v1/generated-files/pending → claim → 内容脚本在用户已登录
// 的 ChatGPT 页面里用页面自己的下载接口取原字节 → 既有 /v1/transfers/*（size +
// SHA-256）→ complete（Bridge 按传输台账复核）→ 再调 import_generated_file 得到
// committed + transfer_id → submit_task input_files。
//
// 这里全部是确定性测试：Bridge 侧走真实 HTTP + 设备令牌；内容脚本用假 fetch
// 编排 ChatGPT 网页接口的响应。真实 ChatGPT 页面能否取到字节，只能在部署后用
// 真实生成文件验收，本测试不替它表态。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { BROWSER_RETURN_ORIGIN, createBrowserReturnPairingCode, createBrowserReturnServer } from '../src/browser-return.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';
import { normalizeSandboxPath } from '../src/generated-file-requests.mjs';
import { uploadAttachment } from '../extensions/chatgpt-aion-return/shared/attachment-upload.js';

const CHAT = 'chatgpt_conversation_gen0001';
const OTHER_CHAT = 'chatgpt_conversation_gen0002';
const PROJECT = 'generated_file_p';
const HERE = path.dirname(fileURLToPath(import.meta.url));

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** 一张真实格式的 PNG：签名 + IHDR（宽高可控）+ 随机尾巴。 */
function fakePng(width, height, tail = 5000) {
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const dims = Buffer.alloc(8);
  dims.writeUInt32BE(width, 0);
  dims.writeUInt32BE(height, 4);
  return Buffer.concat([header, dims, crypto.randomBytes(tail)]);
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
    this.generatedFiles = this.manager.generatedFiles;
  }
  get(id) { return this.manager.store.get(id); }
  put(task) { this.manager.store.save(task); }
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gen-file-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const otherWorkspace = path.join(root, 'other');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(otherWorkspace, { recursive: true });
  const roots = [fs.realpathSync(workspace), fs.realpathSync(otherWorkspace)];
  const cfg = { dataDir: path.join(root, 'data'), workspace, allowedWorkspaceRoots: roots };
  const manager = new FakeManager(cfg);
  manager.manager.transfers.allowedRoots = roots;
  const server = createBrowserReturnServer({
    cfg: { dataDir: cfg.dataDir, allowedWorkspaceRoots: roots },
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
  const { code } = createBrowserReturnPairingCode({ dataDir: cfg.dataDir });
  const pairResponse = await fetch(`${baseUrl}/v1/pair`, {
    method: 'POST',
    headers: { origin: BROWSER_RETURN_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(pairResponse.status, 200);
  const deviceToken = (await pairResponse.json()).device_token;
  const bind = (chatId, conv, ws, status = 'active') => {
    server.broker.state.bindings[chatId] = {
      chatgpt_conversation_id: chatId, project_key: PROJECT, aionui_conversation_id: conv,
      binding_id: `bind_${conv}`, binding_revision: 1, status,
      identity: { workspace: ws },
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
    server.broker._persist();
  };
  bind(CHAT, 'conv_gen000001', workspace);
  bind(OTHER_CHAT, 'conv_gen000002', otherWorkspace);
  const client = {
    async request(pathname, { method = 'GET', body } = {}) {
      const response = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: { origin: BROWSER_RETURN_ORIGIN, 'content-type': 'application/json', authorization: `Bearer ${deviceToken}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const json = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error(json.error || `http_${response.status}`);
        error.code = json.error;
        error.status = response.status;
        throw error;
      }
      return json;
    },
  };
  const ctx = { manager, cfg, sleep: async () => {} };
  return { cfg, workspace, manager, server, client, ctx, bind };
}

function parse(result) {
  return JSON.parse(result.content[0].text);
}

test('import_generated_file is registered with a file-reference-only schema (no download_url, no base64)', () => {
  const tool = MCP_TOOLS.find((item) => item.name === 'import_generated_file');
  assert.ok(tool, 'tools/list 含 import_generated_file');
  const props = Object.keys(tool.inputSchema.properties);
  for (const key of ['chatgpt_conversation_id', 'file_id', 'sandbox_path', 'message_id', 'filename', 'mime_type', 'source_type']) {
    assert.ok(props.includes(key), `缺少参数 ${key}`);
  }
  assert.ok(!props.includes('download_url') && !props.includes('data_base64'));
  assert.deepEqual(tool.inputSchema.required, ['chatgpt_conversation_id']);
  const legacy = MCP_TOOLS.find((item) => item.name === 'import_attachment');
  assert.match(legacy.description, /import_generated_file/u, 'import_attachment 要把生成文件指到新工具');
});

test('end to end: ImageGen PNG reference → extension fetch → transfer ledger → committed with stages kept apart', async (t) => {
  const f = await fixture(t);
  const args = {
    chatgpt_conversation_id: CHAT,
    file_id: 'sediment://file_00000000d18482098b24e65f93de71d2',
    filename: 'nas_原生_ai_三类技术机制.png',
    mime_type: 'image/png',
    source_type: 'image_gen',
    wait_seconds: 0,
  };
  const first = parse(await callTool('import_generated_file', args, f.ctx));
  assert.equal(first.status, 'pending');
  assert.equal(first.file_id, 'file_00000000d18482098b24e65f93de71d2', '资产指针前缀被去掉');
  assert.deepEqual(first.stages, { source_acquired: false, transferred: false, agent_readable: false, delivered: false });

  // 扩展：列待办 → 领取。
  const pending = await f.client.request('/v1/generated-files/pending');
  assert.equal(pending.requests.length, 1);
  const request = pending.requests[0];
  assert.equal(request.request_id, first.request_id);
  await f.client.request(`/v1/generated-files/${request.request_id}/claim`, { method: 'POST', body: {} });
  assert.equal(parse(await callTool('import_generated_file', args, f.ctx)).status, 'fetching', '再调一次只查进度');
  assert.equal((await f.client.request('/v1/generated-files/pending')).requests.length, 0, '已领取的不再出现在待办里');

  // 扩展：页面取到的原字节走既有上传台账。
  const png = fakePng(1536, 1024);
  const uploaded = await uploadAttachment(f.client, {
    chatgptConversationId: CHAT, bytes: new Uint8Array(png), filename: args.filename,
  });
  await f.client.request(`/v1/generated-files/${request.request_id}/complete`, {
    method: 'POST',
    body: { transfer_id: uploaded.transferId, source: { method: 'files_download', detected_type: 'png', width: 1536, height: 1024, token: 'must-not-be-kept' } },
  });

  const done = parse(await callTool('import_generated_file', args, f.ctx));
  assert.equal(done.status, 'committed');
  assert.equal(done.duplicate, true);
  assert.equal(done.transfer_id, uploaded.transferId);
  assert.equal(done.sha256, sha256(png));
  assert.equal(done.size, png.length);
  assert.deepEqual(done.stages, { source_acquired: true, transferred: true, agent_readable: 'pending_submit_task', delivered: false });
  assert.equal(done.source.width, 1536);
  assert.equal(done.source.token, undefined, '取数证据只留白名单字段');
  assert.ok(fs.readFileSync(done.destination).equals(png), '落盘字节与页面取到的完全一致');
  // list_artifacts 走同一份台账，能看到这次传输。
  const listed = parse(await callTool('list_artifacts', { chatgpt_conversation_id: CHAT }, f.ctx));
  assert.ok(listed.files.some((file) => file.transfer_id === uploaded.transferId));
  // submit_task input_files 认这个引用。
  const resolved = f.manager.transfers.resolveFileRefs({
    chatId: CHAT, conversationId: 'conv_gen000001', workspace: f.workspace,
    fileRefs: [uploaded.transferId], bindingId: 'bind_conv_gen000001', bindingRevision: 1,
  });
  assert.equal(resolved.ok, true, resolved.message || '');
});

test('a transfer from another conversation cannot complete this request (cross-project isolation)', async (t) => {
  const f = await fixture(t);
  const registered = parse(await callTool('import_generated_file', {
    chatgpt_conversation_id: CHAT, file_id: 'file_00000000aaaaaaaaaaaaaaaa', wait_seconds: 0,
  }, f.ctx));
  await f.client.request(`/v1/generated-files/${registered.request_id}/claim`, { method: 'POST', body: {} });
  const foreign = await uploadAttachment(f.client, {
    chatgptConversationId: OTHER_CHAT, bytes: new Uint8Array(fakePng(10, 10)), filename: 'other.png',
  });
  await assert.rejects(
    f.client.request(`/v1/generated-files/${registered.request_id}/complete`, { method: 'POST', body: { transfer_id: foreign.transferId } }),
    (error) => error.code === 'transfer_wrong_owner',
  );
  assert.equal(f.manager.generatedFiles.get(registered.request_id).status, 'fetching');
});

test('unbound or paused conversations get nothing registered and nothing fetched', async (t) => {
  const f = await fixture(t);
  const unbound = await callTool('import_generated_file', {
    chatgpt_conversation_id: 'chatgpt_conversation_none001', file_id: 'file_00000000bbbbbbbbbbbbbbbb', wait_seconds: 0,
  }, f.ctx);
  assert.equal(unbound.isError, true);
  assert.equal(parse(unbound).code, 'chatgpt_conversation_not_bound');

  const registered = parse(await callTool('import_generated_file', {
    chatgpt_conversation_id: CHAT, sandbox_path: 'sandbox:/mnt/data/report.pdf', wait_seconds: 0,
  }, f.ctx));
  assert.equal(registered.sandbox_path, '/mnt/data/report.pdf');
  assert.equal(registered.filename, 'report.pdf');
  f.bind(CHAT, 'conv_gen000001', f.workspace, 'paused');
  assert.equal((await f.client.request('/v1/generated-files/pending')).requests.length, 0, '暂停的绑定不出现在待办里');
  await assert.rejects(
    f.client.request(`/v1/generated-files/${registered.request_id}/claim`, { method: 'POST', body: {} }),
    (error) => error.code === 'binding_not_active',
  );
});

test('failures are reported verbatim and the same call retries', async (t) => {
  const f = await fixture(t);
  const args = { chatgpt_conversation_id: CHAT, file_id: 'file_00000000cccccccccccccccc', mime_type: 'image/png', wait_seconds: 0 };
  const registered = parse(await callTool('import_generated_file', args, f.ctx));
  await f.client.request(`/v1/generated-files/${registered.request_id}/claim`, { method: 'POST', body: {} });
  await f.client.request(`/v1/generated-files/${registered.request_id}/fail`, {
    method: 'POST', body: { error: 'content_type_mismatch', detail: 'expected image/png, got html' },
  });
  const failed = await callTool('import_generated_file', { ...args }, f.ctx);
  // 再调一次 = 重试：失败记录被重新排队。
  const retried = parse(failed);
  assert.equal(retried.status, 'pending');
  assert.equal(retried.request_id, registered.request_id);
});

test('reference validation: sandbox paths stay inside /mnt/data, file ids must look like file ids', async (t) => {
  assert.equal(normalizeSandboxPath('sandbox:/mnt/data/a/b.docx'), '/mnt/data/a/b.docx');
  assert.equal(normalizeSandboxPath('/mnt/data/../etc/passwd'), undefined);
  assert.equal(normalizeSandboxPath('/etc/passwd'), undefined);
  const f = await fixture(t);
  for (const [extra, code] of [
    [{}, 'file_reference_required'],
    [{ file_id: 'https://example.com/x.png' }, 'invalid_file_id'],
    [{ sandbox_path: '/mnt/data/../../x' }, 'invalid_sandbox_path'],
    [{ file_id: 'file_00000000dddddddddddddddd', source_type: 'magic' }, 'invalid_source_type'],
  ]) {
    const result = await callTool('import_generated_file', { chatgpt_conversation_id: CHAT, wait_seconds: 0, ...extra }, f.ctx);
    assert.equal(result.isError, true);
    assert.equal(parse(result).code, code);
  }
});

// ---- 内容脚本：在假 ChatGPT 页面里取字节 ---------------------------------------

function loadFetcher(routes) {
  const calls = [];
  const context = {
    location: { origin: 'https://chatgpt.com' },
    document: { cookie: 'oai-did=device-1' },
    crypto: globalThis.crypto,
    setTimeout, TextDecoder, URL, Uint8Array, Uint32Array, DataView, AbortSignal, btoa, encodeURI, Promise, JSON, Number, String, Math, Date, Map, Object, Array, Error,
    fetch: async (url, options = {}) => {
      calls.push({ url: String(url), options });
      const route = routes(String(url));
      if (!route) return new Response('not found', { status: 404 });
      if (route.bytes) {
        return new Response(route.bytes, { status: 200, headers: { 'content-type': route.type || 'application/octet-stream' } });
      }
      return new Response(JSON.stringify(route.json), { status: route.status || 200, headers: { 'content-type': 'application/json' } });
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(HERE, '../extensions/chatgpt-aion-return/content/generated-file-fetch.js'), 'utf8'), context);
  context.BridgeGeneratedFile._setRetryDelays([0, 0]);
  return { fetcher: context.BridgeGeneratedFile, calls };
}

function conversationWith(parts) {
  return {
    mapping: {
      a: { message: { id: 'msg-user', create_time: 1, author: { role: 'user' }, content: { parts: ['画一张图'] } } },
      b: { message: { id: 'msg-image', create_time: 2, author: { role: 'tool' }, content: { content_type: 'multimodal_text', parts } } },
    },
  };
}

const PNG_ID = 'file_00000000d18482098b24e65f93de71d2';

function pageRoutes({ png, assetWidth = 1536, downloadBytes = png, downloadType = 'image/png' }) {
  return (url) => {
    if (url.endsWith('/api/auth/session')) return { json: { accessToken: 'tok' } };
    if (url.includes(`/backend-api/conversation/${CHAT}`) && !url.includes('interpreter')) {
      return { json: conversationWith([{ content_type: 'image_asset_pointer', asset_pointer: `sediment://${PNG_ID}`, width: assetWidth, height: 1024, size_bytes: png.length }]) };
    }
    if (url.includes(`/backend-api/files/download/${PNG_ID}`)) {
      return { json: { status: 'success', download_url: `https://chatgpt.com/backend-api/estuary/content?id=${PNG_ID}&sig=x`, file_name: 'image.png' } };
    }
    if (url.includes('/backend-api/estuary/content')) return { bytes: downloadBytes, type: downloadType };
    return null;
  };
}

test('content script fetches the original PNG through the page download endpoint and reports evidence', async () => {
  const png = fakePng(1536, 1024, 20_000);
  const { fetcher, calls } = loadFetcher(pageRoutes({ png }));
  const result = await fetcher.fetchFile({
    request_id: 'gfr_x', chatgpt_conversation_id: CHAT, file_id: PNG_ID, mime_type: 'image/png', filename: 'nas.png',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.size, png.length);
  assert.equal(result.sha256, sha256(png));
  assert.equal(result.filename, 'nas.png');
  assert.equal(result.source.method, 'files_download');
  assert.equal(result.source.width, 1536);
  assert.equal(result.source.message_id, 'msg-image');
  // 会话接口带 Bearer + 设备 ID；签名下载地址同源时带 cookie。
  const api = calls.find((call) => call.url.includes('/files/download/'));
  assert.equal(api.options.headers.authorization, 'Bearer tok');
  assert.equal(api.options.headers['oai-device-id'], 'device-1');
  // 分块读回来的字节与原图一致。
  let joined = Buffer.alloc(0);
  for (let offset = 0; offset < result.size;) {
    const chunk = fetcher.readChunk(result.handle, offset, 7000);
    joined = Buffer.concat([joined, Buffer.from(chunk.data_base64, 'base64')]);
    offset += chunk.length;
  }
  assert.ok(joined.equals(png));
  fetcher.release(result.handle);
  assert.equal(fetcher.readChunk(result.handle, 0, 10).ok, false);
});

test('content script refuses files that are not in this conversation, error pages, and previews', async () => {
  const png = fakePng(1536, 1024);
  const notMine = loadFetcher(pageRoutes({ png })).fetcher;
  assert.equal((await notMine.fetchFile({ chatgpt_conversation_id: CHAT, file_id: 'file_00000000ffffffffffffffff' })).error, 'file_not_in_conversation');

  const html = Buffer.from('<!DOCTYPE html><html><body>Sign in</body></html>');
  const errorPage = loadFetcher(pageRoutes({ png, downloadBytes: html, downloadType: 'text/html' })).fetcher;
  assert.equal((await errorPage.fetchFile({ chatgpt_conversation_id: CHAT, file_id: PNG_ID, mime_type: 'image/png' })).error, 'content_type_mismatch');

  const preview = loadFetcher(pageRoutes({ png, downloadBytes: fakePng(512, 341) })).fetcher;
  assert.equal((await preview.fetchFile({ chatgpt_conversation_id: CHAT, file_id: PNG_ID, mime_type: 'image/png' })).error, 'preview_not_original');
});

test('content script resolves a Python sandbox file through the interpreter download of the message that links it', async () => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(3000)]);
  const { fetcher, calls } = loadFetcher((url) => {
    if (url.endsWith('/api/auth/session')) return { json: { accessToken: 'tok' } };
    if (url.includes('interpreter/download')) {
      return url.includes('message_id=msg-answer')
        ? { json: { status: 'success', download_url: 'https://chatgpt.com/backend-api/estuary/content?id=sbx', file_name: '报告.pdf' } }
        : { status: 404, json: { detail: 'not found' } };
    }
    if (url.includes(`/backend-api/conversation/${CHAT}`)) {
      return { json: { mapping: {
        a: { message: { id: 'msg-code', create_time: 1, content: { parts: ['doc.save("/mnt/data/报告.pdf")'] } } },
        b: { message: { id: 'msg-answer', create_time: 2, content: { parts: [`[下载](sandbox:${encodeURI('/mnt/data/报告.pdf')})`] } } },
      } } };
    }
    if (url.includes('/backend-api/estuary/content')) return { bytes: pdf, type: 'application/pdf' };
    return null;
  });
  const result = await fetcher.fetchFile({ chatgpt_conversation_id: CHAT, sandbox_path: '/mnt/data/报告.pdf', mime_type: 'application/pdf' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.filename, '报告.pdf');
  assert.equal(result.source.method, 'interpreter_download');
  assert.equal(result.source.message_id, 'msg-answer');
  assert.equal(result.source.detected_type, 'pdf');
  assert.ok(calls.some((call) => call.url.includes('message_id=msg-answer')));
});

test('sandbox files whose path was built in code (never written literally) resolve through the conversation\'s own python messages', async () => {
  // 2026-12-18 真实失败：ChatGPT 用循环生成 bridge_t2.{docx,html,zip}，完整路径
  // 不在任何消息里，旧版所有权检查直接报 file_not_in_conversation。
  const docx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), crypto.randomBytes(4000)]);
  const { fetcher, calls } = loadFetcher((url) => {
    if (url.endsWith('/api/auth/session')) return { json: { accessToken: 'tok' } };
    if (url.includes('interpreter/download')) {
      return url.includes('message_id=msg-exec')
        ? { json: { status: 'success', download_url: 'https://chatgpt.com/backend-api/estuary/content?id=sbx2', file_name: 'bridge_t2.docx' } }
        : { status: 404, json: { detail: 'not found' } };
    }
    if (url.includes(`/backend-api/conversation/${CHAT}`)) {
      return { json: { mapping: {
        a: { message: { id: 'msg-user', create_time: 1, author: { role: 'user' }, content: { parts: ['生成三个文件'] } } },
        b: { message: { id: 'msg-code', create_time: 2, author: { role: 'assistant' }, recipient: 'python', content: { content_type: 'code', text: 'for ext in ["docx","html","zip"]: save(f"/mnt/data/bridge_t2.{ext}")' } } },
        c: { message: { id: 'msg-exec', create_time: 3, author: { role: 'tool', name: 'python' }, content: { content_type: 'execution_output', text: 'done' } } },
      } } };
    }
    if (url.includes('/backend-api/estuary/content')) return { bytes: docx, type: 'application/octet-stream' };
    return null;
  });
  const result = await fetcher.fetchFile({
    chatgpt_conversation_id: CHAT,
    sandbox_path: '/mnt/data/bridge_t2.docx',
    mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    expected_sha256: sha256(docx),
    expected_size: docx.length,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.source.ownership, 'served_by_conversation_sandbox');
  assert.equal(result.source.source_hash_verified, true);
  assert.equal(result.source.message_id, 'msg-exec', '执行输出（最新）优先');
  assert.ok(calls.some((call) => call.url.includes('message_id=msg-exec')));
});

test('bytes that differ from the hash ChatGPT computed in the sandbox are refused (stale or regenerated file)', async () => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(27_000)]);
  const { fetcher } = loadFetcher((url) => {
    if (url.endsWith('/api/auth/session')) return { json: { accessToken: 'tok' } };
    if (url.includes('interpreter/download')) return { json: { status: 'success', download_url: 'https://chatgpt.com/backend-api/estuary/content?id=old' } };
    if (url.includes(`/backend-api/conversation/${CHAT}`)) {
      return { json: { mapping: { a: { message: { id: 'msg-a', create_time: 1, content: { parts: ['/mnt/data/bridge_sandbox_test.pdf'] } } } } } };
    }
    if (url.includes('/backend-api/estuary/content')) return { bytes: pdf, type: 'application/pdf' };
    return null;
  });
  const sizeOff = await fetcher.fetchFile({ chatgpt_conversation_id: CHAT, sandbox_path: '/mnt/data/bridge_sandbox_test.pdf', expected_size: 2638 });
  assert.equal(sizeOff.error, 'source_size_mismatch');
  const hashOff = await fetcher.fetchFile({ chatgpt_conversation_id: CHAT, sandbox_path: '/mnt/data/bridge_sandbox_test.pdf', expected_sha256: 'f'.repeat(64) });
  assert.equal(hashOff.error, 'source_hash_mismatch');
});

test('expected_sha256 is part of the request identity and Bridge re-checks it at commit', async (t) => {
  const f = await fixture(t);
  const base = { chatgpt_conversation_id: CHAT, sandbox_path: '/mnt/data/bridge_sandbox_test.pdf', mime_type: 'application/pdf', wait_seconds: 0 };
  const v1 = parse(await callTool('import_generated_file', { ...base, expected_sha256: 'a'.repeat(64) }, f.ctx));
  const v2 = parse(await callTool('import_generated_file', { ...base, expected_sha256: 'b'.repeat(64) }, f.ctx));
  assert.notEqual(v1.request_id, v2.request_id, '同一路径、不同源头哈希是两次独立导入，不会拿到旧结果');
  await f.client.request(`/v1/generated-files/${v1.request_id}/claim`, { method: 'POST', body: {} });
  const wrong = await uploadAttachment(f.client, {
    chatgptConversationId: CHAT, bytes: new Uint8Array(Buffer.from('%PDF-1.7 other')), filename: 'bridge_sandbox_test.pdf',
  });
  await assert.rejects(
    f.client.request(`/v1/generated-files/${v1.request_id}/complete`, { method: 'POST', body: { transfer_id: wrong.transferId } }),
    (error) => error.code === 'source_hash_mismatch',
  );
  // failed 是正常的查询结果：不标 isError，结构化原因完整交给模型。
  await f.client.request(`/v1/generated-files/${v1.request_id}/fail`, { method: 'POST', body: { error: 'source_hash_mismatch' } });
  const store = f.manager.generatedFiles;
  assert.equal(store.get(v1.request_id).status, 'failed');
});

test('calling again after a failure retries, and the answer is a normal result rather than a tool error', async (t) => {
  const f = await fixture(t);
  const args = { chatgpt_conversation_id: CHAT, file_id: 'file_00000000eeeeeeeeeeeeeeee', wait_seconds: 0 };
  const registered = parse(await callTool('import_generated_file', args, f.ctx));
  await f.client.request(`/v1/generated-files/${registered.request_id}/claim`, { method: 'POST', body: {} });
  await f.client.request(`/v1/generated-files/${registered.request_id}/fail`, { method: 'POST', body: { error: 'file_not_in_conversation' } });
  // 直接读台账确认状态；MCP 再调一次会重排（重试语义），这里只看 failed 时的返回形状。
  const store = f.manager.generatedFiles;
  const sleepUntilFailed = { ...f.ctx, sleep: async () => {} };
  const result = await callTool('import_generated_file', { ...args, wait_seconds: 0 }, sleepUntilFailed);
  assert.equal(result.isError, false);
  assert.equal(parse(result).status, 'pending', '失败后同参数再调 = 重试');
  assert.equal(store.get(registered.request_id).status, 'pending');
});
