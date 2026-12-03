import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DeliverableStore, autoRegisterTaskDeliverables, extractStructuredDeliverables, validateFeishuDocumentUrl } from '../src/deliverables.mjs';
import { MCP_TOOLS, callTool, handleRpc } from '../src/mcp.mjs';
import { TaskManager } from '../src/tasks.mjs';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-deliverables-test-'));
  const cfg = { dataDir: path.join(root, 'data') };
  const store = new DeliverableStore(cfg);
  return { root, cfg, store, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const VALID_URL = 'https://example.feishu.cn/docx/AbCdEf123456';

test('Feishu URL validator accepts tenant document links and rejects unsafe or incomplete URLs', () => {
  assert.equal(validateFeishuDocumentUrl(VALID_URL).identity, 'https://example.feishu.cn/docx/AbCdEf123456');
  assert.equal(validateFeishuDocumentUrl('https://feishu.cn/docs/DocToken_12345').identity, 'https://feishu.cn/docs/DocToken_12345');
  assert.equal(validateFeishuDocumentUrl('https://example.larksuite.com/wiki/WikiToken_123').identity, 'https://example.larksuite.com/wiki/WikiToken_123');
  for (const url of [
    'http://example.feishu.cn/docx/AbCdEf123456',
    'https://example.feishu.cn.evil.example/docx/AbCdEf123456',
    'https://feishu.cn.evil.example/docx/AbCdEf123456',
    'https://evil.example/docx/AbCdEf123456',
    'https://example.feishu.cn/AbCdEf123456',
    'https://example.feishu.cn/docx/',
    'AbCdEf123456',
    'file_key_only',
    'https://user@example.feishu.cn/docx/AbCdEf123456',
  ]) assert.throws(() => validateFeishuDocumentUrl(url));
});

test('registration deduplicates one project URL and status is preserved unless explicitly updated', (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const created = f.store.register({
    project: 'project-a', title: 'Research draft', title_verified: true,
    status: 'draft', feishu_url: VALID_URL, source: 'task-1',
  });
  assert.equal(created.created, true);
  assert.equal(created.deliverable.status, 'draft');
  assert.equal(created.deliverable.title_verification, 'verified');
  assert.equal(created.deliverable.delivered_at, undefined);

  const duplicate = f.store.register({ project: 'project-a', feishu_url: `${VALID_URL}?from=share` });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.updated, false);
  assert.equal(duplicate.deliverable.status, 'draft');
  assert.equal(duplicate.deliverable.title, 'Research draft');

  const updated = f.store.register({ project: 'project-a', feishu_url: VALID_URL, status: 'completed' });
  assert.equal(updated.created, false);
  assert.equal(updated.deliverable.status, 'completed');
  assert.ok(updated.deliverable.delivered_at);
  assert.ok(updated.deliverable.last_updated_at >= created.deliverable.last_updated_at);
});

test('same URL remains isolated by project and unbound local items can be recorded', (t) => {
  const f = fixture();
  t.after(f.cleanup);
  f.store.register({ project: 'project-a', title: 'A', status: 'completed', feishu_url: VALID_URL });
  f.store.register({ project: 'project-b', title: 'B', status: 'completed', feishu_url: VALID_URL });
  f.store.register({ project: 'project-a', title: 'Local notes', status: 'draft', source: 'task-local', local_ref: 'notes/report.md' });
  assert.equal(f.store.list({ project: 'project-a' }).count, 2);
  assert.equal(f.store.list({ project: 'project-b' }).count, 1);
  const local = f.store.list({ project: 'project-a', status: 'draft' }).deliverables[0];
  assert.equal(local.feishu_url, null);
  assert.equal(local.local_ref, 'notes/report.md');
  assert.equal(local.title_verification, 'unverified');
});

test('listing filters by inclusive dates and status with a bounded limit', (t) => {
  const f = fixture();
  t.after(f.cleanup);
  f.store.register({ project: 'project-a', title: 'Done', status: 'completed', feishu_url: VALID_URL });
  f.store.register({ project: 'project-a', title: 'Draft', status: 'draft', source: 'local-2' });
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const completed = f.store.list({ project: 'project-a', date_from: today, date_to: today, status: 'completed', limit: 1 });
  assert.equal(completed.count, 1);
  assert.equal(completed.deliverables[0].title, 'Done');
  assert.equal(f.store.list({ project: 'project-a', date_from: tomorrow, date_to: tomorrow }).count, 0);
  assert.throws(() => f.store.list({ limit: 101 }));
  assert.throws(() => f.store.list({ date_from: '2026-02-30' }));
});

test('store survives a new instance and retains timestamps and source', (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const saved = f.store.register({ project: 'project-a', title: 'Persisted', status: 'completed', feishu_url: VALID_URL, source: 'session-1' }).deliverable;
  const restarted = new DeliverableStore(f.cfg).list({ project: 'project-a' }).deliverables[0];
  assert.equal(restarted.id, saved.id);
  assert.equal(restarted.source, 'session-1');
  assert.equal(restarted.feishu_url, VALID_URL);
  assert.ok(restarted.recorded_at);
  assert.ok(restarted.delivered_at);
  assert.ok(restarted.last_updated_at);
});

