import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseChatGptReview, hasReviewArtifact, ARTIFACT_PLACEHOLDERS, parseReviewFromObservation } from '../src/agent-loop-review-decider.mjs';
import { RETURN_REVIEW_FINAL_LINE } from '../extensions/chatgpt-aion-return/return-template.mjs';

function reply(payload, { before = '已完成，结果如下。', after = '' } = {}) {
  return [before, '```bridge-review', typeof payload === 'string' ? payload : JSON.stringify(payload), '```', after]
    .filter(Boolean).join('\n');
}

test('parses the one canonical review artifact', () => {
  const parsed = parseChatGptReview(reply({ decision: 'REVISE', reason: '缺少边界用例', next_task: '补充空数组的用例' }));
  assert.equal(parsed.decision, 'REVISE');
  assert.equal(parsed.reason, '缺少边界用例');
  assert.equal(parsed.next_task, '补充空数组的用例');
  assert.equal(parsed.code, 'ok');
});

test('accepts ACCEPT and BLOCKED only with an empty next_task', () => {
  assert.equal(parseChatGptReview(reply({ decision: 'ACCEPT', reason: '满足要求', next_task: '' })).decision, 'ACCEPT');
  assert.equal(parseChatGptReview(reply({ decision: 'BLOCKED', reason: '需要用户确认口径', next_task: '' })).decision, 'BLOCKED');
  assert.equal(parseChatGptReview(reply({ decision: 'ACCEPT', reason: '满足要求', next_task: '再改一版' })).decision, null);
});

test('fails closed on every unparseable or ambiguous reply', () => {
  assert.deepEqual(parseChatGptReview('看起来可以了，继续吧。'), { decision: null, code: 'review_artifact_missing' });
  assert.equal(parseChatGptReview('').code, 'reply_text_missing');
  assert.equal(parseChatGptReview(reply('not json')).code, 'review_artifact_not_json');
  assert.equal(parseChatGptReview(reply({ decision: 'MAYBE', reason: 'x', next_task: '' })).code, 'review_artifact_schema_invalid');
  assert.equal(parseChatGptReview(reply({ decision: 'REVISE', reason: 'x', next_task: '' })).code, 'review_artifact_schema_invalid');
  assert.equal(parseChatGptReview(reply({ decision: 'ACCEPT', reason: '', next_task: '' })).code, 'review_artifact_schema_invalid');
  // 多带一个字段：不是约定的工件，不猜它想表达什么。
  assert.equal(parseChatGptReview(reply({ decision: 'ACCEPT', reason: 'x', next_task: '', extra: 1 })).code, 'review_artifact_schema_invalid');
  // 两段工件：无法判断哪一段是结论。
  const two = `${reply({ decision: 'ACCEPT', reason: 'a', next_task: '' })}\n${reply({ decision: 'REVISE', reason: 'b', next_task: 'c' })}`;
  assert.equal(parseChatGptReview(two).code, 'review_artifact_ambiguous');
});

test('rejects an artifact that declares a different target task', () => {
  const text = reply({ decision: 'ACCEPT', reason: 'ok', next_task: '', target_task_id: 'task_other_999' });
  assert.equal(parseChatGptReview(text, { taskId: 'task_expected_123' }).code, 'review_artifact_wrong_task');
  const same = reply({ decision: 'ACCEPT', reason: 'ok', next_task: '', target_task_id: 'task_expected_123' });
  assert.equal(parseChatGptReview(same, { taskId: 'task_expected_123' }).decision, 'ACCEPT');
});

test('detects whether a reply contained any review artifact at all', () => {
  assert.equal(hasReviewArtifact(reply({ decision: 'ACCEPT', reason: 'x', next_task: '' })), true);
  assert.equal(hasReviewArtifact('我已经看过了，没有问题。'), false);
  assert.equal(hasReviewArtifact(null), false);
});

// ---- 抄模板不算结论 ----------------------------------------------------------
// 回传末行给出的示例 JSON 是模型最容易照抄的东西。照抄整段时 decision 是
// "ACCEPT|REVISE|BLOCKED"，本来就不合法；危险的是只换 decision、留下占位的
// reason / next_task——那会让一条没读过结果的回复派出下一轮。

