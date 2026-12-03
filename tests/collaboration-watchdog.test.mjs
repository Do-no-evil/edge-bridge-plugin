/**
 * 协同停摆提醒的确定性测试。
 *
 * 全部用临时目录、虚拟时钟、虚构任务/绑定和假飞书发送器：不发真实消息、
 * 不读真实台账、不联网。
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { CollaborationWatchdog, buildCollaborationStallCard } from '../src/collaboration-watchdog.mjs';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';

const CHAT_A = 'chat_aaaaaaaaaaaaaaaaaaaa';
const CHAT_B = 'chat_bbbbbbbbbbbbbbbbbbbb';
const BINDING_A = 'bind_aaaaaaaaaaaaaaaa';
const BINDING_B = 'bind_bbbbbbbbbbbbbbbb';

const T0 = Date.parse('2026-11-27T00:00:00Z');

function iso(offsetMs = 0) {
  return new Date(T0 + offsetMs).toISOString();
}

/** 卡片只带短任务号（去掉 task_ 前缀），断言按同一口径找。 */
function shortId(id) {
  return String(id).replace(/^task_/u, '');
}

function taskRecord(overrides = {}) {
  return {
    id: 'task_20261127T000000_aaaaaa',
    status: 'completed',
    prompt: 'SECRET PROMPT MUST NEVER BE FORWARDED',
    workspace: '/tmp/not-used',
    project_key: 'demo-project',
    chatgpt_conversation_id: CHAT_A,
    route_binding_id: BINDING_A,
    route_binding_revision: 1,
    parent_id: null,
    created_at: iso(0),
    started_at: iso(0),
    finished_at: iso(0),
    aionui_status: { awaiting_approval: false },
    ...overrides,
  };
}

/** 六层因果链的最简构造：只给 watchdog 真正读到的字段。 */
function chain({
  agent = 'done', returned = 'failed', replied = null, continuation = 'unknown',
  stageSince = null, replyCompletion = null,
} = {}) {
  const levels = [
    { level: 'agent_turn', state: agent },
    { level: 'tool_success', state: 'unknown' },
    { level: 'business_goal', state: 'unknown' },
    { level: 'return_sent', state: returned, ...(returned === 'unknown' ? { evidence: 'delivery_uncertain' } : {}) },
    {
      level: 'chatgpt_replied',
      state: replied === null ? 'unknown' : 'done',
      ...(replyCompletion ? { completion: replyCompletion } : {}),
    },
    { level: 'next_dispatched', state: continuation },
  ];
  return { levels, summary: 'test', stage_since: stageSince };
}

/**
 * 假 TaskManager：只提供 watchdog 真正读取的那几样。绑定表可以随时改，
 * 模拟解绑重绑、换代、以及只读视图暂时读不到。
 */
function fakeManager(tasks, { bindings = null } = {}) {
  const list = [...tasks];
  const state = {
    bindings: bindings || {
      [CHAT_A]: { chatgpt_conversation_id: CHAT_A, binding_id: BINDING_A, binding_revision: 1, status: 'active' },
      [CHAT_B]: { chatgpt_conversation_id: CHAT_B, binding_id: BINDING_B, binding_revision: 1, status: 'active' },
    },
    registryAvailable: true,
    chains: {},
    titles: {},
  };
  const listeners = [];
  const manager = {
    store: {
      all: () => [...list],
      get: (id) => list.find((task) => task.id === id) || null,
    },
    causalChainFor: (taskId) => state.chains[taskId] || null,
    browserReturn: {
      describeBindingsForMcp: ({ chatgpt_conversation_id: chatId } = {}) => {
        if (!state.registryAvailable) throw new Error('snapshot not ready');
        const binding = state.bindings[chatId];
        if (!binding) return { ok: true, bindings: [], bound_count: 0 };
        return { ok: true, bindings: [binding], bound_count: 1 };
      },
      conversationTitleFor: (chatId) => state.titles[chatId] || null,
    },
    on: (event, fn) => { if (event === 'task') listeners.push(fn); },
    off: (event, fn) => {
      if (event !== 'task') return;
      const index = listeners.indexOf(fn);
      if (index >= 0) listeners.splice(index, 1);
    },
  };
  return {
    manager,
    state,
    addTask(task) { list.unshift(task); },
    setChain(taskId, value) { state.chains[taskId] = value; },
    setBinding(chatId, binding) { state.bindings[chatId] = binding; },
    emitTask(view) { for (const fn of [...listeners]) fn(view); },
  };
}

async function fixture(t, { enabled = true, tasks = [taskRecord()], graceSeconds = 900 } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-collab-stall-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'demo-workspace');
  await mkdir(workspace, { recursive: true });
  const cfg = {
    root,
    dataDir: path.join(root, 'data'),
    defaultWorkspace: workspace,
    allowedWorkspaceRoots: [workspace],
    collaborationStallNotifications: {
      enabled,
      cliPath: '/fake/lark-cli',
      pollIntervalMs: 10_000,
      graceSeconds,
      retryCount: 1,
      retryBaseMs: 1,
    },
  };
  // 任务记录里的工作目录必须在允许范围内，否则登记会被拒。
  const records = tasks.map((task) => ({ ...task, workspace }));
  const f = fakeManager(records);
  let clock = T0;
  const now = () => clock;
  const calls = [];
  const sender = { mode: 'success' };
  const sendCard = async (input) => {
    calls.push(input);
    if (sender.mode === 'unknown') return { ok: false, send_status: 'unknown', error: 'timeout' };
    if (sender.mode === 'failure') return { ok: false, send_status: 'failed', error: 'cli_error' };
    return { ok: true, send_status: 'sent', message_id: `om_mock_${calls.length}` };
  };
  const make = (extra = {}) => new CollaborationWatchdog({
    cfg, manager: f.manager, sendCard, now, ...extra,
  });
  const advance = (ms) => { clock += ms; };
  // 后加的任务也必须落在允许的工作目录里，否则登记会被工作目录这一关挡掉。
  const newTask = (overrides = {}) => taskRecord({ workspace, ...overrides });
  return { cfg, workspace, f, calls, sender, make, advance, now, newTask };
}

