import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';
import { ApprovalFeishuNotifier } from '../src/approval-feishu-notifier.mjs';
import { atomicWriteJson } from '../src/util.mjs';
import {
  REPORT_SECTIONS,
  ReportCardService,
  buildReportCard,
  composeFinalText,
  reportPeriodFor,
} from '../src/report-card.mjs';

const SELF_OPEN_ID = 'ou_82a868e81a404451223dac691908cea3';
const OTHER_OPEN_ID = 'ou_ffffffffffffffffffffffffffffffff';

function tmpService(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-card-'));
  const sent = [];
  const patched = [];
  const service = new ReportCardService({
    ledgerPath: path.join(dir, 'report-cards.json'),
    sendCard: async (input) => {
      sent.push(input);
      return {
        ok: true,
        message_id: `om_test_${sent.length}`,
        message_app_link: `https://applink.feishu.cn/client/chat/open?message=om_test_${sent.length}`,
      };
    },
    patchCard: async (input) => {
      patched.push(input);
      return { ok: true };
    },
    now: () => Date.parse('2026-12-04T10:00:00.000Z'),
    ...overrides,
  });
  return { service, sent, patched, dir };
}

function formEvent({ reportKey, generation, revision = 1, action = 'finalize', form,
  operator = SELF_OPEN_ID, eventId = 'evt_1', messageId = 'om_test_1' }) {
  const value = { t: 'report', k: reportKey, g: generation, r: revision, a: action };
  return {
    event: {
      header: { event_id: eventId },
      event: {
        operator: { open_id: operator },
        action: {
          tag: 'button',
          name: action === 'finalize' ? `finalize_r${revision}` : 'reopen_edit',
          value,
          form_value: form,
        },
        context: { open_message_id: messageId },
      },
    },
    value,
  };
}