test('an artifact that copies the template placeholders is not a decision', () => {
  // 现行模板用 __REASON__ / __NEXT_TASK__ 记号。记号加任何标点、前缀都还是记号，
  // 所以按包含匹配拒绝；正常中文结论不会带这两个记号。
  const accept = { decision: 'ACCEPT', reason: '__REASON__', next_task: '' };
  assert.equal(parseChatGptReview(reply(accept)).code, 'review_artifact_placeholder');
  assert.equal(parseChatGptReview('', { codeBlocks: [{ language: 'null', text: JSON.stringify(accept) }] }).code,
    'review_artifact_placeholder');
  const revise = { decision: 'REVISE', reason: '__REASON__', next_task: '__NEXT_TASK__' };
  assert.equal(parseChatGptReview(reply(revise)).decision, null);
  assert.equal(parseChatGptReview(reply(revise)).code, 'review_artifact_placeholder');
  // 只抄了一半也算。
  assert.equal(parseChatGptReview(reply({ decision: 'REVISE', reason: '缺边界用例', next_task: '__NEXT_TASK__' })).code,
    'review_artifact_placeholder');
  // 变体：加标点、加前缀、大小写不同、markdown 强调——都还是占位。
  for (const reason of ['__REASON__。', '结论：__REASON__', '__reason__', '**__REASON__**', '`__REASON__`']) {
    assert.equal(parseChatGptReview(reply({ decision: 'ACCEPT', reason, next_task: '' })).code,
      'review_artifact_placeholder', `未被拦住的变体：${reason}`);
  }
  // 带下划线的正常技术表述不算占位（不写成泛化的 __[A-Z]+__）。
  assert.equal(parseChatGptReview(reply({ decision: 'ACCEPT', reason: '调用 __dirname 的路径解析已改为相对路径', next_task: '' })).decision, 'ACCEPT');
});

test('the old Chinese placeholders are still rejected, in their natural variants', () => {
  // 旧版模板用中文句子做示例，第一版防护按完全相等拒绝，实测三种自然变形能绕过：
  // 加句号、改一个字、加前缀。现改为去标点后整值比较，且把「前缀 + 占位」也列进去。
  const legacy = [
    { decision: 'ACCEPT', reason: '一句话结论', next_task: '' },
    { decision: 'ACCEPT', reason: '一句话结论。', next_task: '' },
    { decision: 'ACCEPT', reason: '一句话的结论', next_task: '' },
    { decision: 'ACCEPT', reason: '结论：一句话结论', next_task: '' },
    { decision: 'REVISE', reason: '缺边界用例', next_task: 'REVISE 时写清下一轮要求，其余留空。' },
  ];
  for (const value of legacy) {
    assert.equal(parseChatGptReview(reply(value)).code, 'review_artifact_placeholder',
      `旧版占位变形未被拒绝：${JSON.stringify(value)}`);
  }
  // 真正的结论里出现这些字眼是正常的，只有整值等于占位时才拒绝。
  assert.equal(parseChatGptReview(reply({ decision: 'ACCEPT', reason: '测试 10/10 通过，一句话结论：达标', next_task: '' })).decision, 'ACCEPT');
  assert.equal(parseChatGptReview(reply({ decision: 'REVISE', reason: '缺少边界用例', next_task: '补充 k>length 的用例，并写清下一轮要求。' })).decision, 'REVISE');
});

test('a placeholder artifact still counts as an artifact for diagnostics', () => {
  // has_artifact 回答「有没有回一个像工件的块」，和 decision 是两件事。占位工件
  // 被拒时若报 has_artifact=false，排障时会误以为「模型根本没按格式回」。
  const floor = { decision: 'REVISE', reason: '__REASON__', next_task: '__NEXT_TASK__' };
  assert.equal(hasReviewArtifact('', [{ language: 'json', text: JSON.stringify(floor) }]), true);
  // 结构不对（多字段）但明显是工件：同样算出现过。
  assert.equal(hasReviewArtifact('', [{ language: 'json', text: JSON.stringify({ decision: 'ACCEPT', reason: 'x', next_task: '', extra: 1 }) }]), true);
  // 不是工件的代码块（普通代码）不算。
  assert.equal(hasReviewArtifact('', [{ language: 'js', text: 'console.log(1)' }]), false);
  // 端到端诊断不自相矛盾：被拒 + has_artifact:true 同时成立。
  const parsed = parseReviewFromObservation({ reply_code_blocks: [floor].map((v) => ({ language: 'text', text: JSON.stringify(v) })) });
  assert.equal(parsed.decision, null);
  assert.equal(parsed.code, 'review_artifact_placeholder');
  assert.equal(parsed.has_artifact, true);
});

