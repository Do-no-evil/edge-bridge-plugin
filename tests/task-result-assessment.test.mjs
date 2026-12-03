import assert from 'node:assert/strict';
import test from 'node:test';
import { assessTaskResult } from '../src/task-result-assessment.mjs';

// 守的是一条底线：`status=completed` 只说明原生回合结束了。
// 把「回合结束」当成「业务目标达成」会误报成功；把「摘要在描述写入被拒绝」当成
// 「这一轮写入被拒绝」会误报失败——后者正是开发这类修复任务时遇到的现场问题。

function completed(overrides = {}) {
  return {
    backend: 'aionui',
    status: 'completed',
    summary: '',
    artifacts: [],
    artifact_collection_status: 'ready',
    ...overrides,
  };
}

const DENIAL_SUMMARY = '写入被拒绝了，`f08-refresh-check.txt` 未创建，项目目录没有变化。';

test('a completed turn without business evidence stays explicitly unverified', () => {
  const result = assessTaskResult(completed({ summary: '做完了。' }));
  assert.equal(result.status, 'execution_completed_unverified');
  assert.equal(result.code, 'business_result_unverified');
});

test('a summary-only write denial with no artifacts stays attention_required', () => {
  const result = assessTaskResult(completed({ summary: DENIAL_SUMMARY }));
  assert.equal(result.status, 'attention_required');
  assert.equal(result.code, 'native_write_rejected');
  assert.equal(result.evidence, 'agent_summary');
});

test('a failed tool call plus a denial summary is the strongest denial evidence', () => {
  const result = assessTaskResult(completed({
    summary: DENIAL_SUMMARY,
    artifact_collection_status: 'ready',
    artifacts: [{ path: 'README.md' }],
    aionui_turn_tools: [
      { name: 'Write', status: 'completed' },
      { name: 'Write f08-refresh-check.txt', status: 'error' },
    ],
  }));
  assert.equal(result.status, 'attention_required');
  assert.match(result.evidence, /turn_tool_calls/u);
  assert.deepEqual(result.failed_tools, [{ name: 'Write f08-refresh-check.txt', status: 'error' }]);
});

test('a development task that merely describes the denial defect is not reported as failed', () => {
  // 现场任务：agent 在修复「写入被拒绝但回合结束会被当成普通完成」这个缺陷，
  // 摘要里原样引用了这句话。按关键字判会把它报成失败，实际上它改了 9 个文件。
  const result = assessTaskResult(completed({
    summary: '已定位根因：`completionProof` 只会把「写入被拒绝但回合结束」排进普通完成回传，先修这三条路径。',
    artifacts: Array.from({ length: 9 }, (_, index) => ({ path: `src/part-${index}.mjs` })),
  }));
  assert.equal(result.status, 'execution_completed_unverified');
  assert.equal(result.code, 'denial_mentioned_but_writes_recorded');
  assert.match(result.note, /9 个/u);
});

test('recorded writes without a denial mention are still not claimed as achieved', () => {
  const result = assessTaskResult(completed({
    summary: '改好了。',
    artifacts: [{ path: 'src/a.mjs' }],
  }));
  assert.equal(result.status, 'execution_completed_unverified');
  assert.equal(result.code, 'business_result_unverified');
});

test('an unknown artifact collection status cannot be used to excuse a denial', () => {
  const result = assessTaskResult(completed({
    summary: DENIAL_SUMMARY,
    artifact_collection_status: 'unknown',
    artifacts: [{ path: 'src/a.mjs' }],
  }));
  assert.equal(result.status, 'attention_required');
});

test('non-completed and non-AionUi tasks are not assessed at all', () => {
  assert.equal(assessTaskResult(completed({ status: 'running' })), null);
  assert.equal(assessTaskResult(completed({ status: 'failed' })), null);
  assert.equal(assessTaskResult(completed({ backend: 'codex_cli' })), null);
  assert.equal(assessTaskResult(null), null);
});