test('旧任务与默认关闭：没有登记就永远不提醒，关闭时登记但不发送', async (t) => {
  const f = await fixture(t, { enabled: false });
  const wd = f.make();
  await wd.tick();
  assert.equal(f.calls.length, 0, '未登记的任务不会被提醒');

  const result = await wd.report({ task_id: f.f.manager.store.all()[0].id, state: 'completion_expected' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'invalid_state', '不认识的状态直接拒绝，不猜');

  const ok = await wd.report({ task_id: f.f.manager.store.all()[0].id, state: 'waiting_user', question: '要不要继续？' });
  assert.equal(ok.ok, true);
  assert.equal(ok.notification, 'disabled');
  assert.match(ok.note, /开关未开启/u);
  await wd.flush();
  assert.equal(f.calls.length, 0, '开关关闭时一条都不发');
});

test('completed / paused 不提醒；continuation_expected 必须等过宽限期才报一次', async (t) => {
  const f = await fixture(t, { graceSeconds: 600 });
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;

  assert.equal((await wd.report({ task_id: id, state: 'completed' })).ok, true);
  await wd.tick();
  assert.equal(f.calls.length, 0, '正常完成不提醒');

  const second = f.newTask({ id: 'task_20261127T000001_bbbbbb' });
  f.f.addTask(second);
  assert.equal((await wd.report({ task_id: second.id, state: 'paused' })).ok, true);
  await wd.tick();
  assert.equal(f.calls.length, 0, '主动暂停不提醒');

  const third = f.newTask({ id: 'task_20261127T000002_cccccc', finished_at: iso(0) });
  f.f.addTask(third);
  assert.equal((await wd.report({ task_id: third.id, state: 'continuation_expected' })).ok, true);
  f.advance(5 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 0, '宽限期内未派发也不算中断');

  f.advance(6 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 1, '超过宽限期提醒一次');
  assert.equal(f.calls[0].card.schema, '2.0');
  assert.equal(f.calls[0].card.header.template, 'yellow');
  const rendered = JSON.stringify(f.calls[0].card);
  assert.match(rendered, new RegExp(`https://chatgpt\\.com/c/${third.chatgpt_conversation_id}`, 'u'));
  assert.match(rendered, /demo-project/u);
  assert.match(rendered, /cccccc/u, '卡片带简短任务号');
  assert.doesNotMatch(rendered, /SECRET PROMPT/u, '卡片绝不转发原始 prompt');

  f.advance(10 * 60_000);
  await wd.tick();
  await wd.tick();
  assert.equal(f.calls.length, 1, '同一任务同一状态不重复催促');
});

test('派发时带了 collaboration_watch 就自动盯着，不必等 ChatGPT 再登记', async (t) => {
  const f = await fixture(t, { graceSeconds: 600 });
  const wd = f.make();
  const task = f.newTask({ id: 'task_20261127T000100_watch1', collaboration_watch: true });
  f.f.addTask(task);
  // MCP submit 路径显式调用 trackTask；这里同样走它，模拟派发即登记。
  const tracked = wd.trackTask(task);
  assert.equal(tracked.ok, true);
  assert.equal(tracked.registered, true);
  assert.equal(tracked.state, 'continuation_expected');
  assert.equal(wd.getDiagnostics(task.id).records[0].auto, true, '自动登记要能分辨');

  f.advance(11 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 1, '派发后突然停住，宽限期到就提醒');

  // 普通单次任务（没写监控意图）不登记，也不提醒。
  const plain = f.newTask({ id: 'task_20261127T000101_plain1' });
  f.f.addTask(plain);
  assert.equal(wd.trackTask(plain).reason, 'no_watch_intent');
  f.advance(30 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 1, '没表达监控意图的任务不产生提醒');
});

test('继承：父任务带了监控意图，续派任务自动继承同一有效绑定', async (t) => {
  const f = await fixture(t, { graceSeconds: 60 });
  const wd = f.make();
  const parent = f.newTask({ id: 'task_20261127T000110_parent', collaboration_watch: true });
  f.f.addTask(parent);
  wd.trackTask(parent);

  const child = f.newTask({ id: 'task_20261127T000111_child1', parent_id: parent.id });
  f.f.addTask(child);
  // 子任务出现后父任务收束，子任务被同一套意图盯住（真实 submit 里由 tasks.mjs
  // 把 collaboration_watch 继承下来；测试直接构造等价记录）。
  child.collaboration_watch = true;
  await wd.tick();
  assert.equal(wd.getDiagnostics(parent.id).records[0].resolution, 'continuation_observed');
  assert.equal(wd.trackTask(child).registered, true);
  f.advance(2 * 60_000);
  await wd.tick();
  const childCall = f.calls.find((call) => JSON.stringify(call.card).includes('child1'));
  assert.ok(childCall, '续派任务停住时同样提醒');
});

test('waiting_user 立即提醒一次，卡片只带问题与定位信息', async (t) => {
  const f = await fixture(t);
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;
  const result = await wd.report({
    task_id: id,
    state: 'waiting_user',
    question: '要删掉旧分支还是保留？',
    summary: 'SECRET SUMMARY',
    label: '分支清理',
  });
  assert.equal(result.ok, true);
  assert.equal(result.notification, 'sent', 'waiting_user 不等节拍，登记即发');
  assert.equal(f.calls.length, 1);
  const card = f.calls[0].card;
  const rendered = JSON.stringify(card);
  assert.equal(card.header.template, 'orange');
  assert.match(rendered, /要删掉旧分支还是保留/u);
  assert.match(rendered, /分支清理/u);
  assert.match(rendered, /不会自动继续/u);
  assert.match(rendered, /轮到你来决定/u, 'waiting_user 的卡片直接说「在等你」');
  assert.doesNotMatch(rendered, /SECRET SUMMARY/u, 'summary 不随卡片外发');
  assert.doesNotMatch(rendered, /SECRET PROMPT/u);
  assert.equal(f.calls[0].idempotency_key.startsWith('collab_'), true);
  assert.ok(/^[A-Za-z0-9._:-]{1,50}$/u.test(f.calls[0].idempotency_key));

  await wd.report({ task_id: id, state: 'waiting_user', question: '要删掉旧分支还是保留？' });
  await wd.tick();
  assert.equal(f.calls.length, 1, '重复登记同一状态不再发第二张');
});

test('已有审批通知的场合同样不重复发，子任务迟到会消除待提醒', async (t) => {
  const f = await fixture(t, { graceSeconds: 60 });
  // 既有审批通知真的开着（enabled）才谈「它负责这条」；关着的时候不能拿它当借口。
  f.f.manager.approvalFeishuNotifier = { enabled: true, ledgerHealthy: true };
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;
  const task = f.f.manager.store.get(id);
  task.aionui_status = { awaiting_approval: true };
  await wd.report({ task_id: id, state: 'continuation_expected' });
  f.advance(10 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 0, '审批场景由既有审批通知负责');
  assert.equal(wd.getDiagnostics(id).records[0].suppressed_reason, 'approval_notification_owns_it');

  task.aionui_status = { awaiting_approval: false };
  f.f.addTask(f.newTask({ id: 'task_20261127T000003_dddddd', parent_id: id }));
  await wd.tick();
  assert.equal(f.calls.length, 0, '子任务已出现就不再提醒');
  assert.equal(wd.getDiagnostics(id).records[0].resolution, 'continuation_observed');
});

test('审批通知没开着时不冒充「已通知」，照常按自己的规则处理', async (t) => {
  const f = await fixture(t, { graceSeconds: 60 });
  // 只有 enabled=false 的审批通知实例在场：它不负责这条任务。
  f.f.manager.approvalFeishuNotifier = { enabled: false, ledgerHealthy: true };
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;
  f.f.manager.store.get(id).aionui_status = { awaiting_approval: true };
  await wd.report({ task_id: id, state: 'continuation_expected' });
  f.advance(2 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 1, '审批通知没开，就不能拿它当理由压住提醒');
  assert.match(JSON.stringify(f.calls[0].card), /人工批准/u);

  // 真的开着、台账可用时才抑制。
  f.calls.length = 0;
  const other = f.newTask({ id: 'task_20261127T000004_gggggg' });
  other.aionui_status = { awaiting_approval: true };
  f.f.addTask(other);
  f.f.manager.approvalFeishuNotifier = { enabled: true, ledgerHealthy: true };
  await wd.report({ task_id: other.id, state: 'continuation_expected' });
  f.advance(2 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 0);
  assert.equal(wd.getDiagnostics(other.id).records[0].suppressed_reason, 'approval_notification_owns_it');
});

test('四个阶段分开判定：回传未送达 / 已送达无回复 / 回复后无续派 / 结果不明', async (t) => {
  const f = await fixture(t, { graceSeconds: 30 });
  const wd = f.make();
  const cases = [
    ['task_20261127T000010_111111', chain({ returned: 'failed' }), 'Agent 已结束，回传还没送达'],
    ['task_20261127T000011_222222', chain({ returned: 'done' }), '回传已送达，还没看到 ChatGPT 回复'],
    ['task_20261127T000012_333333', chain({ returned: 'done', replied: 'seen', replyCompletion: 'complete' }), 'ChatGPT 已回复，但没有继续派发下一轮'],
    ['task_20261127T000013_444444', chain({ returned: 'unknown' }), '回传结果不明，需要人核对'],
  ];
  for (const [id, value] of cases) {
    f.f.addTask(f.newTask({ id }));
    f.f.setChain(id, value);
    await wd.report({ task_id: id, state: 'continuation_expected' });
  }
  assert.equal(f.calls.length, 0, '宽限期未到');
  f.advance(2 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, cases.length);
  for (const [id, , expected] of cases) {
    const call = f.calls.find((item) => JSON.stringify(item.card).includes(shortId(id)));
    assert.ok(call, `每个任务各有一张卡：${id}`);
    assert.match(JSON.stringify(call.card), new RegExp(expected, 'u'));
  }
  // 没有因果链证据时如实说「没有观察到下一轮派发」，不编造阶段。
  const id = 'task_20261127T000014_555555';
  f.f.addTask(f.newTask({ id }));
  await wd.report({ task_id: id, state: 'continuation_expected' });
  f.advance(2 * 60_000);
  await wd.tick();
  const unknownCard = f.calls.find((item) => JSON.stringify(item.card).includes(shortId(id)));
  assert.match(JSON.stringify(unknownCard.card), /没有观察到下一轮派发/u);
});

test('长任务刚结束不立刻报警：宽限从 Agent 结束算，不从任务开始算', async (t) => {
  const f = await fixture(t, { graceSeconds: 900 });
  const wd = f.make();
  // 任务两小时前开始，两分钟前才结束。
  const id = 'task_20261127T000020_long01';
  const task = f.newTask({
    id,
    created_at: iso(-2 * 3_600_000),
    started_at: iso(-2 * 3_600_000),
    finished_at: iso(-2 * 60_000),
  });
  f.f.addTask(task);
  // 因果链如实报「Agent 结束、回传还没送达」，阶段起点是结束时刻。
  f.f.setChain(id, chain({ returned: 'failed', stageSince: task.finished_at }));
  await wd.report({ task_id: id, state: 'continuation_expected' });
  await wd.tick();
  assert.equal(f.calls.length, 0, '任务跑了两小时，刚结束两分钟不能被当成停摆');

  f.advance(16 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 1, '从结束时刻起等够宽限才提醒');
  // 已等待自 Agent 结束算起（2 分钟 + 16 分钟），不是自任务创建算起（那会是 2 小时多）。
  assert.match(JSON.stringify(f.calls[0].card), /18 分钟/u, '已等待按阶段算，不按任务创建时间');
});

test('回复还在生成时不提醒；写完后再按新阶段重新计宽限', async (t) => {
  const f = await fixture(t, { graceSeconds: 300 });
  const wd = f.make();
  const id = 'task_20261127T000030_stream';
  f.f.addTask(f.newTask({ id }));
  f.f.setChain(id, {
    levels: [
      { level: 'agent_turn', state: 'done' },
      { level: 'return_sent', state: 'done' },
      { level: 'chatgpt_replied', state: 'partial', evidence: 'still_streaming' },
    ],
    summary: 'reply_streaming',
    stage_since: iso(0),
  });
  await wd.report({ task_id: id, state: 'continuation_expected' });
  f.advance(30 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 0, 'ChatGPT 正在生成回复，不算停摆');
  assert.equal(wd.getDiagnostics(id).records[0].suppressed_reason, 'reply_streaming');

  // 回复写完的那一刻：阶段推进，宽限从这一刻重新开始。
  f.f.setChain(id, chain({ returned: 'done', replied: 'seen', replyCompletion: 'complete', stageSince: iso(30 * 60_000) }));
  await wd.tick();
  assert.equal(f.calls.length, 0, '刚写完还在宽限内');
  f.advance(4 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 0, '宽限 5 分钟，才过 4 分钟');
  f.advance(2 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 1, '新阶段等够宽限才提醒');
});

test('看到回复但无法确认是否写完：按不确定处理，不直接下结论', async (t) => {
  const f = await fixture(t, { graceSeconds: 300 });
  const wd = f.make();
  const id = 'task_20261127T000031_unknown1';
  f.f.addTask(f.newTask({ id }));
  f.f.setChain(id, chain({ returned: 'done', replied: 'seen', replyCompletion: 'unknown', stageSince: iso(0) }));
  await wd.report({ task_id: id, state: 'continuation_expected' });
  f.advance(2 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 0);
  f.advance(4 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 1);
  assert.match(JSON.stringify(f.calls[0].card), /是否已回完无法确认/u);
});

test('late_completed 不等于正常收束：按真实因果链阶段继续监控', async (t) => {
  const f = await fixture(t, { graceSeconds: 300 });
  const wd = f.make();
  const id = 'task_20261127T000040_late01';
  const task = f.newTask({
    id,
    status: 'timeout',
    finished_at: iso(0),
    aionui_status: {
      awaiting_approval: false,
      reconciliation: { status: 'late_completed', observed_at: iso(0) },
    },
  });
  f.f.addTask(task);
  // Agent 确实做完了，但回传还没送到——这仍然可能停摆。
  f.f.setChain(id, chain({ returned: 'failed', stageSince: iso(0) }));
  await wd.report({ task_id: id, state: 'continuation_expected' });

  // 核实之后只过了 100 秒：不能因为 late_completed 就立刻报警，也不能直接消账。
  f.advance(100_000);
  await wd.tick();
  assert.equal(f.calls.length, 0, '恰好刚核实完，宽限内不提醒');
  assert.equal(wd.getDiagnostics(id).records[0].resolution, null, 'late_completed 不当作正常完成直接消账');

  f.advance(5 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 1, '阶段是真的停住了，该提醒就提醒');
  assert.match(JSON.stringify(f.calls[0].card), /Agent 已结束，回传还没送达/u);
});

test('超时任务没有因果链时写「Agent 状态无法确认」，不冒充已完成', async (t) => {
  const f = await fixture(t, { graceSeconds: 60 });
  const wd = f.make();
  const id = 'task_20261127T000041_timeout1';
  f.f.addTask(f.newTask({ id, status: 'timeout', finished_at: iso(0) }));
  await wd.report({ task_id: id, state: 'continuation_expected' });
  f.advance(2 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 1);
  assert.match(JSON.stringify(f.calls[0].card), /执行端超时/u);
});

test('绑定换代、任务还没跑完、跨绑定写入都按规则处理', async (t) => {
  const f = await fixture(t, { graceSeconds: 60 });
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;

  const running = f.f.manager.store.get(id);
  running.status = 'running';
  await wd.report({ task_id: id, state: 'continuation_expected' });
  f.advance(10 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 0, 'Agent 还在跑就不能报中断');
  assert.equal(wd.getDiagnostics(id).records[0].suppressed_reason, 'agent_still_running');

  running.status = 'completed';
  // 解绑重绑同一会话：binding_id 不变，只有版本号变。
  f.f.setBinding(CHAT_A, {
    chatgpt_conversation_id: CHAT_A, binding_id: BINDING_A, binding_revision: 2, status: 'active',
  });
  await wd.tick();
  assert.equal(f.calls.length, 0, '绑定换代后旧登记不再提醒');
  assert.equal(wd.getDiagnostics(id).records[0].resolution, 'binding_changed');

  // 换代之后再次登记：任务记录里还是旧代际，必须拒绝。
  const rejected = await wd.report({ task_id: id, state: 'waiting_user', question: '继续吗？' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'binding_target_changed');
  assert.equal(f.calls.length, 0);
});

test('没有已核验绑定代际的旧任务、以及已经续派的任务都拒绝登记', async (t) => {
  const f = await fixture(t);
  const wd = f.make();
  const legacy = f.newTask({ id: 'task_legacy_0001', route_binding_id: null, route_binding_revision: null });
  f.f.addTask(legacy);
  const r1 = await wd.report({ task_id: legacy.id, state: 'waiting_user', question: 'x' });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'task_without_verified_binding');

  const noChat = f.newTask({ id: 'task_nochat_0001', chatgpt_conversation_id: null });
  f.f.addTask(noChat);
  const r2 = await wd.report({ task_id: noChat.id, state: 'waiting_user', question: 'x' });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'task_without_verified_chat');

  const parent = f.f.manager.store.get('task_20261127T000000_aaaaaa');
  f.f.addTask(f.newTask({ id: 'task_child_0001', parent_id: parent.id }));
  const r3 = await wd.report({ task_id: parent.id, state: 'continuation_expected' });
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'continuation_already_dispatched', '过期写入必须拒绝');

  const missing = await wd.report({ task_id: 'task_missing_0001', state: 'waiting_user' });
  assert.equal(missing.code, 'task_not_found');
  assert.equal(f.calls.length, 0);
});

