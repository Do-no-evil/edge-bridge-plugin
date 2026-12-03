import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BROWSER_RETURN_ORIGIN,
  createBrowserReturnPairingCode,
  createBrowserReturnServer,
} from '../src/browser-return.mjs';

const CHAT_A = 'chatgpt_conversation_A1234567';
const CONV_A = 'aionui_conv_A1234';
const TASK_A = 'task_A123456789';
const PROJECT_A = 'project_alpha';

class FakeTaskManager extends EventEmitter {
  constructor(tasks = []) {
    super();
    const taskMap = new Map(tasks.map((task) => [task.id, task]));
    this.store = {
      get: (id) => taskMap.get(id) || null,
      all: () => [...taskMap.values()],
      tasks: taskMap,
    };
  }
}

function nativeTask({ id = TASK_A, projectKey = PROJECT_A, conversationId = CONV_A, status = 'running' } = {}) {
  return {
    id,
    backend: 'aionui',
    project_key: projectKey,
    conversation_id: conversationId,
    accepted_native_conversation_id: conversationId,
    accepted_native_turn_id: `turn_${id}`,
    accepted_native_msg_id: `msg_${id}`,
    status,
    aionui_user_action_required: false,
    aionui_status: {
      state: 'running', turn_id: `turn_${id}`, msg_id: `msg_${id}`,
      turn_confirmed: false, assistant_status: null, awaiting_approval: false,
    },
  };
}

