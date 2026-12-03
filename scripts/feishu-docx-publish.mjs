#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { preflightFeishuDocxPublish, publishFeishuDocx } from '../src/feishu-docx-publish.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_INPUT_BYTES = 1_100_000;

function allowedWorkspaceRoots() {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'bridge.config.json'), 'utf8'));
    const roots = Array.isArray(config.allowedWorkspaceRoots) ? config.allowedWorkspaceRoots : ['workspaces'];
    return roots.map((entry) => path.isAbsolute(entry) ? entry : path.resolve(ROOT, entry));
  } catch {
    return [path.join(ROOT, 'workspaces')];
  }
}

async function readInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) throw new Error('INPUT_TOO_LARGE');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function main() {
  const operation = process.argv[2];
  if (!['preflight', 'publish'].includes(operation)) {
    process.stdout.write(`${JSON.stringify({
      ok: false,
      error: 'invalid_input',
      diagnostic: '命令仅支持 preflight 或 publish；输入通过 stdin 传 JSON。',
    })}\n`);
    process.exitCode = 2;
    return;
  }
  let input;
  try {
    input = await readInput();
  } catch {
    process.stdout.write(`${JSON.stringify({
      ok: false,
      error: 'invalid_input',
      diagnostic: 'stdin 必须是大小受限的 JSON 对象；输入正文不会写入日志。',
    })}\n`);
    process.exitCode = 2;
    return;
  }
  const { operation: ignoredOperation, ...payload } = input || {};
  void ignoredOperation;
  const result = operation === 'preflight'
    ? await preflightFeishuDocxPublish(payload, { allowedWorkspaceRoots: allowedWorkspaceRoots() })
    : await publishFeishuDocx(payload, { allowedWorkspaceRoots: allowedWorkspaceRoots() });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.ok !== true) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(() => {
    process.stdout.write(`${JSON.stringify({ ok: false, error: 'cli_error', diagnostic: 'Docx 发布流程异常退出；原始错误已隐藏。' })}\n`);
    process.exitCode = 1;
  });
}
