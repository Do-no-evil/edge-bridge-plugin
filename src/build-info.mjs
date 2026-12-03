import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 这份 Bridge 到底是哪一次构建在跑。
 *
 * 存在的理由：`SERVER_INFO.version` 过去写死 `0.1.0`，改了代码它也不会变。
 * 于是「ChatGPT 里看到的工具 Schema 是旧版」这件事从服务端完全无法判断——
 * 是客户端缓存，还是服务端根本没换？两边版本号一样，看不出任何东西。
 *
 * 现在版本号由实际加载的源码算出来：package 版本 + 源码内容摘要前缀 +
 * 进程启动时间。同一份代码两次启动摘要相同、启动时间不同；改了任何一个
 * 文件摘要就会变。这样「生产 Bridge 与 MCP 工具版本一致性」是可核对的事实，
 * 而不是靠假设。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function readPackageVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function listSources() {
  const files = [];
  for (const dir of ['src']) {
    const abs = path.join(ROOT, dir);
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(path.join(dir, entry.name));
    }
  }
  // 回传正文的真值不在 src 里：它必须放在扩展目录，MV3 的 service worker 和
  // 内容脚本才加载得到，Bridge 那边 import 同一份。不把它算进摘要，改了正文
  // 措辞而服务端版本号不变，「生产跑的是不是这份代码」就又变成靠假设了。
  const sharedTemplate = path.join('extensions', 'chatgpt-aion-return', 'return-template.mjs');
  if (fs.existsSync(path.join(ROOT, sharedTemplate))) files.push(sharedTemplate);
  // 入口也参与摘要：bridge.mjs 的改动同样改变运行时行为。
  if (fs.existsSync(path.join(ROOT, 'bridge.mjs'))) files.push('bridge.mjs');
  return files.sort();
}

/**
 * 计算源码摘要。读不到的文件跳过而不是抛错——构建标识不该让进程起不来。
 */
export function computeBuildDigest() {
  const hash = crypto.createHash('sha256');
  for (const relative of listSources()) {
    try {
      hash.update(relative);
      hash.update('\0');
      hash.update(fs.readFileSync(path.join(ROOT, relative)));
      hash.update('\0');
    } catch {
      hash.update(`${relative}:unreadable\0`);
    }
  }
  return hash.digest('hex');
}

export function createBuildInfo({ startedAt = new Date(), pid = process.pid } = {}) {
  const packageVersion = readPackageVersion();
  const digest = computeBuildDigest();
  const short = digest.slice(0, 12);
  return {
    package_version: packageVersion,
    // 人类可读的版本串：改了代码就会变，肉眼能比对。
    version: `${packageVersion}+${short}`,
    build_digest: digest,
    started_at: startedAt.toISOString(),
    pid,
    source_files: listSources().length,
  };
}
