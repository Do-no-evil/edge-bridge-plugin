#!/usr/bin/env node
/**
 * 极简 MCP Streamable HTTP 客户端，用于在没有 ChatGPT 的情况下验证桥接工具。
 *
 * 用法:
 *   node test/mcp-client.mjs tools
 *   node test/mcp-client.mjs call submit_task '{"prompt":"..."}'
 *   node test/mcp-client.mjs roundtrip            # 跑一轮 submit + wait
 */
import { loadConfig } from '../src/config.mjs';

const cfg = loadConfig({ create: false });
// BRIDGE_MCP_URL 可指向隧道入口（例如 tunnel-client dev proxy 输出的 mcp_url），
// 用来验证"ChatGPT 实际会走的那条链路"。
const url = process.env.BRIDGE_MCP_URL || `http://127.0.0.1:${cfg.port}${cfg.mcp.path}`;
const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  authorization: `Bearer ${cfg.auth.token}`,
};

let nextId = 1;
async function rpc(method, params) {
  const body = { jsonrpc: '2.0', id: nextId++, method, params };
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text}`);
  // 兼容 SSE 响应
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    const line = text.split('\n').find((l) => l.startsWith('data: '));
    return JSON.parse(line.slice(6));
  }
  return JSON.parse(text);
}

async function notify(method, params) {
  await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', method, params }),
  });
}

async function init() {
  const r = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'bridge-test-client', version: '0.1.0' },
  });
  if (r.error) throw new Error(JSON.stringify(r.error));
  await notify('notifications/initialized');
  return r.result;
}

function printToolResult(r) {
  if (r.error) {
    console.error('RPC error:', r.error);
    process.exitCode = 1;
    return;
  }
  const c = r.result?.content?.[0]?.text ?? JSON.stringify(r.result);
  console.log(c);
  if (r.result?.isError) process.exitCode = 1;
}

const [, , cmd, a1, a2] = process.argv;

const info = await init();
console.error(`[mcp] connected: ${info.serverInfo.name} v${info.serverInfo.version} (protocol ${info.protocolVersion})`);

if (cmd === 'tools') {
  const r = await rpc('tools/list', {});
  for (const t of r.result.tools) console.log(`- ${t.name}: ${t.description.slice(0, 80)}…`);
} else if (cmd === 'call') {
  const args = a2 ? JSON.parse(a2) : {};
  const r = await rpc('tools/call', { name: a1, arguments: args });
  printToolResult(r);
} else if (cmd === 'roundtrip') {
  const prompt = a1 || '请检查当前目录，生成一份简单的研究摘要，保存为 research_summary.md。';
  const sub = await rpc('tools/call', {
    name: 'submit_task',
    arguments: { prompt, idempotency_key: `mcp-test-${Date.now()}` },
  });
  const s = JSON.parse(sub.result.content[0].text);
  console.error(`[mcp] submitted ${s.task_id}`);
  let cur = s;
  for (let i = 0; i < 80 && !['completed', 'failed', 'timeout', 'cancelled', 'needs_input'].includes(cur.status); i++) {
    const w = await rpc('tools/call', { name: 'wait_task', arguments: { task_id: s.task_id, timeout_seconds: 15 } });
    cur = JSON.parse(w.result.content[0].text);
    console.error(`[mcp] status=${cur.status}`);
  }
  console.log(JSON.stringify(cur, null, 2));
  if (cur.status !== 'completed') process.exitCode = 1;
} else {
  console.log('用法: tools | call <tool> <json> | roundtrip [prompt]');
}