test('失败的子任务不能让整条链永久静默', async (t) => {
  const f = await fixture(t, { graceSeconds: 120 });
  const wd = f.make();
  const parent = f.newTask({ id: 'task_20261127T000050_parent', collaboration_watch: true });
  f.f.addTask(parent);
  wd.trackTask(parent);
  await wd.report({ task_id: parent.id, state: 'continuation_expected' });

  // 下一轮派发了，但立刻失败——这条协作实际上停了。
  const child = f.newTask({
    id: 'task_20261127T000051_childx', parent_id: parent.id, collaboration_watch: true, status: 'failed',
  });
  f.f.addTask(child);
  f.f.setChain(parent.id, chain({ returned: 'done', replied: 'seen', replyCompletion: 'complete', stageSince: iso(-10 * 60_000) }));
  f.advance(5 * 60_000);
  await wd.tick();
  // 父任务不再当作「已经在继续」被静默，而是按「下一轮失败」提醒。
  assert.equal(wd.getDiagnostics(parent.id).records[0].resolution, null);
  const call = f.calls.find((item) => JSON.stringify(item.card).includes(shortId(parent.id)));
  assert.ok(call, '失败子任务不能把父任务永久静默');
  assert.match(JSON.stringify(call.card), /下一轮任务失败或取消/u);

  // 失败子任务自己有监控记录时，父任务交给它，不重复提醒。
  const f2 = await fixture(t, { graceSeconds: 60 });
  const wd2 = f2.make();
  const p2 = f2.newTask({ id: 'task_20261127T000052_parent2', collaboration_watch: true });
  f2.f.addTask(p2);
  wd2.trackTask(p2);
  const c2 = f2.newTask({
    id: 'task_20261127T000053_childy', parent_id: p2.id, collaboration_watch: true, status: 'cancelled',
  });
  f2.f.addTask(c2);
  wd2.trackTask(c2);
  await wd2.tick();
  assert.equal(wd2.getDiagnostics(p2.id).records[0].resolution, 'continuation_observed');
  assert.equal(f2.calls.length, 0, '子任务自己有人管，父任务不再发');
});