test('an artifact indented with non-breaking spaces is still JSON', () => {
  // 从真实 DOM 取 innerText 时，代码块里的缩进常被渲染成 U+00A0。JSON.parse
  // 不认它；之前只把 U+00A0 换成普通空格，格式化过的工件才能解析。
  const nb = ' ';
  const text = `{${nb}"decision":${nb}"REVISE",${nb}"reason":${nb}"缺少空数组用例",${nb}"next_task":${nb}"补 values=[] 用例"${nb}}`;
  const parsed = parseChatGptReview('', { codeBlocks: [{ language: null, text }] });
  assert.equal(parsed.decision, 'REVISE');
  assert.equal(parsed.next_task, '补 values=[] 用例');
  // 换行必须保留：多行工件同样可解析。
  const pretty = '{\n  "decision": "ACCEPT",\n  "reason": "测试全部通过",\n  "next_task": ""\n}';
  assert.equal(parseChatGptReview('', { codeBlocks: [{ language: null, text: pretty }] }).decision, 'ACCEPT');
});

test('the placeholder list is exactly what the review message tells the model to copy', () => {
  // 两份文字必须同步：改了回传末行的示例却没改这里的列表，就挡不住照抄。
  for (const placeholder of ARTIFACT_PLACEHOLDERS) {
    assert.ok(RETURN_REVIEW_FINAL_LINE.includes(placeholder), `回传末行不再包含占位记号：${placeholder}`);
  }
  assert.deepEqual([...ARTIFACT_PLACEHOLDERS], ['__REASON__', '__NEXT_TASK__']);
  // 示例里不能再出现「看起来就是真实答案」的中文句子：那类示例只能靠完全相等
  // 匹配，加个句号就绕过了。
  assert.doesNotMatch(RETURN_REVIEW_FINAL_LINE, /一句话结论|写清下一轮要求/u);
});
// ---- 换行被压平时的纵深防御 ------------------------------------------------
// 主路径已经在适配层侧保留换行（tests/extension-chatgpt-adapter.test.mjs）。
// 这里守第二层：不同渲染版本可能仍然把正文压成单行，此时工件必须是「围栏紧跟
// 一个 JSON 对象」才能解析。仍然只认结构化对象，不猜自然语言。

function flatten(text) {
  return String(text).replace(/\s+/gu, ' ').trim();
}

test('a flattened artifact is still readable when the fence is followed by one JSON object', () => {
  const parsed = parseChatGptReview(flatten(reply({ decision: 'ACCEPT', reason: '测试 10/10 通过', next_task: '' })));
  assert.equal(parsed.decision, 'ACCEPT');
  assert.equal(parsed.code, 'ok');
  assert.equal(hasReviewArtifact(flatten(reply({ decision: 'REVISE', reason: 'x', next_task: 'y' }))), true);
});

test('flattened text still fails closed: no object, two artifacts, or non-JSON', () => {
  // 围栏后面不是对象：不认。
  assert.equal(parseChatGptReview('```bridge-review 看起来可以了 ```').code, 'review_artifact_missing');
  // 压平后两段工件：依然判成歧义，不挑一段。
  const two = flatten(`${reply({ decision: 'ACCEPT', reason: 'a', next_task: '' })} ${reply({ decision: 'REVISE', reason: 'b', next_task: 'c' })}`);
  assert.equal(parseChatGptReview(two).code, 'review_artifact_ambiguous');
  // 对象存在但不是约定的字段结构：不认（压平后已无对象形态时归为「没给出工件」，
  // 两种情况都不产生裁决）。
  const garbage = parseChatGptReview(flatten(reply('not json')));
  assert.equal(garbage.decision, null);
  assert.ok(['review_artifact_missing', 'review_artifact_not_json'].includes(garbage.code));
  assert.equal(parseChatGptReview(flatten(reply({ decision: 'MAYBE', reason: 'x', next_task: '' }))).code, 'review_artifact_schema_invalid');
});
