#!/usr/bin/env node
/**
 * 报告卡片的本地命令行入口。
 *
 *   node scripts/report-card.mjs send --report-key daily-2026-12-04 --title 日报 \
 *        --summary-file draft.txt [--plan "..."] [--help "..."]
 *   node scripts/report-card.mjs list [--from 2026-12-01] [--to 2026-12-04] [--state finalized]
 *   node scripts/report-card.mjs get daily-2026-12-04
 *   node scripts/report-card.mjs work-log [--from ...] [--to ...] [--project ISFAI]
 *
 * 全程走 Bridge 的 HTTP 接口，**不直接读写台账文件**：发卡、定稿、改卡都发生在
 * Bridge 这一个进程里，跨进程并发写台账丢记录的问题因此不存在。agent 不需要
 * 配 MCP 连接器，只要本机能连 127.0.0.1:8765 并有 token。
 *
 * token 从 bridge.config.json 读（与 `node bridge.mjs token` 同一个来源），不落环境变量、
 * 不打印。
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';

const USAGE = `用法:
  report-card.mjs send --report-key <k> --title <t> [--period <p>] [--summary <s>]
                       [--summary-file <f>] [--plan <p>] [--plan-file <f>]
                       [--help <h>] [--help-file <f>]
  report-card.mjs list [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--state editing|finalized]
                       [--report-key <k>] [--limit N]
  report-card.mjs get <report_key>
  report-card.mjs work-log [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--project <p>] [--limit N]
`;

const FLAGS = {
  send: {
    '--report-key': 'report_key',
    '--title': 'title',
    '--period': 'period',
  },
  list: {
    '--from': 'date_from',
    '--to': 'date_to',
    '--state': 'state',
    '--report-key': 'report_key',
    '--limit': 'limit',
  },
  'work-log': {
    '--from': 'date_from',
    '--to': 'date_to',
    '--project': 'project',
    '--limit': 'limit',
  },
};

/** send 的三个正文栏目既可以直接给值，也可以从文件读（长正文更实际）。 */
const FIELD_FLAGS = {
  '--summary': 'summary',
  '--summary-file': 'summary_file',
  '--plan': 'plan',
  '--plan-file': 'plan_file',
  '--help': 'help',
  '--help-file': 'help_file',
};

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '-h' || command === '--help') return { command: 'help' };
  if (!['send', 'list', 'get', 'work-log'].includes(command)) {
    return { command: 'error', message: `未知子命令：${command}` };
  }
  const known = { ...(FLAGS[command] || {}), ...(command === 'send' ? FIELD_FLAGS : {}) };
  const values = {};
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '-h' || token === '--help') return { command: 'help' };
    if (!token.startsWith('--')) { positional.push(token); continue; }
    const key = known[token];
    if (!key) return { command: 'error', message: `未知参数：${token}` };
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) {
      return { command: 'error', message: `${token} 需要一个值` };
    }
    values[key] = value;
    i += 1;
  }
  if (command === 'get') {
    if (positional.length !== 1) return { command: 'error', message: 'get 需要且只需要一个 report_key' };
    return { command, reportKey: positional[0] };
  }
  if (positional.length) return { command: 'error', message: `多余的位置参数：${positional.join(' ')}` };
  return { command, values };
}

function readBodyFile(file, field) {
  try {
    const text = fs.readFileSync(path.resolve(file), 'utf8');
    return text.replace(/\r\n/gu, '\n').replace(/\s+$/u, '');
  } catch (error) {
    throw new Error(`读取 ${field} 失败：${error.message}`);
  }
}

function buildSendBody(values) {
  const body = {};
  if (!values.report_key) throw new Error('send 必须给 --report-key');
  if (!values.title) throw new Error('send 必须给 --title');
  body.report_key = values.report_key;
  body.title = values.title;
  if (values.period) body.period = values.period;
  for (const field of ['summary', 'plan', 'help']) {
    const direct = values[field];
    const file = values[`${field}_file`];
    if (direct !== undefined && file !== undefined) {
      throw new Error(`${field} 不能同时给值和文件`);
    }
    if (file !== undefined) body[field] = readBodyFile(file, `${field}_file`);
    else if (direct !== undefined) body[field] = direct.replace(/\\n/gu, '\n');
  }
  return body;
}

function query(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

async function request(cfg, method, pathname, body) {
  const base = `http://${cfg.host || '127.0.0.1'}:${cfg.port || 8765}${cfg.basePath || ''}`;
  let response;
  try {
    response = await fetch(`${base}${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${cfg.auth?.token || ''}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (error) {
    throw new Error(`Bridge 未响应（${base}）：${error.message}`);
  }
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch {
    throw new Error(`Bridge 返回了非 JSON 响应（HTTP ${response.status}）：${text.slice(0, 200)}`);
  }
  return { status: response.status, payload };
}

export async function main(argv = process.argv.slice(2), { cfg: injected = null } = {}) {
  const args = parseArgs(argv);
  if (args.command === 'help') { process.stdout.write(USAGE); return 0; }
  if (args.command === 'error') {
    process.stderr.write(`${args.message}\n\n${USAGE}`);
    return 2;
  }

  // 参数先校验，再解析配置：参数错了不该因为配置缺失而报成另一个错。
  let body = null;
  if (args.command === 'send') {
    try { body = buildSendBody(args.values); } catch (error) {
      process.stderr.write(`${error.message}\n\n${USAGE}`);
      return 2;
    }
  }

  const cfg = injected || loadConfig({ create: false });

  try {
    if (args.command === 'send') {
      const { status, payload } = await request(cfg, 'POST', '/api/report-cards', body);
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
      if (payload?.ok) return 0;
      // 已定稿不再重发是**预期结果**，不是故障：把正文交给调用方，退出码仍非 0
      // 以便脚本能区分「发出去了」和「本来就已定稿」。
      if (payload?.error === 'report_card_finalized') {
        process.stderr.write('该报告已定稿，未重发；final_text 见上方输出。\n');
        return 3;
      }
      process.stderr.write(`发卡失败：${payload?.error || status}\n`);
      return 1;
    }

    if (args.command === 'list') {
      const { status, payload } = await request(cfg, 'GET', `/api/report-cards${query(args.values)}`);
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
      if (payload?.ok) return 0;
      process.stderr.write(`查询失败：${payload?.error || status}\n`);
      return 1;
    }

    if (args.command === 'get') {
      const { status, payload } = await request(
        cfg, 'GET', `/api/report-cards/${encodeURIComponent(args.reportKey)}`,
      );
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
      if (payload?.ok) return 0;
      process.stderr.write(`读取失败：${payload?.error || status}\n`);
      return 1;
    }

    const { status, payload } = await request(cfg, 'GET', `/api/work-log${query(args.values)}`);
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    if (payload?.ok) return 0;
    process.stderr.write(`查询失败：${payload?.error || status}\n`);
    return 1;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href;
if (isMain) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error?.message || error}\n`);
    process.exitCode = 1;
  });
}
