import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from '../src/http.mjs';

// REST 提交是扩展与本地 CLI 共用的入口。它必须把 project_key 原样交给
// TaskManager，否则“在 AionUi 项目里新建会话并绑定”之后，ChatGPT 提交的
// 任务不会复用那个会话，回传也会被判成 project_mismatch。
async function startServer(t) {
  const cfg = {
    host: '127.0.0.1',
    port: 0,
    basePath: '',
    auth: { allowNoAuth: false, token: 'test-token-000000000000', secretPath: 'secret-path' },
    mcp: { path: '/mcp' },
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'http-submit-')),
    defaultWorkspace: os.tmpdir(),
    allowedWorkspaceRoots: [os.tmpdir()],
    execution: { backend: 'aionui' },
  };
  t.after(() => fs.rmSync(cfg.dataDir, { recursive: true, force: true }));
  const submitted = [];
  const manager = {
    running: new Map(),
    submit(options) {
      submitted.push(options);
      return {
        duplicate: false,
        task: { id: 'task_20261119000000_abcdef', status: 'queued', ...options },
      };
    },
    view(task) { return { ...task }; },
    listViews() { return []; },
    store: { get: () => null, all: () => [] },
  };
  const { server } = createServer({ cfg, manager });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, submitted, manager };
}

test('REST task submission forwards project_key so the bound AionUi session is reused', async (t) => {
  const { baseUrl, submitted } = await startServer(t);
  const response = await fetch(`${baseUrl}/api/tasks`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-token-000000000000', 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: '继续上一轮',
      backend: 'aionui',
      agent: 'claude',
      project_key: 'demo-research',
      workspace: os.tmpdir(),
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].project_key, 'demo-research');
  assert.equal(submitted[0].agent, 'claude');
});

test('REST task submission omits project_key when the caller does not send one', async (t) => {
  const { baseUrl, submitted } = await startServer(t);
  await fetch(`${baseUrl}/api/tasks`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-token-000000000000', 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: '独立任务', backend: 'aionui', workspace: os.tmpdir() }),
  });
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].project_key, undefined);
});

test('REST task submission forwards the explicit conversation identity and parent task', async (t) => {
  // 这两个字段决定派发目标。REST 吞掉它们时，调用方显式点名的对话会被丢弃，
  // 身份退到心跳推断：开着另一条已绑定对话时任务就被派进那条。
  const { baseUrl, submitted } = await startServer(t);
  await fetch(`${baseUrl}/api/tasks`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-token-000000000000', 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: '续派',
      backend: 'aionui',
      chatgpt_conversation_id: 'l4final1-0000-0000-0000-000000000061',
      parent_task_id: 'task_20261124040333_964e1c',
      workspace: os.tmpdir(),
    }),
  });
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].chatgpt_conversation_id, 'l4final1-0000-0000-0000-000000000061');
  assert.equal(submitted[0].parent_id, 'task_20261124040333_964e1c');
});


test('MCP transport observation records whether the client ever asked for the tool list', async (t) => {
  // 「ChatGPT 看到的是哪一版工具定义」过去只能靠猜：隧道对 http-streamable 通道
  // 不保留工具发现证据。这里记的是本进程真正收到过的方法——客户端刷新过
  // Schema 就一定有 tools/list，没刷新就一条都没有。
  const { baseUrl, manager } = await startServer(t);
  const post = (body, headers = {}) => fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token-000000000000',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });

  const fresh = manager.mcpTransport;
  assert.equal(fresh.tools_list_count, 0);
  assert.equal(fresh.initialize_count, 0);

  await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'probe-client', version: '1.2.3' } } });
  assert.equal(manager.mcpTransport.initialize_count, 1);
  assert.deepEqual(manager.mcpTransport.client_info_last, {
    name: 'probe-client', version: '1.2.3', protocol_version: '2025-06-18',
  });
  assert.equal(manager.mcpTransport.tools_list_count, 0, '只 initialize 不等于拉过工具列表');

  await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(manager.mcpTransport.tools_list_count, 1);
  assert.ok(manager.mcpTransport.tools_list_last_at);

  // 带会话头与不带会话头分开记：隧道实测是不带会话头的每请求独立调用。
  await post({ jsonrpc: '2.0', id: 3, method: 'ping' }, { 'mcp-session-id': 'session-abc' });
  assert.equal(manager.mcpTransport.requests_with_session, 1);
  assert.equal(manager.mcpTransport.requests_without_session, 2);
  assert.equal(manager.mcpTransport.methods.ping, 1);
});

