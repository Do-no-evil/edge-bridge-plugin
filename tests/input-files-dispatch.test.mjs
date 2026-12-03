import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import test from 'node:test';
import { TaskManager } from '../src/tasks.mjs';
import { callTool, MCP_TOOLS } from '../src/mcp.mjs';

const CHAT = 'chat_abcdef123456';
const CONV = 'conversation_abcdef';

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.input-files-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = {
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [root],
    execution: { backend: 'aionui', timeoutSeconds: 10, maxTimeoutSeconds: 60, maxConcurrentPerWorkspace: 1 },
    aionui: { pollIntervalMs: 500 },
    artifacts: { maxFiles: 20, maxBytesPerFile: 100_000, ignoreDirs: [] },
  };
  const manager = new TaskManager(cfg, {});
  manager.transfers.resolveTarget = (chatId) => (chatId === CHAT
    ? { ok: true, conversation_id: CONV, workspace, binding_id: 'bind_input', binding_revision: 1 }
    : { ok: false, code: 'chatgpt_conversation_not_bound' });
  manager.routeResolver = () => ({
    ok: true,
    status: 'resolved',
    applicable: true,
    binding_id: 'bind_input',
    binding_revision: 1,
    chatgpt_conversation_id: CHAT,
    project_key: null,
    conversation_id: CONV,
    agent: 'claude',
    agent_id: null,
    target_type: 'claude',
    backend_type: 'claude',
    workspace,
    identity_source: 'live_sidebar',
  });
  return { manager, workspace };
}

function submitWithoutScheduling(manager, options) {
  const { task } = manager.submit(options);
  const queue = manager.queues.get(task.workspace) || [];
  const index = queue.indexOf(task.id);
  if (index >= 0) queue.splice(index, 1);
  return task;
}

async function uploadFile(manager, bytes, filename = 'source.txt') {
  const init = await manager.transfers.init({
    chatId: CHAT,
    filename,
    size: bytes.length,
    sha256: sha256(bytes),
    chunkSize: 4096,
  });
  const id = init.transfer.transfer_id;
  manager.transfers.writeChunk({ transferId: id, index: 0, dataBase64: bytes.toString('base64') });
  return manager.transfers.commit({ transferId: id });
}

test('an uploaded file ref is recorded on the task with its real path and hash', async (t) => {
  const { manager } = makeFixture(t);
  const bytes = Buffer.from('input payload');
  const committed = await uploadFile(manager, bytes);
  const ref = committed.transfer.transfer_id;

  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    prompt: 'Read the attached file',
    input_files: [ref],
  });

  assert.equal(task.input_files.length, 1);
  assert.equal(task.input_files[0].file_ref, ref);
  assert.equal(task.input_files[0].size, bytes.length);
  assert.equal(task.input_files[0].sha256, sha256(bytes));
  assert.equal(fs.readFileSync(task.input_files[0].path, 'utf8'), 'input payload');

  // get_task 回执也要能看到同一份记录，否则调用方无法核对 Agent 读的是哪份字节。
  const view = manager.view(task);
  assert.deepEqual(view.input_files, task.input_files);
  assert.equal(manager.view({ id: 'task_legacy' }).input_files.length, 0,
    '早期任务没有这个字段，回执应是空数组而不是 undefined');
});

test('the file location prefix is sent ahead of the prompt, and nothing else is injected', async (t) => {
  const { manager } = makeFixture(t);
  const committed = await uploadFile(manager, Buffer.from('payload for the agent'));
  let sent = null;

  manager.nativeApi = {
    createNativeConversation: async () => assert.fail('should reuse the bound conversation'),
    inspectNativeConversation: async ({ conversationId }) => ({
      ok: true, conversation_id: conversationId, workspace: manager.cfg.defaultWorkspace, agent: 'claude',
    }),
    submitNativeMessage: async ({ content }) => {
      sent = content;
      return { ok: true, conversation_id: CONV, turn_id: 'turn_1', msg_id: 'msg_1' };
    },
    readNativeTurnProgress: async () => ({
      ok: true, conversation_id: CONV, turn_id: 'turn_1', turn_confirmed: true,
      runtime_state: 'idle', status: 'finish', last_assistant_text: 'done',
    }),
  };

  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    conversation_id: CONV,
    prompt: 'Summarize it in three lines.',
    input_files: [committed.transfer.transfer_id],
  });
  await manager._run(task);

  assert.equal(task.status, 'completed');
  assert.match(sent, /^\[BRIDGE INPUT FILES\]/u);
  assert.match(sent, /\.bridge\/inbox\/xfer_[A-Za-z0-9_]+\/source\.txt/u);
  assert.ok(sent.endsWith('Summarize it in three lines.'), '原始提示词必须原样保留在末尾');
  // 提示词之外不追加任何业务指令：前缀里只有位置、大小、哈希。
  assert.doesNotMatch(sent, /SKILLS_USED|\[BRIDGE SKILLS\]/u);
  assert.match(task.prompt, /^Summarize it in three lines\.$/u);
});