test('别的对话/别的绑定代际的子任务不算续派证据', async (t) => {
  const f = await fixture(t, { graceSeconds: 60 });
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;
  // 同名 parent_id，但属于另一条对话：不能拿它证明这条链在继续。
  const foreign = f.newTask({
    id: 'task_20261127T000060_foreign', parent_id: id, chatgpt_conversation_id: CHAT_B, route_binding_id: BINDING_B,
  });
  f.f.addTask(foreign);
  await wd.report({ task_id: id, state: 'continuation_expected' });
  f.advance(2 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 1, '跨对话的子任务不作为续派证据');
});

test('多对话互不干扰', async (t) => {
  const f = await fixture(t, { graceSeconds: 60 });
  const wd = f.make();
  const a = f.f.manager.store.all()[0];
  const b = f.newTask({ id: 'task_20261127T000020_bbbbbb', chatgpt_conversation_id: CHAT_B, route_binding_id: BINDING_B });
  f.f.addTask(b);
  await wd.report({ task_id: a.id, state: 'waiting_user', question: 'A 要怎么办？' });
  await wd.report({ task_id: b.id, state: 'continuation_expected' });
  assert.equal(f.calls.length, 1, '只有 A 立即提醒');
  f.advance(2 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 2);
  const aCard = JSON.stringify(f.calls[0].card);
  const bCard = JSON.stringify(f.calls[1].card);
  assert.match(aCard, new RegExp(CHAT_A, 'u'));
  assert.match(bCard, new RegExp(CHAT_B, 'u'));
  assert.doesNotMatch(bCard, /A 要怎么办/u);

  // 只让其中一条绑定换代，另一条不受影响。
  f.f.setBinding(CHAT_A, {
    chatgpt_conversation_id: CHAT_A, binding_id: BINDING_A, binding_revision: 3, status: 'active',
  });
  const c = f.newTask({ id: 'task_20261127T000021_cccccc', chatgpt_conversation_id: CHAT_B, route_binding_id: BINDING_B });
  f.f.addTask(c);
  await wd.report({ task_id: c.id, state: 'waiting_user', question: 'B 还要吗？' });
  assert.equal(f.calls.length, 3, 'B 的登记照常发送');
});

