import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { TaskManager } from '../src/tasks.mjs';
import { callTool, MCP_TOOLS } from '../src/mcp.mjs';

function makeFixture(t, inspectNativeConversation) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.aionui-project-session-tools-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  inspectNativeConversation ||= async ({ conversationId }) => ({
    ok: true,
    conversation_id: conversationId,
    workspace,
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [workspace],
    execution: { backend: 'aionui', maxConcurrentPerWorkspace: 1 },
  };
  const manager = new TaskManager(cfg, { inspectNativeConversation });
  manager._schedule = () => {};
  const ctx = {
    manager,
    cfg,
    aionuiNativeConversationApi: { inspectConversation: inspectNativeConversation },
  };
  return { manager, workspace, cfg, ctx };
}

test('explicit project binding verifies once, persists, and makes later submit_task reuse the selected conversation', async (t) => {
  let inspected = 0;
  const { manager, workspace, cfg, ctx } = makeFixture(t, async ({ conversationId }) => {
    inspected += 1;
    assert.equal(conversationId, 'conversation_authorized');
    return { ok: true, conversation_id: conversationId, workspace };
  });

  const binding = await callTool('aionui_project_session_bind', {
    project_key: 'research.alpha',
    conversation_id: 'conversation_authorized',
    approval_confirmed: true,
  }, ctx);

  assert.equal(binding.isError, false);
  assert.equal(binding.structuredContent.bound, true);
  assert.equal(binding.structuredContent.created, true);
  assert.equal(binding.structuredContent.agent, 'codex');
  assert.equal(binding.structuredContent.permission_mode_source, 'task.aionui_permission');
  assert.equal(binding.structuredContent.bridge_permission_override, 'preset_only');
  assert.equal(inspected, 1);
  assert.equal(manager.store.all().length, 0, 'binding must not create or run a model task');

  const repeat = await callTool('aionui_project_session_bind', {
    project_key: 'research.alpha',
    conversation_id: 'conversation_authorized',
    approval_confirmed: true,
  }, ctx);
  assert.equal(repeat.structuredContent.created, false);

  const submitted = manager.submit({
    backend: 'aionui',
    agent: 'codex',
    project_key: 'research.alpha',
    prompt: 'Reuse the explicitly bound conversation',
    workspace,
  });
  assert.equal(submitted.task.conversation_id, 'conversation_authorized');
  assert.equal(submitted.task.project_conversation_reused, true);
  assert.equal(manager.store.all().length, 1);
  assert.equal(inspected, 2);

  const restarted = new TaskManager(cfg, {});
  restarted._schedule = () => {};
  const afterRestart = restarted.submit({
    backend: 'aionui',
    agent: 'codex',
    project_key: 'research.alpha',
    prompt: 'Reuse the persistent binding',
    workspace,
  });
  assert.equal(afterRestart.task.conversation_id, 'conversation_authorized');
  assert.equal(afterRestart.task.project_conversation_reused, true);
});

test('binding refuses an unconfirmed, unverified, or out-of-scope conversation without writing a mapping', async (t) => {
  let inspections = 0;
  const { manager, workspace, ctx } = makeFixture(t, async ({ conversationId }) => {
    inspections += 1;
    if (conversationId === 'conversation_missing') return { ok: false, code: 'NOT_FOUND' };
    const outside = path.join(path.dirname(workspace), 'outside');
    fs.mkdirSync(outside, { recursive: true });
    return { ok: true, conversation_id: conversationId, workspace: outside };
  });

  const unconfirmed = await callTool('aionui_project_session_bind', {
    project_key: 'safe.project',
    conversation_id: 'conversation_authorized',
    approval_confirmed: false,
  }, ctx);
  assert.equal(unconfirmed.isError, true);
  assert.match(unconfirmed.structuredContent.error, /明确确认/u);
  assert.equal(inspections, 0);

  const unverified = await callTool('aionui_project_session_bind', {
    project_key: 'safe.project',
    conversation_id: 'conversation_missing',
    approval_confirmed: true,
  }, ctx);
  assert.equal(unverified.isError, true);
  assert.equal(unverified.structuredContent.code, 'NOT_FOUND');

  const outOfScope = await callTool('aionui_project_session_bind', {
    project_key: 'safe.project',
    conversation_id: 'conversation_outside',
    approval_confirmed: true,
  }, ctx);
  assert.equal(outOfScope.isError, true);
  assert.match(outOfScope.structuredContent.error, /白名单/u);
  assert.deepEqual(manager.store.listProjectSessions('safe.project', workspace), []);
});

