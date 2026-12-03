#!/usr/bin/env node
/**
 * P0-6 执行前的四道闸门检查。只读：不改绑定、不写事件、不发消息。
 *
 * 为什么要有这个脚本：这四道闸门是四类完全不同的失败，混在一起看会误诊——
 *   A 授权   AionUi 桌面配对失效 → 提交在预检停（CSRF_REQUIRED），任务 failed
 *   B 部署   浏览器里还是旧扩展   → 裁决解析不出，停在 REVIEW_PENDING 到超时
 *   C 位置   目标对话没有 presence → 投递找不到标签页
 *   D 调度   标签页被冻结，定时器归零 → 轮询卡死，停 queued
 * 前三个都有日志可看；D 在页面侧完全看不出来（wasDiscarded=false，也没有
 * frozen 生命周期事件），只能连扩展 Service Worker 的 CDP target 读
 * chrome.tabs 的 frozen，或者干脆装个定时器数触发次数。
 *
 * D 要分两档报，混成一句会误判：冻结（frozen:true）让定时器归零、轮询卡死；
 * 隐藏但未冻结只是把定时器节流（实测 500ms 间隔 6 秒跑 5–6 次），心跳照样推进，
 * 代价是 visible:false → 路由身份降级。判「能不能跑」看 frozen，判「身份有多强」
 * 才看 visibilityState。
 *
 * 用法：
 *   node scripts/p0-gate-check.mjs
 *   node scripts/p0-gate-check.mjs --chat 6afe5581-0910-83e8-b075-d1daee3a4953 --cdp 9340
 *
 * 退出码：全部打开 0，任一关闭 1。每行都给出「怎么确认的」，不靠推断。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARGS = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = ARGS.indexOf(`--${name}`);
  return index >= 0 && ARGS[index + 1] ? ARGS[index + 1] : fallback;
};
const CHAT_ID = flag('chat', '6afe5581-0910-83e8-b075-d1daee3a4953');
const CDP_PORT = Number(flag('cdp', '9340'));
const EXT_ID = 'nkbpedgmnkhfphijkdnkcddobnjbbeik';
const TICK_WAIT_MS = 6000;

const results = [];
function record(gate, ok, detail) {
  results.push({ gate, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${gate}  ${detail}`);
}

async function jsonOrNull(url, init) {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(4000) });
    return { status: response.status, body: await response.json().catch(() => null) };
  } catch (error) {
    return { status: 0, body: null, error: String(error?.message || error) };
  }
}

// ---- 闸门 A：AionUi 桌面配对 ----
async function checkPairing() {
  const health = await jsonOrNull('http://127.0.0.1:25808/api/health');
  const apiOk = health.body?.authenticated === true;
  const status = await new Promise((resolve) => {
    execFile(process.execPath, [path.join(ROOT, 'scripts', 'aionui-pair.mjs'), 'status'],
      { cwd: ROOT, timeout: 15000 }, (error, stdout, stderr) => {
        resolve({ code: error ? (error.code ?? 1) : 0, out: `${stdout || ''}${stderr || ''}`.trim().split('\n').pop() || '' });
      });
  });
  const ok = apiOk && status.code === 0;
  record('A AionUi 配对', ok,
    `/api/health authenticated=${health.body?.authenticated ?? 'unreachable'}；`
    + `aionui-pair.mjs status exit=${status.code}${status.out ? `（${status.out.slice(0, 80)}）` : ''}`);
  if (!ok) {
    console.log('   → 需要在 AionUi 生成一次性配对码，然后在终端运行 node scripts/aionui-pair.mjs');
  }
}

// ---- CDP 小工具 ----
async function connect(wsUrl) {
  const socket = new WebSocket(wsUrl);
  let nextId = 0;
  const pending = new Map();
  const events = [];
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('cdp_connect_failed'));
    setTimeout(() => reject(new Error('cdp_connect_timeout')), 5000);
  });
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    } else if (message.method) {
      events.push(message);
    }
  };
  return {
    events,
    send(method, params = {}, sessionId) {
      const id = ++nextId;
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      return new Promise((resolve) => pending.set(id, resolve));
    },
    close() { try { socket.close(); } catch {} },
  };
}

async function cdpTargets() {
  const listing = await jsonOrNull(`http://127.0.0.1:${CDP_PORT}/json/list`);
  if (!Array.isArray(listing.body)) return { error: listing.status ? `HTTP ${listing.status}` : (listing.error || 'no_body') };
  return { targets: listing.body };
}

// ---- 闸门 B：扩展是否已重载 ----
// 两个独立证据：Service Worker 的 getManifest().version（磁盘这份的真实身份），
// 以及目标页扩展上下文里页面适配层是否在跑、observe() 是否真的返回回复代码块。
// 只看「版本一致」不够：旧版 observe() 正常返回、只是没有 reply_code_blocks，
// 解析器拿到 undefined，循环以「ChatGPT 没给结论」停在 REVIEW_PENDING。
async function checkExtension(pageTarget) {
  const listing = await cdpTargets();
  if (listing.error) {
    record('B 扩展已重载', false, `CDP :${CDP_PORT} 不可达（${listing.error}），无法判定`);
    return;
  }
  const sw = listing.targets.find((t) => t.type === 'service_worker' && (t.url || '').includes(EXT_ID));
  const diskManifest = (() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(ROOT, 'extensions', 'chatgpt-aion-return', 'manifest.json'), 'utf8'));
    } catch { return null; }
  })();
  let runtimeVersion = null;
  let storageKeys = null;
  if (sw && pageTarget) {
    const cdp = await connect(pageTarget.webSocketDebuggerUrl);
    const attached = await cdp.send('Target.attachToTarget', { targetId: sw.id, flatten: true });
    const sessionId = attached.result?.sessionId;
    if (sessionId) {
      const evaluated = await cdp.send('Runtime.evaluate', {
        returnByValue: true, awaitPromise: true,
        expression: `(async () => JSON.stringify({
          version: chrome.runtime.getManifest().version,
          keys: Object.keys(await chrome.storage.local.get(null)).sort(),
        }))()`,
      }, sessionId);
      try {
        const parsed = JSON.parse(evaluated.result?.result?.value || 'null');
        runtimeVersion = parsed?.version ?? null;
        storageKeys = parsed?.keys ?? null;
      } catch {}
    }
    cdp.close();
  }

  let adapterPresent = null;
  let hasCodeBlocksKey = null;
  let pageNote = '';
  if (pageTarget) {
    const cdp = await connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const contexts = cdp.events
      .filter((event) => event.method === 'Runtime.executionContextCreated')
      .map((event) => event.params.context)
      .filter((context) => (context.origin || '').includes(EXT_ID));
    const seen = [];
    for (const context of contexts) {
      // 直接把 observe() 跑一次，确认键真的在：真实页面上没有基线时它会如实
      // 返回 baseline_missing，这是正确答案，不是失败。
      const evaluated = await cdp.send('Runtime.evaluate', {
        contextId: context.id, returnByValue: true,
        expression: `(() => {
          const a = globalThis.BridgeChatGpt;
          if (!a || typeof a.observe !== 'function') return JSON.stringify({present: false, reason: 'adapter_missing'});
          const result = a.observe({ sentText: '' }, document) || {};
          return JSON.stringify({
            present: true,
            bash: typeof a.chatId === 'function',
            codeBlocks: Object.prototype.hasOwnProperty.call(result, 'reply_code_blocks'),
          });
        })()`,
      });
      let parsed = null;
      try { parsed = JSON.parse(evaluated.result?.result?.value || 'null'); } catch {}
      seen.push(`ctx${context.id}=${parsed?.present ? `chat:${parsed.bash},cb:${parsed.codeBlocks}` : 'dead'}`);
      if (parsed?.present === true) adapterPresent = true;
      if (parsed?.codeBlocks === true) hasCodeBlocksKey = true;
    }
    if (adapterPresent === null && seen.length) adapterPresent = false;
    if (hasCodeBlocksKey === null && seen.length) hasCodeBlocksKey = false;
    if (adapterPresent === null) pageNote = `目标页无扩展上下文（${seen.length} 个）`;
    else pageNote = seen.join(',');
    cdp.close();
  } else {
    pageNote = '目标页未找到';
  }

  const diskVersion = diskManifest?.version ?? null;
  // 三个证据都要：运行时版本 == 磁盘版本、页面适配层在跑、observe() 真的返回
  // reply_code_blocks 键。少最后一个，裁决解析不出，循环会停在 REVIEW_PENDING。
  const ok = runtimeVersion !== null && diskVersion !== null
    && runtimeVersion === diskVersion && adapterPresent === true && hasCodeBlocksKey === true;
  record('B 扩展已重载', ok,
    `浏览器内 ${runtimeVersion ?? '?'} / 磁盘 ${diskVersion ?? '?'}`
    + `；页面适配层=${adapterPresent === null ? '?' : adapterPresent}`
    + `；observe().reply_code_blocks 键=${hasCodeBlocksKey === null ? '?' : hasCodeBlocksKey}`
    + `（${pageNote}）`
    + (storageKeys ? `；storage 键 ${storageKeys.join('/')}` : ''));
  if (!ok) {
    console.log('   → edge://extensions 里确认版本、点重载，再回到目标对话按 F5');
  }
}

// ---- 闸门 D 前置：有没有别的绑定的标签页被冻结（会把整轮轮询串行卡死） ----
async function checkFrozenSiblings(pageTarget) {
  const listing = await cdpTargets();
  const sw = listing.targets?.find((t) => t.type === 'service_worker' && (t.url || '').includes(EXT_ID));
  if (!sw || !pageTarget) {
    record('D2 其它标签冻结', false, '拿不到扩展 Service Worker，无法读取 chrome.tabs');
    return;
  }
  const cdp = await connect(pageTarget.webSocketDebuggerUrl);
  const attached = await cdp.send('Target.attachToTarget', { targetId: sw.id, flatten: true });
  const sessionId = attached.result?.sessionId;
  let rows = null;
  if (sessionId) {
    const evaluated = await cdp.send('Runtime.evaluate', {
      returnByValue: true, awaitPromise: true,
      expression: `(async () => {
        const stored = await chrome.storage.local.get(null);
        const tabs = await chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://www.chatgpt.com/*'] });
        const byId = new Map(tabs.map((tab) => [tab.id, tab]));
        return JSON.stringify(Object.entries(stored.bindings || {}).map(([chatId, binding]) => {
          const tab = byId.get(binding.tabId);
          return {
            chat: chatId.slice(0, 8),
            paused: binding.paused === true,
            frozen: tab ? tab.frozen === true : null,
            missing: !tab,
          };
        }));
      })()`,
    }, sessionId);
    try { rows = JSON.parse(evaluated.result?.result?.value || 'null'); } catch {}
  }
  cdp.close();
  if (!rows) {
    record('D2 其它标签冻结', false, '读取扩展绑定失败');
    return;
  }
  // 目标对话在轮询顺序里的位置：只要它前面有一条冻结且未暂停的绑定，它永远轮不到。
  const active = rows.filter((row) => !row.paused);
  const targetIndex = active.findIndex((row) => CHAT_ID.startsWith(row.chat));
  const blocking = active.slice(0, targetIndex < 0 ? active.length : targetIndex).filter((row) => row.frozen !== false);
  const ok = targetIndex >= 0 && blocking.length === 0;
  const detail = active.map((row, index) => `${index + 1}.${row.chat}${row.missing ? '已关闭' : row.frozen ? '冻结' : '正常'}`).join(' ');
  record('D2 其它标签冻结', ok,
    `${targetIndex < 0 ? '目标对话不在扩展绑定里；' : `目标在第 ${targetIndex + 1} 位；`}`
    + `前面不可轮询的 ${blocking.length} 条 → ${detail}`);
  if (!ok) console.log('   → 关掉其它绑定的 ChatGPT 标签页，只留目标对话（见方案 §0.1b）');
}

// ---- 闸门 C：presence 里有没有目标对话 ----
function readPresence() {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'browser-return', 'state.json'), 'utf8'));
    return state.presence && typeof state.presence === 'object' ? state.presence : {};
  } catch { return null; }
}

function checkPresence() {
  const presence = readPresence();
  if (!presence) {
    record('C 目标对话 presence', false, 'data/browser-return/state.json 读不到');
    return;
  }
  const entry = presence[CHAT_ID];
  const entries = Object.entries(presence)
    .map(([id, value]) => `${id.slice(0, 8)}${value.visible ? '可见' : '隐藏'}/${Math.round((Date.now() - Date.parse(value.updated_at)) / 1000)}s`);
  if (!entry) {
    record('C 目标对话 presence', false, `没有 ${CHAT_ID.slice(0, 8)} 的记录；现有：${entries.join(' ') || '无'}`);
    console.log('   → 打开并停在目标对话；若已打开仍无记录，先查闸门 D');
    return;
  }
  const ageSeconds = Math.round((Date.now() - Date.parse(entry.updated_at)) / 1000);
  const ok = ageSeconds <= 90;
  record('C 目标对话 presence', ok,
    `${CHAT_ID.slice(0, 8)} visible=${entry.visible} 心跳 ${ageSeconds}s 前（阈值 90s）；全部：${entries.join(' ')}`);
  if (!ok) console.log('   → 心跳不新鲜通常是闸门 D：标签页被冻结，定时器没跑（可用 CDP Page.setWebLifecycleState({state:"active"}) 临时解冻验证，但不算验收条件）');
}

// ---- 闸门 D：页面定时器是否真的在跑 ----
async function checkTimers(pageTarget) {
  if (!pageTarget) {
    record('D 页面定时器', false, '目标页未找到，无法测量');
    return;
  }
  const cdp = await connect(pageTarget.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await new Promise((resolve) => setTimeout(resolve, 800));
  const context = cdp.events
    .filter((event) => event.method === 'Runtime.executionContextCreated')
    .map((event) => event.params.context)
    .find((item) => (item.origin || '').includes(EXT_ID));
  if (!context) {
    await cdp.send('Runtime.evaluate', { returnByValue: true, expression: '0' });
    record('D 页面定时器', false, '目标页没有扩展上下文，无法测量（先解决闸门 B）');
    cdp.close();
    return;
  }
  await cdp.send('Runtime.evaluate', {
    contextId: context.id,
    expression: `globalThis.__gateTick={n:0,t0:Date.now()};`
      + `clearInterval(globalThis.__gateH);globalThis.__gateH=setInterval(()=>{globalThis.__gateTick.n++},500);'armed'`,
  });
  await new Promise((resolve) => setTimeout(resolve, TICK_WAIT_MS));
  const read = await cdp.send('Runtime.evaluate', {
    contextId: context.id, returnByValue: true,
    expression: `JSON.stringify({n:globalThis.__gateTick.n,`
      + `wall_s:Math.round((Date.now()-globalThis.__gateTick.t0)/1000),`
      + `vis:document.visibilityState})`,
  });
  await cdp.send('Runtime.evaluate', {
    contextId: context.id,
    expression: 'clearInterval(globalThis.__gateH);delete globalThis.__gateTick;delete globalThis.__gateH;0',
  });
  let sample = null;
  try { sample = JSON.parse(read.result?.result?.value || 'null'); } catch {}
  // 冻结是唯一能把定时器打成 0 的状态；「隐藏但未冻结」只是被节流（实测 500ms
  // 间隔 6 秒跑 5–6 次，20 秒间隔约 40 秒一次），心跳照样推进。两者后果不同：
  // 冻结 → 轮询卡死、投递停在 queued；隐藏 → 路由身份降级（visible:false），
  // clickSend 可能返回 uncertain。所以要分开报，不能合成一个「定时器没跑」。
  const frozen = await pageTabFrozen(pageTarget);
  cdp.close();
  if (frozen === null) {
    record('D 页面定时器', false,
      sample ? `定时器 ${sample.wall_s}s 内触发 ${sample.n} 次，但读不到 frozen 状态` : '测量无结果（页面主线程不响应）');
    return;
  }
  // 未冻结时 500ms 定时器该跑满 8 次；被节流到约 1 次/秒则是 5–7 次；0–2 次就是冻结。
  const ticking = Boolean(sample && sample.n >= 8);
  const throttled = Boolean(sample && sample.n >= 5 && sample.n < 8);
  const visible = sample?.vis === 'visible';
  record('D 页面定时器', !frozen,
    sample
      ? `frozen=${frozen} visibilityState=${sample.vis}；${sample.wall_s}s 内触发 ${sample.n} 次`
        + `（${ticking ? '满速' : throttled ? '被节流，未停' : '停摆'}）`
      : '测量无结果（页面主线程不响应）');
  if (frozen) {
    console.log('   → 标签页被冻结：扩展轮询会卡死在这里。把承载它的 Edge 窗口点到最前');
    return;
  }
  if (!visible) {
    console.log('   ⚠️  未冻结但页面隐藏：心跳仍会推进，路由身份降级为「开着但不在前台」');
    console.log('   → 想拿到 visible:true 需要把承载该标签页的窗口点到最前，判据是 document.visibilityState === "visible"');
  }
}

/**
 * 目标标签页的 frozen 状态。它才是「轮询会不会卡死」的判据；
 * visibilityState 只决定定时器频率与路由身份。
 */
