import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { MCP_TOOLS, callTool } from '../src/mcp.mjs';
import { patchFeishuCardMessage, sendFeishuSelfDraft } from '../src/feishu-send.mjs';
import { executeLarkCli } from '../src/feishu-read.mjs';

const SELF_OPEN_ID = 'ou_82a868e81a404451223dac691908cea3';
const REPORT = '# 本周日报\n\n完成了收尾工作。';

function cliResult(stdout = '', overrides = {}) {
  return {
    exitCode: 0,
    stdout,
    stderr: '',
    timedOut: false,
    spawnErrorCode: null,
    ...overrides,
  };
}

test('MCP exposes a bounded explicit self-draft send tool with no recipient input', () => {
  const tool = MCP_TOOLS.find(({ name }) => name === 'feishu_send_self_draft');
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ['markdown']);
  assert.equal(tool.inputSchema.properties.markdown.maxLength, 20000);
  assert.equal(tool.inputSchema.properties.idempotency_key.maxLength, 50);
  assert.equal(tool.inputSchema.properties.user_id, undefined);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.match(tool.description, /显式调用/u);
  assert.match(tool.description, /不自动重试/u);
});

test('send uses fixed self recipient and bot identity, writes Markdown on stdin, and extracts a message link', async () => {
  const calls = [];
  const result = await sendFeishuSelfDraft({ markdown: REPORT, idempotency_key: 'weekly-2026-46' }, {
    runCli: async (args, options) => {
      calls.push({ args, options });
      if (args[1] === '+messages-send') return cliResult('{"data":{"message_id":"om_123456"}}');
      return cliResult('{"data":{"items":[{"app_link":"https://applink.feishu.cn/client/chat/open?message=om_123456"}]}}');
    },
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, [
    'im', '+messages-send', '--user-id', SELF_OPEN_ID,
    '--as', 'bot', '--markdown', '-', '--json',
    '--idempotency-key', 'weekly-2026-46',
  ]);
  assert.equal(calls[0].options.input, REPORT);
  assert.equal(calls[0].args.includes(REPORT), false);
  assert.deepEqual(calls[1].args, [
    'im', '+messages-mget', '--message-ids', 'om_123456', '--as', 'bot', '--json',
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.send_status, 'sent');
  assert.equal(result.message_id, 'om_123456');
  assert.equal(result.message_app_link, 'https://applink.feishu.cn/client/chat/open?message=om_123456');
  assert.equal(result.message_app_link_lookup, 'available');
});

test('CLI process uses an argv list without a shell and supplies the report through stdin', async () => {
  let invocation;
  let input = '';
  const fakeSpawn = (command, args, options) => {
    invocation = { command, args, options };
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.on('data', (chunk) => { input += chunk.toString('utf8'); });
    child.kill = () => true;
    setImmediate(() => {
      child.stdout.end('{"code":0}');
      child.stderr.end();
      child.emit('close', 0, null);
    });
    return child;
  };

  const result = await executeLarkCli(['im', '+messages-send', '--markdown', '-'], {
    input: REPORT,
    cliPath: '/signed/test/lark-cli',
    spawnImpl: fakeSpawn,
  });
  assert.equal(invocation.command, '/signed/test/lark-cli');
  assert.deepEqual(invocation.args, ['im', '+messages-send', '--markdown', '-']);
  assert.equal(invocation.options.shell, false);
  assert.deepEqual(invocation.options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(input, REPORT);
  assert.equal(result.exitCode, 0);
});

test('message lookup failure never retries or changes a successful send result', async () => {
  let calls = 0;
  const result = await sendFeishuSelfDraft({ markdown: REPORT }, {
    runCli: async (args) => {
      calls += 1;
      if (args[1] === '+messages-send') return cliResult('{"message_id":"om_send_ok"}');
      return cliResult('', { exitCode: 1, stderr: 'access_token=synthetic-secret 403 permission denied' });
    },
  });

  assert.equal(calls, 2);
  assert.equal(result.ok, true);
  assert.equal(result.send_status, 'sent');
  assert.equal(result.message_id, 'om_send_ok');
  assert.equal(result.message_app_link, null);
  assert.equal(result.message_app_link_lookup, 'failed');
  assert.equal(result.message_app_link_error, 'permission_denied');
  assert.equal(JSON.stringify(result).includes('synthetic-secret'), false);
});

test('send failures are distinguished and never automatically retried', async () => {
  let calls = 0;
  const result = await sendFeishuSelfDraft({ markdown: REPORT }, {
    runCli: async () => {
      calls += 1;
      return cliResult('', { exitCode: 1, stderr: '403 permission denied; api_key=synthetic-secret' });
    },
  });

  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.send_status, 'failed');
  assert.equal(result.error, 'permission_denied');
  assert.equal(result.message_id, null);
  assert.equal(JSON.stringify(result).includes('synthetic-secret'), false);
});

test('send timeout is reported as unknown and does not invoke another send', async () => {
  let calls = 0;
  const result = await sendFeishuSelfDraft({ markdown: REPORT }, {
    runCli: async () => {
      calls += 1;
      return cliResult('', { exitCode: null, timedOut: true });
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.send_status, 'unknown');
  assert.equal(result.error, 'timeout');
});

test('invalid text and recipient-like extra fields are rejected before CLI execution', async () => {
  let calls = 0;
  const runCli = async () => { calls += 1; return cliResult(); };
  const empty = await sendFeishuSelfDraft({ markdown: '  ' }, { runCli });
  const oversized = await sendFeishuSelfDraft({ markdown: 'x'.repeat(20001) }, { runCli });
  const recipient = await sendFeishuSelfDraft({ markdown: REPORT, user_id: 'ou_someone_else' }, { runCli });
  assert.equal(empty.error, 'invalid_input');
  assert.equal(oversized.error, 'invalid_input');
  assert.equal(recipient.error, 'invalid_input');
  assert.equal(calls, 0);
});

test('MCP dispatch reports adapter send failures as tool errors', async () => {
  const result = await callTool('feishu_send_self_draft', { markdown: REPORT }, {
    manager: {},
    cfg: {},
    feishuSendApi: {
      sendDraft: async () => ({ ok: false, source: 'lark-cli', error: 'auth_required', send_status: 'failed' }),
    },
  });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error, 'auth_required');
});

test('card write-back by message_id needs no update token and sends a stringified card', async () => {
  // 现场踩过：审批已经生效，但卡片回写失败——因为延迟更新 token 30 分钟过期、
  // 只能用两次，重复回调还会把 token 用掉。按 message_id 走 patch 不受这些限制。
  const calls = [];
  const card = { schema: '2.0', header: { title: { tag: 'plain_text', content: '已允许这一次' } } };
  const result = await patchFeishuCardMessage({ message_id: 'om_abcdef123456', card }, {
    runCli: async (args) => {
      calls.push(args);
      return cliResult('{"code":0,"data":{}}');
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls[0].slice(0, 4), ['api', 'PATCH', '/open-apis/im/v1/messages/om_abcdef123456', '--as']);
  const dataIndex = calls[0].indexOf('--data');
  const payload = JSON.parse(calls[0][dataIndex + 1]);
  // patch 要的是「卡片 JSON 的字符串」，不是嵌套对象。
  assert.equal(typeof payload.content, 'string');
  assert.deepEqual(JSON.parse(payload.content), card);
});

test('a rejected card patch surfaces the real Feishu code instead of a generic error', async () => {
  const result = await patchFeishuCardMessage({ message_id: 'om_abcdef123456', card: { schema: '2.0' } }, {
    runCli: async () => ({ exitCode: 1, stdout: '', stderr: '{"code":200621,"msg":"nope"}', timedOut: false, spawnErrorCode: null }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'api_200621');
});

test('an unsafe message id is refused before any CLI call', async () => {
  let ran = 0;
  for (const message_id of ['', 'om_../x', 'not_a_message', `om_${'a'.repeat(300)}`]) {
    const result = await patchFeishuCardMessage({ message_id, card: { schema: '2.0' } }, {
      runCli: async () => { ran += 1; return cliResult('{"code":0}'); },
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'invalid_message_id');
  }
  assert.equal(ran, 0);
});

test('the private-chat push scan only counts today’s 【ChatGPT 今日成果】 messages', async () => {
  const { readChatgptPushMessages } = await import('../src/feishu-send.mjs');
  const calls = [];
  const result = await readChatgptPushMessages({ chat_id: 'oc_selfchat', day: '2026-12-04' }, {
    runCli: async (args) => {
      calls.push(args);
      return cliResult(JSON.stringify({
        data: {
          messages: [
            { message_id: 'om_today_push', create_time: '2026-12-04 17:00', msg_type: 'post',
              content: '【ChatGPT 今日成果】2026年12月4日\n\n一、本日工作内容\n…' },
            { message_id: 'om_today_other', create_time: '2026-12-04 14:18', msg_type: 'post',
              content: '2026年12月4日工作日报（截至当前）' },
            { message_id: 'om_yesterday', create_time: '2026-12-03 17:00', msg_type: 'post',
              content: '【ChatGPT 今日成果】2026年12月3日' },
            { message_id: 'om_deleted', create_time: '2026-12-04 17:05', msg_type: 'post',
              deleted: true, content: '【ChatGPT 今日成果】已撤回' },
          ],
        },
      }));
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.count, 1);
  assert.equal(result.pushed, true);
  assert.deepEqual(result.message_ids, ['om_today_push']);
  assert.equal(calls[0].includes('--chat-id'), true);
  assert.equal(calls[0].includes('oc_selfchat'), true);
});

test('the push scan reports a failed read instead of claiming no push', async () => {
  const { readChatgptPushMessages } = await import('../src/feishu-send.mjs');
  const result = await readChatgptPushMessages({ chat_id: 'oc_selfchat', day: '2026-12-04' }, {
    runCli: async () => cliResult('', { exitCode: 1, stderr: '403 permission denied' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.pushed, undefined);
  assert.equal(result.error, 'permission_denied');
  assert.equal((await readChatgptPushMessages({ chat_id: 'bad', day: '2026-12-04' },
    { runCli: async () => cliResult('{}') })).error, 'invalid_chat_id');
});

test('the chat id is resolved from a message id for the push scan', async () => {
  const { resolveFeishuChatId } = await import('../src/feishu-send.mjs');
  const result = await resolveFeishuChatId({ message_id: 'om_abcdef123456' }, {
    runCli: async () => cliResult(JSON.stringify({
      data: { messages: [{ message_id: 'om_abcdef123456', chat_id: 'oc_6da7de0c5d6487ea889bc2c37bc83cce' }] },
    })),
  });
  assert.deepEqual(result, { ok: true, chat_id: 'oc_6da7de0c5d6487ea889bc2c37bc83cce' });
});
