#!/usr/bin/env node
/**
 * 扩展整包摘要。
 *
 * 用途只有一个：让「浏览器里跑的是不是磁盘上这份扩展」成为一个可以核对的
 * 事实。Bridge 的 `/health` 只覆盖 `src/*.mjs` + `return-template.mjs` +
 * `bridge.mjs`；扩展下的脚本、页面改了不会让那个版本串变化。所以扩展需要
 * 自己的摘要。
 *
 * 算法固定、可复算：递归取扩展目录下所有 `.mjs/.js/.json/.html/.css` 文件，
 * 按相对路径排序，依次把 `相对路径 \0 内容 \0` 写进 sha256，取前 12 位。
 * 子目录也计入——扩展的代码现在分布在 `background/`、`content/`、`popup/`、
 * `settings/`、`shared/`，只看顶层文件会漏掉几乎全部逻辑。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(HERE, '..', 'extensions', 'chatgpt-aion-return');
const INCLUDED = /\.(?:mjs|js|json|html|css)$/u;

function walk(root, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(root, relative));
    else if (INCLUDED.test(entry.name)) out.push(relative);
  }
  return out;
}

export function extensionBundleDigest(dir = DIR) {
  const files = walk(dir).sort();
  const hash = crypto.createHash('sha256');
  for (const name of files) {
    hash.update(name);
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(dir, name)));
    hash.update('\0');
  }
  return { digest: hash.digest('hex').slice(0, 12), files: files.length, names: files };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = extensionBundleDigest();
  console.log(`extension bundle ${result.digest} (${result.files} files)`);
  console.log(result.names.join(', '));
}