async function pageTabFrozen(pageTarget) {
  const listing = await cdpTargets();
  const sw = listing.targets?.find((t) => t.type === 'service_worker' && (t.url || '').includes(EXT_ID));
  if (!sw) return null;
  const cdp = await connect(pageTarget.webSocketDebuggerUrl);
  const attached = await cdp.send('Target.attachToTarget', { targetId: sw.id, flatten: true });
  const sessionId = attached.result?.sessionId;
  let frozen = null;
  if (sessionId) {
    const evaluated = await cdp.send('Runtime.evaluate', {
      returnByValue: true, awaitPromise: true,
      expression: `(async () => {
        const tabs = await chrome.tabs.query({ url: ['https://chatgpt.com/*', 'https://www.chatgpt.com/*'] });
        const tab = tabs.find((item) => (item.url || '').includes('/c/${CHAT_ID}'));
        return tab ? tab.frozen === true : null;
      })()`,
    }, sessionId);
    const value = evaluated.result?.result?.value;
    if (typeof value === 'boolean') frozen = value;
  }
  cdp.close();
  return frozen;
}

// ---- 主线 ----
console.log(`目标对话 ${CHAT_ID}，CDP :${CDP_PORT}\n`);
await checkPairing();

const listing = await cdpTargets();
const pageTarget = listing.targets?.find((t) => t.type === 'page' && (t.url || '').includes(`/c/${CHAT_ID}`));
if (listing.targets && !pageTarget) console.log(`⚠️  CDP 里没有停在目标对话的标签页（现有：${listing.targets.filter((t) => t.type === 'page').map((t) => (t.url || '').slice(-12)).join(' ') || '无'}）`);
else if (pageTarget) console.log(`   目标标签页 ${pageTarget.id.slice(0, 8)}  attached=${pageTarget.url.slice(0, 60)}\n`);

await checkExtension(pageTarget);
checkPresence();
await checkTimers(pageTarget);
await checkFrozenSiblings(pageTarget);

const closed = results.filter((item) => !item.ok);
console.log(`\n${closed.length === 0 ? '四道闸门全部打开，可以开始 P0-6 三轮验收。' : `仍有 ${closed.length} 项检查未通过：${closed.map((item) => item.gate).join('、')}`}`);
process.exit(closed.length === 0 ? 0 : 1);
