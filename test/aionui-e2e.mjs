#!/usr/bin/env node
/** Two-round acceptance path through the same MCP tools ChatGPT calls. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'bridge.config.json'), 'utf8'));
const workspace = path.join(root, 'workspaces', 'demo-aionui-e2e');
fs.mkdirSync(workspace, { recursive: true });
fs.writeFileSync(
  path.join(workspace, 'brief.md'),
  '# 虚构测试材料\n\n- 虚构工厂甲每周生产 120 件样品。\n- 虚构工厂甲的抽检合格率为 96%。\n- 本文件只用于 AionUi 会话集成验收。\n',
  'utf8'
);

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
  const raw = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw}`);
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    const line = raw.split('\n').find((item) => item.startsWith('data: '));
    return JSON.parse(line.slice(6));
  }
  return JSON.parse(raw);
}

async function call(name, args = {}) {
  const rpcResult = await rpc('tools/call', { name, arguments: args });
  if (rpcResult.error) throw new Error(`${name}: ${JSON.stringify(rpcResult.error)}`);
  const result = rpcResult.result;
  const payload = JSON.parse(result?.content?.[0]?.text || '{}');
  if (result?.isError || payload?.ok === false) {
    throw new Error(`${name}: ${payload.error || 'tool returned an error'}`);
  }
  return payload;
}

async function notify(method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', method, params }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
}

async function wait(taskId, label) {
  let last = '';
  for (let i = 0; i < 180; i++) {
    const result = await call('wait_task', { task_id: taskId, timeout_seconds: 15 });
    const state = `${result.status}|${result.aionui_status?.state || ''}|${result.conversation_id || ''}`;
    if (state !== last) {
      console.log(`${label}: status=${result.status}, aionui=${result.aionui_status?.state || 'pending'}`);
      if (result.conversation_id) console.log(`AionUi conversation: ${result.conversation_id}`);
      last = state;
    }
    if (['completed', 'failed', 'timeout', 'cancelled', 'needs_input', 'interrupted'].includes(result.status)) {
      if (result.status !== 'completed') throw new Error(`${label} ended with ${result.status}: ${result.error || ''}`);
      return result;
    }
  }
  throw new Error(`${label} exceeded the acceptance wait limit`);
}

const initialized = await rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'aionui-e2e', version: '1.0.0' },
});
if (initialized.error) throw new Error(JSON.stringify(initialized.error));
await notify('notifications/initialized', {});

console.log('Submitting round 1 through MCP…');
const firstSubmit = await call('submit_task', {
  prompt: '只使用本目录的 brief.md，在 result.md 中写三条简洁要点，并在标题中包含 ROUND-1。不要联网，不修改 brief.md。',
  workspace,
  backend: 'aionui',
  round: 1,
  idempotency_key: `aionui-e2e-r1-${Date.now()}`,
  wait_seconds: 5,
});
const first = await wait(firstSubmit.task_id, 'round 1');
if (!first.conversation_id) throw new Error('round 1 completed without an AionUi conversation_id');
const firstArtifact = await call('get_artifact', {
  task_id: first.task_id,
  path: 'result.md',
  max_bytes: 20_000,
});
if (!firstArtifact.content?.includes('ROUND-1')) throw new Error('round 1 artifact is missing ROUND-1');

console.log('Submitting round 2 to the same AionUi conversation…');
const secondSubmit = await call('submit_task', {
  prompt: '在 result.md 末尾追加“## Round 2 review”、两条可验证的复核问题和一行 ROUND-2-COMPLETE。保留 ROUND-1 与原有三条要点不变。不要联网。',
  conversation_id: first.conversation_id,
  backend: 'aionui',
  round: 2,
  idempotency_key: `aionui-e2e-r2-${Date.now()}`,
  wait_seconds: 5,
});
const second = await wait(secondSubmit.task_id, 'round 2');
if (second.conversation_id !== first.conversation_id) throw new Error('conversation_id changed between rounds');
const secondArtifact = await call('get_artifact', {
  task_id: second.task_id,
  path: 'result.md',
  max_bytes: 20_000,
});
if (!secondArtifact.content?.includes('ROUND-1') || !secondArtifact.content?.includes('ROUND-2-COMPLETE')) {
  throw new Error('round 2 artifact does not preserve round 1 and contain the round 2 marker');
}

console.log(JSON.stringify({
  result: 'passed',
  conversation_id: second.conversation_id,
  round_1: { task_id: first.task_id, status: first.status, artifact_path: 'result.md' },
  round_2: { task_id: second.task_id, status: second.status, artifact_path: 'result.md' },
  artifact_contains_both_rounds: true,
}, null, 2));
