import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PAGE_MESSAGE, UI_MESSAGE } from '../extensions/chatgpt-aion-return/shared/protocol.js';

/**
 * 扩展目录的结构契约。
 *
 * manifest 里写的每个文件都必须真的存在：缺一个，浏览器加载扩展时整包被拒，
 * 而这类错误在代码里完全看不出来。内容脚本是普通脚本、不能 import，所以它
 * 用的消息名与共享协议必须逐字一致——这一条只能靠比对源码。
 */

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../extensions/chatgpt-aion-return',
);

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));

test('every file the manifest points at exists', () => {
  const referenced = [
    manifest.background?.service_worker,
    manifest.action?.default_popup,
    manifest.options_ui?.page,
    ...(manifest.content_scripts || []).flatMap((entry) => entry.js || []),
    ...(manifest.web_accessible_resources || []).flatMap((entry) => entry.resources || []),
  ].filter(Boolean);
  assert.ok(referenced.length >= 6);
  for (const relative of referenced) {
    assert.equal(fs.existsSync(path.join(ROOT, relative)), true, `manifest 引用了不存在的文件：${relative}`);
  }
});

test('the manifest asks for nothing beyond what the extension uses', () => {
  assert.deepEqual([...manifest.permissions].sort(), ['alarms', 'scripting', 'storage']);
  // 只碰 ChatGPT 与本机 Bridge。多一条 host 权限就是多一条能被远程页面利用的入口。
  assert.deepEqual([...manifest.host_permissions].sort(), [
    'http://127.0.0.1:8766/*',
    'https://chatgpt.com/*',
    'https://www.chatgpt.com/*',
  ]);
  assert.equal(manifest.background.type, 'module');
  assert.equal(manifest.manifest_version, 3);
});

test('the content entry cannot import, so its message names must match the shared protocol verbatim', () => {
  const entry = fs.readFileSync(path.join(ROOT, 'content/content-entry.js'), 'utf8');
  const adapter = fs.readFileSync(path.join(ROOT, 'content/chatgpt-adapter.js'), 'utf8');
  for (const name of Object.values(PAGE_MESSAGE)) {
    assert.ok(entry.includes(`'${name}'`), `内容脚本缺少页面消息 ${name}`);
  }
  // 后台 → 内容脚本用 PAGE_MESSAGE，内容脚本 → 后台用 UI_MESSAGE；两个方向
  // 不能混用，混了就是消息发出去没人接。
  assert.ok(entry.includes(`'${UI_MESSAGE.PRESENCE}'`), '内容脚本没有发送 presence');
  // 用户消息是这次工具调用的因果上游，内容脚本必须能上报它；字面量只能手写，
  // 名字写错就永远到不了后台。
  assert.ok(entry.includes(`'${UI_MESSAGE.USER_TURN}'`), '内容脚本没有上报用户输入');
  assert.ok(entry.includes('userSignature'), '入口必须从适配层取用户气泡状态，而不是自己再写一份');
  assert.ok(adapter.includes('userSignature'), '适配层缺少用户气泡状态读取');
  assert.ok(adapter.includes("globalThis.BridgeChatGpt"));
  assert.ok(entry.includes("globalThis.BridgeChatGpt"), '入口必须从适配层取能力，而不是自己再写一份');
});

test('the local approval page reports back with the same message name the controller listens on', () => {
  // 授权确认页在 127.0.0.1 上，是普通脚本，也只能写字面量。
  const approval = fs.readFileSync(path.join(ROOT, 'approval-complete.js'), 'utf8');
  assert.ok(approval.includes(`'${UI_MESSAGE.CONNECT_COMPLETE}'`),
    '确认页发的消息名与后台路由不一致，授权会永远停在「等待确认」');
});

test('the popup and settings pages load their own module scripts', () => {
  for (const [html, script] of [['popup/popup.html', 'popup.js'], ['settings/settings.html', 'settings.js']]) {
    const source = fs.readFileSync(path.join(ROOT, html), 'utf8');
    assert.match(source, new RegExp(`<script src="${script}" type="module">`, 'u'));
  }
});

test('no superseded implementation files remain in the shipped directory', () => {
  // 上一版把这些东西平铺在扩展根目录；重写之后它们必须真的不在了，
  // 否则「新旧两套并存」迟早会被其中一套接管。
  for (const stale of [
    'extension-controller.mjs', 'protocol.mjs', 'content-script.js', 'composer.js',
    'reply-observer.js', 'popup.html', 'popup.js', 'help.html', 'help.js', 'service-worker.js',
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, stale)), false, `${stale} 应该已经在重写中删除`);
  }
});

test('the background modules never rely on dynamic import', () => {
  // MV3 的 service worker 全局作用域禁止 `import()`，调用即抛
  // "import() is disallowed on ServiceWorkerGlobalScope"。踩过一次：装配步骤
  // 动态导入 tabs.js 失败，controller.tabs / controller.delivery 一直是 null，
  // 闹钟每分钟触发却静默返回，回传全部留在队列里，控制台没有任何报错。
  const backgroundDir = path.join(ROOT, 'background');
  for (const file of fs.readdirSync(backgroundDir).filter((name) => name.endsWith('.js'))) {
    const source = fs.readFileSync(path.join(backgroundDir, file), 'utf8');
    // 去掉注释再检查：说明性注释里会提到这个写法。
    const code = source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/(^|[^:])\/\/.*$/gmu, '$1');
    assert.doesNotMatch(code, /\bimport\s*\(/u, `${file} 里不能有动态 import`);
  }
});

test('the service worker reports a failed assembly instead of swallowing it', () => {
  const source = fs.readFileSync(path.join(ROOT, 'background/service-worker.js'), 'utf8');
  assert.doesNotMatch(source, /void controller\.init\(\);/u, '装配失败必须留下可查的记录');
  assert.match(source, /controller\.init\(\)\.catch\(/u);
});

test('the content entry remembers the last event it handled and never fills it twice', () => {
  // 后台台账只在拿到页面回执之后才写。service worker 在回执前被回收、或回执
  // 超时，重试会把同一条回传再发一遍；页面这一层必须自己记住。
  const entry = fs.readFileSync(path.join(ROOT, 'content/content-entry.js'), 'utf8');
  assert.match(entry, /lastEvent/u);
  assert.match(entry, /lastEvent\?\.event_id === event\.event_id/u);
  assert.match(entry, /result\?\.status !== 'deferred'/u, 'deferred 不能被记成已处理');
});

test('the content entry never reports its own delivered return as a user turn', () => {
  // 我们写进去的回传同样是一个用户气泡。若把它当成「用户刚发了一条消息」，
  // Bridge 会以为用户在向这条对话下达新目标，而实际上那是上一轮的结果。
  const entry = fs.readFileSync(path.join(ROOT, 'content/content-entry.js'), 'utf8');
  assert.match(entry, /adapter\.isReturnShape\(signature\.lastRaw\)/u, '必须按原始换行判定回传模板');
  assert.match(entry, /selfDeliveryUntil/u, '投递之后的气泡要有个静默期');
  assert.match(entry, /conversationId !== baselineChatId/u, '单页应用切换对话不能让旧基线被当成新输入');
});