test('a file ref from another chat is refused before any task is created', async (t) => {
  const { manager } = makeFixture(t);
  const committed = await uploadFile(manager, Buffer.from('theirs'));
  manager.routeResolver = () => ({
    ok: true, status: 'resolved', applicable: true, binding_id: 'bind_other', binding_revision: 1,
    chatgpt_conversation_id: 'chat_other_999999', project_key: null, conversation_id: CONV,
    agent: 'claude', agent_id: null, target_type: 'claude', backend_type: 'claude',
    workspace: manager.cfg.defaultWorkspace, identity_source: 'live_sidebar',
  });

  assert.throws(() => manager.submit({
    backend: 'aionui',
    prompt: 'Use a foreign file',
    input_files: [committed.transfer.transfer_id],
  }), /属于另一条 ChatGPT 对话/u);
  assert.equal(manager.store.all().length, 0);
});

test('input_files without a resolvable chat id is refused instead of guessing', async (t) => {
  const { manager } = makeFixture(t);
  const committed = await uploadFile(manager, Buffer.from('orphan'));
  manager.routeResolver = () => ({
    ok: true, status: 'resolved', applicable: true, binding_id: 'bind_input', binding_revision: 1,
    chatgpt_conversation_id: CHAT, project_key: null, conversation_id: CONV,
    agent: 'claude', agent_id: null, target_type: 'claude', backend_type: 'claude',
    workspace: manager.cfg.defaultWorkspace, identity_source: 'live_sidebar',
  });
  // 没有显式 chat id、也没有任何解析器给出来源：不能凭空认一条对话。
  manager.routeResolver = () => ({ ok: false, status: 'unbound', applicable: false, code: 'no_binding_applies' });

  assert.throws(() => manager.submit({
    backend: 'aionui',
    agent: 'claude',
    prompt: 'No identity',
    input_files: [committed.transfer.transfer_id],
  }), /无法解析|必须能确定/u);
});

test('a file tampered with between submit and send stops the task before sending', async (t) => {
  const { manager } = makeFixture(t);
  const committed = await uploadFile(manager, Buffer.from('original bytes'));
  let sent = false;

  manager.nativeApi = {
    createNativeConversation: async () => assert.fail('should reuse the bound conversation'),
    inspectNativeConversation: async ({ conversationId }) => ({
      ok: true, conversation_id: conversationId, workspace: manager.cfg.defaultWorkspace, agent: 'claude',
    }),
    submitNativeMessage: async () => {
      sent = true;
      return { ok: true, conversation_id: CONV, turn_id: 'turn_x', msg_id: 'msg_x' };
    },
    readNativeTurnProgress: async () => assert.fail('should never poll'),
  };

  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    conversation_id: CONV,
    prompt: 'Use the file',
    input_files: [committed.transfer.transfer_id],
  });
  fs.writeFileSync(committed.transfer.destination, 'tampered bytes');

  await manager._run(task);

  assert.equal(sent, false);
  assert.equal(task.status, 'failed');
  assert.match(task.error, /内容与传输记录不一致/u);
});

test('submit_task MCP forwards input_files and no longer accepts skills', async () => {
  let submitted;
  const task = { id: 'task_x', status: 'queued', backend: 'aionui' };
  const manager = {
    submit(options) { submitted = options; return { task, duplicate: false }; },
    view(value) { return value; },
  };
  const result = await callTool('submit_task', {
    prompt: 'p',
    input_files: ['xfer_20261125120000_abcd12'],
  }, { manager, cfg: {} });
  assert.equal(result.isError, false);
  assert.deepEqual(submitted.input_files, ['xfer_20261125120000_abcd12']);
  assert.equal(Object.hasOwn(submitted, 'skills'), false);

  // 老客户端仍带 skills：不报错、也不再把业务交给 Bridge 去判断。
  submitted = undefined;
  const legacy = await callTool('submit_task', { prompt: 'p', skills: ['lark-doc'] }, { manager, cfg: {} });
  assert.equal(legacy.isError, false);
  assert.equal(Object.hasOwn(submitted, 'skills'), false);

  const tool = MCP_TOOLS.find((item) => item.name === 'submit_task');
  assert.equal(Object.hasOwn(tool.inputSchema.properties, 'skills'), false);
  assert.ok(tool.inputSchema.properties.input_files);
});

