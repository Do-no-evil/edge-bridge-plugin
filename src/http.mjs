import http from 'node:http';
import crypto from 'node:crypto';
import { URL } from 'node:url';
import { BadRequest, NotFound } from './tasks.mjs';
import { callTool, handleRpc, SERVER_INFO } from './mcp.mjs';

function timingSafeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function readBody(req, limit = 5_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new BadRequest('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve(null);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new BadRequest('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function tokenFrom(req, url) {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  if (req.headers['x-bridge-token']) return String(req.headers['x-bridge-token']);
  return url.searchParams.get('token') || '';
}

export function createServer({ cfg, manager }) {
  const startedAt = Date.now();
  const base = cfg.basePath && cfg.basePath !== '/' ? cfg.basePath.replace(/\/$/, '') : '';
  const mcpPath = `${base}${cfg.mcp.path || '/mcp'}`;
  const secretMcpPath = `${mcpPath}/${cfg.auth.secretPath}`;

  /**
   * MCP 入口的传输观测。
   *
   * 为什么需要：ChatGPT 侧显示的是哪一版工具定义，服务端过去无法回答。Secure
   * MCP Tunnel 走 HTTP 通道时不在本地保留工具发现证据（`/health/mcp` 对
   * http-streamable 直接报 `unsupported_transport`），于是「连接器到底有没有
   * 拉过 tools/list」只能靠猜。这里如实记下每一次真正到达本进程的 JSON-RPC
   * 方法名与是否带会话头——客户端刷新过 Schema 就会留下 `tools/list` 记录，
   * 没刷新就一条都没有。只记账，不改任何行为。
   */
  const transport = {
    started_at: new Date(startedAt).toISOString(),
    methods: {},
    last_seen_at: null,
    last_method: null,
    requests_with_session: 0,
    requests_without_session: 0,
    tools_list_count: 0,
    tools_list_last_at: null,
    // 现代（自包含）发现：客户端先问 server/discover 再拉 tools/list 时，这一条
    // 会先出现。它单独记，才能分清「客户端用了新路径但列表没拉到」和「客户端
    // 压根没来问过」。
    server_discover_count: 0,
    server_discover_last_at: null,
    server_discover_version_last: null,
    initialize_count: 0,
    initialize_last_at: null,
    client_info_last: null,
  };
  const observe = (msg, sessionHeader) => {
    // 空 body 与「有 body 但没有 method」是两种不同的客户端行为：前者常见于
    // 探活/预热 POST，后者才是格式异常。分开记，免得把探活读成客户端出错。
    const method = typeof msg?.method === 'string'
      ? msg.method
      : (msg === null ? 'empty_body' : (Array.isArray(msg) ? 'batch' : 'unknown'));
    transport.methods[method] = (transport.methods[method] || 0) + 1;
    transport.last_seen_at = new Date().toISOString();
    transport.last_method = method;
    if (sessionHeader) transport.requests_with_session += 1;
    else transport.requests_without_session += 1;
    if (method === 'tools/list') {
      transport.tools_list_count += 1;
      transport.tools_list_last_at = transport.last_seen_at;
    }
    if (method === 'server/discover') {
      transport.server_discover_count += 1;
      transport.server_discover_last_at = transport.last_seen_at;
      // 客户端在 _meta 里自报想用的协议版本，能看出它是不是走自包含路径。
      const meta = msg?.params?._meta;
      const wanted = meta && typeof meta === 'object'
        ? meta['io.modelcontextprotocol/protocolVersion'] : null;
      if (typeof wanted === 'string' && wanted) {
        transport.server_discover_version_last = wanted.slice(0, 20);
      }
    }
    if (method === 'initialize') {
      transport.initialize_count += 1;
      transport.initialize_last_at = transport.last_seen_at;
      // 客户端自报的名字/版本有助于判断是哪个连接器在拉：ChatGPT 与本地 MCP
      // 客户端报的不一样。只留字符串，不留 headers。
      const info = msg?.params?.clientInfo;
      if (info && typeof info === 'object') {
        transport.client_info_last = {
          name: typeof info.name === 'string' ? info.name.slice(0, 80) : null,
          version: typeof info.version === 'string' ? info.version.slice(0, 40) : null,
          protocol_version: typeof msg?.params?.protocolVersion === 'string'
            ? msg.params.protocolVersion.slice(0, 20) : null,
        };
      }
    }
  };
  if (manager && typeof manager === 'object') manager.mcpTransport = transport;

  const authenticate = (req, url) => {
    if (cfg.auth.allowNoAuth) return true;
    // 无鉴权模式下，使用不可猜测的 secret URL 作为凭据。
    if (cfg.auth.secretPath && url.pathname === secretMcpPath) return true;
    const token = tokenFrom(req, url);
    if (!token) return false;
    return timingSafeEqual(token, cfg.auth.token);
  };
  const hasExplicitCredential = (req, url) => {
    if (cfg.auth.secretPath && url.pathname === secretMcpPath) return true;
    const token = tokenFrom(req, url);
    return Boolean(token && cfg.auth.token && timingSafeEqual(token, cfg.auth.token));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const path = url.pathname;

    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type, authorization, x-bridge-token, mcp-session-id');
    res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    try {
      // OAuth/PRMD 发现有固定路径：这里显式返回 404 + 纯文本。
      // 若返回 JSON，Secure MCP Tunnel 会把它当成"格式错误的保护资源元数据"，
      // 导致 readiness 一直 degraded。
      if (path.startsWith(`${base}/.well-known/`)) {
        // 空 body 的 404：客户端会回退去解析响应体，任何文本/JSON 都会被判为
        // "格式错误的保护资源元数据"。空 body 才是"没有元数据"的干净表达。
        res.writeHead(404, { 'content-length': '0' });
        return res.end();
      }

      // 根路径同理：不发任何 body。
      // 健康检查请用 /health。
      if (path === `${base}/`) {
        res.writeHead(404, { 'content-length': '0' });
        return res.end();
      }

      if (path === `${base}/health`) {
        return sendJson(res, 200, {
          ok: true,
          server: SERVER_INFO,
          uptime_seconds: Math.round((Date.now() - startedAt) / 1000),
          running: manager.running.size,
          queued: [...manager.queues.values()].reduce((n, q) => n + q.length, 0),
        });
      }

      if (path === mcpPath || path === secretMcpPath) {
        if (req.method === 'GET') {
          res.writeHead(405, { Allow: 'POST, DELETE' });
          return res.end();
        }
        if (req.method === 'DELETE') {
          res.writeHead(200);
          return res.end();
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { Allow: 'POST, DELETE' });
          return res.end();
        }
        if (!authenticate(req, url)) {
          return sendJson(res, 401, { error: 'unauthorized' });
        }
        const msg = await readBody(req);
        const sessionHeader =
          req.headers['mcp-session-id'] || (msg?.method === 'initialize' ? crypto.randomUUID() : undefined);
        observe(msg, req.headers['mcp-session-id']);
        const headers = sessionHeader ? { 'mcp-session-id': sessionHeader } : {};
        const response = await handleRpc(msg, {
          cfg,
          manager,
          // allowNoAuth is a compatibility option for ordinary MCP calls. Fixed
          // scheduled routes additionally require a presented Bridge credential.
          mcpCredentialed: hasExplicitCredential(req, url),
        });
        if (response === null) {
          res.writeHead(202, headers);
          return res.end();
        }
        return sendJson(res, 200, response, headers);
      }

      // 以下 REST 接口供本地 CLI / 调试使用，始终要求 token。
      if (path.startsWith(`${base}/api/`)) {
        if (!authenticate(req, url)) return sendJson(res, 401, { error: 'unauthorized' });

        if (req.method === 'GET' && path === `${base}/api/info`) {
          return sendJson(res, 200, {
            ok: true,
            server: SERVER_INFO,
            default_workspace: cfg.defaultWorkspace,
            allowed_workspace_roots: cfg.allowedWorkspaceRoots,
            mcp_path: mcpPath,
            running_tasks: [...manager.running.keys()],
          });
        }

        // 报告卡片：本地 CLI（scripts/report-card.mjs）走这里，不直接写台账文件。
        // 所有写操作都由 Bridge 这一个进程完成，跨进程并发丢记录的问题随之消失。
        if (path === `${base}/api/report-cards`) {
          const service = manager.reportCards;
          if (!service) return sendJson(res, 503, { ok: false, error: 'report_cards_unavailable' });
          if (req.method === 'GET') {
            const payload = service.list({
              date_from: url.searchParams.get('date_from') || undefined,
              date_to: url.searchParams.get('date_to') || undefined,
              state: url.searchParams.get('state') || undefined,
              report_key: url.searchParams.get('report_key') || undefined,
              ...(url.searchParams.get('limit') ? { limit: Number(url.searchParams.get('limit')) } : {}),
            });
            return sendJson(res, payload.ok ? 200 : 400, payload);
          }
          if (req.method === 'POST') {
            const body = await readBody(req);
            const payload = await service.send(body || {});
            return sendJson(res, payload.ok ? 200 : 400, payload);
          }
          res.writeHead(405, { Allow: 'GET, POST' });
          return res.end();
        }

        if (path === `${base}/api/report-workflow`) {
          if (req.method !== 'GET') {
            res.writeHead(405, { Allow: 'GET' });
            return res.end();
          }
          const service = manager.reportWorkflow;
          if (!service) return sendJson(res, 503, { ok: false, error: 'report_workflow_unavailable' });
          const payload = await service.status();
          return sendJson(res, 200, { ok: true, ...payload });
        }

        const reportCardGet = path.match(new RegExp(`^${base}/api/report-cards/([a-z0-9][a-z0-9-]{0,63})$`, 'u'));
        if (reportCardGet) {
          const service = manager.reportCards;
          if (!service) return sendJson(res, 503, { ok: false, error: 'report_cards_unavailable' });
          if (req.method !== 'GET') {
            res.writeHead(405, { Allow: 'GET' });
            return res.end();
          }
          const payload = service.get(reportCardGet[1]);
          return sendJson(res, payload.ok ? 200 : 404, payload);
        }

        // 工作记录（ChatGPT 推送的条目）：CLI 与定时任务共用。
        if (path === `${base}/api/work-log`) {
          const service = manager.workLog;
          if (!service) return sendJson(res, 503, { ok: false, error: 'work_log_unavailable' });
          if (req.method === 'GET') {
            const payload = service.list({
              date_from: url.searchParams.get('date_from') || undefined,
              date_to: url.searchParams.get('date_to') || undefined,
              project: url.searchParams.get('project') || undefined,
              ...(url.searchParams.get('limit') ? { limit: Number(url.searchParams.get('limit')) } : {}),
            });
            return sendJson(res, payload.ok ? 200 : 400, payload);
          }
          if (req.method === 'POST') {
            const body = await readBody(req);
            const payload = await service.log(body || {});
            return sendJson(res, payload.ok ? 200 : 400, payload);
          }
          res.writeHead(405, { Allow: 'GET, POST' });
          return res.end();
        }

        if (req.method === 'POST' && path === `${base}/api/tasks`) {
          const body = await readBody(req);
          const { task, duplicate } = manager.submit({
            prompt: body?.prompt,
            backend: body?.backend,
            workspace: body?.workspace,
            thread_id: body?.thread_id,
            conversation_id: body?.conversation_id,
            agent: body?.agent,
            project_key: body?.project_key,
            // 身份来源与 MCP 的 submit_task 同等对待：REST 吞掉这两个字段时，
            // 显式点名的对话会被丢给心跳推断，续派也会退到最弱的身份。
            chatgpt_conversation_id: body?.chatgpt_conversation_id,
            parent_id: body?.parent_task_id,
            deliverable_project: body?.deliverable_project,
            round: body?.round,
            idempotency_key: body?.idempotency_key,
            timeout_seconds: body?.timeout_seconds,
            // 不转发 permission_preset：档位是用户在扩展里为这条对话选的安全设置，
            // 只能由绑定携带。MCP 的 submit_task 从来不暴露这个参数，REST 用同一个
            // token 却接受它，等于给本机调用方留了一条绕过用户选择的写入路径。
            previous_summary: body?.previous_summary,
            input_files: body?.input_files,
          });
          const wait = Number(body?.wait_seconds || 0);
          if (wait > 0) {
            const final = await manager.waitForTerminal(task.id, Math.min(240, wait) * 1000);
            return sendJson(res, 200, { ok: true, duplicate, ...manager.view(final) });
          }
          return sendJson(res, 200, { ok: true, duplicate, ...manager.view(task) });
        }

        if (req.method === 'GET' && path === `${base}/api/tasks`) {
          const limit = Number(url.searchParams.get('limit') || 20);
          return sendJson(res, 200, { ok: true, tasks: manager.listViews(limit) });
        }

        const m = path.match(new RegExp(`^${base}/api/tasks/([A-Za-z0-9_-]+)(/.*)?$`));
        if (m) {
          const id = m[1];
          const sub = m[2] || '';
          if (req.method === 'GET' && sub === '') {
            await manager.refreshAwaitingAionUiApproval?.(id);
            await manager.reconcileTimedOutAionUiTask?.(id);
            const t = manager.store.get(id);
            if (!t) throw new NotFound(`任务不存在: ${id}`);
            return sendJson(res, 200, { ok: true, ...manager.view(t) });
          }
          if (req.method === 'GET' && sub === '/wait') {
            const secs = Math.min(240, Math.max(0, Number(url.searchParams.get('timeout') || 50)));
            const t = await manager.waitForTerminal(id, secs * 1000);
            return sendJson(res, 200, { ok: true, ...manager.view(t) });
          }
          if (req.method === 'POST' && sub === '/input') {
            const body = await readBody(req);
            const t = manager.answer(id, body?.answer);
            return sendJson(res, 200, { ok: true, ...manager.view(t) });
          }
          if (req.method === 'POST' && sub === '/cancel') {
            // mika 任务的取消会打 Multica 远程接口，必须 await（见
            // TaskManager.cancel 的返回契约）。
            const t = await manager.cancel(id);
            return sendJson(res, 200, { ok: true, ...manager.view(t) });
          }
          if (req.method === 'GET' && sub === '/artifact') {
            const r = await callTool(
              'get_artifact',
              {
                task_id: id,
                path: url.searchParams.get('path') || '',
                max_bytes: Number(url.searchParams.get('max_bytes') || 60_000),
              },
              { cfg, manager }
            );
            return sendJson(res, r.isError ? 400 : 200, r.structuredContent || { error: 'unknown' });
          }
        }
        return sendJson(res, 404, { error: 'not_found' });
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      if (err instanceof BadRequest) return sendJson(res, 400, { error: err.message });
      if (err instanceof NotFound) return sendJson(res, 404, { error: err.message });
      return sendJson(res, 500, { error: err?.message || 'internal_error' });
    }
  });

  return { server, mcpPath, secretMcpPath };
}