test('server/discover answers a self-contained client that never sends initialize', async (t) => {
  // 2026-08 起隧道启动探测先问 server/discover。它过去收到 -32601，于是只能退回
  // 旧握手，或者干脆用创建连接器时缓存的那份工具定义——本轮「新 Schema 不生效」
  // 就是这么发生的。这条用例钉住三件事：方法有应答、声明的版本不虚报、声明过的
  // 版本配 tools/list 真的可用（不要求先 initialize）。
  const { baseUrl, manager } = await startServer(t);
  const post = (body) => fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token-000000000000',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });

  const discovered = await (await post({
    jsonrpc: '2.0', id: 1, method: 'server/discover',
    params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
  })).json();
  const result = discovered.result;
  assert.equal(result.resultType, 'complete');
  assert.ok(result.supportedVersions.includes('2026-07-28'));
  assert.ok(result.capabilities.tools, '声明了 tools 能力就得真的有 tools/list');
  assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name, 'chatgpt-aion-bridge');
  assert.ok(result.ttlMs > 0 && result.ttlMs <= 300_000, '发现结果要过期，否则客户端会一直握着旧工具定义');

  // 不握手直接拉列表：自包含请求的形态就是每请求独立，服务端不得要求先 initialize。
  const listed = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.ok(Array.isArray(listed.result.tools));
  assert.ok(listed.result.tools.some((tool) => tool.name === 'binding_context'));

  // 这两条各自留痕：只看到 server/discover 说明客户端走的是新路径但还没拉列表，
  // 与「客户端压根没来问过」是两种不同的故障。
  assert.equal(manager.mcpTransport.server_discover_count, 1);
  assert.equal(manager.mcpTransport.server_discover_version_last, '2026-07-28');
  assert.equal(manager.mcpTransport.tools_list_count, 1);
  assert.equal(manager.mcpTransport.initialize_count, 0, '全程没有握手');
});

test('REST submission ignores permission_preset so the preset stays a local user choice', async (t) => {
  const { baseUrl, submitted } = await startServer(t);
  await fetch(`${baseUrl}/api/tasks`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-token-000000000000', 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: 'try to widen my own permissions',
      backend: 'aionui',
      permission_preset: 'full',
    }),
  });
  // 档位只能由绑定携带。REST 用同一个 token，如果能传档位，就等于给本机
  // 调用方留了一条绕过用户选择的写入路径——MCP 的 submit_task 从不暴露它。
  assert.equal(submitted.at(-1).permission_preset, undefined);
});