test('automatic extraction ignores ordinary citations and accepts only explicit structured declarations', (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const task = {
    id: 'task-2026-1', project_key: 'project-a', status: 'completed',
    summary: `研究引用：${VALID_URL}\n这只是参考链接，不是交付物。`, artifacts: [],
  };
  assert.equal(extractStructuredDeliverables(task.summary).length, 0);
  assert.equal(autoRegisterTaskDeliverables(f.store, task), 0);
  assert.equal(f.store.list().count, 0);

  task.summary = `交付登记\nDELIVERABLE_JSON: {"title":"Delivered report","title_verified":true,"status":"completed","feishu_url":"${VALID_URL}"}`;
  assert.equal(autoRegisterTaskDeliverables(f.store, task), 1);
  const result = f.store.list({ project: 'project-a' }).deliverables[0];
  assert.equal(result.status, 'completed');
  assert.equal(result.source, task.id);
  assert.equal(result.feishu_url, VALID_URL);
  assert.equal(result.title_verification, 'verified');

  task.project_key = undefined;
  task.id = 'task-without-project';
  assert.equal(autoRegisterTaskDeliverables(f.store, task), 0);
  task.project_key = 'project-a';
  task.status = 'failed';
  assert.equal(autoRegisterTaskDeliverables(f.store, task), 0);
});

test('explicit deliverables arrays and structured marker objects are parsed', () => {
  assert.equal(extractStructuredDeliverables('{"deliverables":[{"title":"A","status":"draft"}]}').length, 1);
  assert.equal(extractStructuredDeliverables('DELIVERABLE_JSON: {"title":"A","status":"draft"}').length, 1);
  assert.equal(extractStructuredDeliverables(`A citation: {"title":"A","status":"completed","feishu_url":"${VALID_URL}"}`).length, 0);
});

test('both Bridge completion paths queue explicit deliverables without changing task status', async (t) => {
  for (const backend of ['aionui', 'codex_cli']) {
    const f = fixture();
    t.after(f.cleanup);
    const workspace = path.join(f.root, 'workspace');
    fs.mkdirSync(workspace);
    const cfg = {
      ...f.cfg,
      defaultWorkspace: workspace,
      allowedWorkspaceRoots: [f.root],
      execution: { maxConcurrentPerWorkspace: 1 },
      artifacts: { ignoreDirs: [], maxFiles: 20, maxBytesPerFile: 1024 },
    };
    const manager = new TaskManager(cfg);
    const task = {
      id: `task-${backend}`, backend,
      ...(backend === 'aionui'
        ? { project_key: `project-${backend}` }
        : { deliverable_project: `project-${backend}` }),
      workspace, status: 'running', attempts: 1, started_at: new Date(Date.now() - 1000).toISOString(),
      timeout_seconds: 60, history: [], artifacts: [], aionui_status: {},
    };
    manager.store.save(task);
    const summary = `DELIVERABLE_JSON: {"title":"${backend} report","status":"completed","feishu_url":"${VALID_URL}"}`;
    if (backend === 'aionui') {
      manager._finalizeAionUi(task, { status: 'completed', summary, runtime: {} });
    } else {
      manager._finalize(task, {
        summary, threadId: 'thread-test', exitCode: 0, timedOut: false,
        fileChanges: [], eventsFile: path.join(cfg.dataDir, 'events.jsonl'),
        stderrFile: path.join(cfg.dataDir, 'stderr.log'), summaryFile: path.join(cfg.dataDir, 'last_message.md'),
      });
    }
    await new Promise((resolve) => setImmediate(resolve));
    const savedTask = manager.store.get(task.id);
    assert.equal(savedTask.status, 'completed');
    const indexed = manager.deliverables.list({ project: task.project_key || task.deliverable_project }).deliverables;
    assert.equal(indexed.length, 1);
    assert.equal(indexed[0].source, task.id);
    assert.equal(indexed[0].feishu_url, VALID_URL);
  }
});

test('MCP exposes and handles register/list deliverable tools', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const names = MCP_TOOLS.map((tool) => tool.name);
  assert.ok(names.includes('register_deliverable'));
  assert.ok(names.includes('list_deliverables'));
  const listed = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, {});
  assert.ok(listed.result.tools.some((tool) => tool.name === 'register_deliverable'));
  assert.ok(listed.result.tools.some((tool) => tool.name === 'list_deliverables'));

  const ctx = { cfg: f.cfg, manager: { deliverables: f.store } };
  const registered = await callTool('register_deliverable', {
    project: 'project-a', title: 'MCP entry', status: 'completed', feishu_url: VALID_URL,
  }, ctx);
  assert.equal(registered.structuredContent.ok, true);
  const result = await callTool('list_deliverables', { project: 'project-a' }, ctx);
  assert.equal(result.structuredContent.count, 1);
  assert.equal(result.structuredContent.deliverables[0].title, 'MCP entry');
  const rejected = await callTool('register_deliverable', {
    project: 'project-a', title: 'Bad', status: 'completed', feishu_url: 'https://example.com/docx/AbCdEf123456',
  }, ctx);
  assert.equal(rejected.isError, true);
});
