#!/usr/bin/env node
/**
 * 备份目录的真实身份：按 `src/build-info.mjs` 的同一算法复算版本串。
 *
 * 为什么需要它：回滚时唯一能确认「这份备份是不是改动之前的状态」的办法是
 * 复算摘要，而不是看目录名。目录名里的 `pre-` 是拍备份那一刻的意图，写错一次
 * 就永久留在磁盘上；而摘要与 `/health` 报的是同一个值，可以直接比对。
 *
 * 本轮就出现过一次：`src_20261123_123603_pre-workspace-mismatch` 名为 pre，
 * 实际是改完 `tasks.mjs` 之后拍的，摘要等于当时的线上版本。按它回滚等于
 * `cp` 一遍自己。
 *
 * 算法与 `computeBuildDigest()` 保持一致：`src/*.mjs` + 扩展目录的
 * `return-template.mjs` + `bridge.mjs`，按相对路径排序，依次把
 * `相对路径 \0 内容 \0` 写进 sha256，取前 12 位。包版本从该备份自己的
 * `package.json` 读。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 没有 `src/` 时返回 null：整包摘要不可复算，不能拿它判断「回滚到这个目录」。
 *
 * 有 `src/` 但缺 `bridge.mjs` 或扩展的 `return-template.mjs` 时也返回 null：
 * 那份摘要算的是另一组文件，永远不会等于 `/health`，拿它比对只会得出
 * 「备份和线上不一致」这种假结论。`src_20261120_175315` 就是这种——
 * 59 个 `src/*.mjs`，没有另外两个输入。
 */
function digestOf(root) {
  const srcDir = path.join(root, 'src');
  if (!fs.existsSync(srcDir)) return null;
  const files = [];
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(path.join('src', entry.name));
  }
  const shared = path.join('extensions', 'chatgpt-aion-return', 'return-template.mjs');
  if (!fs.existsSync(path.join(root, shared))) return null;
  if (!fs.existsSync(path.join(root, 'bridge.mjs'))) return null;
  files.push(shared, 'bridge.mjs');
  files.sort();
  const hash = crypto.createHash('sha256');
  for (const relative of files) {
    hash.update(relative);
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(root, relative)));
    hash.update('\0');
  }
  return { digest: hash.digest('hex').slice(0, 12), srcFiles: files.length - 2 };
}

function packageVersion(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function extensionVersion(root) {
  try {
    const manifest = path.join(root, 'extensions', 'chatgpt-aion-return', 'manifest.json');
    return JSON.parse(fs.readFileSync(manifest, 'utf8')).version || '-';
  } catch {
    return '-';
  }
}

export function describe(root) {
  const hashed = digestOf(root);
  return {
    root,
    // 整包摘要不可复算时为 null，调用方据此区分「可整包回滚」与「只有单文件素材」。
    version: hashed ? `${packageVersion(root)}+${hashed.digest}` : null,
    extension: extensionVersion(root),
    // 只数 `src/*.mjs`。`/health` 的 `source_files` 还含 `extensions/.../return-template.mjs`
    // 与 `bridge.mjs`，两者差 2，不是同一个指标，别并列比较。
    src_files: hashed ? hashed.srcFiles : 0,
    // 有 src/ 却算不出摘要，说明缺了另外两个输入。这类目录不能按名字当「可回滚点」，
    // 也不能当成文件级备份——两份都不是，得单独说清楚。
    incomplete: !hashed && fs.existsSync(path.join(root, 'src')),
  };
}

/** 目录里实际有哪些文件——文件级备份靠这个说明自己是什么，而不是靠「有没有 src/」。 */
function listFiles(root) {
  const out = [];
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? path.join(prefix, entry.name) : entry.name;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        walk(path.join(dir, entry.name), rel);
      } else {
        out.push(rel);
      }
    }
  };
  walk(root, '');
  return out.sort();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const targets = process.argv.slice(2);
  const base = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'data', 'backups');
  const names = targets.length === 0
    ? fs.readdirSync(base).filter((n) => n.startsWith('src_')).sort().map((n) => path.join(base, n))
    : targets.map((t) => path.resolve(t));
  for (const root of names) {
    if (!fs.existsSync(root)) { console.log(`${root}  （不存在）`); continue; }
    const info = describe(root);
    if (info.version) {
      console.log(`${path.basename(root).padEnd(46)} ${info.version}  ext=${info.extension}`);
    } else if (info.incomplete) {
      // 有 src/ 但缺输入：摘要算出来也不等于 /health，不能拿来判「回滚到这份」。
      const srcCount = fs.readdirSync(path.join(root, 'src')).filter((n) => n.endsWith('.mjs')).length;
      const missing = [];
      if (!fs.existsSync(path.join(root, 'bridge.mjs'))) missing.push('bridge.mjs');
      if (!fs.existsSync(path.join(root, 'extensions', 'chatgpt-aion-return', 'return-template.mjs'))) {
        missing.push('extensions/.../return-template.mjs');
      }
      console.log(`${path.basename(root).padEnd(46)} （有 src/ 但缺 ${missing.join(' + ')}，${srcCount} 个 src/*.mjs，整包摘要不可复算；不能当回滚点）`);
    } else {
      // 文件级备份：它们不是「没用的目录」，而是改动前的单文件副本。
      // 说清楚里面有什么，别让提示语被读成「可以删」。
      const files = listFiles(root);
      console.log(`${path.basename(root).padEnd(46)} （文件级备份，${files.length} 个文件，无 src/，整包摘要不可复算；单文件回滚可用）`);
      console.log(`  ${files.join(', ')}`);
    }
  }
}