function childSend(ledgerPath, startAt) {
  const code = `
    const { ReportCardService } = await import(process.env.REPORT_CARD_MODULE);
    while (Date.now() < Number(process.env.REPORT_CARD_START_AT)) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const service = new ReportCardService({
      ledgerPath: process.env.REPORT_CARD_LEDGER,
      sendCard: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        return { ok: true, message_id: 'om_child_' + process.pid };
      },
    });
    const result = await service.send({ report_key: 'weekly-2026-11-30', title: '周报' });
    process.stdout.write(JSON.stringify(result));
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        REPORT_CARD_MODULE: new URL('../src/report-card.mjs', import.meta.url).href,
        REPORT_CARD_LEDGER: ledgerPath,
        REPORT_CARD_START_AT: String(startAt),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (codeValue) => {
      if (codeValue !== 0) reject(new Error(`child exited ${codeValue}: ${stderr}`));
      else {
        try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`invalid child output: ${stdout} ${stderr}`)); }
      }
    });
  });
}

test('final text uses the labels of its report type, help omitted when empty', () => {
  const fields = { summary: '写完了桥接', plan: '跑测试', help: '' };
  // 日报：今日/明日（2026-12-04 用户要求）。
  assert.equal(composeFinalText({
    title: '日报', period: '2026-12-04', fields, report_key: 'daily-2026-12-04',
  }), [
    '日报（2026-12-04）',
    '',
    '今日总结',
    '写完了桥接',
    '',
    '明日计划',
    '跑测试',
  ].join('\n'));
  // 周报、月报：本周期/下周期。
  assert.equal(composeFinalText({
    title: '周报', period: '2026-11-30 至 2026-12-06', fields, report_key: 'weekly-2026-11-30',
  }), [
    '周报（2026-11-30 至 2026-12-06）',
    '',
    '本周期工作',
    '写完了桥接',
    '',
    '下周期计划',
    '跑测试',
  ].join('\n'));
  assert.equal(composeFinalText({
    title: '月报', period: '2026-12', fields, report_key: 'monthly-2026-12',
  }).includes('本周期工作'), true);
});

test('report periods use Asia/Shanghai across UTC+8 Sunday-to-Monday and month boundaries', () => {
  const sunday = reportPeriodFor('weekly', '2026-11-29T15:59:59.999Z');
  const monday = reportPeriodFor('weekly', '2026-11-29T16:00:00.000Z');
  assert.deepEqual([sunday.report_key, sunday.period], [
    'weekly-2026-11-23', '2026-11-23 至 2026-11-29',
  ]);
  assert.deepEqual([monday.report_key, monday.period], [
    'weekly-2026-11-30', '2026-11-30 至 2026-12-06',
  ]);

  const november = reportPeriodFor('monthly', '2026-11-30T15:59:59.999Z');
  const december = reportPeriodFor('monthly', '2026-11-30T16:00:00.000Z');
  assert.deepEqual([november.report_key, november.start_date, november.end_date], [
    'monthly-2026-11', '2026-11-01', '2026-11-30',
  ]);
  assert.deepEqual([december.report_key, december.start_date, december.end_date], [
    'monthly-2026-12', '2026-12-01', '2026-12-31',
  ]);
  assert.equal(reportPeriodFor('daily', '2026-11-30T16:00:00.000Z').period, '2026-12-01');
  assert.throws(() => reportPeriodFor('yearly', new Date()), /invalid_report_kind/u);
});

test('date-shaped report keys derive and validate the stored Shanghai reporting period', async () => {
  const { service, sent } = tmpService();
  const weekly = await service.send({ report_key: 'weekly-2026-11-30', title: '周报' });
  assert.equal(weekly.ok, true);
  assert.equal(service.get('weekly-2026-11-30').period, '2026-11-30 至 2026-12-06');
  const monthly = await service.send({ report_key: 'monthly-2026-12', title: '月报' });
  assert.equal(monthly.ok, true);
  assert.equal(service.get('monthly-2026-12').period, '2026-12');
  assert.equal((await service.send({
    report_key: 'weekly-2026-11-29', title: '周报', period: '2026-11-29 至 2026-12-05',
  })).error, 'invalid_report_period');
  assert.equal((await service.send({
    report_key: 'monthly-2026-12', title: '月报', period: '2026-11',
  })).error, 'invalid_report_period');
  assert.equal(sent.length, 2);
});

for (const report of [
  { kind: 'daily', key: 'daily-2026-12-04', title: '日报', period: '2026-12-04' },
  { kind: 'weekly', key: 'weekly-2026-11-30', title: '周报', period: '2026-11-30 至 2026-12-06' },
  { kind: 'monthly', key: 'monthly-2026-12', title: '月报', period: '2026-12' },
]) {
  test(`${report.kind} supports edit, idempotent replay, resend and expiry`, async () => {
    let now = Date.parse('2026-12-04T10:00:00.000Z');
    const { service, sent, patched } = tmpService({ now: () => now });
    const firstSend = await service.send({
      report_key: report.key, title: report.title, period: report.period, summary: '预填内容',
    });
    assert.equal(firstSend.ok, true);

    const finalize = formEvent({ reportKey: report.key, generation: 1, eventId: `evt_${report.kind}_first`,
      form: { summary: '用户编辑并确认', plan: '下一周期计划', help: '需要协调' } });
    const finalized = await service.handleAction(finalize.event);
    assert.equal(finalized.state, 'finalized');
    const replay = await service.handleAction(finalize.event);
    assert.deepEqual(replay, { ok: true, reason: 'duplicate_event', state: 'finalized', revision: 2 });

    const reopen = formEvent({ reportKey: report.key, generation: 1, revision: 2, action: 'edit',
      eventId: `evt_${report.kind}_reopen` });
    assert.equal((await service.handleAction(reopen.event)).state, 'editing');
    assert.equal(service.get(report.key).fields.summary, '用户编辑并确认');
    const secondFinalize = formEvent({ reportKey: report.key, generation: 1, revision: 3,
      eventId: `evt_${report.kind}_second`, form: {
        summary: '用户再次编辑后的定稿', plan: '更新后的计划', help: '',
      } });
    assert.equal((await service.handleAction(secondFinalize.event)).state, 'finalized');

    // 已定稿就拒绝重发：定稿正文是用户亲手改过、要粘去「汇报」的原文，
    // 换新卡会让那张卡消失。拒绝时把正文交回调用方。
    const resendAfterFinalize = await service.send({ report_key: report.key, title: report.title,
      period: report.period, summary: '调用方旧草稿', plan: '不应覆盖', help: '不应覆盖' });
    assert.equal(resendAfterFinalize.ok, false);
    assert.equal(resendAfterFinalize.error, 'report_card_finalized');
    assert.equal(resendAfterFinalize.final_text.includes('用户再次编辑后的定稿'), true);
    assert.equal(sent.length, 1, '已定稿的卡不再发第二张');

    // 还在编辑时重发：调用方传的栏一律以调用方为准（2026-12-04 17:39 事故后改正）。
    // 旧规则是「整体继承上一代 fields」，导致重发时新正文被旧占位正文盖掉。
    assert.equal((await service.handleAction(formEvent({ reportKey: report.key, generation: 1,
      revision: 4, action: 'edit', eventId: `evt_${report.kind}_reopen_again` }).event)).state,
    'editing');
    const resend = await service.send({ report_key: report.key, title: report.title,
      period: report.period, summary: '调用方新正文', plan: '调用方新计划', help: '' });
    assert.equal(resend.generation, 2);
    assert.equal(service.get(report.key).fields.summary, '调用方新正文');
    assert.equal(service.get(report.key).fields.plan, '调用方新计划');
    const form = sent[1].card.body.elements.find((element) => element.tag === 'form');
    assert.equal(form.elements.find((element) => element.name === 'summary').default_value,
      '调用方新正文');
    assert.equal(form.elements.find((element) => element.name === 'plan').default_value, '调用方新计划');

    const oldGeneration = formEvent({ reportKey: report.key, generation: 1, revision: 5,
      eventId: `evt_${report.kind}_old_generation`, form: { summary: '旧卡' } });
    assert.deepEqual(await service.handleAction(oldGeneration.event), {
      ok: false, reason: 'report_card_not_found',
    });
    now += 14 * 24 * 60 * 60 * 1000;
    const expired = formEvent({ reportKey: report.key, generation: 2, revision: 1,
      eventId: `evt_${report.kind}_expired`, messageId: 'om_test_2', form: { summary: '过期卡' } });
    assert.deepEqual(await service.handleAction(expired.event), {
      ok: false, reason: 'report_card_expired',
    });
    assert.equal(patched.length, 4);
  });
}

test('editing card fills the chat width and sizes each input by section', () => {  const record = (reportKey) => ({
    report_key: reportKey, generation: 1, revision: 1, title: '报告',
    period: '2026-12-04', fields: {},
  });
  for (const key of ['daily-2026-12-04', 'weekly-2026-11-30', 'monthly-2026-12']) {
    const card = buildReportCard({ record: record(key), state: 'editing' });
    // 桌面端输入框只占卡片一半、正文要滚动才看得完（用户 2026-12-04 反馈）。
    assert.equal(card.config.width_mode, 'fill', `${key} 的卡片要铺满会话宽度`);
    const inputs = card.body.elements.find((el) => el.tag === 'form').elements
      .filter((el) => el.tag === 'input');
    assert.deepEqual(inputs.map((el) => el.width), ['fill', 'fill', 'fill']);
    assert.deepEqual(inputs.map((el) => el.rows), [8, 5, 3]);
    assert.deepEqual(inputs.map((el) => el.auto_resize), [true, true, true]);
    assert.deepEqual(inputs.map((el) => el.max_rows), [20, 20, 20]);
  }
});

test('finalized card also fills the chat width', () => {
  const card = buildReportCard({
    record: {
      report_key: 'weekly-2026-11-30', generation: 1, revision: 1, title: '周报',
      period: '2026-11-30 至 2026-12-06', fields: { summary: 'A', plan: 'B' },
    },
    state: 'finalized',
  });
  assert.equal(card.config.width_mode, 'fill');
});

test('editing card is a 2.0 form with one multiline input per section and a submit button', () => {
  const card = buildReportCard({
    record: { report_key: 'daily-2026-12-04', generation: 1, revision: 1, title: '日报', period: '2026-12-04', fields: {} },
    state: 'editing',
  });
  assert.equal(card.schema, '2.0');
  const form = card.body.elements.find((el) => el.tag === 'form');
  assert.ok(form);
  const inputs = form.elements.filter((el) => el.tag === 'input');
  assert.deepEqual(inputs.map((el) => el.name), REPORT_SECTIONS.map((s) => s.name));
  for (const input of inputs) {
    assert.equal(input.input_type, 'multiline_text');
    assert.ok(input.max_length <= 1000);
    assert.equal(input.behaviors, undefined, 'form 内组件不能带 behaviors');
  }
  const submit = form.elements.find((el) => el.tag === 'button');
  assert.equal(submit.form_action_type, 'submit');
  assert.equal(submit.behaviors, undefined);
  assert.equal(submit.name, 'finalize_r1');
  assert.equal(submit.value, undefined);
});

test('finalized card exposes the copy-ready text and a reopen button scoped to this generation', () => {
  const card = buildReportCard({
    record: {
      report_key: 'daily-2026-12-04',
      generation: 3,
      revision: 6,
      title: '日报',
      period: '2026-12-04',
      fields: { summary: 'A', plan: 'B', help: '' },
    },
    state: 'finalized',
  });
  assert.equal(card.header.template, 'green');
  assert.equal(card.body.elements.some((el) => el.tag === 'form'), false);
  const textBlock = card.body.elements.find(
    (el) => el.tag === 'markdown' && String(el.content).includes('今日总结'),
  );
  assert.ok(textBlock);
  // 定稿正文必须是裸 markdown 逐行排列：围栏会把换行压成一行（2026-12-04 实测）。
  assert.equal(textBlock.content, composeFinalText({
    title: '日报', period: '2026-12-04', fields: { summary: 'A', plan: 'B', help: '' },
    report_key: 'daily-2026-12-04',
  }));
  assert.equal(textBlock.content.includes('```'), false);
  const button = card.body.elements
    .flatMap((el) => (el.tag === 'column_set' ? el.columns.flatMap((c) => c.elements) : []))
    .find((el) => el.tag === 'button');
  assert.deepEqual(button.behaviors[0].value, {
    t: 'report', k: 'daily-2026-12-04', g: 3, r: 6, a: 'edit',
  });
});