test('the report-card REST endpoints let a local CLI send, list and read cards', async (t) => {
  const { ReportCardService } = await import('../src/report-card.mjs');
  const { WorkLogService } = await import('../src/work-log.mjs');
  const cfg = {
    host: '127.0.0.1',
    port: 0,
    basePath: '',
    auth: { allowNoAuth: false, token: 'test-token-000000000000', secretPath: 'secret-path' },
    mcp: { path: '/mcp' },
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'http-report-card-')),
    defaultWorkspace: os.tmpdir(),
    allowedWorkspaceRoots: [os.tmpdir()],
  };
  t.after(() => fs.rmSync(cfg.dataDir, { recursive: true, force: true }));
  const sent = [];
  const manager = {
    running: new Map(),
    reportCards: new ReportCardService({
      cfg,
      selfChatId: null,
      workLog: new WorkLogService({ cfg, now: () => Date.parse('2026-12-04T10:00:00.000Z') }),
      sendCard: async () => {
        sent.push(Date.now());
        return { ok: true, message_id: `om_cli_${sent.length}` };
      },
      patchCard: async () => ({ ok: true }),
      probeCard: async () => ({ ok: true, delivered: false }),
      now: () => Date.parse('2026-12-04T10:00:00.000Z'),
    }),
  };
  const { server } = createServer({ cfg, manager });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer test-token-000000000000', 'content-type': 'application/json' };

  const posted = await fetch(`${baseUrl}/api/report-cards`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ report_key: 'daily-2026-12-04', title: '日报', summary: 'CLI 发来的草稿' }),
  });
  assert.equal(posted.status, 200);
  const created = await posted.json();
  assert.equal(created.ok, true);
  assert.equal(created.generation, 1);

  const listed = await (await fetch(
    `${baseUrl}/api/report-cards?date_from=2026-12-04&date_to=2026-12-04&state=editing`, { headers },
  )).json();
  assert.equal(listed.count, 1);
  assert.equal(listed.cards[0].report_key, 'daily-2026-12-04');
  assert.equal(listed.cards[0].url_identity, 'feishu-message:om_cli_1');

  const one = await (await fetch(`${baseUrl}/api/report-cards/daily-2026-12-04`, { headers })).json();
  assert.equal(one.ok, true);
  assert.equal(one.fields.summary, 'CLI 发来的草稿');
  assert.equal(one.state, 'editing');

  const missing = await fetch(`${baseUrl}/api/report-cards/daily-2026-01-01`, { headers });
  assert.equal(missing.status, 404);

  // 无 token 一律 401：本地 CLI 也得带凭据。
  const denied = await fetch(`${baseUrl}/api/report-cards`);
  assert.equal(denied.status, 401);
});

test('the work-log REST endpoints accept a batch write and read it back', async (t) => {
  const { ReportCardService } = await import('../src/report-card.mjs');
  const { WorkLogService } = await import('../src/work-log.mjs');
  const cfg = {
    host: '127.0.0.1',
    port: 0,
    basePath: '',
    auth: { allowNoAuth: false, token: 'test-token-000000000000', secretPath: 'secret-path' },
    mcp: { path: '/mcp' },
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'http-work-log-')),
    defaultWorkspace: os.tmpdir(),
    allowedWorkspaceRoots: [os.tmpdir()],
  };
  t.after(() => fs.rmSync(cfg.dataDir, { recursive: true, force: true }));
  const manager = {
    running: new Map(),
    reportCards: new ReportCardService({
      cfg,
      sendCard: async () => ({ ok: true, message_id: 'om_unused' }),
      patchCard: async () => ({ ok: true }),
      probeCard: async () => ({ ok: true, delivered: false }),
    }),
    workLog: new WorkLogService({ cfg, now: () => Date.parse('2026-12-04T10:00:00.000Z') }),
  };
  const { server } = createServer({ cfg, manager });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer test-token-000000000000', 'content-type': 'application/json' };

  const posted = await fetch(`${baseUrl}/api/work-log`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ entries: [
      { project: 'ISFAI', summary: '第一条' },
      { project: 'Bridge', summary: '第二条' },
    ] }),
  });
  assert.equal(posted.status, 200);
  assert.equal((await posted.json()).recorded, 2);

  const listed = await (await fetch(`${baseUrl}/api/work-log?date_from=2026-12-04`, { headers })).json();
  assert.equal(listed.count, 2);
  assert.equal(listed.pushes['2026-12-04'].count, 2);

  const invalid = await fetch(`${baseUrl}/api/work-log`, {
    method: 'POST', headers, body: JSON.stringify({ entries: 'nope' }),
  });
  assert.equal(invalid.status, 400);
});
