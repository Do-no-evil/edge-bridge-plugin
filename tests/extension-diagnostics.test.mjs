import assert from 'node:assert/strict';
import test from 'node:test';
import { DeliveryDiagnostics, DELIVERY_STAGES } from '../extensions/chatgpt-aion-return/shared/diagnostics.js';

/**
 * 投递诊断通道。
 *
 * 它只回答「一条回传走到了 11 个环节里的哪一步」，所以写进去的字段必须是白名单、
 * 记录本身不能反客为主把时间线挤掉。实测中第 1、2 轮的完整时间线就是这样丢的：
 * 一条被挡住的对话每分钟写好几条一模一样的「没有事件可投」，400 条上限一小时
 * 就满了。
 */

function memoryChrome() {
  const store = {};
  return {
    store,
    storage: {
      local: {
        async get(key) {
          const out = {};
          for (const k of Array.isArray(key) ? key : [key]) if (k in store) out[k] = structuredClone(store[k]);
          return out;
        },
        async set(value) { Object.assign(store, structuredClone(value)); },
      },
    },
  };
}

const KEY = 'deliveryDiagnostics';

test('only the eleven stage names are accepted', () => {
  assert.equal(DELIVERY_STAGES.length, 11);
  assert.deepEqual([...DELIVERY_STAGES], [
    'event_received', 'tab_verified', 'policy_decided', 'editor_located', 'draft_written',
    'input_event', 'send_button', 'send_action', 'user_message', 'reply_observed', 'failure',
  ]);
});

test('a record carries only the whitelisted fields, never the message body', async () => {
  const chrome = memoryChrome();
  const diag = new DeliveryDiagnostics(chrome, { now: () => 1_000 });
  await diag.record({
    stage: 'user_message', eventId: 'br_evt_x', taskId: 'task_A', outcome: 'seen',
    message: '【Bridge 自动回传】正文不应落盘', token: 'secret-token',
  });
  const [entry] = chrome.store[KEY];
  assert.deepEqual(Object.keys(entry).sort(), ['at', 'event_id', 'outcome', 'stage', 'task_id']);
  assert.equal(JSON.stringify(entry).includes('正文不应落盘'), false);
  assert.equal(JSON.stringify(entry).includes('secret-token'), false);
});

test('a collapsed no-event record still carries only the whitelisted fields', async () => {
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  for (let i = 0; i < 3; i += 1) {
    clock += 20_000;
    await diag.record({ stage: 'tab_verified', outcome: 'failed', reason: 'no_tab' });
  }
  const [entry] = chrome.store[KEY];
  // 折叠时补上的字段也不能夹带别的：诊断通道不是第二个落盘点。
  assert.deepEqual(Object.keys(entry).sort(), ['at', 'count', 'event_id', 'last_at', 'outcome', 'reason', 'stage', 'task_id']);
});

test('consecutive identical records with no event are collapsed instead of filling the buffer', async () => {
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  for (let i = 0; i < 20; i += 1) {
    clock += 20_000;
    await diag.record({ stage: 'tab_verified', outcome: 'failed', reason: 'no_tab' });
  }
  assert.equal(chrome.store[KEY].length, 1, '没有事件可投的空转只留第一条');
  // 折叠掉的是重复条目：次数和最后一次的时刻要留在同一条上。否则一段 40 分钟的
  // 停滞看起来只像试过一次。
  assert.equal(chrome.store[KEY][0].count, 20);
  assert.equal(chrome.store[KEY][0].last_at, '1970-01-01T00:23:20.000Z');
  assert.equal(chrome.store[KEY][0].at, '1970-01-01T00:17:00.000Z', '首次出现的时间不动');
  // 换一种结果就是新事实，必须留。
  await diag.record({ stage: 'tab_verified', outcome: 'failed', reason: 'no_receiver' });
  assert.equal(chrome.store[KEY].length, 2);
});