test('多项目互不干扰', async (t) => {
  const f = await fixture(t, { graceSeconds: 60 });
  const wd = f.make();
  const other = path.join(f.cfg.root, 'other-project');
  await mkdir(other, { recursive: true });
  const x = f.newTask({ id: 'task_20261127T000070_proj-a', project_key: 'project-a' });
  const y = f.newTask({ id: 'task_20261127T000071_proj-b', project_key: 'project-b' });
  f.f.addTask(x);
  f.f.addTask(y);
  await wd.report({ task_id: x.id, state: 'waiting_user', question: '项目 A' });
  await wd.report({ task_id: y.id, state: 'waiting_user', question: '项目 B' });
  assert.equal(f.calls.length, 2);
  assert.match(JSON.stringify(f.calls[0].card), /project-a/u);
  assert.match(JSON.stringify(f.calls[1].card), /project-b/u);
});

test('发送结果不明与重启恢复：不重发，如实记为 uncertain', async (t) => {
  const f = await fixture(t);
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;
  f.sender.mode = 'unknown';
  const result = await wd.report({ task_id: id, state: 'waiting_user', question: '怎么处理？' });
  assert.equal(result.notification, 'uncertain');
  assert.equal(f.calls.length, 1, '结果不明也不自动重试');

  // 重启：同一份台账、同一份绑定，仍不补发。
  const restarted = f.make();
  await restarted.tick();
  assert.equal(f.calls.length, 1, '重启不盲发结果不明的通知');
  assert.equal(restarted.getDiagnostics(id).alerts[0].status, 'uncertain');
  assert.equal(restarted.getDiagnostics(id).alerts[0].last_failure, 'send_result_unknown');

  // 已发出的记录重启后同样保留，不会因为内存丢了再发一次。
  f.sender.mode = 'success';
  const other = f.newTask({ id: 'task_20261127T000030_eeeeee' });
  f.f.addTask(other);
  await restarted.report({ task_id: other.id, state: 'waiting_user', question: '另一条' });
  assert.equal(f.calls.length, 2);
  const again = f.make();
  await again.tick();
  assert.equal(f.calls.length, 2);
});