test('sending stores the card only after the CLI confirms delivery', async () => {
  const { service, sent } = tmpService();
  const result = await service.send({ report_key: 'daily-2026-12-04', title: '日报', period: '2026-12-04' });
  assert.equal(result.ok, true);
  assert.equal(result.generation, 1);
  assert.equal(result.message_id, 'om_test_1');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].idempotency_key, 'report-card:daily-2026-12-04:g1');
  assert.equal(service.get('daily-2026-12-04').state, 'editing');
});

test('definite send failures restore the ledger; uncertain sends are re-checked then resent', async () => {
  const { service } = tmpService({
    sendCard: async () => ({ ok: false, error: 'api_403', send_status: 'failed' }),
  });
  const result = await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'api_403');
  assert.equal(service.get('daily-2026-12-04').ok, false);
});

test('an uncertain send is re-sent when the probe cannot find the card', async () => {
  let now = Date.parse('2026-12-04T10:00:00.000Z');
  const probes = [];
  let sends = 0;
  const { service } = tmpService({
    now: () => now,
    sendCard: async () => {
      sends += 1;
      return sends === 1
        ? { ok: false, error: 'timeout', send_status: 'unknown' }
        : { ok: true, message_id: 'om_retry_2' };
    },
    // 核对不到 = 没送达，允许重发（旧行为是到期前一律锁死）。
    probeCard: async (input) => { probes.push(input); return { ok: true, delivered: false, method: 'message_id' }; },
  });
  assert.equal((await service.send({ report_key: 'daily-retry', title: '日报' })).error,
    'send_result_uncertain');
  const retry = await service.send({ report_key: 'daily-retry', title: '日报' });
  assert.equal(retry.ok, true);
  assert.equal(retry.generation, 2);
  assert.equal(sends, 2);
  assert.equal(probes.length, 1);
  const record = JSON.parse(fs.readFileSync(path.join(path.dirname(service.file), 'report-cards.json'), 'utf8'))
    .cards['daily-retry'];
  assert.equal(record.resend_reason, 'previous_send_unverified');
  assert.equal(record.previous_delivery_state, 'uncertain');
  assert.deepEqual(record.previous_delivery_probe.delivered, false);
});

test('an uncertain send that the probe finds delivered is reconciled, not resent', async () => {
  let sends = 0;
  const { service, sent } = tmpService({
    sendCard: async () => {
      sends += 1;
      return sends === 1
        ? { ok: false, error: 'timeout', send_status: 'unknown' }
        : { ok: true, message_id: 'om_should_not_happen' };
    },
    probeCard: async () => ({
      ok: true,
      delivered: true,
      method: 'message_id',
      message_id: 'om_actually_sent',
      message_app_link: 'https://applink.feishu.cn/client/chat/open?message=om_actually_sent',
    }),
  });
  assert.equal((await service.send({ report_key: 'daily-probe', title: '日报' })).error,
    'send_result_uncertain');
  const reconciled = await service.send({ report_key: 'daily-probe', title: '日报' });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.generation, 1, '核对已送达时不再递增代次');
  assert.equal(reconciled.message_id, 'om_actually_sent');
  assert.equal(sends, 1, '核对已送达时不发第二张');
  const view = service.get('daily-probe');
  assert.equal(view.delivery_state, 'sent');
  assert.equal(view.message_id, 'om_actually_sent');
});

test('scheduled recovery can probe an uncertain card without retrying its send', async () => {
  let sends = 0;
  let probes = 0;
  const { service } = tmpService({
    sendCard: async () => {
      sends += 1;
      return { ok: false, error: 'timeout', send_status: 'unknown' };
    },
    probeCard: async () => {
      probes += 1;
      return { ok: true, delivered: false, method: 'chat_scan', reason: 'not_in_recent_messages' };
    },
  });
  assert.equal((await service.send({ report_key: 'daily-scheduled-unknown', title: '日报' })).error,
    'send_result_uncertain');
  const probe = await service.reconcileDelivery('daily-scheduled-unknown');
  assert.equal(probe.delivered, false);
  assert.equal(probe.confirmed_absent, true);
  assert.equal(probes, 1);
  assert.equal(sends, 1, 'reconciliation is read-only and does not create a second card');
  assert.equal(service.get('daily-scheduled-unknown').delivery_state, 'uncertain');
});

test('scheduled recovery recognizes a delayed delivery and persists its message ID', async () => {
  let sends = 0;
  const { service } = tmpService({
    sendCard: async () => {
      sends += 1;
      return { ok: false, error: 'timeout', send_status: 'unknown' };
    },
    probeCard: async () => ({
      ok: true, delivered: true, method: 'chat_scan', message_id: 'om_late_arrival',
      message_app_link: 'https://applink.feishu.cn/client/chat/open?message=om_late_arrival',
    }),
  });
  await service.send({ report_key: 'daily-scheduled-delayed', title: '日报' });
  const probe = await service.reconcileDelivery('daily-scheduled-delayed');
  assert.equal(probe.delivered, true);
  assert.equal(probe.message_id, 'om_late_arrival');
  assert.equal(service.get('daily-scheduled-delayed').delivery_state, 'sent');
  assert.equal(sends, 1);
});