test('no-event records rotate between reasons, so the collapse works on a time window', async () => {
  // 实测的形态：no_tab → no_receiver → 队列空 → no_tab，每 5 秒一条，三种轮流。
  // 只看「和上一条相同」挡不住，400 条上限一小时就满，把真正的时间线挤掉。
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  const cycle = [
    { stage: 'tab_verified', outcome: 'failed', reason: 'no_tab' },
    { stage: 'tab_verified', outcome: 'failed', reason: 'no_receiver' },
    { stage: 'event_received', outcome: 'none' },
  ];
  // 12 分钟、每 5 秒一条 = 144 条。
  for (let i = 0; i < 144; i += 1) {
    clock += 5_000;
    await diag.record(cycle[i % 3]);
  }
  // 10 分钟窗口：每种最多 2 条（含窗口边界那一次），远少于 144。
  assert.ok(chrome.store[KEY].length <= 9, `实际写入 ${chrome.store[KEY].length} 条`);
  assert.ok(chrome.store[KEY].length >= 3, '三种结果都还答得出来');
});

test('an event record is never hidden by a no-event record with the same wording', async () => {
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  await diag.record({ stage: 'event_received', outcome: 'none' });
  await diag.record({ stage: 'event_received', eventId: 'br_evt_x', taskId: 'task_A', outcome: 'none' });
  assert.equal(chrome.store[KEY].length, 2, '有 event_id 的那条必须留');
});

test('records that belong to an event are never collapsed, even when identical', async () => {
  const chrome = memoryChrome();
  const diag = new DeliveryDiagnostics(chrome, { now: () => 1_000 });
  // 同一条事件被重试两次就是两次事实：合并会把「重试了几轮」抹掉。
  await diag.record({ stage: 'send_button', eventId: 'br_evt_x', taskId: 'task_A', outcome: 'missing' });
  await diag.record({ stage: 'send_button', eventId: 'br_evt_x', taskId: 'task_A', outcome: 'missing' });
  assert.equal(chrome.store[KEY].length, 2);
});

test('no-event records from different conversations are not collapsed together', async () => {
  // 2026-11-26 午休那段，扩展每分钟给每条绑定各写一条 no_tab / no_receiver，
  // 却不带对话 ID。几条早该关掉的对话和真正卡住的那条混成一片，事后无法归因。
  const chrome = memoryChrome();
  let clock = 1_000_000;
  const diag = new DeliveryDiagnostics(chrome, { now: () => clock });
  for (const chat of ['6b06418c-a23c-83e8-aa53-d2d8b1bb1cba', '6b078df2-64a0-83ee-9baa-32152f2052b8']) {
    clock += 20_000;
    await diag.record({ stage: 'tab_verified', outcome: 'failed', reason: 'no_tab', chat });
  }
  assert.equal(chrome.store[KEY].length, 2, '两条对话各自留一条');
  assert.deepEqual(chrome.store[KEY].map((entry) => entry.chat), [
    '6b06418c-a23c-83e8-aa53-d2d8b1bb1cba', '6b078df2-64a0-83ee-9baa-32152f2052b8',
  ]);
  // 同一条对话再试一次仍然折叠，计数累加。
  clock += 20_000;
  await diag.record({ stage: 'tab_verified', outcome: 'failed', reason: 'no_tab', chat: '6b06418c-a23c-83e8-aa53-d2d8b1bb1cba' });
  assert.equal(chrome.store[KEY].length, 2);
  assert.equal(chrome.store[KEY][0].count, 2);
});

test('the buffer keeps the newest records and read() returns the tail in order', async () => {
  const chrome = memoryChrome();
  const diag = new DeliveryDiagnostics(chrome, { now: () => 1_000, max: 3 });
  for (const stage of ['event_received', 'draft_written', 'send_button', 'send_action']) {
    await diag.record({ stage, eventId: `br_evt_${stage}`, outcome: 'ok' });
  }
  const recent = await diag.read({ limit: 10 });
  assert.deepEqual(recent.map((entry) => entry.stage), ['draft_written', 'send_button', 'send_action']);
});

test('a storage failure never breaks delivery', async () => {
  const diag = new DeliveryDiagnostics({
    storage: { local: { async get() { throw new Error('quota'); }, async set() { throw new Error('quota'); } } },
  }, { now: () => 1_000 });
  await diag.record({ stage: 'event_received', outcome: 'ok' });
  assert.deepEqual(await diag.read({ limit: 5 }), []);
});
