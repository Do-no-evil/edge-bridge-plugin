import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CARD_DECISIONS,
  buildApprovalCard,
  buildResultCard,
} from '../src/approval-feishu-card.mjs';

const TASK = {
  id: 'task_20261119_abc',
  workspace: '/Users/example/chatgpt-aion-bridge/workspaces/demo-research',
  conversation_id: 'ff1b64aa',
};
const EVENT = { action_summary: 'Write demo-research/report.md', risk: 'high-risk-write' };
const CONFIRMATION = { call_id: 'call_9f2', msg_id: 'msg_77' };

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  visit(node);
  for (const value of Object.values(node)) walk(value, visit);
}

test('without a live callback channel the card offers no buttons and says where to go', () => {
  const card = buildApprovalCard({
    task: TASK, event: EVENT, pendingCount: 2, confirmation: CONFIRMATION, callbackReady: false,
  });
  const buttons = [];
  walk(card, (node) => { if (node.tag === 'button') buttons.push(node); });
  assert.equal(buttons.length, 0, 'a button nobody listens to is worse than no button');
  assert.match(JSON.stringify(card), /请到 AionUi 对应会话里点/u);
  assert.match(JSON.stringify(card), /回调尚未开通/u);
});

test('callback-ready but unresolved confirmation also refuses to render buttons', () => {
  const card = buildApprovalCard({
    task: TASK, event: EVENT, pendingCount: 1, confirmation: null, callbackReady: true,
  });
  const buttons = [];
  walk(card, (node) => { if (node.tag === 'button') buttons.push(node); });
  assert.equal(buttons.length, 0);
  assert.match(JSON.stringify(card), /没能从 AionUi 读到/u);
});

test('an actionable card carries a 2.0 schema, a red header for risky actions, and 3 callback buttons', () => {
  const card = buildApprovalCard({
    task: TASK, event: EVENT, pendingCount: 1, confirmation: CONFIRMATION,
    fingerprint: 'f'.repeat(64), callbackReady: true,
  });
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.template, 'red');
  assert.equal(card.header.icon.token, 'approval_colorful');
  assert.equal(card.config.width_mode, 'default');

  const buttons = [];
  walk(card, (node) => { if (node.tag === 'button') buttons.push(node); });
  assert.equal(buttons.length, 3);
  assert.deepEqual(buttons.map((b) => b.type), ['primary_filled', 'default', 'danger']);
  assert.deepEqual(buttons.map((b) => b.text.content), ['同意这一次', '总是允许', '拒绝']);

  for (const button of buttons) {
    assert.equal(button.behaviors.length, 1);
    assert.equal(button.behaviors[0].type, 'callback');
    const value = button.behaviors[0].value;
    assert.equal(value.c, 'ff1b64aa');
    assert.equal(value.k, 'call_9f2');
    assert.equal(value.m, 'msg_77');
    assert.equal(value.f, 'f'.repeat(64));
    assert.ok(CARD_DECISIONS.includes(value.a));
  }
  // 「总是允许」和「拒绝」都要有二次确认，避免误点改变长期权限。
  assert.ok(buttons[1].confirm);
  assert.equal(buttons[0].confirm, undefined);
});

test('the card never leaks tool raw input, reasons, scopes, or credentials', () => {
  const card = buildApprovalCard({
    task: TASK,
    event: { action_summary: 'Run token=sk-live-abcdefghijklmnop', risk: 'high-risk-write' },
    pendingCount: 1,
    confirmation: CONFIRMATION,
    callbackReady: true,
  });
  const rendered = JSON.stringify(card);
  assert.doesNotMatch(rendered, /sk-live/u);
  assert.doesNotMatch(rendered, /raw_input|private reason|private scope/u);
});

test('low-risk approvals use the yellow palette, not the alarm palette', () => {
  const card = buildApprovalCard({
    task: TASK, event: { action_summary: 'Read a file', risk: 'low' }, pendingCount: 1,
    confirmation: CONFIRMATION, callbackReady: true,
  });
  assert.equal(card.header.template, 'yellow');
  assert.equal(card.body.elements[0].background_style, 'yellow-50');
});

test('identifiers are shown verbatim so the user can copy them', () => {
  const card = buildApprovalCard({
    task: TASK, event: EVENT, pendingCount: 1, confirmation: CONFIRMATION, callbackReady: true,
  });
  const text = [];
  walk(card, (node) => {
    if (node.text?.tag === 'plain_text' && typeof node.text.content === 'string') text.push(node.text.content);
  });
  assert.ok(text.some((line) => line.includes('task_20261119_abc')), 'no markdown escaping on ids');
  assert.ok(text.some((line) => line.includes('ff1b64aa')));
});

test('a result card reports applied vs not-applied honestly', () => {
  const applied = buildResultCard({
    task: TASK, event: EVENT, decision: 'approve_once', outcome: { ok: true }, at: '2026-11-19T00:00:00.000Z',
  });
  assert.equal(applied.header.template, 'green');
  assert.match(JSON.stringify(applied), /已允许这一次/u);
  assert.match(JSON.stringify(applied), /任务继续执行/u);

  const failed = buildResultCard({
    task: TASK, event: EVENT, decision: 'approve_always',
    outcome: { ok: false, reason: 'confirmation_gone' }, at: '2026-11-19T00:00:00.000Z',
  });
  assert.equal(failed.header.template, 'grey');
  assert.match(JSON.stringify(failed), /审批未送达/u);
  assert.match(JSON.stringify(failed), /confirmation_gone/u);
  assert.match(JSON.stringify(failed), /手动处理/u);
});

test('the always-allow button does not promise what the integration cannot deliver', () => {
  // 实测（2026-11-19，claude 后端）：连写 3 个文件，第 1 个点了「总是允许」之后
  // 第 2、3 个仍然各问一次。原来那句「此后同类操作不再询问」是假的，会让人以为
  // 点一次就能免掉后面 18 个文件的审批。文案必须说实话，并指向真正管用的开关。
  const card = buildApprovalCard({
    task: TASK, event: EVENT, pendingCount: 1, confirmation: CONFIRMATION,
    fingerprint: 'f'.repeat(64), callbackReady: true,
  });
  const buttons = [];
  walk(card, (node) => { if (node.tag === 'button') buttons.push(node); });
  const always = buttons.find((b) => b.behaviors[0].value.a === 'approve_always');
  const text = always.confirm.text.content;
  assert.doesNotMatch(text, /此后同类操作不再询问/u);
  assert.match(text, /仍会逐条询问|仍会/u);
  assert.match(text, /全部放开/u, 'it must point at the switch that actually works');
});

test('an applied always-allow result says it only covered this one request', () => {
  const card = buildResultCard({
    task: TASK, event: EVENT, decision: 'approve_always', outcome: { ok: true }, at: '2026-11-19T00:00:00.000Z',
  });
  const rendered = JSON.stringify(card);
  assert.doesNotMatch(rendered, /此后同类操作不再询问/u);
  assert.match(rendered, /全部放开/u);
});