test('崩溃时停在 pending 的记录，重启按结果不明处理且不重发', async (t) => {
  const f = await fixture(t);
  const id = f.f.manager.store.all()[0].id;
  // 手工造一份「已记账、还没写回送达结果」的台账：进程就是在这一步退出的。
  const ledgerFile = path.join(f.cfg.dataDir, 'collaboration-stall-notifications.json');
  await mkdir(f.cfg.dataDir, { recursive: true });
  const key = `${CHAT_A}|${BINDING_A}|1|${id}|waiting_user`;
  await writeFile(ledgerFile, JSON.stringify({
    version: 1,
    records: {
      [`${CHAT_A}|${BINDING_A}|1|${id}`]: {
        key: `${CHAT_A}|${BINDING_A}|1|${id}`,
        chatgpt_conversation_id: CHAT_A,
        binding_id: BINDING_A,
        binding_revision: 1,
        task_id: id,
        state: 'waiting_user',
        question: '怎么处理？',
        reported_at: '2026-11-26T23:59:00.000Z',
        state_changed_at: '2026-11-26T23:59:00.000Z',
        grace_seconds: 900,
      },
    },
    alerts: {
      [key]: {
        key, chatgpt_conversation_id: CHAT_A, binding_id: BINDING_A, binding_revision: 1,
        task_id: id, state: 'waiting_user', status: 'pending', attempts: 1,
        created_at: '2026-11-26T23:59:00.000Z',
      },
    },
  }, null, 2));

  const restarted = f.make();
  assert.equal(restarted.getDiagnostics(id).alerts[0].status, 'uncertain');
  assert.equal(restarted.getDiagnostics(id).alerts[0].last_failure, 'process_restarted_during_send');
  await restarted.tick();
  assert.equal(f.calls.length, 0, '结果不明的记录不会再发一次');
});

