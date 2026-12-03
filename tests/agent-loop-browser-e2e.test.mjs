import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AgentLoop, createMockReviewer } from '../src/agent-loop.mjs';
import { BridgeWorkerDispatcherAdapter } from '../src/agent-loop-dispatcher-adapter.mjs';
import { createBrowserReturnPairingCode, createBrowserReturnServer,
  BROWSER_RETURN_ORIGIN } from '../src/browser-return.mjs';

const CHAT = 'chatgpt_conversation_A1234567';
const CONV = 'aionui_conv_A1234';
const PROJECT = 'project_alpha';


class FakeManager extends EventEmitter {
  constructor(tasks = []) {
    super();
    const map = new Map(tasks.map((t) => [t.id, t]));
    this.store = { get: (id) => map.get(id) || null, all: () => [...map.values()], tasks: map };
  }
  put(task, emit = true) {
    this.store.tasks.set(task.id, task);
    if (emit) this.emit('task', { task_id: task.id, status: task.status });
  }
  submit(options) {
    const id = `worker_round_${this.store.tasks.size}`;
    const child = { ...options, id, status: 'queued' };
    this.store.tasks.set(id, child);
    return { task: child, duplicate: false };
  }
}

function makeTask(id, workspace) {
  return {
    id, backend: 'aionui', agent: 'claude', status: 'completed',
    project_key: PROJECT, workspace,
    conversation_id: CONV, accepted_native_conversation_id: CONV,
    accepted_native_turn_id: `turn_${id}`, accepted_native_msg_id: `msg_${id}`,
    chatgpt_conversation_id: CHAT,
    prompt: '实现滑动窗口求和并通过测试。', summary: '已实现并通过 10 个用例。',
    artifacts: [], finished_at: new Date().toISOString(), timeout_seconds: 600,
    aionui_status: {
      turn_id: `turn_${id}`, msg_id: `msg_${id}`,
      turn_confirmed: true, awaiting_approval: false, state: 'idle', assistant_status: 'finish',
    },
  };
}

test('a reply observed by the extension reaches the loop through real br_evt ids and dispatches round 2', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-loop-e2e-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-loop-e2e-ws-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const realTmp = fs.realpathSync(workspace);
  const task = makeTask('task_round1_0001', realTmp);
  const cfg = {
    dataDir,
    allowedWorkspaceRoots: [realTmp],
    defaultWorkspace: realTmp,
    agentLoop: {
      realReviewEnabled: false, autoContinueEnabled: false,
      chatgptReviewEnabled: true, chatgptReviewAutoContinue: true,
      chatgptReviewTimeoutMinutes: 180,
      maxRounds: 3, maxConcurrent: 1, maxReviews: 10, maxPaidCalls: 0,
      workspaceAllowlist: [realTmp], allowedProjectKeys: [PROJECT],
    },
  };
  const manager = new FakeManager([task]);
  const browserReturn = createBrowserReturnServer({ cfg, manager, extensionOrigin: BROWSER_RETURN_ORIGIN, port: 0 });
  manager.browserReturn = browserReturn.broker;
  await new Promise((resolve) => browserReturn.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    browserReturn.server.close(() => resolve());
  }));
  const baseUrl = `http://127.0.0.1:${browserReturn.server.address().port}`;

  const dispatcher = new BridgeWorkerDispatcherAdapter({ cfg, manager });
  const loop = new AgentLoop({ cfg, manager, reviewer: createMockReviewer(['approve']), dispatcher });
  manager.agentLoop = loop; // bridge.mjs 在 serve 时做同样的挂载，双向引用缺一不可。
  t.after(() => loop.close());

  const { code } = createBrowserReturnPairingCode(cfg);
  const paired = await fetch(`${baseUrl}/v1/pair`, {
    method: 'POST', headers: { origin: BROWSER_RETURN_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const token = (await paired.json()).device_token;
  const bound = await fetch(`${baseUrl}/v1/bindings`, {
    method: 'POST',
    headers: { origin: BROWSER_RETURN_ORIGIN, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      chatgpt_conversation_id: CHAT, project_key: PROJECT,
      aionui_conversation_id: CONV, anchor_task_id: task.id,
    }),
  });
  assert.equal(bound.status, 200);

  // 先让任务完成、回传入队，再登记审查——正是线上真实顺序。
  manager.put(task, false);
  browserReturn.broker._observeTask(task);
  loop.registerChatGptReview(task.id, { maxRounds: 2 });
  const pending = await waitUntil(() => loop.get(task.id).events
    .find((item) => item.review_status === 'pending_chatgpt'));
  assert.ok(pending);

  const queued = await fetch(`${baseUrl}/v1/events?conversation_id=${CHAT}`, {
    headers: { origin: BROWSER_RETURN_ORIGIN, authorization: `Bearer ${token}` },
  });
  const event = (await queued.json()).event;
  assert.match(event.message, /待审查回传/u, '入队后重新登记要改写成审查版正文');

  // 扩展报告「消息已送达」，这条回传本身不构成审查。
  await fetch(`${baseUrl}/v1/events/${event.event_id}/ack`, {
    method: 'POST',
    headers: { origin: BROWSER_RETURN_ORIGIN, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'sent' }),
  });
  assert.equal(loop.get(task.id).events[0].decision, null, '送达不等于审查');

  // ChatGPT 真的回复了，并给出 REVISE 裁决。真实页面上围栏被渲染成 <pre><code>，
  // 正文里没有反引号——所以这条回执按真实形态只交代码块，故意不带 fenced 文本。
  const artifact = JSON.stringify({
    decision: 'REVISE', reason: '缺少空数组用例', next_task: '补一个 values=[] 的用例并重跑测试',
  });
  await fetch(`${baseUrl}/v1/events/${event.event_id}/ack`, {
    method: 'POST',
    headers: { origin: BROWSER_RETURN_ORIGIN, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      status: 'sent',
      reply: {
        user_seen: true, reply_seen: true, reply_complete: true, reply_message_id: 'resp-abcdefgh',
        reply_text: '看过了，缺一个边界用例。',
        reply_code_blocks: [{ language: 'text', text: artifact }],
      },
    }),
  });

  const settled = await waitUntil(() => {
    const state = loop.get(task.id);
    return state.events[0].decision ? state : null;
  });
  assert.equal(settled.events[0].decision.decision, 'revise');
  assert.equal(settled.events[0].decision.review_source, 'chatgpt');
  assert.equal(settled.stage, 'NEXT_DISPATCHED');
  const child = manager.store.all().find((item) => item.parent_id === task.id);
  assert.ok(child, '第二轮必须真的被派出去');
  assert.equal(child.conversation_id, CONV);
  assert.equal(child.chatgpt_conversation_id, CHAT);
  assert.equal(child.project_key, PROJECT);
  assert.match(child.prompt, /values=\[\]/u);
});

async function waitUntil(predicate, timeoutMs = 2500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition not met in time');
}