async function fixture(t, { applyPermission } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-return-perm-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const cfg = { dataDir, allowedWorkspaceRoots: [fs.realpathSync(os.tmpdir())] };
  const manager = new FakeTaskManager([nativeTask()]);
  manager.store.bindExplicitProjectSession = () => ({ ok: true, created: true });
  manager.store.getProjectSession = () => null;
  manager.store.releaseExplicitBindingForConversation = () => {};
  const calls = [];
  const permission = applyPermission || (async (args) => {
    calls.push(args);
    return { ok: true, changed: true, backend: 'claude', mode: 'bypassPermissions', effective: 'immediate' };
  });
  const created = createBrowserReturnServer({
    cfg,
    manager,
    extensionOrigin: BROWSER_RETURN_ORIGIN,
    port: 0,
    sidebarDirectory: async () => ({ available: false, projects: [], conversations: [] }),
    identityDirectory: async () => ({ available: false, conversations: [] }),
    applyPermission: permission,
  });
  await new Promise((resolve, reject) => {
    created.server.once('error', reject);
    created.server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    created.broker.close();
    if (created.server.listening) created.server.close(resolve);
    else resolve();
  }));
  const baseUrl = `http://127.0.0.1:${created.server.address().port}`;
  const { code } = createBrowserReturnPairingCode(cfg);
  const paired = await fetch(`${baseUrl}/v1/pair`, {
    method: 'POST',
    headers: { origin: BROWSER_RETURN_ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const token = (await paired.json()).device_token;
  return { baseUrl, token, calls, broker: created.broker, manager };
}

async function api(f, route, { method = 'GET', body } = {}) {
  const headers = { origin: BROWSER_RETURN_ORIGIN, authorization: `Bearer ${f.token}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${f.baseUrl}${route}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function bindingBody(overrides = {}) {
  return {
    chatgpt_conversation_id: CHAT_A,
    project_key: PROJECT_A,
    aionui_conversation_id: CONV_A,
    anchor_task_id: TASK_A,
    ...overrides,
  };
}

test('binding carries the user-chosen preset and applies it to the conversation', async (t) => {
  const f = await fixture(t);
  const res = await api(f, '/v1/bindings', {
    method: 'POST', body: bindingBody({ permission_preset: 'full' }),
  });
  assert.equal(res.status, 200);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].preset, 'full');
  assert.equal(f.calls[0].conversationId, CONV_A);
  assert.equal(res.body.binding.permission_preset, 'full');
  assert.equal(res.body.binding.permission_status.status, 'applied');
  assert.equal(res.body.binding.permission_status.mode, 'bypassPermissions');
});

test('a failed apply is reported as not_applied with its reason, never as success', async (t) => {
  const f = await fixture(t, {
    applyPermission: async () => ({ ok: false, reason: 'mode_not_observed', backend: 'claude' }),
  });
  const res = await api(f, '/v1/bindings', {
    method: 'POST', body: bindingBody({ permission_preset: 'full' }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.binding.permission_status.status, 'not_applied');
  assert.equal(res.body.binding.permission_status.reason, 'mode_not_observed');
});

test('keeping a wider existing mode is surfaced as kept_wider', async (t) => {
  // 用户自己在 AionUi 里把会话设成 bypassPermissions；默认档位不能把它压回 default。
  const f = await fixture(t, {
    applyPermission: async () => ({
      ok: true, changed: false, backend: 'claude', mode: 'bypassPermissions',
      previous: 'bypassPermissions', retained: 'looser_than_preset',
    }),
  });
  const res = await api(f, '/v1/bindings', {
    method: 'POST', body: bindingBody({ permission_preset: 'read' }),
  });
  assert.equal(res.body.binding.permission_status.status, 'kept_wider');
});

test('a binding without a preset falls back to the default and applies it', async (t) => {
  // 语义在 2026-11-19 变了。原先是「没传档位就什么都不做」，结果绑定上没有任何
  // 档位，任务派发时 permissionPresetForConversation 返回 null，兜底成 agent
  // 出厂默认 → 逐个要批准。用户抱怨的 19 次审批就是这么来的。现在绑定必须落
  // 一个明确档位：没传就用默认（用户选的是 full）。
  const f = await fixture(t);
  const res = await api(f, '/v1/bindings', { method: 'POST', body: bindingBody() });
  assert.equal(res.status, 200);
  assert.equal(res.body.binding.permission_preset, 'full');
  assert.equal(f.calls.length > 0, true, 'the default must actually reach the conversation');
});

test('an unknown preset is rejected before anything is written', async (t) => {
  const f = await fixture(t);
  const res = await api(f, '/v1/bindings', {
    method: 'POST', body: bindingBody({ permission_preset: 'root' }),
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'invalid_permission_preset');
  assert.equal(f.calls.length, 0);
  assert.equal(f.broker.state.bindings[CHAT_A], undefined);
});

test('changing the preset later applies it and stores the real outcome', async (t) => {
  const f = await fixture(t);
  await api(f, '/v1/bindings', { method: 'POST', body: bindingBody({ permission_preset: 'read' }) });
  assert.equal(f.calls.length, 1);

  const patched = await api(f, `/v1/bindings/${CHAT_A}`, {
    method: 'PATCH', body: { permission_preset: 'full' },
  });
  assert.equal(patched.status, 200);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].preset, 'full');
  assert.equal(patched.body.binding.permission_preset, 'full');
  assert.equal(patched.body.binding.permission_status.status, 'applied');
});

test('binding treats read as a floor, but a later explicit choice is written exactly', async (t) => {
  // 绑定时带上 read 只是「不低于只读」，不能把用户自己调宽的会话压回去；
  // 而用户在已绑定状态下主动改下拉，就是要那个值本身。
  const f = await fixture(t);
  await api(f, '/v1/bindings', { method: 'POST', body: bindingBody({ permission_preset: 'read' }) });
  assert.equal(f.calls[0].exact, false, 'binding must not tighten an already-wider session');

  await api(f, `/v1/bindings/${CHAT_A}`, { method: 'PATCH', body: { permission_preset: 'read' } });
  assert.equal(f.calls[1].exact, true, 'an explicit change is an instruction, not a floor');
  assert.equal(f.calls[1].preset, 'read');
});

test('an invalid preset on PATCH is rejected and leaves the binding untouched', async (t) => {
  const f = await fixture(t);
  await api(f, '/v1/bindings', { method: 'POST', body: bindingBody({ permission_preset: 'read' }) });
  const before = f.calls.length;
  const patched = await api(f, `/v1/bindings/${CHAT_A}`, {
    method: 'PATCH', body: { permission_preset: 'partial' },
  });
  assert.equal(patched.status, 400);
  assert.equal(patched.body.error, 'invalid_permission_preset');
  assert.equal(f.calls.length, before);
  assert.equal(f.broker.state.bindings[CHAT_A].permission_preset, 'read');
});

test('rebinding keeps the previously chosen preset when the request omits one', async (t) => {
  const f = await fixture(t);
  await api(f, '/v1/bindings', { method: 'POST', body: bindingBody({ permission_preset: 'full' }) });
  const rebound = await api(f, '/v1/bindings', { method: 'POST', body: bindingBody() });
  assert.equal(rebound.status, 200);
  assert.equal(rebound.body.binding.permission_preset, 'full');
});

test('tasks inherit the binding preset so ChatGPT dispatch does not re-ask', async (t) => {
  const f = await fixture(t);
  await api(f, '/v1/bindings', { method: 'POST', body: bindingBody({ permission_preset: 'full' }) });
  assert.equal(f.manager.permissionPresetForConversation(CONV_A), 'full');
  assert.equal(f.manager.permissionPresetForConversation('other_conversation'), null);
});

test('a removed binding no longer contributes its preset', async (t) => {
  const f = await fixture(t);
  await api(f, '/v1/bindings', { method: 'POST', body: bindingBody({ permission_preset: 'full' }) });
  await api(f, `/v1/bindings/${CHAT_A}`, { method: 'DELETE' });
  assert.equal(f.manager.permissionPresetForConversation(CONV_A), null);
});

test('the device token from another origin cannot change another conversation preset', async (t) => {
  const f = await fixture(t);
  await api(f, '/v1/bindings', { method: 'POST', body: bindingBody({ permission_preset: 'read' }) });
  const foreign = await fetch(`${f.baseUrl}/v1/bindings/${CHAT_A}`, {
    method: 'PATCH',
    headers: {
      origin: `chrome-extension://${crypto.randomBytes(16).toString('hex')}`,
      authorization: `Bearer ${f.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ permission_preset: 'full' }),
  });
  assert.equal(foreign.status, 403);
  assert.equal(f.broker.state.bindings[CHAT_A].permission_preset, 'read');
});