test('台账读坏时 fail closed：不发送、不覆盖坏文件、登记返回未记录', async (t) => {
  const f = await fixture(t);
  await mkdir(f.cfg.dataDir, { recursive: true });
  const ledgerFile = path.join(f.cfg.dataDir, 'collaboration-stall-notifications.json');
  await writeFile(ledgerFile, '{"version":1,"records":');
  const wd = f.make();
  const diagnostics = wd.getDiagnostics();
  assert.equal(diagnostics.ledger_healthy, false);
  assert.equal(diagnostics.enabled, false);

  const id = f.f.manager.store.all()[0].id;
  const result = await wd.report({ task_id: id, state: 'waiting_user', question: 'x' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'ledger_unavailable');
  assert.equal(result.recorded, false);
  await wd.tick();
  assert.equal(f.calls.length, 0);
  const raw = await import('node:fs/promises').then((fs) => fs.readFile(ledgerFile, 'utf8'));
  assert.equal(raw, '{"version":1,"records":', '坏台账不得被覆盖');
});

test('只读绑定视图暂时读不到时保持待判定，不当成绑定消失', async (t) => {
  const f = await fixture(t, { graceSeconds: 60 });
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;
  // 登记之后浏览器快照才掉线（例如扩展重连）：这一拍读不到身份，但绑定并没有
  // 被解除，必须等下一拍，不能把瞬时失败写成「绑定没了」。
  await wd.report({ task_id: id, state: 'continuation_expected' });
  f.f.state.registryAvailable = false;
  f.advance(10 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 0);
  const record = wd.getDiagnostics(id).records[0];
  assert.equal(record.resolution, null, '瞬时的读失败不是终态');
  assert.match(record.suppressed_reason, /^binding_pending:/u);

  f.f.state.registryAvailable = true;
  await wd.tick();
  assert.equal(f.calls.length, 1, '快照恢复后照常提醒');
});

test('读不到绑定身份时登记本身也拒绝，并说明可以重试', async (t) => {
  const f = await fixture(t);
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;
  f.f.state.registryAvailable = false;
  const result = await wd.report({ task_id: id, state: 'waiting_user', question: 'x' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'binding_lookup_failed');
  assert.equal(f.calls.length, 0);
});

test('状态从 continuation_expected 改成 waiting_user 时立即提醒并重置等待窗口', async (t) => {
  const f = await fixture(t, { graceSeconds: 3600 });
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;
  await wd.report({ task_id: id, state: 'continuation_expected' });
  f.advance(5 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 0);
  const result = await wd.report({ task_id: id, state: 'waiting_user', question: '还在等你选方案' });
  assert.equal(result.notification, 'sent');
  assert.equal(f.calls.length, 1);
  assert.match(JSON.stringify(f.calls[0].card), /还在等你选方案/u);
});

test('发送失败有界重试，重试用尽后停在 failed 不再循环', async (t) => {
  const f = await fixture(t);
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;
  f.sender.mode = 'failure';
  const result = await wd.report({ task_id: id, state: 'waiting_user', question: '怎么办？' });
  assert.equal(result.notification, 'failed');
  assert.equal(f.calls.length, 2, 'retryCount=1 => 首次 + 一次重试');
  const alerts = wd.getDiagnostics(id).alerts;
  assert.equal(alerts[0].status, 'failed');
  await wd.tick();
  assert.equal(f.calls.length, 2, '超出重试上限后不再发送');
});

test('发送前按最新事实复核：等待期间任务已续派，过期卡片不发', async (t) => {
  const f = await fixture(t, { graceSeconds: 60 });
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;
  await wd.report({ task_id: id, state: 'waiting_user', question: '还要继续吗？' });
  // waiting_user 是登记即发；这里验证的是「发送那一刻重新复核」的路径：
  // 把子任务在发送前塞进去，第二次登记同一任务（升级场景）不能再发。
  f.f.addTask(f.newTask({ id: 'task_20261127T000080_late1', parent_id: id }));
  const before = f.calls.length;
  await wd.tick();
  assert.equal(f.calls.length, before, '子任务已出现，不再补发');
});

test('卡片构造只认白名单字段', () => {
  const card = buildCollaborationStallCard({
    state: 'waiting_user',
    stage: 'return_delivered_no_reply',
    chatgptConversationId: CHAT_A,
    projectKey: 'demo',
    taskId: 'task_x',
    waitedMinutes: 12,
    question: '继续吗？',
    conversationTitle: '修复构建脚本',
  });
  assert.equal(card.schema, '2.0');
  const text = JSON.stringify(card);
  assert.match(text, /12 分钟/u);
  assert.match(text, /修复构建脚本/u, '可信标题出现在卡片上');
  assert.match(text, /chat_aaaaaaaa/u);
  assert.doesNotMatch(text, /button/u, '提醒卡不带任何可点击操作，避免被当成审批');

  // 没有可信标题时退回「项目 + 短任务号」，不编一个标题。
  const plain = buildCollaborationStallCard({
    state: 'continuation_expected', stage: 'unknown', chatgptConversationId: CHAT_A,
    projectKey: 'demo', taskId: 'task_20261127T010000_abcdef', waitedMinutes: 3,
  });
  assert.match(JSON.stringify(plain), /demo · 20261127T010000_abcdef/u);
});

test('对话标题只认扩展亲眼看到的，绑定不在就没有', async (t) => {
  const f = await fixture(t, { graceSeconds: 60 });
  f.f.state.titles[CHAT_A] = '整理研究报告';
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;
  await wd.report({ task_id: id, state: 'continuation_expected' });
  f.advance(2 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 1);
  assert.match(JSON.stringify(f.calls[0].card), /整理研究报告/u);
});

test('阶段来回切换不会变成循环催促，只有升级到等待用户才再发一次', async (t) => {
  const f = await fixture(t, { graceSeconds: 60 });
  const wd = f.make();
  const id = f.f.manager.store.all()[0].id;
  await wd.report({ task_id: id, state: 'continuation_expected' });
  f.advance(10 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 1);

  // 状态改成 paused 再改回 continuation_expected：同一任务不再发第二条。
  await wd.report({ task_id: id, state: 'paused' });
  await wd.report({ task_id: id, state: 'continuation_expected' });
  f.advance(10 * 60_000);
  await wd.tick();
  assert.equal(f.calls.length, 1, '同一任务同一绑定不再重复提醒');

  // 升级为「等你决定」：这一条信息量不同，允许单独发一次。
  await wd.report({ task_id: id, state: 'waiting_user', question: '要保留还是删掉？' });
  assert.equal(f.calls.length, 2);
  assert.match(JSON.stringify(f.calls[1].card), /要保留还是删掉/u);
});

test('关闭期间留下的历史登记，重新开启后不补发', async (t) => {
  const f = await fixture(t, { enabled: false, graceSeconds: 30 });
  const disabled = f.make();
  const id = f.f.manager.store.all()[0].id;
  await disabled.report({ task_id: id, state: 'continuation_expected' });
  assert.equal(f.calls.length, 0);

  // 重新开启：同一份台账、同一条登记，不能因为「算出来该发了」就补一张。
  const enabled = f.make({ cfg: {
    ...f.cfg,
    collaborationStallNotifications: { ...f.cfg.collaborationStallNotifications, enabled: true },
  } });
  f.advance(10 * 60_000);
  await enabled.tick();
  assert.equal(f.calls.length, 0, '开启前的历史登记不补发');
  assert.equal(enabled.getDiagnostics(id).records[0].suppressed_reason, 'reported_before_enable');

  // 明确重新登记之后才发。
  await enabled.report({ task_id: id, state: 'continuation_expected' });
  f.advance(2 * 60_000);
  await enabled.tick();
  assert.equal(f.calls.length, 1);
});

test('通知白名单非空时按精确匹配拦截，且与派发白名单互相独立', async (t) => {
  const f = await fixture(t);
  const other = path.join(f.cfg.root, 'outside-notify-allowlist');
  await mkdir(other, { recursive: true });
  const wd = f.make({
    cfg: {
      ...f.cfg,
      allowedWorkspaceRoots: [f.cfg.root],
      collaborationStallNotifications: {
        ...f.cfg.collaborationStallNotifications,
        workspaceAllowlist: [f.workspace],
      },
    },
  });
  const id = f.f.manager.store.all()[0].id;
  assert.equal((await wd.report({ task_id: id, state: 'waiting_user', question: '在名单内' })).ok, true);
  assert.equal(f.calls.length, 1);

  const outside = f.newTask({ id: 'task_20261127T000040_ffffff', workspace: other });
  f.f.addTask(outside);
  const rejected = await wd.report({ task_id: outside.id, state: 'waiting_user', question: '在名单外' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'workspace_not_in_notification_allowlist');
  assert.equal(f.calls.length, 1);
});

test('MCP 契约：report_collaboration_state 与只读诊断工具都在工具表里', async (t) => {
  const f = await fixture(t, { enabled: false });
  const id = f.f.manager.store.all()[0].id;
  assert.ok(MCP_TOOLS.some((tool) => tool.name === 'report_collaboration_state'));
  assert.ok(MCP_TOOLS.some((tool) => tool.name === 'get_collaboration_stall_notifications'));
  const schema = MCP_TOOLS.find((tool) => tool.name === 'report_collaboration_state').inputSchema;
  assert.deepEqual(schema.properties.state.enum, ['continuation_expected', 'waiting_user', 'completed', 'paused']);
  assert.deepEqual(schema.required, ['task_id', 'state']);
  assert.ok(schema.properties.label, '短标签是显式可选字段');
  assert.equal(schema.properties.label.maxLength, 60);

  const reported = await callTool('report_collaboration_state', {
    task_id: id, state: 'waiting_user', question: '继续吗？',
  }, { cfg: f.cfg, manager: f.f.manager });
  assert.equal(reported.structuredContent.ok, true);
  assert.equal(reported.structuredContent.notification, 'disabled');

  const diagnostics = await callTool('get_collaboration_stall_notifications', { task_id: id }, {
    cfg: f.cfg, manager: f.f.manager,
  });
  assert.equal(diagnostics.structuredContent.ok, true);
  assert.equal(diagnostics.structuredContent.records.length, 1);
  assert.equal(diagnostics.structuredContent.records[0].state, 'waiting_user');
  // 只读视图不外发问题原文。
  assert.equal(JSON.stringify(diagnostics.structuredContent).includes('继续吗'), false);

  const bad = await callTool('report_collaboration_state', { task_id: id, state: 'unknown' }, {
    cfg: f.cfg, manager: f.f.manager,
  });
  assert.equal(bad.isError, true);
});