test('binding refuses project or conversation collisions instead of mixing projects', async (t) => {
  const { manager, workspace, ctx } = makeFixture(t);
  const first = await callTool('aionui_project_session_bind', {
    project_key: 'project.one',
    conversation_id: 'conversation_shared',
    approval_confirmed: true,
  }, ctx);
  assert.equal(first.structuredContent.bound, true);

  const otherProject = await callTool('aionui_project_session_bind', {
    project_key: 'project.two',
    conversation_id: 'conversation_shared',
    approval_confirmed: true,
  }, ctx);
  assert.equal(otherProject.isError, true);
  assert.match(otherProject.structuredContent.error, /另一个项目/u);

  const otherConversation = await callTool('aionui_project_session_bind', {
    project_key: 'project.one',
    conversation_id: 'conversation_other',
    approval_confirmed: true,
  }, ctx);
  assert.equal(otherConversation.isError, true);
  assert.match(otherConversation.structuredContent.error, /拒绝绑定/u);
  assert.equal(manager.store.listProjectSessions('project.one', workspace).length, 1);
  assert.equal(manager.store.listProjectSessions('project.two', workspace).length, 0);

  const claim = manager.store.claimProjectSession({
    projectKey: 'project.three', workspace, agent: 'codex', taskId: 'task_collision',
  });
  assert.equal(claim.status, 'claimed');
  const taskBinding = manager.store.bindProjectSession({
    projectKey: 'project.three', workspace, agent: 'codex',
    taskId: 'task_collision', conversationId: 'conversation_shared',
  });
  assert.equal(taskBinding.ok, false, 'task-created bindings must enforce the same project isolation');
});

test('permission diagnostics describe the preset mechanism instead of a stale not_observed claim', async (t) => {
  let inspected = 0;
  const { manager, workspace, ctx } = makeFixture(t, async ({ conversationId }) => {
    inspected += 1;
    return { ok: true, conversation_id: conversationId, workspace, session_mode: 'bypassPermissions' };
  });
  manager.permissionPresetForConversation = () => 'full';

  const general = await callTool('aionui_permission_diagnostics', {}, ctx);
  assert.equal(general.structuredContent.bridge_permission_override, 'preset_only');
  assert.equal(general.structuredContent.bridge_auto_approval, false);
  assert.equal(general.structuredContent.bridge_writes_permission_mode, true);
  assert.equal(general.structuredContent.conversation_verified, false);
  assert.deepEqual(general.structuredContent.presets, ['read', 'full']);
  assert.doesNotMatch(general.structuredContent.diagnostic, /不读取有效 permission mode/u);
  // 不指定会话时不该凭空报一个模式出来。
  assert.equal(general.structuredContent.observed_session_mode, undefined);
  assert.equal(inspected, 0);

  const specific = await callTool('aionui_permission_diagnostics', {
    conversation_id: 'conversation_authorized',
  }, ctx);
  assert.equal(specific.structuredContent.conversation_verified, true);
  assert.equal(specific.structuredContent.bridge_auto_approval, false);
  // 诊断要能回答「这个会话此刻是什么档位」，而不只是复述机制。
  assert.equal(specific.structuredContent.observed_session_mode, 'bypassPermissions');
  assert.equal(specific.structuredContent.binding_permission_preset, 'full');
  assert.equal(inspected, 1);
});

test('permission diagnostics reports an unreadable session mode as null rather than guessing', async (t) => {
  const { ctx } = makeFixture(t, async ({ conversationId }) => ({
    ok: true, conversation_id: conversationId, workspace: null,
  }));
  const specific = await callTool('aionui_permission_diagnostics', {
    conversation_id: 'conversation_authorized',
  }, ctx);
  assert.equal(specific.structuredContent.observed_session_mode, null);
});

test('permission and explicit binding tools advertise their exact scope and confirmation gate', () => {
  const bindSchema = MCP_TOOLS.find((tool) => tool.name === 'aionui_project_session_bind').inputSchema;
  assert.deepEqual(bindSchema.required, ['project_key', 'conversation_id', 'approval_confirmed']);
  assert.equal(bindSchema.properties.approval_confirmed.const, true);

  const diagnosticSchema = MCP_TOOLS.find((tool) => tool.name === 'aionui_permission_diagnostics').inputSchema;
  assert.equal(diagnosticSchema.required, undefined);
  assert.equal(MCP_TOOLS.find((tool) => tool.name === 'submit_task').inputSchema.properties.backend.enum.includes('aionui'), true);
  // 远端模型不能给自己授权：档位只能由本机用户在扩展里选，submit_task 不接受该参数。
  assert.equal(MCP_TOOLS.find((tool) => tool.name === 'submit_task').inputSchema.properties.permission_preset, undefined);
  // 但续派因果必须可记录，否则答不了「新任务是不是这一轮续派的」。
  assert.equal(
    MCP_TOOLS.find((tool) => tool.name === 'submit_task').inputSchema.properties.parent_task_id.type,
    'string',
  );
});