test('a send still marked in-flight is not treated as a stale reservation', async () => {
  const { service } = tmpService({
    sendCard: async () => ({ ok: false, error: 'timeout', send_status: 'unknown' }),
    probeCard: async () => { throw new Error('不该在发送中时核对'); },
  });
  assert.equal((await service.send({ report_key: 'daily-flight', title: '日报' })).error,
    'send_result_uncertain');
  // 手动把记录改回「正在发送」，且时间就在刚刚。
  const file = service.file;
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.cards['daily-flight'].delivery_state = 'sending';
  state.cards['daily-flight'].updated_at = new Date(Date.parse('2026-12-04T10:00:00.000Z')).toISOString();
  fs.writeFileSync(file, JSON.stringify(state));
  const blocked = await service.send({ report_key: 'daily-flight', title: '日报' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'previous_send_uncertain');
  assert.equal(blocked.send_status, 'sending');
});

test('two Node processes cannot reserve and overwrite the same report key concurrently', async (t) => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), `.tmp-report-card-process-${process.pid}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = path.join(dir, 'report-cards.json');
  const startAt = Date.now() + 1000;
  const results = await Promise.all([
    childSend(ledgerPath, startAt), childSend(ledgerPath, startAt),
  ]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(results.filter((result) => !result.ok
    && ['previous_send_uncertain', 'send_result_uncertain'].includes(result.error)).length, 1);
  const persisted = new ReportCardService({ ledgerPath });
  assert.equal(persisted.get('weekly-2026-11-30').generation, 1);
  assert.equal(persisted.get('weekly-2026-11-30').delivery_state, 'sent');
});

test('separate service instances reload under lock and reject stale parallel edits', async () => {
  const { service: first, dir, patched } = tmpService();
  await first.send({ report_key: 'monthly-2026-12', title: '月报' });
  const second = new ReportCardService({
    ledgerPath: path.join(dir, 'report-cards.json'),
    patchCard: async (input) => { patched.push(input); return { ok: true }; },
  });
  const eventA = formEvent({ reportKey: 'monthly-2026-12', generation: 1, eventId: 'evt_parallel_a',
    form: { summary: 'A', plan: 'P' } });
  const eventB = formEvent({ reportKey: 'monthly-2026-12', generation: 1, eventId: 'evt_parallel_b',
    form: { summary: 'B', plan: 'P' } });
  const results = await Promise.all([first.handleAction(eventA.event), second.handleAction(eventB.event)]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(results.filter((result) => result.reason === 'report_card_revision_conflict').length, 1);
  assert.equal(first.get('monthly-2026-12').revision, 2);
  assert.equal(second.get('monthly-2026-12').fields.summary,
    first.get('monthly-2026-12').fields.summary);
  assert.equal(second.list().cards[0].revision, 2);
  assert.equal(patched.length, 1);
});

test('ledger loading strips unknown persisted field names and record properties', async () => {
  const { service, dir } = tmpService();
  await service.send({ report_key: 'daily-whitelist', title: '日报' });
  const ledgerPath = path.join(dir, 'report-cards.json');
  const state = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  state.cards['daily-whitelist'].fields.injected = 'forged';
  state.cards['daily-whitelist'].secret = 'forged';
  fs.writeFileSync(ledgerPath, JSON.stringify(state), { mode: 0o600 });
  const loaded = new ReportCardService({ ledgerPath });
  assert.deepEqual(Object.keys(loaded.state.cards['daily-whitelist'].fields), ['summary', 'plan', 'help']);
  assert.equal(loaded.state.cards['daily-whitelist'].secret, undefined);
});

test('ledger write exceptions fail closed and preserve the last durable report state', async () => {
  let writes = 0;
  const { service, dir, patched, sent } = tmpService({
    writeLedger: (file, state) => {
      writes += 1;
      if (writes === 3) throw new Error('simulated_disk_failure');
      atomicWriteJson(file, state);
    },
  });
  await service.send({ report_key: 'daily-rollback', title: '日报' });
  const finalize = formEvent({ reportKey: 'daily-rollback', generation: 1,
    eventId: 'evt_rollback', form: { summary: 'must not be committed', plan: 'P' } });
  assert.deepEqual(await service.handleAction(finalize.event), {
    ok: false, reason: 'report_card_ledger_unavailable',
  });
  assert.equal(service.get('daily-rollback').error, 'report_card_ledger_unavailable');
  assert.equal(patched.length, 0);
  assert.equal(sent.length, 1);

  const restarted = new ReportCardService({ ledgerPath: path.join(dir, 'report-cards.json') });
  assert.equal(restarted.get('daily-rollback').state, 'editing');
  assert.equal(restarted.get('daily-rollback').revision, 1);
  assert.equal(restarted.get('daily-rollback').fields.summary, '');
});

test('a reservation write exception never calls the card sender', async () => {
  let sendCalls = 0;
  const { service } = tmpService({
    writeLedger: () => { throw new Error('simulated_disk_failure'); },
    sendCard: async () => { sendCalls += 1; return { ok: true, message_id: 'om_never' }; },
  });
  assert.equal((await service.send({ report_key: 'daily-no-ledger', title: '日报' })).error,
    'report_card_ledger_unavailable');
  assert.equal(sendCalls, 0);
});

test('resending bumps generation so the previous card stops working', async () => {
  const { service, sent } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const second = await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  assert.equal(second.generation, 2);
  assert.equal(sent[1].idempotency_key, 'report-card:daily-2026-12-04:g2');

  const stale = formEvent({
    reportKey: 'daily-2026-12-04',
    generation: 1,
    form: { summary: 'x' },
  });
  assert.deepEqual(await service.handleAction(stale.event), { ok: false, reason: 'report_card_not_found' });
});

test('finalizing stores the edited fields and patches the same message', async () => {
  const { service, patched } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报', period: '2026-12-04' });
  const { event, value } = formEvent({
    reportKey: 'daily-2026-12-04',
    generation: 1,
    form: { summary: '改过的总结', plan: '明天做验收', help: '' },
  });
  const result = await service.handleAction(event);
  assert.equal(result.ok, true);
  assert.equal(result.state, 'finalized');
  assert.equal(result.card_update, 'updated:message_patch');
  assert.match(result.final_text, /改过的总结/);

  const stored = service.get('daily-2026-12-04');
  assert.equal(stored.state, 'finalized');
  assert.equal(stored.fields.summary, '改过的总结');
  assert.equal(stored.fields.help, '');
  assert.equal(stored.finalized_by, SELF_OPEN_ID);
  assert.equal(stored.last_operator_id, SELF_OPEN_ID);
  assert.equal(stored.revision, 2);
  assert.equal(stored.last_event_id, 'evt_1');
  // 原地改的是同一条消息，不是新发一张。
  assert.equal(patched.length, 1);
  assert.equal(patched[0].message_id, 'om_test_1');
});

test('a click from another account never finalizes', async () => {
  const { service } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const { event, value } = formEvent({
    reportKey: 'daily-2026-12-04',
    generation: 1,
    form: { summary: 'x' },
    operator: OTHER_OPEN_ID,
  });
  assert.deepEqual(await service.handleAction(event), {
    ok: false, reason: 'operator_not_trusted',
  });
  assert.equal(service.get('daily-2026-12-04').state, 'editing');
});

test('a click with no operator identity is refused', async () => {
  const { service } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const { event, value } = formEvent({
    reportKey: 'daily-2026-12-04', generation: 1, form: { summary: 'x' }, operator: null,
  });
  assert.deepEqual(await service.handleAction(event), {
    ok: false, reason: 'operator_missing',
  });
});

test('the same event id is only applied once', async () => {
  const { service, patched } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const first = formEvent({
    reportKey: 'daily-2026-12-04', generation: 1, form: { summary: 'A' },
  });
  await service.handleAction(first.event);
  const replay = await service.handleAction(first.event);
  assert.deepEqual(replay, { ok: true, reason: 'duplicate_event', state: 'finalized', revision: 2 });
  assert.equal(patched.length, 1, '重投不应再改一次卡片');
});

test('an old card revision conflicts after a successful edit', async () => {
  const { service, patched } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const first = formEvent({ reportKey: 'daily-2026-12-04', generation: 1,
    revision: 1, eventId: 'evt_rev_1', form: { summary: '新内容' } });
  assert.equal((await service.handleAction(first.event)).ok, true);

  const stale = formEvent({ reportKey: 'daily-2026-12-04', generation: 1,
    revision: 1, eventId: 'evt_rev_stale', form: { summary: '旧表单' } });
  assert.deepEqual(await service.handleAction(stale.event), {
    ok: false, reason: 'report_card_revision_conflict',
  });
  assert.equal(service.get('daily-2026-12-04').fields.summary, '新内容');
  assert.equal(patched.length, 1);
});

test('expired callbacks are rejected before form parsing', async () => {
  let now = Date.parse('2026-12-04T10:00:00.000Z');
  const { service, patched } = tmpService({ now: () => now });
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  now += 14 * 24 * 60 * 60 * 1000;
  const expired = formEvent({ reportKey: 'daily-2026-12-04', generation: 1,
    revision: 1, eventId: 'evt_expired', form: 'not-json' });
  assert.deepEqual(await service.handleAction(expired.event), {
    ok: false, reason: 'report_card_expired',
  });
  assert.equal(service.get('daily-2026-12-04').state, 'editing');
  assert.equal(patched.length, 0);
});

test('a simultaneous second click is blocked while the first update is in flight', async () => {
  let releasePatch;
  let patchCalls = 0;
  const patchGate = new Promise((resolve) => { releasePatch = resolve; });
  const { service } = tmpService({
    patchCard: async () => { patchCalls += 1; await patchGate; return { ok: true }; },
  });
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const first = formEvent({ reportKey: 'daily-2026-12-04', generation: 1,
    revision: 1, eventId: 'evt_concurrent_1', form: { summary: 'A' } });
  const pending = service.handleAction(first.event);
  await new Promise((resolve) => setImmediate(resolve));
  const second = formEvent({ reportKey: 'daily-2026-12-04', generation: 1,
    revision: 1, eventId: 'evt_concurrent_2', form: { summary: 'B' } });
  assert.deepEqual(await service.handleAction(second.event), {
    ok: false, reason: 'action_in_progress',
  });
  releasePatch();
  assert.equal((await pending).ok, true);
  assert.equal(patchCalls, 1);
  assert.equal(service.get('daily-2026-12-04').fields.summary, 'A');
});

test('finalized state, message/card ids, revision, operator and event id survive restart', async (t) => {
  const { service, dir } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const event = formEvent({ reportKey: 'daily-2026-12-04', generation: 1,
    revision: 1, eventId: 'evt_persist', form: { summary: '持久正文', plan: '下期' } });
  await service.handleAction(event.event);

  const ledgerPath = path.join(dir, 'report-cards.json');
  const mode = fs.statSync(ledgerPath).mode & 0o777;
  assert.equal(mode, 0o600);
  const restarted = new ReportCardService({
    ledgerPath,
    sendCard: async () => { throw new Error('read path must not send'); },
    patchCard: async () => { throw new Error('read path must not patch'); },
    now: () => Date.parse('2026-12-04T10:00:00.000Z'),
  });
  const stored = restarted.get('daily-2026-12-04');
  assert.equal(stored.state, 'finalized');
  assert.equal(stored.card_id, 'report:daily-2026-12-04:g1');
  assert.equal(stored.message_id, 'om_test_1');
  assert.equal(stored.revision, 2);
  assert.equal(stored.last_operator_id, SELF_OPEN_ID);
  assert.equal(stored.last_event_id, 'evt_persist');
  assert.match(stored.final_text, /持久正文/);
});

test('malformed and oversized form fields are rejected without truncation', async () => {
  const { service } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const oversized = formEvent({ reportKey: 'daily-2026-12-04', generation: 1,
    revision: 1, eventId: 'evt_long', form: { summary: 'x'.repeat(1001) } });
  assert.deepEqual(await service.handleAction(oversized.event), { ok: false, reason: 'field_too_long' });
  const unknownField = formEvent({ reportKey: 'daily-2026-12-04', generation: 1,
    revision: 1, eventId: 'evt_unknown_field', form: { summary: 'x', issue_id: 'forged' } });
  assert.deepEqual(await service.handleAction(unknownField.event), { ok: false, reason: 'invalid_form_value' });
  assert.equal(service.get('daily-2026-12-04').state, 'editing');
});

test('an empty summary is refused and leaves the card editable', async () => {
  const { service } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const { event, value } = formEvent({
    reportKey: 'daily-2026-12-04', generation: 1, form: { summary: '   ', plan: 'B' },
  });
  assert.deepEqual(await service.handleAction(event), {
    ok: false, reason: 'summary_empty',
  });
  assert.equal(service.get('daily-2026-12-04').state, 'editing');
});

test('a finalize click without form_value is refused', async () => {
  const { service } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const { event, value } = formEvent({ reportKey: 'daily-2026-12-04', generation: 1 });
  assert.deepEqual(await service.handleAction(event), {
    ok: false, reason: 'invalid_form_value',
  });
});

test('form submit is routed by message_id because the submit button carries no value', async () => {
  const { service, patched } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  // Card 2.0 原生回调 envelope：message_id 在 context，字段名来自 form_value。
  const event = {
    header: { event_id: 'evt_form' },
    event: {
      operator: { open_id: SELF_OPEN_ID },
      action: { tag: 'button', name: 'finalize_r1', form_value: { summary: '按消息 ID 找到的卡', plan: 'P' } },
      context: { open_message_id: 'om_test_1' },
    },
  };
  const result = await service.handleAction(event);
  assert.equal(result.ok, true);
  assert.equal(result.state, 'finalized');
  assert.equal(service.get('daily-2026-12-04').fields.summary, '按消息 ID 找到的卡');
  assert.equal(patched.length, 1);
});

test('report callbacks reuse the approval notifier listener and normalize the official event envelope', async (t) => {
  const { service, dir } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const manager = new EventEmitter();
  manager.store = { all: () => [] };
  manager.view = () => null;
  const notifier = new ApprovalFeishuNotifier({
    cfg: { dataDir: dir, approvalFeishuNotifications: { enabled: false, cardActions: false } },
    manager,
    reportCards: service,
  });
  t.after(() => notifier.close());

  const result = await notifier._handleCardAction({
    schema: '2.0',
    header: { event_id: 'evt_notifier_report' },
    event: {
      operator: { open_id: SELF_OPEN_ID },
      action: {
        tag: 'button',
        name: 'finalize_r1',
        form_value: { summary: '通过现有回调消费者', plan: '继续验收', help: '' },
      },
      context: { open_message_id: 'om_test_1' },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(service.get('daily-2026-12-04').state, 'finalized');
  assert.equal(notifier.listener, null, '本用例不启动第二个 consumer');
  assert.equal(typeof service.start, 'undefined', '报告服务自身不创建 EventKey consumer');
});

test('a form submit on an unknown message id is refused', async () => {
  const { service } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const event = {
    header: { event_id: 'evt_form' },
    event: {
      operator: { open_id: SELF_OPEN_ID },
      action: { tag: 'button', name: 'finalize_r1', form_value: { summary: 'x' } },
      context: { open_message_id: 'om_not_ours' },
    },
  };
  assert.deepEqual(await service.handleAction(event), {
    ok: false, reason: 'report_card_not_found',
  });
});

test('reopen switches back to editing and keeps the entered text', async () => {
  const { service } = tmpService();
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const finalize = formEvent({
    reportKey: 'daily-2026-12-04', generation: 1, form: { summary: 'A', plan: 'B' },
  });
  await service.handleAction(finalize.event);
  const reopen = formEvent({
    reportKey: 'daily-2026-12-04', generation: 1, revision: 2, action: 'edit', eventId: 'evt_2',
  });
  const result = await service.handleAction(reopen.event);
  assert.equal(result.state, 'editing');
  assert.equal(service.get('daily-2026-12-04').fields.summary, 'A');
});

test('unknown report_key and unknown action are refused', async () => {
  const { service } = tmpService();
  const missing = formEvent({ reportKey: 'nope', generation: 1, form: { summary: 'A' } });
  assert.deepEqual(await service.handleAction(missing.event), {
    ok: false, reason: 'report_card_not_found',
  });

  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const bogus = formEvent({
    reportKey: 'daily-2026-12-04', generation: 1, action: 'approve_once', form: { summary: 'A' },
  });
  assert.deepEqual(await service.handleAction(bogus.event), {
    ok: false, reason: 'invalid_action',
  });
});

test('send rejects malformed keys, empty titles and over-long fields', async () => {
  const { service, sent } = tmpService();
  assert.equal((await service.send({ report_key: 'Daily Report', title: 'x' })).error, 'invalid_report_key');
  assert.equal((await service.send({ report_key: 'daily', title: '' })).error, 'invalid_title');
  const tooLong = await service.send({ report_key: 'daily', title: '日报', summary: 'x'.repeat(1001) });
  assert.equal(tooLong.error, 'field_too_long', '超长正文明确拒绝，不静默截断');
  assert.equal(sent.length, 0);
});

test('MCP exposes the report card tools with pinned input shapes', () => {
  const send = MCP_TOOLS.find(({ name }) => name === 'send_report_card');
  assert.ok(send);
  assert.deepEqual(send.inputSchema.required, ['report_key', 'title']);
  assert.equal(send.inputSchema.additionalProperties, false);
  // 不能有收件人字段：卡片只发给固定的本人账号。
  for (const forbidden of ['user_id', 'open_id', 'chat_id', 'receive_id']) {
    assert.equal(send.inputSchema.properties[forbidden], undefined);
  }
  const get = MCP_TOOLS.find(({ name }) => name === 'get_report_card');
  assert.ok(get);
  const list = MCP_TOOLS.find(({ name }) => name === 'list_report_cards');
  assert.ok(list);
});

test('send_report_card requires an explicit credential even when MCP auth is off', async () => {
  const { service, sent } = tmpService();
  const ctx = { manager: {}, cfg: { dataDir: '/' }, reportCards: service, mcpCredentialed: false };
  const denied = await callTool('send_report_card', { report_key: 'daily', title: '日报' }, ctx);
  assert.equal(denied.isError, true);
  assert.equal(JSON.parse(denied.content[0].text).error, 'credential_required');
  assert.equal(sent.length, 0, '没有凭据时不能真的发卡');

  const allowed = await callTool('send_report_card', { report_key: 'daily', title: '日报' }, { ...ctx, mcpCredentialed: true });
  assert.notEqual(allowed.isError, true);
  assert.equal(sent.length, 1);
});

test('report read tools require credentials and never touch Feishu', async () => {
  const { service, sent } = tmpService();
  await service.send({ report_key: 'daily', title: '日报' });
  const ctx = { manager: {}, cfg: { dataDir: '/' }, reportCards: service, mcpCredentialed: false };
  const listed = await callTool('list_report_cards', {}, ctx);
  assert.equal(listed.isError, true);
  assert.equal(JSON.parse(listed.content[0].text).error, 'credential_required');
  const one = await callTool('get_report_card', { report_key: 'daily' }, ctx);
  assert.equal(one.isError, true);
  assert.equal(JSON.parse(one.content[0].text).error, 'credential_required');
  const authorizedList = await callTool('list_report_cards', {}, { ...ctx, mcpCredentialed: true });
  assert.notEqual(authorizedList.isError, true);
  const authorizedOne = await callTool('get_report_card', { report_key: 'daily' }, { ...ctx, mcpCredentialed: true });
  assert.notEqual(authorizedOne.isError, true);
  assert.equal(sent.length, 1);
});

test('list filters by Shanghai report day and state, and returns final_text only when finalized', async () => {
  const { service } = tmpService();
  await service.send({ report_key: 'daily-2026-12-02', title: '日报', summary: '二号的草稿' });
  await service.send({ report_key: 'daily-2026-12-03', title: '日报', summary: '三号的草稿' });
  await service.send({ report_key: 'daily-2026-12-04', title: '日报', summary: '四号的草稿' });
  await service.send({ report_key: 'weekly-2026-11-30', title: '周报' });

  await service.handleAction(formEvent({ reportKey: 'daily-2026-12-03', generation: 1,
    eventId: 'evt_list_finalize', messageId: 'om_test_2',
    form: { summary: '三号定稿', plan: '四号计划', help: '' } }).event);

  const all = service.list({});
  assert.deepEqual(all.cards.map((card) => card.report_key), [
    'weekly-2026-11-30', 'daily-2026-12-02', 'daily-2026-12-03', 'daily-2026-12-04',
  ], '按报告所属日期排序，周报按周一起始日');

  const range = service.list({ date_from: '2026-12-03', date_to: '2026-12-04' });
  assert.deepEqual(range.cards.map((card) => card.report_key), [
    'daily-2026-12-03', 'daily-2026-12-04',
  ]);

  const finalized = service.list({ state: 'finalized' });
  assert.deepEqual(finalized.cards.map((card) => card.report_key), ['daily-2026-12-03']);
  assert.equal(finalized.cards[0].final_text.includes('三号定稿'), true);
  assert.equal(finalized.cards[0].url_identity, 'feishu-message:om_test_2');

  const editing = service.list({ state: 'editing' });
  assert.equal(editing.cards.every((card) => card.final_text === null), true,
    '未定稿的卡片不给正文，避免把草稿当既成事实');
  assert.equal(editing.cards.every((card) => typeof card.url_identity === 'string'), true);

  // 月报按当月 1 号归属，便于按月筛选。
  await service.send({ report_key: 'monthly-2026-12', title: '月报' });
  const december = service.list({ date_from: '2026-12-01', date_to: '2026-12-31' });
  assert.equal(december.cards.some((card) => card.report_key === 'monthly-2026-12'), true);
  assert.equal(service.list({}).cards.find((card) => card.report_key === 'monthly-2026-12').report_day,
    '2026-12-01');
});

test('list rejects malformed dates, ranges, states and limits', () => {
  const { service } = tmpService();
  assert.equal(service.list({ date_from: '2026-13-01' }).error, 'invalid_date');
  assert.equal(service.list({ date_from: '2026-02-30' }).error, 'invalid_date');
  assert.equal(service.list({ date_from: '2026-12-05', date_to: '2026-12-01' }).error, 'invalid_date_range');
  assert.equal(service.list({ state: 'done' }).error, 'invalid_state');
  assert.equal(service.list({ limit: 0 }).error, 'invalid_limit');
});

test('weekly and monthly cards use period labels, daily uses today/tomorrow labels', () => {
  const record = (reportKey) => ({
    report_key: reportKey, generation: 1, revision: 1, title: '报告',
    period: '2026-12-04', fields: {},
  });
  const labelsOf = (reportKey) => {
    const card = buildReportCard({ record: record(reportKey), state: 'editing' });
    return card.body.elements.find((el) => el.tag === 'form').elements
      .filter((el) => el.tag === 'input').map((el) => el.label.content);
  };
  assert.deepEqual(labelsOf('daily-2026-12-04'), ['今日总结', '明日计划', '需要协调与帮助']);
  assert.deepEqual(labelsOf('weekly-2026-11-30'), ['本周期工作', '下周期计划', '需要协调']);
  assert.deepEqual(labelsOf('monthly-2026-12'), ['本周期工作', '下周期计划', '需要协调']);
  const monthly = buildReportCard({ record: record('monthly-2026-12'), state: 'editing' });
  const inputs = monthly.body.elements.find((el) => el.tag === 'form').elements
    .filter((el) => el.tag === 'input');
  // 月报也吃平台硬上限 1000：没有更宽的值可设，「放宽」就是对齐这个上限。
  assert.equal(inputs.every((el) => el.max_length === 1000), true);
});

test('daily card shows whether ChatGPT pushed work records today', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-card-push-'));
  const { WorkLogService } = await import('../src/work-log.mjs');
  const workLog = new WorkLogService({
    ledgerPath: path.join(dir, 'work-log.json'),
    now: () => Date.parse('2026-12-04T10:00:00.000Z'),
  });
  let now = Date.parse('2026-12-04T10:00:00.000Z');
  const { service, sent } = tmpService({ workLog, now: () => now });

  // 没推送：明确写出提示，用户才知道不是漏了什么。
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const withoutPush = JSON.stringify(sent[0].card);
  assert.equal(withoutPush.includes('今天未收到 ChatGPT 推送'), true);

  await workLog.log({ entries: [], push_date: '2026-12-04' });
  now += 60 * 60 * 1000;
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const withPush = JSON.stringify(sent[1].card);
  assert.equal(withPush.includes('今天未收到 ChatGPT 推送'), false);
  assert.equal(withPush.includes('已收到 ChatGPT 推送（0 条）'), true,
    '空列表也记一次推送：推了但没成果，与没推送是两回事');

  // 周报不看推送状态：汇总的是已定稿日报。
  await service.send({ report_key: 'weekly-2026-11-30', title: '周报' });
  assert.equal(JSON.stringify(sent[2].card).includes('ChatGPT 推送'), false);
});

test('a 【ChatGPT 今日成果】 message counts as a push even when log_work is empty', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-card-push-scan-'));
  const { WorkLogService } = await import('../src/work-log.mjs');
  const workLog = new WorkLogService({
    ledgerPath: path.join(dir, 'work-log.json'),
    now: () => Date.parse('2026-12-04T10:00:00.000Z'),
  });
  const scans = [];
  const { service, sent } = tmpService({
    workLog,
    // 机器人身份不能列 p2p 会话：生产环境在配置里写一次 selfChatId。
    selfChatId: 'oc_selfchat',
    scanPushes: async (input) => {
      scans.push(input);
      // 模拟私聊里有一条当天推送，但从来没有 log_work 记账。
      return { ok: true, day: input.day, count: 1, pushed: true, message_ids: ['om_push_1'] };
    },
    now: () => Date.parse('2026-12-04T10:00:00.000Z'),
  });

  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  const first = JSON.stringify(sent[0].card);
  assert.equal(first.includes('今天未收到 ChatGPT 推送'), false,
    '私聊里有今天的【ChatGPT 今日成果】，就不能报「未收到推送」');
  assert.equal(first.includes('已收到 ChatGPT 推送（1 条）'), true);
  assert.deepEqual(scans[0], { chat_id: 'oc_selfchat', day: '2026-12-04' });

  // 私聊扫描调不通时保持沉默：不在「未收到」上误报。
  const { service: blind, sent: blindSent } = tmpService({
    workLog,
    selfChatId: 'oc_selfchat',
    scanPushes: async () => ({ ok: false, error: 'timeout' }),
    now: () => Date.parse('2026-12-04T10:00:00.000Z'),
  });
  await blind.send({ report_key: 'daily-2026-12-05', title: '日报' });
  const blindCard = JSON.stringify(blindSent[0].card);
  assert.equal(blindCard.includes('今天未收到 ChatGPT 推送'), true,
    '扫描失败且 log_work 也没有记录时，仍按台账结论显示');
});

test('the private chat id is resolved from a previously sent card when not configured', async () => {
  const looked = [];
  const { service } = tmpService({
    resolveChatId: async ({ message_id: messageId }) => {
      looked.push(messageId);
      return messageId === 'om_test_1'
        ? { ok: true, chat_id: 'oc_resolved' }
        : { ok: false, error: 'chat_id_not_found' };
    },
    scanPushes: async () => ({ ok: true, count: 0, pushed: false }),
  });
  // 先发一张卡，让台账里有 message_id 可反查；第二张卡沿用同一个私聊。
  await service.send({ report_key: 'daily-2026-12-03', title: '日报' });
  await service.send({ report_key: 'daily-2026-12-04', title: '日报' });
  assert.equal(service.selfChatId, 'oc_resolved');
  assert.deepEqual(looked, ['om_test_1']);
});

test('the push scan merges log_work and private-chat counts without double counting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-card-push-merge-'));
  const { WorkLogService } = await import('../src/work-log.mjs');
  const workLog = new WorkLogService({
    ledgerPath: path.join(dir, 'work-log.json'),
    now: () => Date.parse('2026-12-04T10:00:00.000Z'),
  });
  await workLog.log({
    entries: [{ project: 'ISFAI', summary: '一' }, { project: 'ISFAI', summary: '二' }],
    push_date: '2026-12-04',
  });
  const { service } = tmpService({
    workLog,
    selfChatId: 'oc_selfchat',
    scanPushes: async () => ({ ok: true, count: 1, pushed: true }),
    now: () => Date.parse('2026-12-04T10:00:00.000Z'),
  });
  const status = await service.pushStatusFor({ report_key: 'daily-2026-12-04', period: '2026-12-04' });
  assert.equal(status.pushed, true);
  // 同一条推送两处都留痕时取较大值，不累加成 3。
  assert.equal(status.count, 2);
});

// 2026-12-04 17:39 事故的原样复现：同一个 report_key 第一代是测试卡的占位正文，
// 正式日报用同一个 key 重发并传入新正文，结果新正文被整份旧字段盖掉，卡片第一次
// 发出时显示的还是 11:38 那张测试卡的内容，靠手工 PATCH 才救回来。
test('resending the same key keeps the caller\'s new body instead of the previous placeholder', async () => {
  const { service, sent } = tmpService();
  const placeholder = {
    summary: '11:38 测试卡：占位正文，验证发卡链路',
    plan: '测试卡计划：点一下确认定稿',
    help: '测试卡：无需协调',
  };
  const first = await service.send({
    report_key: 'daily-2026-12-04', title: '日报', period: '2026-12-04', ...placeholder,
  });
  assert.equal(first.ok, true);
  assert.equal(first.generation, 1);

  // 17:39 正式日报：同一个 key，三栏都是新正文。
  const newBody = {
    summary: '正式日报：AI NAS 研究报告收尾，补充国内渠道与销量依据。',
    plan: '下一工作日：知识库试用上线。',
    help: '',
  };
  const second = await service.send({
    report_key: 'daily-2026-12-04', title: '日报', period: '2026-12-04', ...newBody,
  });
  assert.equal(second.ok, true);
  assert.equal(second.generation, 2);

  // 台账里存的是新正文。
  const record = service.get('daily-2026-12-04');
  assert.equal(record.fields.summary, newBody.summary);
  assert.equal(record.fields.plan, newBody.plan);
  assert.equal(record.fields.help, '');

  // 卡片的三个输入框预填的也是新正文，不是第一代的占位正文。
  const form = sent[1].card.body.elements.find((element) => element.tag === 'form');
  assert.equal(form.elements.find((element) => element.name === 'summary').default_value,
    newBody.summary);
  assert.equal(form.elements.find((element) => element.name === 'plan').default_value,
    newBody.plan);
  assert.equal(JSON.stringify(sent[1].card).includes('占位正文'), false,
    '第二代卡片里不能出现第一代的占位正文');

  // 定稿后读回的 final_text 也是新正文。
  const finalized = await service.handleAction(formEvent({
    reportKey: 'daily-2026-12-04', generation: 2, revision: 1,
    eventId: 'evt_formal_daily', messageId: 'om_test_2',
    form: { summary: newBody.summary, plan: newBody.plan, help: '' },
  }).event);
  assert.equal(finalized.state, 'finalized');
  assert.equal(finalized.final_text.includes(newBody.summary), true);
  assert.equal(finalized.final_text.includes('占位正文'), false);
});

test('a resend that passes no fields at all inherits the previous body', async () => {
  const { service } = tmpService();
  await service.send({
    report_key: 'daily-2026-12-04', title: '日报', period: '2026-12-04',
    summary: '第一代正文', plan: '第一代计划', help: '第一代协调',
  });
  const resend = await service.send({
    report_key: 'daily-2026-12-04', title: '日报', period: '2026-12-04',
  });
  assert.equal(resend.ok, true);
  const record = service.get('daily-2026-12-04');
  assert.equal(record.fields.summary, '第一代正文');
  assert.equal(record.fields.plan, '第一代计划');
  assert.equal(record.fields.help, '第一代协调');
});

test('a caller-supplied empty string clears that section rather than keeping the old text', async () => {
  const { service } = tmpService();
  await service.send({
    report_key: 'daily-2026-12-04', title: '日报', period: '2026-12-04',
    summary: '第一代正文', help: '第一代协调',
  });
  await service.send({
    report_key: 'daily-2026-12-04', title: '日报', period: '2026-12-04', help: '',
  });
  const record = service.get('daily-2026-12-04');
  assert.equal(record.fields.summary, '第一代正文', '没传的栏沿用旧值');
  assert.equal(record.fields.help, '', '显式传空串表示清空这一栏');
});

test('every card callback writes one structured audit line and no card body', async () => {
  const { service } = tmpService();
  await service.send({
    report_key: 'daily-2026-12-04', title: '日报', period: '2026-12-04', summary: '正文甲',
  });
  const lines = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    await service.handleAction(formEvent({
      reportKey: 'daily-2026-12-04', generation: 1, revision: 1,
      eventId: 'evt_audit_ok', form: { summary: '敏感正文内容', plan: '', help: '' },
    }).event);
    // 操作人不是本人：也要记一条 rejected，否则事后分不清「没收到」和「拒了」。
    await service.handleAction(formEvent({
      reportKey: 'daily-2026-12-04', generation: 1, revision: 2,
      eventId: 'evt_audit_bad_operator', operator: OTHER_OPEN_ID,
      form: { summary: '敏感正文内容' },
    }).event);
  } finally {
    process.stdout.write = original;
  }
  const entries = lines.map((line) => JSON.parse(line)).filter((line) => line.log === 'report_card_action');
  assert.equal(entries.length, 2);
  const [accepted, rejected] = entries;
  assert.equal(accepted.event_id, 'evt_audit_ok');
  assert.equal(accepted.report_key, 'daily-2026-12-04');
  assert.equal(accepted.action, 'finalize');
  assert.equal(accepted.operator_open_id, SELF_OPEN_ID);
  assert.equal(accepted.outcome, 'accepted');
  assert.equal(Number.isFinite(Date.parse(accepted.at)), true, '日志必须带时间');
  assert.equal(rejected.outcome, 'operator_not_trusted');
  assert.equal(rejected.operator_open_id, OTHER_OPEN_ID);
  // 正文与表单内容不得出现在日志里。
  const joined = lines.join('');
  assert.equal(joined.includes('敏感正文内容'), false);
  assert.equal(joined.includes('正文甲'), false);
});

test('the MCP tool entry writes one audit line per call with ok and error code', async () => {
  const { callTool: call } = await import('../src/mcp.mjs');
  const lines = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    // 一个不碰网络、不需要外部服务的工具：未知工具会走 errResult 分支。
    await call('no_such_tool_for_audit', {}, { cfg: {}, manager: {} });
    await call('log_work', { entries: [] }, {
      cfg: {}, manager: {},
      workLog: { log: async () => ({ ok: true, count: 0 }) },
    });
  } finally {
    process.stdout.write = original;
  }
  const entries = lines.map((line) => JSON.parse(line)).filter((line) => line.log === 'mcp_tool_call');
  assert.equal(entries.length, 2);
  assert.equal(entries[0].tool, 'no_such_tool_for_audit');
  assert.equal(entries[0].ok, false);
  assert.equal(typeof entries[0].error_code, 'string');
  assert.equal(entries[1].tool, 'log_work');
  assert.equal(entries[1].ok, true);
  assert.equal(entries[1].error_code, null);
  assert.equal(Number.isFinite(Date.parse(entries[1].at)), true);
});