test('the transfer tools are published with the fields the implementation reads', () => {
  const byName = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));
  const init = byName.get('upload_artifact_init');
  const chunk = byName.get('upload_artifact_chunk');
  const commit = byName.get('upload_artifact_commit');
  const status = byName.get('upload_artifact_status');
  const list = byName.get('list_artifacts');
  for (const tool of [init, chunk, commit, status, list]) assert.ok(tool, 'transport tool missing');
  assert.deepEqual(init.inputSchema.required.sort(), ['chatgpt_conversation_id', 'filename', 'sha256', 'size']);
  assert.deepEqual(chunk.inputSchema.required.sort(), ['chunk_index', 'data_base64', 'transfer_id']);
  assert.equal(init.inputSchema.properties.chunk_size.maximum, 1_048_576);
});

test('transfer MCP calls surface ledger errors as tool errors instead of throwing', async () => {
  const manager = {
    transfers: {
      init: async () => { const e = new Error('没有可用绑定'); e.code = 'chatgpt_conversation_not_bound'; throw e; },
      writeChunk: () => ({ ok: true }),
      status: () => ({ ok: true }),
      commit: async () => ({ ok: true }),
      list: () => ({ ok: true, count: 0, files: [] }),
    },
  };
  const result = await callTool('upload_artifact_init', {
    chatgpt_conversation_id: 'chat_abcdef123456',
    filename: 'a.txt',
    size: 1,
    sha256: 'a'.repeat(64),
  }, { manager, cfg: {} });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'chatgpt_conversation_not_bound');
});

// ---- R2 新增：派发前按绑定代际核对附件 ------------------------------------
//
// submit 时把解析出的 binding_id / binding_revision 交给传输层。没有这一步，
// 解绑重绑同一条会话之后，上一代上传的文件照样能被引用——三重核对（chat、
// conversation、workspace）在这一场景下全部「通过」。

test('a file ref from the previous binding generation is refused before dispatch', async (t) => {
  const { manager, workspace } = makeFixture(t);
  manager.transfers.resolveTarget = () => ({
    ok: true, conversation_id: CONV, workspace, binding_id: 'bind_input', binding_revision: 1,
  });
  const committed = await uploadFile(manager, Buffer.from('round one file'));
  const ref = committed.transfer.transfer_id;

  // 解绑重绑同一条 AionUi 会话：binding_id 与 workspace 都没变，代际 +1。
  manager.routeResolver = () => ({
    ok: true, status: 'resolved', applicable: true, binding_id: 'bind_input', binding_revision: 2,
    chatgpt_conversation_id: CHAT, project_key: null, conversation_id: CONV,
    agent: 'claude', agent_id: null, target_type: 'claude', backend_type: 'claude',
    workspace, identity_source: 'live_sidebar',
  });

  assert.throws(() => manager.submit({
    backend: 'aionui',
    prompt: 'use the old file',
    input_files: [ref],
  }), /代绑定|重新上传/u);
  assert.equal(manager.store.all().length, 0, '未派发，未落任何任务');
});

test('a freshly uploaded file in the current generation still dispatches', async (t) => {
  const { manager, workspace } = makeFixture(t);
  manager.transfers.resolveTarget = () => ({
    ok: true, conversation_id: CONV, workspace, binding_id: 'bind_input', binding_revision: 2,
  });
  manager.routeResolver = () => ({
    ok: true, status: 'resolved', applicable: true, binding_id: 'bind_input', binding_revision: 2,
    chatgpt_conversation_id: CHAT, project_key: null, conversation_id: CONV,
    agent: 'claude', agent_id: null, target_type: 'claude', backend_type: 'claude',
    workspace, identity_source: 'live_sidebar',
  });
  const committed = await uploadFile(manager, Buffer.from('current generation'));
  const task = submitWithoutScheduling(manager, {
    backend: 'aionui',
    prompt: 'use the current file',
    input_files: [committed.transfer.transfer_id],
  });
  assert.equal(task.input_files.length, 1);
  assert.equal(task.input_files[0].file_ref, committed.transfer.transfer_id);
});
