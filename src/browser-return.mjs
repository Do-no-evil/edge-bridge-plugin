import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';
import { atomicWriteJson, readJsonSafe } from './util.mjs';
import { normalizeProjectKey } from './project-sessions.mjs';
import { isWorkspaceAllowed } from './config.mjs';
import {
  inspectPairedConversationIdentities,
  listPairedAionUiSidebar,
  resetProjectNameCache,
} from './aionui-conversation-directory.mjs';
import {
  DEFAULT_PERMISSION_PRESET,
  PERMISSION_PRESETS,
  applyConversationPermission,
} from './aionui-permission-mode.mjs';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';
import { describeCausalChain } from './causal-chain.mjs';
import { assessTaskResult } from './task-result-assessment.mjs';
import { lateAnchorMatches } from './artifacts.mjs';
import { bindingIdFor, inferChatFromPresence, inferChatFromUserTurns, resolveRoute } from './routing.mjs';
import { renderReturnMessage } from '../extensions/chatgpt-aion-return/return-template.mjs';

export const BROWSER_RETURN_HOST = '127.0.0.1';
export const BROWSER_RETURN_PORT = 8766;
// Kept only to migrate old token hashes and support the legacy one-time pair route.
// The active /v1 API accepts any syntactically valid extension Origin, then binds
// protected calls to a separately approved token for that exact Origin/ID.
export const LEGACY_BROWSER_RETURN_ORIGIN = 'chrome-extension://nkbpedgmnkhfphijkdnkcddobnjbbeik';
export const BROWSER_RETURN_ORIGIN = LEGACY_BROWSER_RETURN_ORIGIN;
export const BROWSER_RETURN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const TASK_RE = /^[A-Za-z0-9_-]{6,120}$/u;
const PROJECT_RE = /^[A-Za-z0-9._-]{1,80}$/u;
const BLOCKING_DELIVERY = new Set(['queued', 'prepared', 'uncertain', 'needs_attention']);
const AUTHORIZATION_TTL_MS = 5 * 60 * 1000;

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, body, headers = {}) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(json),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(json);
  return true;
}

/**
 * 合并侧边栏 Team 与项目记录上的 Team。
 *
 * 同一个 Team 可能在两边都出现（侧边栏给了成员列表，库给了归属关系）。
 * 以 team_id 去重，侧边栏那份优先（它有 live 成员），库那份只补集合里缺的。
 */
function mergeTeams(sidebarTeams, projects) {
  const out = Array.isArray(sidebarTeams) ? sidebarTeams.map((team) => ({ ...team })) : [];
  const seen = new Set(out.map((team) => team.team_id).filter(Boolean));
  for (const project of Array.isArray(projects) ? projects : []) {
    const team = project.team;
    if (!team || typeof team !== 'object') continue;
    const id = team.team_id || `project:${project.project_id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      team_id: team.team_id || null,
      name: team.name || null,
      project_id: project.project_id || null,
      project_name: project.project_name || null,
      archived: team.archived === true,
      members: [],
    });
  }
  return out;
}

function displayProjectName(projectKey) {
  return projectKey.split(/[._-]+/u).filter(Boolean)
    .map((part) => `${part.slice(0, 1).toLocaleUpperCase()}${part.slice(1)}`).join(' ');
}

const PROJECT_KEY_SAFE = /[^A-Za-z0-9._-]+/gu;

/**
 * 把 AionUi 项目名折成 Bridge 的 project_key。
 *
 * 中文项目名（如「工作总结」）折完是空的，所以必须有稳定回退：用项目 ID 的
 * 尾段。不能直接用项目名当 key，否则同一台机器上两个同名项目会互相抢会话。
 */
function projectKeyFromName(name, fallbackId) {
  const folded = String(name || '').replace(PROJECT_KEY_SAFE, '-')
    .replace(/^[-.]+|[-.]+$/gu, '').slice(0, 60);
  if (folded && PROJECT_RE.test(folded)) return folded;
  const tail = String(fallbackId || '').replace(/[^A-Za-z0-9]/gu, '').slice(-10);
  return `aionui-project-${tail || 'unknown'}`;
}

/**
 * 项目路由位：有项目分组就用项目名折成的 key；没有分组但会话自己带着
 * `project_id` 时，只用 ID 推一个稳定的 key。
 *
 * 不能拿项目名补出来的名字参与推导：侧边栏只在「有可见会话的项目」上产生
 * project 分组，普通聊天分组里的会话拿不到项目名。项目名有时靠详情接口补，
 * 有时补不到，key 就会在两次读取之间变来变去，绑定会记到不同的路由位上。
 * 所以无分组时只认 `project_id`（没有就退到会话 ID），名字只用于显示。
 */
function conversationProjectKey(project, entry) {
  if (project?.project_name) return projectKeyFromName(project.project_name, project.project_id);
  return projectKeyFromName(null, entry?.project_id || entry?.id);
}

/**
 * mika 目标的项目路由位。
 *
 * 前缀刻意与 AionUi 的 `aionui-project-` 不同：两者都是内部 key，但读侧要靠
 * 前缀分辨「这个 key 对应一个 AionUi 项目分组」还是「对应一条 Multica issue」。
 * 没有这条区分时，一个 mika 绑定会在排查里被当成一条找不到的 AionUi 项目。
 */
function mikaProjectKey(fallbackId) {
  const tail = String(fallbackId || '').replace(/[^A-Za-z0-9]/gu, '').slice(-10);
  return `mika-issue-${tail || 'unknown'}`;
}

function timestamp(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

// 组内排序：最近动过的在前，同时间按项目名稳定排序。
function byRecency(a, b) {
  return timestamp(b.last_run_at) - timestamp(a.last_run_at)
    || String(a.project_name).localeCompare(String(b.project_name))
    || String(a.aionui_conversation_id).localeCompare(String(b.aionui_conversation_id));
}

function authorizationPageHtml(nonce) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>连接本机 Bridge</title><style>body{font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:560px;margin:12vh auto;padding:24px;color:#171717}main{border:1px solid #ddd;border-radius:14px;padding:24px;box-shadow:0 6px 24px #0001}h1{font-size:22px;margin:0 0 10px}p{color:#555}code{overflow-wrap:anywhere}button{border:0;border-radius:8px;background:#202123;color:#fff;font:inherit;padding:10px 16px;cursor:pointer}button.secondary{margin-left:8px;border:1px solid #aaa;background:#f6f6f6;color:#222}button:disabled{opacity:.6}#status{min-height:1.5em;margin-top:12px}</style><main><h1>连接本机 Bridge？</h1><p>请求连接的扩展 ID：<code id="extension-id">正在核对…</code></p><p>只在这是你刚从扩展弹窗启动的连接，并且 ID 与已安装扩展一致时允许。允许后，本机访问凭据只保存在该扩展的本地存储中。</p><p>本机其他程序可以伪造扩展 Origin；此页显示的是请求声明的 ID，请核对后再确认。</p><button id="allow" type="button" disabled>允许连接</button><button id="deny" class="secondary" type="button" disabled>拒绝</button><p id="status" role="status">正在检查请求是否有效…</p></main><script nonce="${nonce}">(()=>{const status=document.getElementById('status');const identity=document.getElementById('extension-id');const allow=document.getElementById('allow');const deny=document.getElementById('deny');const requestId=location.hash.slice(1);history.replaceState(null,'',location.pathname);let csrfToken='';let extensionOrigin='';const validId=/^[a-p]{32}$/;async function post(path,body){const response=await fetch(path,{method:'POST',credentials:'same-origin',cache:'no-store',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const result=await response.json().catch(()=>({}));if(!response.ok)throw new Error(result.error||'authorization_failed');return result;}function fail(){status.textContent='授权请求无效、已拒绝或已过期。请返回扩展重试。';allow.disabled=true;deny.disabled=true;}if(!/^[A-Za-z0-9_-]{24,80}$/.test(requestId)){fail();return;}void post('/authorize/challenge',{request_id:requestId}).then((result)=>{if(!validId.test(result.extension_id||'')||result.extension_origin!=='chrome-extension://'+result.extension_id||typeof result.csrf_token!=='string'){throw new Error('authorization_challenge_invalid');}csrfToken=result.csrf_token;extensionOrigin=result.extension_origin;identity.textContent=result.extension_id;status.textContent='确认扩展 ID 后选择允许或拒绝。请求将在 5 分钟后失效。';allow.disabled=false;deny.disabled=false;}).catch(fail);allow.addEventListener('click',async()=>{allow.disabled=true;deny.disabled=true;try{const result=await post('/authorize/approve',{request_id:requestId,csrf_token:csrfToken});const expected=extensionOrigin+'/approval-complete.html#'+requestId;if(result.callback_url!==expected)throw new Error('authorization_callback_invalid');status.textContent='已允许，正在完成扩展连接…';location.replace(result.callback_url);}catch{status.textContent='授权未完成或已过期。请返回扩展重新发起。';allow.disabled=false;deny.disabled=false;}});deny.addEventListener('click',async()=>{allow.disabled=true;deny.disabled=true;try{await post('/authorize/reject',{request_id:requestId,csrf_token:csrfToken});status.textContent='已拒绝此扩展连接请求。';}catch{status.textContent='请求已失效或处理失败。请关闭此页并返回扩展。';}});})();</script></html>`;
}

async function readJson(req, maxBytes = 32_000) {
  const parts = [];
  let length = 0;
  for await (const part of req) {
    length += part.length;
    if (length > maxBytes) throw Object.assign(new Error('request_too_large'), { statusCode: 413 });
    parts.push(part);
  }
  if (!length) return {};
  try {
    const value = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('bad_json');
    return value;
  } catch {
    throw Object.assign(new Error('invalid_json'), { statusCode: 400 });
  }
}

function blankState() {
  return {
    version: 1, token_hash: null, token_hashes: [], devices: {}, paired_at: null,
    bindings: {}, events: {}, seen: {}, presence: {}, suppressed_tasks: {},
    // 「用户在这条对话里亲手发了一条消息」的证据窗口。与 presence 分开存：
    // presence 说「标签开着」，这里说「这条对话刚被用户输入过」。派发时后者
    // 优先级更高，因为它是这次调用的因果上游。
    user_turns: {},
    // ChatGPT 页面标题，由扩展从页面读取后上报。Bridge 不生成、不推断标题：
    // 它只是替「绑定管理」这一处显示保存扩展亲眼看过的值。标签关掉之后仍能
    // 显示标题，靠的就是这份记录。
    conversation_titles: {},
  };
}

const CONVERSATION_TITLE_MAX = 200;
const CONVERSATION_TITLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 页面标题去控制字符、压空白、截断。只剩空白就是没有标题。 */
function normalizeConversationTitle(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return text ? text.slice(0, CONVERSATION_TITLE_MAX) : null;
}

// 与 tasks.mjs 的 TERMINAL 同一组值。这里不 import 那个模块：browser-return 被
// 大量轻量测试直接加载，为了六个字符串把整个任务执行栈拖进来不值得。两边含义
// 由这条注释和 `tests/browser-return.test.mjs` 的「运行中任务」用例共同钉住。
const TASK_TERMINAL_STATUSES = new Set(['completed', 'failed', 'timeout', 'cancelled', 'interrupted', 'needs_input']);

// mika 目标的执行目标类型。与 routing.mjs 的 NATIVE_TARGET_TYPES 互补：那边
// 列的是「可以派发的类型」，这里只判「是不是 Mika 侧」。写成常量而不是 import
// routing.mjs，理由与上面那段注释相同——browser-return 被大量轻量测试直接
// 加载，为几个字符串拖进整个路由模块不值得；两边含义由
// `tests/multica-target.test.mjs` 的用例共同钉住。
const MIKA_TARGET = 'mika';

// Attention.rawValue → 人读标签。与 BridgeWatchCore 的 Attention.label 同义：
// 0 idle / 1 running / 2 waiting / 3 stalled / 4 blocked / 5 action。
const ATTENTION_LABELS = {
  0: '空闲',
  1: '执行中',
  2: '等待中',
  3: '协同停滞',
  4: '链路中断',
  5: '需要你操作',
};

function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

function isMikaTask(task) {
  return task?.target_type === MIKA_TARGET || task?.agent === MIKA_TARGET;
}

/**
 * mika 任务的完成证据。
 *
 * 判据只有三条，每一条都指向 Bridge 亲自观察到的、ID 可核验的事实：
 *
 *   1. 任务确实跑在 mika 目标上，且它的 issue 与绑定记录的 issue 一致——
 *      防止一条别的 issue 的任务借这份绑定把回传投进这条对话。
 *   2. 这一轮有锚定的 run ID，且 `aionui_status.turn_id` 与之一致——
 *      对应原生路径的 turn/msg 锚点。没有它，「完成」可能来自同一 issue 上
 *      另一条 run。
 *   3. 终态是可回传的那种：completed 且有正文，或明确失败（附确定的错误类别）。
 *      没有正文的 completed 不算完成——那和「回合结束了但什么都没说」一样，
 *      回传出去只会让上游以为拿到了结果。
 */
export function mikaCompletionProof(task, binding) {
  if (!task || !binding) return { eligible: false, reason: 'wrong_backend' };
  const boundIssue = binding.aionui_conversation_id;
  const taskIssue = task.multica_issue_id || task.conversation_id;
  if (!boundIssue || taskIssue !== boundIssue) {
    return { eligible: false, reason: 'issue_mismatch' };
  }
  const runId = typeof task.multica_run_id === 'string' ? task.multica_run_id : null;
  const observed = task.aionui_status?.turn_id;
  if (!runId || !observed || observed !== runId) {
    return { eligible: false, reason: 'anchor_missing_or_mismatch' };
  }
  if (task.status === 'completed') {
    const summary = typeof task.summary === 'string' ? task.summary.trim() : '';
    if (!summary) return { eligible: false, reason: 'completion_unverified' };
    const businessResult = assessTaskResult(task);
    return {
      eligible: true,
      outcome: businessResult?.status === 'attention_required'
        ? `attention:${businessResult.code}` : 'completed',
      turn_id: runId,
      msg_id: null,
      ...(businessResult ? { business_result: businessResult } : {}),
    };
  }
  if (task.status === 'failed') {
    // 失败也允许一次明确的非成功回传：上游需要知道这一轮没成，才能决定续接。
    // 错误原文可能含敏感内容，回传只带固定类别码，正文走既有 attention 形态。
    return {
      eligible: true,
      outcome: 'attention:multica_run_failed',
      turn_id: runId,
      msg_id: null,
      business_result: {
        status: 'attention_required',
        code: 'multica_run_failed',
        evidence: 'multica_run_terminal_state',
      },
    };
  }
  // 超时之后 run 才走到终态：本地这一轮已经收口（status=timeout），但远端
  // 跑完了，结果一样是用户要的东西。判据与 AionUi 的 persistedLate 同构——
  // 只认已经落盘、锚点核实过、带摘要的 late_completion，不按「issue 上最新
  // 一条 run」猜。锚点这里用 run ID（见 artifacts.mjs 的 lateAnchorMatches）。
  if (task.status === 'timeout') {
    const late = task.aionui_status?.late_completion;
    const confirmed = late && typeof late === 'object'
      && ['ready', 'none', 'scan_incomplete', 'attribution_refused'].includes(late.status)
      && lateAnchorMatches(task, late)
      && late.awaiting_approval !== true
      && task.aionui_user_action_required !== true
      && typeof late.anchored_at === 'string'
      && typeof late.summary === 'string' && late.summary.trim().length > 0;
    if (!confirmed) {
      return { eligible: false, reason: 'wrapper_timeout' };
    }
    return {
      eligible: true,
      outcome: 'late_completed',
      turn_id: runId,
      msg_id: null,
      late_completion: {
        generation: late.generation || null,
        status: late.status,
        artifacts: Array.isArray(late.artifacts) ? late.artifacts : [],
        summary: late.summary.trim(),
      },
    };
  }
  return { eligible: false, reason: `status_${task.status}` };
}

function boundedState(value) {
  if (value?.version !== 1 || !value.bindings || !value.events || !value.seen) return blankState();
  return {
    ...value,
    presence: value.presence && typeof value.presence === 'object' && !Array.isArray(value.presence)
      ? value.presence : {},
    user_turns: value.user_turns && typeof value.user_turns === 'object' && !Array.isArray(value.user_turns)
      ? value.user_turns : {},
    devices: value.devices && typeof value.devices === 'object' && !Array.isArray(value.devices) ? value.devices : {},
    // 明确登记「这条任务的回传不要发出去」。用于取消不掉的探针/误发任务：
    // AionUi 原生会话没有远程停止命令，任务会在本地跑完；如果不留这个闸门，
    // 它完成时就会自动回传进用户的真实 ChatGPT 对话。登记而非删除——删事件
    // 会让审计看不见这条任务曾经存在，也无法解释它为什么没回传。
    suppressed_tasks: value.suppressed_tasks && typeof value.suppressed_tasks === 'object'
      && !Array.isArray(value.suppressed_tasks) ? value.suppressed_tasks : {},
    conversation_titles: value.conversation_titles && typeof value.conversation_titles === 'object'
      && !Array.isArray(value.conversation_titles) ? value.conversation_titles : {},
    token_hashes: Array.isArray(value.token_hashes) ? value.token_hashes
      : value.token_hash ? [value.token_hash] : [],
  };
}

function extensionIdentity(origin) {
  const match = typeof origin === 'string' ? origin.match(/^chrome-extension:\/\/([a-p]{32})$/u) : null;
  return match ? { origin, extension_id: match[1] } : null;
}

// Chromium 的 MV3 service worker 对 host_permissions 内的 GET 请求不附加 Origin
// （实测 Sec-Fetch-Site: none），只有带 body 的 POST 才带。扩展因此显式发送
// x-bridge-extension-id；它不能替代凭据，只在 Origin 缺失时用于识别 token 归属。
// 网页 Origin 无法设置该请求头（会被 CORS 预检拦下），且预检本身要求扩展 Origin。
function requestIdentity(req) {
  const fromOrigin = extensionIdentity(req.headers.origin);
  if (fromOrigin) return fromOrigin;
  if (req.headers.origin) return null;
  return extensionIdentity(`chrome-extension://${String(req.headers['x-bridge-extension-id'] || '')}`);
}

function pathsFor(cfg) {
  const dir = path.join(cfg.dataDir, 'browser-return');
  return {
    dir,
    state: path.join(dir, 'state.json'),
    pairing: path.join(dir, 'pairing.json'),
    // BridgeWatch（macOS 菜单栏监控）每 10 秒把注意级结论发布到这里；
    // /v1/attention 原样转给扩展，两边角标由此同源。Bridge 自己不写它。
    attention: path.join(dir, 'attention.json'),
  };
}

export function createBrowserReturnPairingCode(cfg, now = Date.now()) {
  const files = pathsFor(cfg);
  fs.mkdirSync(files.dir, { recursive: true, mode: 0o700 });
  const code = `br_pair_${crypto.randomBytes(24).toString('base64url')}`;
  atomicWriteJson(files.pairing, { code_hash: digest(code), expires_at: now + 10 * 60 * 1000, used: false });
  return { code, expires_at: new Date(now + 10 * 60 * 1000).toISOString() };
}

function validConversationId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/u.test(value)
    && !['__proto__', 'constructor', 'prototype'].includes(value);
}

function validAionConversationId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{4,100}$/u.test(value);
}

export function completionProof(task, binding) {
  // mika 目标：这一轮的目标是一条 Multica issue，不存在 AionUi 的
  // turn/msg 锚点，也就无法用「原生回合 idle + finish」来证明完成。它自己的
  // 完成证据是 Multica 的 run 记录：run 到终态、`result.output` 有正文、
  // 且那个 run 确实由 Bridge 发的那条评论触发。证据强度不比原生路径弱——
  // 它同样锚定在一个由 Bridge 亲自写下、ID 可核验的对象上。
  if (task?.target_type === 'mika') return mikaCompletionProof(task, binding);
  if (!task || !binding || task.backend !== 'aionui') return { eligible: false, reason: 'wrong_backend' };
  if (task.project_key !== binding.project_key) return { eligible: false, reason: 'project_mismatch' };
  if (task.conversation_id !== binding.aionui_conversation_id
    || task.accepted_native_conversation_id !== binding.aionui_conversation_id) {
    return { eligible: false, reason: 'conversation_mismatch' };
  }
  const native = task.aionui_status || {};
  const turnId = task.accepted_native_turn_id;
  const msgId = task.accepted_native_msg_id;
  const anchorsMatch = typeof turnId === 'string' && turnId.length > 0
    && typeof msgId === 'string' && msgId.length > 0
    && native.turn_id === turnId
    && native.msg_id === msgId;
  if (!anchorsMatch) return { eligible: false, reason: 'anchor_missing_or_mismatch' };
  // 精确核实过的原生错误终态失败：允许一次明确的非成功自动回传。R1 只产生了
  // 无正文的 needs_attention 事件，ChatGPT 收不到任何东西，无法自主决定续接。
  // 证据要求与收束侧（tasks.mjs NATIVE_TURN_MESSAGE_ERROR 分支）同构：锚点
  // 三元组匹配 + 错误码 + failed 终态 + 无审批。正文走既有 renderReturnMessage
  // 的 attention 形态，business_result 只带固定错误类别码——原始错误文本
  // （可能含敏感内容）不进回传，仍由 get_task 的 task.error 提供。
  if (task.status === 'failed'
    && native.native_error_code === 'NATIVE_TURN_MESSAGE_ERROR'
    && native.state === 'failed'
    && native.awaiting_approval !== true
    && task.aionui_user_action_required !== true) {
    return {
      eligible: true,
      outcome: 'attention:native_turn_message_error',
      turn_id: turnId,
      msg_id: msgId,
      business_result: {
        status: 'attention_required',
        code: 'native_turn_message_error',
        evidence: 'anchored_native_message_status',
      },
    };
  }
  if (task.status === 'completed') {
    if (native.awaiting_approval === true || task.aionui_user_action_required === true
      || native.state?.toLowerCase() === 'waiting_confirmation') {
      return { eligible: false, reason: 'waiting_confirmation' };
    }
    const confirmed = native.turn_confirmed === true
      && native.assistant_status === 'finish'
      && native.state?.toLowerCase() === 'idle';
    if (!confirmed) return { eligible: false, reason: 'completion_unverified' };
    const businessResult = assessTaskResult(task);
    return {
      eligible: true,
      outcome: businessResult?.status === 'attention_required'
        ? `attention:${businessResult.code}` : 'completed',
      turn_id: turnId,
      msg_id: msgId,
      ...(businessResult ? { business_result: businessResult } : {}),
    };
  }
  if (task.status === 'timeout') {
    const proof = native.reconciliation || {};
    const confirmedLate = proof.status === 'late_completed'
      && proof.effective_status === 'late_completed'
      && proof.matched === true
      && proof.message_anchor_verified === true
      && proof.awaiting_approval !== true
      && proof.runtime_state?.toLowerCase() === 'idle'
      && proof.assistant_status === 'finish'
      && native.awaiting_approval !== true
      && task.aionui_user_action_required !== true;
    // 迟到完成证据落盘之后，后续的只读观察可能读不到（执行端重启、网络失败）或
    // 读到别的运行态。已经核实过的完成事实不因后来的读不到而消失：以持久化的
    // late_completion 为准，但锚点要求更严——turn/msg 必须与任务上的接受锚点一致。
    // scan_incomplete / attribution_refused 也照样算完成：拒绝的是「把这些文件
    // 算给旧任务」，不是「这一回合没有完成」。这两种状态下 artifacts 为空，正文
    // 会如实写没有登记交付物，read 端由 late_completion.status 说明原因。
    const persisted = native.late_completion;
    const persistedLate = persisted && typeof persisted === 'object'
      && ['ready', 'none', 'scan_incomplete', 'attribution_refused'].includes(persisted.status)
      && persisted.turn_id === turnId
      && persisted.msg_id === msgId
      && persisted.message_anchor_verified === true
      && persisted.awaiting_approval !== true
      && typeof persisted.anchored_at === 'string'
      && native.awaiting_approval !== true
      && task.aionui_user_action_required !== true;
    const lateDetails = persistedLate ? {
      generation: persisted.generation || null,
      status: persisted.status,
      artifacts: Array.isArray(persisted.artifacts) ? persisted.artifacts : [],
      summary: typeof persisted.summary === 'string' ? persisted.summary : null,
    } : null;
    // 本轮实时核实的迟到完成也要带上已落盘的证据：回传正文里的交付物取自这里。
    if (confirmedLate || persistedLate) {
      return {
        eligible: true,
        outcome: 'late_completed',
        turn_id: turnId,
        msg_id: msgId,
        ...(lateDetails ? { late_completion: lateDetails } : {}),
      };
    }
    return { eligible: false, reason: native.awaiting_approval || task.aionui_user_action_required
      || native.state?.toLowerCase() === 'waiting_confirmation' ? 'waiting_confirmation' : 'wrapper_timeout' };
  }
  if (native.awaiting_approval === true || task.aionui_user_action_required === true
    || native.state?.toLowerCase() === 'waiting_confirmation') {
    return { eligible: false, reason: 'waiting_confirmation' };
  }
  if (task.status === 'needs_input' || task.status === 'failed' || task.status === 'interrupted'
    || task.status === 'cancelled' || task.status === 'timeout') {
    return { eligible: false, reason: task.status };
  }
  return { eligible: false, reason: 'not_terminal' };
}

/**
 * 回传正文的唯一渲染处，定义在扩展目录的 `return-template.mjs` 里。
 *
 * 为什么真值放在扩展目录：MV3 的 service worker 和内容脚本只能加载扩展目录
 * 内的文件，Bridge 却能 import 任意路径。两边都从同一份生成正文，就不会再
 * 出现「Bridge 改了措辞、扩展还在按旧模板逐字比对」——那种不一致会让每一条
 * 回传都被判成 identity mismatch，卡在队列里永远送不出去。
 */
import {
  renderReturnMessage as createReturnMessage,
  renderCompactReturnMessage as createCompactReturnMessage,
  isReturnMessage,
} from '../extensions/chatgpt-aion-return/return-template.mjs';

export { renderReturnMessage as createReturnMessage, isReturnMessage } from '../extensions/chatgpt-aion-return/return-template.mjs';

export class BrowserReturnBroker {
  constructor({ cfg, manager, extensionOrigin = LEGACY_BROWSER_RETURN_ORIGIN, now = () => Date.now(), localPort = () => BROWSER_RETURN_PORT, sidebarDirectory = listPairedAionUiSidebar, applyPermission = applyConversationPermission, permissionStore = null, identityDirectory = inspectPairedConversationIdentities }) {
    this.cfg = cfg;
    this.manager = manager;
    this.extensionOrigin = extensionOrigin;
    this.now = now;
    this.localPort = localPort;
    this.sidebarDirectory = sidebarDirectory;
    this.applyPermission = applyPermission;
    this.permissionStore = permissionStore;
    this.identityDirectory = identityDirectory;
    this.bindingMutationQueue = Promise.resolve();
    this.authorizations = new Map();
    this._sidebarCache = [];
    // 会话详情快照：只补「侧边栏看不见」的那些会话（用户归档后侧边栏就不再列它）。
    // 与侧边栏快照一样，只当身份字段来源，不参与「要不要派」的判断。
    this._identityCache = [];
    this.files = pathsFor(cfg);
    fs.mkdirSync(this.files.dir, { recursive: true, mode: 0o700 });
    this.state = boundedState(readJsonSafe(this.files.state, blankState()));
    this._migrateLegacyDevice();
    this._migrateBindingVersions();
    this._expireOldEvents();
    this._taskListener = (view) => {
      const task = this.manager.store.get(view?.task_id);
      if (task) this._observeTask(task);
    };
    this.manager.on('task', this._taskListener);
    for (const task of this.manager.store.all()) this._observeTask(task, { startupReplay: true });
    // 任务自己没带档位时，用它所属绑定的档位。这是 ChatGPT 派发这条主路径的
    // 关键：用户在弹窗里为这条对话选了「全部放开」，之后每条经 ChatGPT 下发
    // 的任务都要沿用，否则又回到逐条审批。
    if (this.manager) {
      this.manager.permissionPresetForConversation = (conversationId) => {
        if (typeof conversationId !== 'string') return null;
        for (const binding of Object.values(this.state.bindings)) {
          if (binding.status === 'removed') continue;
          if (binding.aionui_conversation_id !== conversationId) continue;
          if (Object.values(PERMISSION_PRESETS).includes(binding.permission_preset)) {
            return binding.permission_preset;
          }
          // 老绑定上没有档位（当时 POST 不带档位就什么都不落）。如果这里返回
          // null，任务会退回 agent 出厂默认——也就是用户抱怨的「读 19 个文档要
          // 批 19 次」。绑定本身就是用户为这条对话做的决定，所以按当前默认档位
          // 处理，让老绑定和新绑定行为一致，不必等用户重新点一遍绑定。
          return DEFAULT_PERMISSION_PRESET;
        }
        return null;
      };
      // 派发侧的身份解析器。过去派发路径从不读绑定，缺省 Agent 又静默取
      // codex，导致「绑定 Claude 却派到 Codex」。这里把绑定台账 + 最近一次
      // AionUi 侧边栏快照 + 会话详情快照交给统一解析器，由它决定目标；
      // 无法确认就拒绝。
      // 解析器必须是同步的（submit() 是同步 API），所以两个快照都在异步的
      // 读取路径里预先刷新，只用于补充身份字段；确认不了的身份一律当无法确认。
      this.manager.routeResolver = (input = {}) => resolveRoute({
        bindings: this.state.bindings,
        sidebarEntries: Array.isArray(this._sidebarCache) ? this._sidebarCache : [],
        detailEntries: Array.isArray(this._identityCache) ? this._identityCache : [],
        ...input,
      });
      // 来源对话推断：模型侧没法可靠地填 chatgpt_conversation_id（隧道不传会话
      // 标识），所以用扩展每 20 秒上报的 presence 心跳。只有「心跳新鲜 + 有
      // 绑定 + 唯一」才算数，否则拒绝，绝不猜一条。
      this.manager.chatContextResolver = () => inferChatFromPresence({
        bindings: this.state.bindings,
        presence: this.state.presence,
        now: this.now(),
      });
      // 更强的一档：用户刚在哪条对话里亲手发过消息。presence 只能说「标签可见」，
      // 用户可以在任务执行期间切到别的对话去读东西；用户消息则是这次调用的
      // 因果上游。只认已绑定的对话，且一个窗口只解释一次调用。
      this.manager.userTurnResolver = () => inferChatFromUserTurns({
        bindings: this.state.bindings,
        userTurns: this.state.user_turns,
        now: this.now(),
      });
      // 文件传输的目标核对：上传时把「这条对话此刻绑的是哪个会话、哪个工作
      // 目录」定格下来，提交时再核一次。绑定被解除、改指到别的会话，或工作
      // 目录变了，就拒绝把文件写进去——把文件塞进一条已经不属于这条对话的
      // 会话，比失败更糟。
      //
      // 这里只做只读核对，不改绑定。侧边栏身份缺失时按绑定记录里已核验的
      // 工作目录走；两者都没有就如实报「无法确认」。
      if (this.manager?.transfers) this.manager.transfers.resolveTarget = (chatId) => {
        const binding = typeof chatId === 'string' ? this.state.bindings?.[chatId] : null;
        if (!binding || binding.status === 'removed') {
          return { ok: false, code: 'chatgpt_conversation_not_bound' };
        }
        if (binding.status === 'paused') {
          return { ok: false, code: 'binding_paused' };
        }
        const entry = (this._sidebarCache || []).find((item) => item.id === binding.aionui_conversation_id)
          || (this._identityCache || []).find((item) => item.id === binding.aionui_conversation_id)
          || null;
        const workspace = entry?.workspace || binding.identity?.workspace || null;
        if (typeof workspace !== 'string' || !workspace) {
          return { ok: false, code: 'binding_workspace_unverified' };
        }
        return {
          ok: true,
          conversation_id: binding.aionui_conversation_id,
          binding_id: binding.binding_id
            || bindingIdFor(binding.chatgpt_conversation_id, binding.aionui_conversation_id),
          // 绑定代际：上传与提交都按它定格。解绑重绑同一条会话时 binding_id 不变，
          // 只有版本号能区分「上一代上传的文件」。缺失时如实报 null，让传输层
          // 按「无代际可用」处理（老记录没有这个字段）。
          binding_revision: Number.isInteger(binding.binding_revision) ? binding.binding_revision : null,
          workspace: path.resolve(workspace),
        };
      };
      // 因果链：把「回合结束 / 工具成功 / 业务达成 / 回传送达 / 已回复 / 已续派」
      // 六层分别算出来交给 MCP。过去只有一个 completed，六个问题共用一个答案，
      // 于是回合结束被当成业务完成，事件生成被当成消息送达。
      this.manager.causalChainFor = (taskId) => {
        const task = this.manager.store.get(String(taskId || ''));
        if (!task) return null;
        const events = Object.values(this.state.events).filter((event) => event.task_id === task.id);
        const continuationIds = events
          .flatMap((event) => (Array.isArray(event.continuation_task_ids) ? event.continuation_task_ids : []));
        // 回复观察：只有真正送达过的那条事件才可能观察到回复。
        const observed = events
          .map((event) => event.reply_observation)
          .filter((item) => item && typeof item === 'object')
          .at(-1) || null;
        // 每一层证据是什么时候成立的：停摆提醒要按「当前阶段从哪一刻开始」算
        // 宽限，而不是按任务创建时间。一条跑了两小时的任务刚结束，不该立刻
        // 被当成停摆。没有证据的层就是 null，由调用方如实按未知处理。
        const deliveredAt = events
          .map((event) => event.delivered_at)
          .filter((value) => typeof value === 'string' && value)
          .at(-1) || null;
        return describeCausalChain({
          task: { ...task, business_result: assessTaskResult(task) },
          events,
          reply: observed ? {
            observed: observed.reply_seen === true,
            status: observed.reply_seen === true ? 'observed' : 'observing',
            // 扩展亲眼看到的那一条回复是否已经写完。false 明确表示还在生成；
            // true 表示写完；老观察没写这个字段就是 undefined（不知道），
            // 由因果链如实报不确定，不冒充已完成。
            complete: observed.reply_complete === true ? true
              : observed.reply_complete === false ? false : undefined,
            message_id: observed.reply_message_id || null,
          } : null,
          continuations: continuationIds,
          timeline: {
            agent_finished_at: typeof task.finished_at === 'string' ? task.finished_at : null,
            return_delivered_at: deliveredAt,
            reply_observed_at: typeof observed?.observed_at === 'string' ? observed.observed_at : null,
          },
        });
      };
    }
  }

  close() {
    this.manager.off('task', this._taskListener);
    this.authorizations.clear();
  }

  _persist() {
    atomicWriteJson(this.files.state, this.state);
  }

  _serializeBindingMutation(operation) {
    const current = this.bindingMutationQueue.catch(() => {}).then(operation);
    this.bindingMutationQueue = current.catch(() => {});
    return current;
  }

  _isBindingMutation(req, url) {
    return (req.method === 'POST' && url.pathname === '/v1/bindings')
      || (['PATCH', 'DELETE'].includes(req.method)
        && /^\/v1\/bindings\/[A-Za-z0-9_-]{8,128}$/u.test(url.pathname))
      || (req.method === 'POST' && /^\/v1\/events\/br_evt_[a-f0-9]{32}\/requeue$/u.test(url.pathname));
  }

  /**
   * 给升级前就已存在的绑定补上派发需要的两个字段：`binding_id` 和 `binding_revision`。
   *
   * 这两个字段是投递前复核「这条回传还属不属于当前这一版绑定」的依据，老绑定
   * 上没有它们就只能退化成没法复核。这里只补结构字段，**不动用户的任何选择**：
   * auto_submit、permission_preset、identity 一律保持原样。
   *
   * `identity` 缺失时按锚点任务上已核验的值补一条（和 `_autoBindPresence` 同一
   * 套字段），因为那是唯一一处「Bridge 亲自观察过」的身份证据；连锚点任务都没有
   * 就留空，让派发解析器如实判成无法确认，而不是编一个 Agent 进去。
   */
  _migrateBindingVersions() {
    let changed = false;
    for (const binding of Object.values(this.state.bindings || {})) {
      if (!binding || typeof binding !== 'object') continue;
      if (!binding.binding_id) {
        binding.binding_id = bindingIdFor(binding.chatgpt_conversation_id, binding.aionui_conversation_id);
        changed = true;
      }
      if (!Number.isInteger(binding.binding_revision) || binding.binding_revision < 1) {
        binding.binding_revision = 1;
        changed = true;
      }
      if (!binding.identity && binding.status !== 'removed') {
        const anchor = binding.anchor_task_id ? this.manager.store.get(binding.anchor_task_id) : null;
        if (anchor && anchor.agent && anchor.accepted_native_conversation_id === binding.aionui_conversation_id) {
          binding.identity = {
            backend_type: anchor.agent,
            agent_id: null,
            native_conversation_id: binding.aionui_conversation_id,
            target_type: anchor.agent,
            workspace: anchor.workspace || null,
            verified_from: 'anchor_task',
            verified_at: new Date(this.now()).toISOString(),
          };
          changed = true;
        }
      }
    }
    if (changed) this._persist();
  }

  _migrateLegacyDevice() {
    const identity = extensionIdentity(this.extensionOrigin);
    if (!identity) return;
    const legacyHashes = [...new Set([...(this.state.token_hashes || []), this.state.token_hash]
      .filter((value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)))];
    let changed = false;
    if (!this.state.devices[identity.origin] && legacyHashes.length) {
      this.state.devices[identity.origin] = {
        extension_id: identity.extension_id,
        token_hashes: legacyHashes,
        authorized_at: this.state.paired_at || new Date(this.now()).toISOString(),
      };
      changed = true;
    }
    if (this.state.token_hash || this.state.token_hashes?.length) {
      this.state.token_hash = null;
      this.state.token_hashes = [];
      changed = true;
    }
    if (changed) this._persist();
  }

  _deviceForOrigin(origin) {
    const identity = extensionIdentity(origin);
    if (!identity) return null;
    const device = this.state.devices[identity.origin];
    if (!device || device.extension_id !== identity.extension_id
      || !Array.isArray(device.token_hashes) || device.token_hashes.length === 0) return null;
    return device;
  }

  // 授权只增不换。Origin 只到 `chrome-extension://<id>` 这一级，同一个扩展装在
  // 两个浏览器 profile 里看起来是同一台设备：按「后授权顶掉前者」处理，会让另一
  // 个 profile 里的扩展在毫无提示的情况下掉线。保留最近 5 个，撤销走
  // DELETE /v1/device（整组清空），这是唯一明确的失效入口。
  _saveDeviceToken(origin, deviceToken, { replace = false } = {}) {
    const identity = extensionIdentity(origin);
    if (!identity) throw new TypeError('extension_origin_invalid');
    const previous = this._deviceForOrigin(origin);
    const tokenHash = digest(deviceToken);
    const tokenHashes = replace ? [tokenHash]
      : [...new Set([...(previous?.token_hashes || []), tokenHash])].slice(-5);
    this.state.devices[origin] = {
      extension_id: identity.extension_id,
      token_hashes: tokenHashes,
      authorized_at: new Date(this.now()).toISOString(),
    };
    this.state.paired_at = this.state.devices[origin].authorized_at;
    this._persist();
  }

  _expireOldEvents() {
    const cutoff = this.now() - BROWSER_RETURN_TTL_MS;
    let changed = false;
    for (const event of Object.values(this.state.events)) {
      if (['queued', 'prepared'].includes(event.status) && Date.parse(event.created_at) < cutoff) {
        event.status = 'needs_attention';
        event.reason = 'expired';
        event.updated_at = new Date(this.now()).toISOString();
        changed = true;
      }
    }
    for (const [eventId, seenAt] of Object.entries(this.state.seen)) {
      if (typeof seenAt === 'number' && seenAt < cutoff) {
        delete this.state.seen[eventId];
        changed = true;
      } else if (seenAt === true && !this.state.events[eventId]) {
        delete this.state.seen[eventId];
        changed = true;
      }
    }
    if (changed) this._persist();
  }

  _eventId(chatId, task, outcome) {
    return `br_evt_${digest([
      chatId, task.id, outcome, task.accepted_native_turn_id || '', task.accepted_native_msg_id || '',
    ].join('\0')).slice(0, 32)}`;
  }

  /**
   * 同一任务此前是否有一条已投递（sent / uncertain / prepared）的回传，且正文
   * 明确写着「没有登记交付物」。
   *
   * 这是唯一允许「补充回传」的情形：老版本在迟到完成没有产物证据时就发了
   * late_completed 事件，正文第 4 项永远是那句话。现在证据到了、文件真实可读，
   * ChatGPT 却因为去重永远等不到。补充发送必须同时满足：
   *   · 旧事件的 message 存在且第 4 项确实是「没有登记交付物」开头——不是猜的，
   *     是正文原文。没有 message（老事件、被截断）就证明不了旧事件为空，
   *     fail closed；
   *   · 新证据 late_completion.status === 'ready' 且产物非空、锚点核实；
   *   · 本任务此前没有发过任何一条带交付物的回传（同一代际只补一次）。
   * 旧事件 uncertain 时不补：它的发送结果不明，再补一条无法判断重复。
   */
  _priorSentWithoutArtifacts(task) {
    const events = Object.values(this.state.events)
      .filter((event) => event.task_id === task.id
        && ['sent', 'prepared'].includes(event.status)
        && typeof event.message === 'string' && event.message.length > 0);
    const anySentWithArtifacts = Object.values(this.state.events)
      .some((event) => event.task_id === task.id && event.status === 'sent'
        && typeof event.message === 'string' && /4 交付物：\d+ 个：/u.test(event.message));
    const empty = events.find((event) => /4 交付物：没有登记交付物/u.test(event.message));
    return empty && !anySentWithArtifacts ? empty : null;
  }

  _supplementEventId(binding, task, late) {
    // 补充事件有独立代际：digest 里带上 late_completion 的 anchored_at。同一条
    // 证据只补一次；重放、重启都算同一个 ID，不会叠加。
    return `br_evt_${digest([
      'late_supplement', binding.chatgpt_conversation_id, task.id, late.anchored_at || '',
      task.accepted_native_turn_id || '', task.accepted_native_msg_id || '',
    ].join('\0')).slice(0, 32)}`;
  }

  /**
   * 这条对话上的扩展是否支持精简回传格式（communication-compact-r2/r3）。
   *
   * 两个条件都必须成立：
   *   1. 心跳带 client_version（旧扩展不发这个字段）；
   *   2. 心跳新鲜（2 分钟内）——r3 补上的：标签关掉后 presence 条目还要留
   *      30 分钟才被清理，只看版本字段会把「已经关掉的旧版 tab」当成在线的
   *      新版扩展，格式选错回传就卡在投递侧。过期一律保守回退旧八项格式。
   */
  _extensionSupportsCompact(chatId) {
    const entry = this.state.presence?.[chatId];
    if (!entry || typeof entry.client_version !== 'string' || !entry.client_version.trim()) return false;
    const seenAt = timestamp(entry.updated_at);
    return Number.isFinite(seenAt) && this.now() - seenAt <= 120_000;
  }

  _record(binding, task, status, reason, proof = null) {
    const outcome = proof?.outcome || `attention:${reason}`;
    const eventId = this._eventId(binding.chatgpt_conversation_id, task, outcome);
    // 迟到完成证据到了、且此前唯一一条已投递回传明确写着没有交付物：允许一条
    // 有界的补充回传，event_id 是独立代际。旧事件 uncertain / 无法证明旧事件
    // 为空 / 已经补过 / 证据没有可读文件——全部 fail closed，什么都不发。
    const priorEmpty = proof?.eligible && outcome === 'late_completed'
      ? this._priorSentWithoutArtifacts(task) : null;
    if (!priorEmpty && this.state.seen[eventId]) return false;
    // 同一个事件 ID 已经有记录时绝不重建：它可能是已送达（sent）、结果不明
    // （uncertain）或已进入草稿（prepared）。`seen` 有 7 天清理期，清理之后
    // 重新观察同一回合不能把一条 sent 改回 queued 再发一次，也不能把 old
    // uncertain 当成「还没发」重试——那两种都要人核对，fail closed。
    const priorEvent = this.state.events[eventId];
    if (priorEvent && !priorEmpty) {
      if (priorEvent.status === 'uncertain' || priorEvent.status === 'sent'
        || priorEvent.status === 'prepared' || priorEvent.status === 'needs_attention') {
        return false;
      }
    }
    // 补充回传走独立的代际 ID 和它自己的守卫：seen / 已存在即不发。
    if (priorEmpty) {
      const lateEvidence = proof.late_completion || {};
      // 「新证据确实可读」是补充的前提：ready 且至少登记了一个可读文件。
      // scan_incomplete / none / attribution_refused 的证据没有可读产物，补一条
      // 还是「没有登记交付物」，对收件人是噪音；维持 fail closed。
      const evidenceReadable = lateEvidence.status === 'ready'
        && Array.isArray(lateEvidence.artifacts) && lateEvidence.artifacts.length > 0;
      if (!evidenceReadable) return false;
      const supplementId = this._supplementEventId(binding, task, lateEvidence);
      if (this.state.seen[supplementId] || this.state.events[supplementId]) return false;
      return this._recordLateSupplement(binding, task, supplementId, priorEmpty.event_id);
    }
    if (status === 'queued') {
      for (const existing of this._eventsFor(binding.chatgpt_conversation_id)) {
        if (existing.task_id === task.id && existing.status === 'needs_attention'
          && ['waiting_confirmation', 'wrapper_timeout', 'completion_unverified', 'needs_input'].includes(existing.reason)) {
          existing.status = 'skipped';
          existing.reason = 'superseded_by_confirmed_completion';
          existing.updated_at = new Date(this.now()).toISOString();
        }
      }
    }
    const review = this.manager?.agentLoop?.reviewModeFor?.(task.id) === 'chatgpt';
    // 迟到完成的回传正文用完成证据里的产物，而不是任务上的 artifacts：那条
    // 任务停在 timeout，任务上的 artifacts 是空的（超时那一刻就没有收集）。
    const returnArtifacts = Array.isArray(proof?.late_completion?.artifacts)
      && proof.late_completion.artifacts.length > 0
      ? proof.late_completion.artifacts
      : (Array.isArray(task.artifacts) ? task.artifacts : []);
    // 正文渲染（communication-compact-r1）：非审查走精简格式——身份行 + 目的/
    // 结果/异常的自然短正文 + 固定机器末行；交付物清单、原生会话 ID、上一轮
    // 父子等机器细节全部收进 get_task。审查模式保持八项结构（审查契约的固定
    // 九行是 agent-loop 解析的前提，不在本轮范围）。结果行如实摘录任务自己的
    // summary——未验证的业务结果不会被写成成功（attention/无 summary 各有
    // 如实措辞，见 return-template.mjs）。
    const renderFacts = {
      agent: task.agent || null,
      // mika 目标的 conversation_id 是 Multica issue ID，不是 AionUi 会话。
      // 渲染器据此换一句措辞，免得把 issue ID 说成「原生会话」。
      targetType: task.target_type || null,
      issueIdentifier: task.multica_issue_identifier || null,
      runId: task.multica_run_id || null,
      conversationId: task.accepted_native_conversation_id || task.conversation_id || null,
      // 目的行优先用调用方显式给的 goal（一句话陈述）；没有才回落 prompt。
      // prompt 不在这里截断——精简渲染器取第一句实质内容（r3：约 60 字），
      // 超长按句收尾并指向 get_task。
      goal: (typeof task.goal === 'string' && task.goal.trim())
        || (typeof task.prompt === 'string' ? task.prompt : null),
      artifacts: returnArtifacts,
      parentTaskId: task.parent_id || null,
      review,
    };
    const message = proof?.eligible
      ? (review || !this._extensionSupportsCompact(binding.chatgpt_conversation_id)
        ? createReturnMessage(binding.project_key, task.id, proof.business_result, renderFacts)
        : createCompactReturnMessage(binding.project_key, task.id, proof.business_result, {
          ...renderFacts,
          // 结果行的摘录来源：迟到完成的任务 summary 是空的，真实结果陈述在
          // 完成证据里；普通任务直接用任务自己的 summary。
          summary: typeof proof.late_completion?.summary === 'string' && proof.late_completion.summary.trim()
            ? proof.late_completion.summary
            : (typeof task.summary === 'string' ? task.summary : ''),
        }))
      : null;
    this.state.events[eventId] = {
      event_id: eventId,
      chatgpt_conversation_id: binding.chatgpt_conversation_id,
      project_key: binding.project_key,
      task_id: task.id,
      status,
      // 这条回传属于「哪一版绑定」。投递前会拿它和当前绑定比对：解绑重绑之后
      // 版本就对不上了，这条事件属于旧绑定，作废而不是改投到新绑定的会话。
      binding_id: binding.binding_id || bindingIdFor(binding.chatgpt_conversation_id, binding.aionui_conversation_id),
      binding_revision: Number.isInteger(binding.binding_revision) ? binding.binding_revision : 0,
      // 回传里如实带上实际执行者，用户和 ChatGPT 都能看出这轮跑在哪个 Agent 上。
      ...(task.agent ? { agent: task.agent } : {}),
      ...(task.conversation_id ? { conversation_id: task.conversation_id } : {}),
      ...(message ? { message } : {}),
      ...(reason ? { reason } : {}),
      ...(proof?.business_result ? { business_result: proof.business_result } : {}),
      created_at: new Date(this.now()).toISOString(),
      updated_at: new Date(this.now()).toISOString(),
      attempts: 0,
    };
    this.state.seen[eventId] = this.now();
    // 只有属于这条对话的任务才能成为它的「最近一轮」。上面 _observeTask 已经
    // 挡住了跨对话任务推进锚点，这里再挡一次：_record 也可能被别的路径调用，
    // 而 last_task_id 会被弹窗拿来显示「最近一条回传」、也会被 _realWorkFor 当作
    // 「这个会话有真实工作」的证据。让别的对话的任务占住它，等于替用户认领了
    // 一段没发生过的工作。
    if (!task.chatgpt_conversation_id
      || task.chatgpt_conversation_id === binding.chatgpt_conversation_id) {
      binding.last_task_id = task.id;
    }
    binding.updated_at = new Date(this.now()).toISOString();
    const events = Object.values(this.state.events).sort((a, b) => a.created_at.localeCompare(b.created_at));
    for (const stale of events.slice(0, Math.max(0, events.length - 2000))) delete this.state.events[stale.event_id];
    const seenEntries = Object.entries(this.state.seen).sort((a, b) => Number(a[1]) - Number(b[1]));
    for (const [staleId] of seenEntries.slice(0, Math.max(0, seenEntries.length - 10_000))) delete this.state.seen[staleId];
    this._persist();
    return true;
  }

  /**
   * 一条有界的补充回传：此前的迟到回传明确写着「没有登记交付物」，现在真实
   * 产物已收集并可读。只排队一条，正文如实说明这是补充、并指向同一任务的
   * late_completion；不改旧事件，不碰草稿，不跨绑定。
   */
  _recordLateSupplement(binding, task, supplementId, priorEventId) {
    const late = task.aionui_status?.late_completion || {};
    const review = this.manager?.agentLoop?.reviewModeFor?.(task.id) === 'chatgpt';
    const renderFacts = {
      agent: task.agent || null,
      targetType: task.target_type || null,
      issueIdentifier: task.multica_issue_identifier || null,
      runId: task.multica_run_id || null,
      conversationId: task.accepted_native_conversation_id || task.conversation_id || null,
      goal: (typeof task.goal === 'string' && task.goal.trim())
        || (typeof task.prompt === 'string' ? task.prompt : null),
      artifacts: Array.isArray(late.artifacts) ? late.artifacts : [],
      parentTaskId: task.parent_id || null,
      review,
    };
    const message = review || !this._extensionSupportsCompact(binding.chatgpt_conversation_id)
      ? createReturnMessage(binding.project_key, task.id, null, renderFacts)
      : createCompactReturnMessage(binding.project_key, task.id, null, {
        ...renderFacts,
        // 补充回传的关键信息是「交付物现在可读了」：结果行先说清补充了几份
        // （自然一句话，清单仍在 get_task），再带上迟到结果陈述。
        summary: [
          Array.isArray(late.artifacts) && late.artifacts.length > 0
            ? `本条为交付物补充回传：${late.artifacts.length} 个文件已收集并可通过 get_task 读取。`
            : null,
          typeof late.summary === 'string' ? late.summary : '',
        ].filter(Boolean).join(' '),
      });
    this.state.events[supplementId] = {
      event_id: supplementId,
      chatgpt_conversation_id: binding.chatgpt_conversation_id,
      project_key: binding.project_key,
      task_id: task.id,
      status: 'queued',
      reason: 'late_supplement_with_artifacts',
      supplements_event_id: priorEventId,
      late_completion_generation: [task.accepted_native_turn_id || '', task.accepted_native_msg_id || '',
        late.anchored_at || ''].join('\0'),
      binding_id: binding.binding_id || bindingIdFor(binding.chatgpt_conversation_id, binding.aionui_conversation_id),
      binding_revision: Number.isInteger(binding.binding_revision) ? binding.binding_revision : 0,
      ...(task.agent ? { agent: task.agent } : {}),
      ...(task.conversation_id ? { conversation_id: task.conversation_id } : {}),
      message,
      created_at: new Date(this.now()).toISOString(),
      updated_at: new Date(this.now()).toISOString(),
      attempts: 0,
    };
    this.state.seen[supplementId] = this.now();
    this._persist();
    return true;
  }

  /**
   * 续派因果：新任务如果声明了 parent_task_id，就在父任务那条回传事件上记下
   * 「这条回传之后派发了哪一轮」。
   *
   * 需求要求能回答「新任务是否由这一轮回复续派」。只记 task.parent_id 不够：
   * 要看的是**哪条回传**引出了它，这样 ChatGPT 回复、回传事件、下一轮任务三者
   * 才连得上。这一步只加字段，不改任何事件状态。
   */
  _linkContinuation(task) {
    const parentId = task?.parent_id;
    if (!parentId || typeof parentId !== 'string') return;
    // 只有「同一条协作链」的续派才算数：父任务必须属于同一个 ChatGPT 对话。
    // 缺了这道校验，任何任务只要把 parent_id 填成别人的任务，就能被记成那条
    // 回传的续派——2026-11-23 实测过：一条派到 6afd065a 的探针把
    // parent_id 指向 6afe5581 的第三轮，第三轮的回传就被登记成「引出了探针」。
    // 因果链是给人和 ChatGPT 判断「协作是否真的在往下走」用的，不能靠调用方
    // 自报就成立。
    const parentTask = this.manager?.store?.get?.(parentId) || null;
    const parentChat = parentTask?.chatgpt_conversation_id || null;
    const childChat = task?.chatgpt_conversation_id || null;
    if (parentChat && childChat && parentChat !== childChat) return;
    let changed = false;
    for (const event of Object.values(this.state.events)) {
      if (event.task_id !== parentId) continue;
      const ids = Array.isArray(event.continuation_task_ids) ? event.continuation_task_ids : [];
      if (ids.includes(task.id)) continue;
      event.continuation_task_ids = [...ids, task.id].slice(-20);
      event.updated_at = new Date(this.now()).toISOString();
      changed = true;
    }
    if (changed) this._persist();
  }

  _observeTask(task, { startupReplay = false } = {}) {
    // 被明确抑制的任务不产生任何回传。放最前面：连 presence 自动绑定都不要
    // 因为一条不该存在的探针任务而发生。
    if (this.state.suppressed_tasks?.[task.id]) return;
    this._autoBindPresence(task);
    this._consumeUserTurn(task);
    this._linkContinuation(task);
    for (const binding of Object.values(this.state.bindings)) {
      if (binding.status === 'removed' || task.conversation_id !== binding.aionui_conversation_id) continue;
      // 目标类型必须一致。mika 绑定的那一格装的是 issue ID，AionUi 绑定的那一格
      // 装的是会话号；两者恰好撞号时，不做这一步就会把一条原生会话的任务算到
      // mika 绑定上（或者反过来），连带改写它的 project_key 与锚点。
      const bindingIsMika = binding.identity?.target_type === MIKA_TARGET;
      if (bindingIsMika !== isMikaTask(task)) continue;
      if (startupReplay) {
        const bindingAt = timestamp(binding.created_at);
        const taskChangedAt = timestamp(task.updated_at || task.finished_at || task.created_at);
        if (!bindingAt || !taskChangedAt || taskChangedAt <= bindingAt) continue;
        // 启动重放的目的是「补上因为进程中断而没记下来的回传」，不是「按今天的
        // 判定把历史任务重算一遍」。事件 ID 里含 outcome，而结果判定（比如
        // 写入被拒的识别）会随版本变化——重算就会生成新 ID、绕过 seen 去重，
        // 把一条早就投递过的回传再发一次到用户的真实对话里。
        // 所以：这条任务已经有投递成功的回传，就不再重放它。
        if (this._eventsFor(binding.chatgpt_conversation_id)
          .some((event) => event.task_id === task.id && event.status === 'sent')) continue;
      }
      // 手工绑定、以及扩展里“在此项目新开会话”的绑定都没有锚点任务，它们的
      // project_key 是 Bridge 按项目名推导的；ChatGPT 真正提交时用的是它自己
      // 的 project_key。会话 ID 已经是更强的约束（只有该 AionUi 会话的任务才
      // 会走到这里），所以无锚点绑定在第一条任务上采纳真实 project_key，
      // 且只发生一次；有锚点的绑定仍要求完全一致。
      const anchorless = binding.anchor_task_id === null || binding.anchor_task_id === undefined;
      if (anchorless && PROJECT_RE.test(task.project_key || '')) {
        binding.project_key = task.project_key;
        binding.updated_at = new Date(this.now()).toISOString();
        this._persist();
      }
      if (task.project_key !== binding.project_key) {
        this._record(binding, task, 'needs_attention', 'project_mismatch');
        continue;
      }
      if (task.backend !== 'aionui') continue;
      if (!isMikaTask(task) && task.accepted_native_conversation_id !== binding.aionui_conversation_id) continue;
      // mika 任务在 AionUi 侧没有会话，归属改由 issue 核对：只有跑在绑定那条
      // issue 上的任务才算这条对话的工作。
      if (isMikaTask(task) && (task.multica_issue_id || task.conversation_id) !== binding.aionui_conversation_id) continue;
      // 任务自带来源对话、而且不是这条对话：它跑在同一个原生会话里，但发起方
      // 是另一条 ChatGPT 对话（典型是派发身份解析选错了目标）。这种任务不能改写
      // 本绑定的锚点与「最近一轮」，否则一条被错派的任务会把用户真实对话的工作
      // 状态顶掉——锚点还决定回传的上一轮连续性和身份补种，污染会一直传下去。
      // 它自己的回传由它那份绑定负责，这里只跳过推进。
      if (typeof task.chatgpt_conversation_id === 'string' && task.chatgpt_conversation_id
        && task.chatgpt_conversation_id !== binding.chatgpt_conversation_id) continue;
      const anchoredTask = this.manager.store.get(binding.anchor_task_id);
      const taskCreatedAt = timestamp(task.created_at || task.started_at || task.updated_at);
      const anchorCreatedAt = timestamp(anchoredTask?.created_at || anchoredTask?.started_at || anchoredTask?.updated_at);
      const taskIsLaterAnchor = taskCreatedAt > anchorCreatedAt
        || (taskCreatedAt === anchorCreatedAt && task.status === 'queued');
      if (task.id !== binding.anchor_task_id && taskIsLaterAnchor) {
        binding.anchor_task_id = task.id;
        binding.updated_at = new Date(this.now()).toISOString();
        this._persist();
      }
      const proof = completionProof(task, binding);
      if (proof.eligible) {
        this._record(binding, task, 'queued', proof.business_result?.code || null, proof);
        continue;
      }
      const reportable = ['failed', 'needs_input', 'interrupted', 'cancelled', 'timeout'].includes(task.status)
        || task.status === 'completed'
        || proof.reason === 'waiting_confirmation';
      if (reportable) this._record(binding, task, 'needs_attention', proof.reason || task.status);
    }
  }

  /**
   * 解析并校验绑定请求。
   *
   * 扩展只需要传两个字段：哪条 ChatGPT 对话、哪条 AionUi 会话。`project_key`
   * 是 Bridge 内部的路由位，必须由 Bridge 自己从 AionUi 元数据推导——让前端传
   * 就等于让前端决定任务进哪个项目，而前端根本没有权威来源。
   *
   * 历史客户端仍会带 `project_key` 和 `anchor_task_id`。两者都接受，但只当
   * 校验条件：给了就必须与真实情况一致，否则拒绝，绝不「以请求为准」。这样
   * 旧调用方不会因为升级被无声改道，新调用方也不必知道这些内部字段。
   */
  _bindingFrom(body) {
    const chatId = body?.chatgpt_conversation_id;
    const aionuiConversationId = body?.aionui_conversation_id;
    const anchorTaskId = body?.anchor_task_id;
    const requestedProjectKey = body?.project_key;
    const hasAnchor = anchorTaskId !== undefined && anchorTaskId !== null && anchorTaskId !== '';
    if (!validConversationId(chatId) || !validAionConversationId(aionuiConversationId)
      || (hasAnchor && !TASK_RE.test(anchorTaskId))) {
      throw Object.assign(new Error('invalid_binding'), { statusCode: 400 });
    }
    let projectKey = null;
    if (requestedProjectKey !== undefined && requestedProjectKey !== null && requestedProjectKey !== '') {
      let normalized;
      try { normalized = normalizeProjectKey(requestedProjectKey); } catch {}
      if (normalized !== requestedProjectKey) {
        throw Object.assign(new Error('invalid_project_key'), { statusCode: 400 });
      }
      projectKey = requestedProjectKey;
    }
    // 执行目标：缺省是 AionUi 会话（旧客户端的语义）。`target_type: 'mika'`
    // 时 `aionui_conversation_id` 这一格装的是 Multica issue ID——字段复用是
    // 有意的，让绑定结构、扩展、BridgeWatch 的形状保持一致。
    const requestedTarget = typeof body?.target_type === 'string' ? body.target_type.trim().toLowerCase() : null;
    if (requestedTarget !== null && !['mika', 'aionui', 'codex', 'claude'].includes(requestedTarget)) {
      throw Object.assign(new Error('invalid_target_type'), { statusCode: 400 });
    }
    if (requestedTarget === 'mika') {
      // mika 绑定没有 AionUi 锚点任务可借（锚点任务是 AionUi 原生会话的证据）。
      // 传了就说明调用方对目标的理解与 Bridge 不一致，拒绝而不是忽略。
      if (hasAnchor) throw Object.assign(new Error('invalid_binding'), { statusCode: 400 });
      return {
        chatId, projectKey, aionuiConversationId, anchorTaskId: null, task: null, targetType: 'mika',
      };
    }
    if (!hasAnchor) {
      return { chatId, projectKey, aionuiConversationId, anchorTaskId: null, task: null, targetType: null };
    }
    const task = this.manager.store.get(anchorTaskId);
    if (!task || task.backend !== 'aionui'
      || task.conversation_id !== aionuiConversationId
      || task.accepted_native_conversation_id !== aionuiConversationId
      || (projectKey !== null && task.project_key !== projectKey)) {
      throw Object.assign(new Error('anchor_task_identity_mismatch'), { statusCode: 409 });
    }
    return {
      chatId, projectKey: projectKey ?? task.project_key, aionuiConversationId, anchorTaskId, task, targetType: null,
    };
  }

  /**
   * 一条 AionUi 会话现在能不能作为绑定目标。列表与绑定共用这一个判据。
   *
   * 过去两处各写一套：列表要求「必须有所属项目」，绑定不要求。同一条会话在
   * 弹窗里灰掉、直接调接口却能绑上。更糟的是列表那边只要任务历史里有这条
   * 会话的锚点，就跳过 Agent 和目录检查——历史证明不了「现在还能用」，而目录
   * 授权和 Agent 归属是会变的。
   *
   * 现在的判据只看此刻真实、可核验的三件事，顺序固定（列表和报错都按这个顺序）：
   *   1. Agent 是 Bridge 能派发的原生 Agent（codex / claude）；
   *   2. 会话自己带着工作目录（AionUi 元数据，不猜）；
   *   3. 该目录已在 Bridge 允许的根目录内。
   *
   * 不再要求「所属项目」：侧边栏只给有可见会话的项目分组，普通聊天分组里的
   * 会话照样是完整、合法的原生会话，绑定与派发都按会话自己的身份走。
   */
  _bindability(entry, project = null) {
    const workspace = entry?.workspace || project?.workspace || null;
    const agent = entry?.backend || null;
    let reason = null;
    // mika 目标不走 AionUi 那套判据：它没有侧边栏会话、没有 AionUi Agent。
    // 它要证明的是另一组事实——见 _mikaBindability。这里只是把入口分开，
    // 免得为了「agent 必须是 codex/claude」这条把它误判成不可派发。
    if (isMikaTask(entry)) {
      return this._mikaBindability(entry);
    }
    if (!['codex', 'claude'].includes(agent)) reason = 'agent_not_supported';
    else if (!workspace) reason = 'workspace_unknown';
    else if (!isWorkspaceAllowed(this.cfg, path.resolve(workspace))) reason = 'workspace_not_allowed';
    return {
      dispatchable: reason === null,
      reason,
      agent,
      workspace,
      projectKey: conversationProjectKey(project, entry),
    };
  }

  /**
   * mika 目标能不能作为绑定目标。
   *
   * 需要证明三件事，顺序固定（与 AionUi 那套同样「列表和绑定时用同一个函数」）：
   *
   *   1. 一个执行目录，且它在 Bridge 的允许根目录内——派发正文与 artifacts
   *      都落在这个目录，形状与 AionUi 的会话工作目录一致；
   *   2. Multica CLI 已配置——没配置的 Bridge 根本无法把一个 run 跑起来，
   *      这时候允许用户绑定，只会让每条任务都在提交时失败；
   *   3. issue 归属已核验（`entry.multica`）——由绑定时对 CLI 的实查证明，
   *      不是从名字推断。列表阶段给的是「已知的」那些，没有就如实报
   *      issue_unverified，而不是猜一个。
   */
  _mikaBindability(entry) {
    const workspace = entry?.workspace || null;
    let reason = null;
    if (!workspace) reason = 'workspace_unknown';
    else if (!isWorkspaceAllowed(this.cfg, path.resolve(workspace))) reason = 'workspace_not_allowed';
    else if (this.manager?.multica?.configured !== true) reason = 'multica_not_configured';
    else if (!entry?.multica?.issue_id) reason = 'multica_issue_unverified';
    return {
      dispatchable: reason === null,
      reason,
      agent: MIKA_TARGET,
      target_type: MIKA_TARGET,
      workspace,
      projectKey: entry?.project_key || entry?.multica?.project_key || null,
      ...(entry?.multica?.issue_id ? { issue_id: entry.multica.issue_id } : {}),
    };
  }

  /**
   * 绑定一条 Multica issue 作为 mika 目标时，用 CLI 核验它真的存在、真的属于
   * 本工作区，并把核验结论写成绑定身份。
   *
   * 为什么必须实查而不是信请求：请求来自浏览器扩展，它没有权威来源。一条
   * 拼错一位的 issue ID 如果被落进绑定，之后每条任务都会往一条不存在的 issue
   * 派发，而扩展那边看起来「绑定成功」。
   */
  async _verifyMikaIssue(issueId, { workspace = null, projectKey = null, workspaceId = null } = {}) {
    const { client } = await this._mikaResolveWorkspace(workspaceId);
    let issue;
    try {
      issue = await client.getIssue(issueId);
    } catch (err) {
      if (err?.code === 'issue_not_found') {
        throw Object.assign(new Error('multica_issue_not_found'), { statusCode: 404 });
      }
      // 读不到 ≠ 不存在。503 让用户重试，而不是写一条无法核验的绑定。
      throw Object.assign(new Error('multica_unavailable'), {
        statusCode: 503,
        payload: { reason: err?.code || 'multica_unavailable' },
      });
    }
    // 工作区归属：CLI 是按 `--workspace-id` 执行的，所以它看得到的 issue 必然
    // 属于该工作区。仍然核对一次，防止 profile 指向了别的工作区而 CLI 静默
    // 返回了那边的数据。
    const issueWorkspace = issue?.workspace_id || null;
    if (issueWorkspace && client.workspaceId && issueWorkspace !== client.workspaceId) {
      throw Object.assign(new Error('multica_issue_wrong_workspace'), { statusCode: 409 });
    }
    let resolvedWorkspace = workspace ? path.resolve(workspace) : null;
    if (!resolvedWorkspace) {
      // 没指定目录时用一个稳定的默认：Bridge 的默认工作目录。不拿 issue 上
      // 的任意文本当路径——那会让绑定把任务派进一个谁也没授权的目录。
      resolvedWorkspace = path.resolve(this.cfg.defaultWorkspace);
    }
    if (!isWorkspaceAllowed(this.cfg, resolvedWorkspace)) {
      throw Object.assign(new Error('workspace_not_allowed'), {
        statusCode: 409,
        payload: { reason: 'workspace_not_allowed', workspace: resolvedWorkspace },
      });
    }
    const issueProjectId = issue?.project_id || null;
    // 项目也要核验一次（绑定期的成本，派发期零成本）。两条不同的失败要分开：
    // 项目被明确删掉了，绑定就不成立；只是此刻读不到（daemon 抖、超时）就不该
    // 让用户绑不上——issue 归属已经证明过了，项目只是归类用的路由位。
    let projectVerified = true;
    let projectNote = null;
    if (issueProjectId && typeof client.getProject === 'function') {
      try {
        await client.getProject(issueProjectId);
      } catch (err) {
        if (err?.code === 'project_not_found') {
          throw Object.assign(new Error('multica_project_not_found'), {
            statusCode: 409,
            payload: { project_id: issueProjectId },
          });
        }
        projectVerified = false;
        projectNote = err?.code || 'project_unverified';
      }
    }
    // 项目路由位：优先用调用方给的，其次用 issue 自己的项目，最后用 issue 标识。
    // 与 AionUi 侧一样，这是 Bridge 内部的路由位，由 Bridge 推导而不是前端决定。
    // mika 用自己的前缀：`aionui-project-` 前缀会让读侧误以为这是一条 AionUi
    // 项目路由位，排查时找不到对应的侧边栏分组。
    const derivedKey = projectKey
      || (issueProjectId
        ? mikaProjectKey(issueProjectId)
        : mikaProjectKey(issueId));
    return {
      issue,
      workspace: resolvedWorkspace,
      derivedKey,
      project: {
        project_id: issueProjectId,
        verified: projectVerified,
        ...(projectNote ? { note: projectNote } : {}),
      },
      identity: {
        backend_type: MIKA_TARGET,
        agent_id: null,
        native_conversation_id: issueId,
        target_type: MIKA_TARGET,
        workspace: resolvedWorkspace,
        multica: {
          issue_id: issue?.id || issueId,
          workspace_id: issueWorkspace || client.workspaceId || null,
          project_id: issueProjectId,
          issue_identifier: issue?.identifier || null,
        },
        verified_from: 'multica_cli',
        verified_at: new Date(this.now()).toISOString(),
      },
    };
  }

  /**
   * 用 AionUi 侧边栏核验「这条会话真的存在、真的能接任务」，并带回它的项目。
   *
   * 会话不在侧边栏里（已删除、已归档、或此刻读不到）时一律拒绝：绑到界面上
   * 不存在的目标，用户会在 AionUi 里找不到这条任务，回传也没有落点。侧边栏
   * 整体不可用时同样拒绝——宁可让用户重试，也不写一条无法验证的绑定。
   *
   * 能不能绑只由 `_bindability` 决定，和列表逐条用的是同一个函数。
   *
   * 返回的 `derivedKey` 是唯一权威的项目路由位；调用方传的 `project_key` 只
   * 用于比对，不一致就说明请求方对目标的理解与 AionUi 不一致，必须拒绝。
   */
  async _verifySidebarConversation(aionuiConversationId, requestedProjectKey = null) {
    const sidebar = await this._sidebar();
    if (!sidebar.available) throw Object.assign(new Error('aionui_directory_unavailable'), { statusCode: 503 });
    const entry = sidebar.conversations.find((item) => item.id === aionuiConversationId);
    if (!entry) throw Object.assign(new Error('aionui_conversation_not_found'), { statusCode: 404 });
    if (entry.team_id || (sidebar.teams || []).some((team) =>
      (team.member_conversation_ids || []).includes(aionuiConversationId))) {
      throw Object.assign(new Error('aionui_conversation_is_team_member'), { statusCode: 409 });
    }
    const project = sidebar.projects.find((item) => item.project_id === entry.project_id) || null;
    const verdict = this._bindability(entry, project);
    if (!verdict.dispatchable) {
      throw Object.assign(new Error('aionui_conversation_not_dispatchable'), {
        statusCode: 409,
        // 原因随错误一起回给调用方：弹窗要能说清是 Agent 不支持、没有目录，
        // 还是目录没授权，而不是一句「不能接收任务」。
        payload: { reason: verdict.reason, agent: verdict.agent, workspace: verdict.workspace },
      });
    }
    const derivedKey = verdict.projectKey;
    if (requestedProjectKey !== null && requestedProjectKey !== derivedKey) {
      throw Object.assign(new Error('project_key_mismatch'), { statusCode: 409 });
    }
    return { entry, project, derivedKey };
  }

  // 绑定一个已存在的 AionUi 会话时，同时把它写进项目会话映射，
  // 这样 ChatGPT 之后用同一个 project_key 调用 submit_task 会直接复用它，
  // 而不是又新建一个会话。
  //
  // 映射被同一项目下的另一个会话占着时，绑定本身可以成立（历史回传仍按会话 ID
  // 走），但必须把路由结果如实告诉调用方：接下来的任务会进那个会话，不会进这个。
  // 过去这里直接吞掉失败原因，弹窗显示“已绑定”，实际永远收不到回传。
  /**
   * 找出一个 AionUi 会话真实跑过的任务；没有就返回 null。
   *
   * 不能用路由位上的 `task_id` 判断：显式绑定（用户在弹窗里选一个已有会话）
   * 写进去时 `task_id` 恒为 null，之后哪怕它跑过几十个任务也不会回填。
   * 拿它当“没跑过”的证据，会把一个正在干活的会话静默让给别的对话。
   * 所以看任务历史和绑定上记录的真实任务。
   *
   * 绑定上记的任务 ID 还要再核对一次归属：历史版本的换绑路径会把上一个目标的
   * `last_task_id` 搬到新绑定上（已在 `_carriedLastTask` 修掉），磁盘上仍然
   * 留着那样的记录。只信「任务自己说它跑在这个会话里」的那些，否则一个从没
   * 干过活的空会话会被这条陈旧记录挡住整条路。
   */
  _realWorkFor(conversationId) {
    if (typeof conversationId !== 'string' || !conversationId) return null;
    const ranHere = (task) => Boolean(task)
      && task.target_type !== MIKA_TARGET
      && (task.conversation_id === conversationId || task.accepted_native_conversation_id === conversationId);
    for (const task of this.manager.store?.all?.() || []) {
      if (ranHere(task)) return task.id || 'unknown';
    }
    const recorded = (taskId) => {
      if (!taskId) return false;
      const task = this.manager.store?.get?.(taskId);
      // 任务记录读不到时（老任务已被清理）只能信绑定上的 ID：那是唯一剩下的
      // 线索，比直接判成「没干过」再让别人接管更保守。
      return task ? ranHere(task) : true;
    };
    for (const binding of Object.values(this.state.bindings || {})) {
      if (binding?.aionui_conversation_id !== conversationId) continue;
      if (binding?.identity?.target_type === MIKA_TARGET) continue;
      if (recorded(binding.anchor_task_id)) return binding.anchor_task_id;
      if (recorded(binding.last_task_id)) return binding.last_task_id;
    }
    return null;
  }

  _conversationHasRealWork(conversationId) {
    return this._realWorkFor(conversationId) !== null;
  }

  /**
   * 决定新绑定能继承上一代绑定的哪个「最近任务」。
   *
   * 只有目标会话没变时才有意义：换绑到另一个会话后沿用旧任务 ID，等于给一个
   * 全新/别的会话写上一条它从没跑过的任务。`_realWorkFor` 会拿这个字段判断
   * 「这个会话跑过真实任务」，于是一条继承来的 ID 会让**空会话**看起来在干活：
   * 它自己会被标成「已被另一条对话占用」，还会把整个项目的路由位挡住。
   */
  _carriedLastTask(previous, conversationId, fallback = null) {
    if (previous && previous.aionui_conversation_id === conversationId
      && typeof previous.last_task_id === 'string' && previous.last_task_id) {
      return previous.last_task_id;
    }
    return fallback;
  }

  /**
   * 把用户显式选定的会话登记下来。
   *
   * 登记本身几乎不会失败：一个项目允许多条同 Agent 的会话并存，不同 ChatGPT
   * 对话各绑一条是正常用法。唯一仍然拒绝的是「这条会话已经属于另一个项目」。
   *
   * 项目默认位（`project_key`+`workspace`+`agent` 那一格）是另一件事，`slotOutcome`
   * 如实说明它的去向：
   *
   *   · `owned`/`reused`：默认位现在就是这条会话；
   *   · `moved`：默认位原来指向一条已经没有任何对话在用的会话，让给了这次选择；
   *   · `kept_other`：默认位仍在给另一条仍有对话在用的会话服务，本次登记不碰它。
   *
   * 后两种情况下，这条对话的任务照样进它自己绑的会话——派发以绑定为准，项目
   * 默认位只服务「只给 project_key、不给会话」的复用请求。
   */
  _bindProjectSession({ projectKey, entry, project, takeover = false, chatId = null }) {
    const workspace = entry.workspace || project?.workspace || null;
    const agent = entry.backend || null;
    if (!workspace || !['codex', 'claude'].includes(agent)) {
      return { ok: false, reason: 'conversation_not_reusable' };
    }
    if (typeof this.manager.store?.bindExplicitProjectSession !== 'function') {
      return { ok: false, reason: 'project_session_store_unavailable' };
    }
    try {
      const result = this.manager.store.bindExplicitProjectSession({
        projectKey,
        workspace: path.resolve(workspace),
        agent,
        conversationId: entry.id,
        takeover,
        // 默认位让不让，看那条会话还有没有活着的 ChatGPT 绑定。有就说明另一个
        // 对话仍靠它派发，让开只会把那个对话的复用路径改掉。没有则是解绑后留下
        // 的历史记录，不该永远占着这个位置。
        hasLiveBinding: (conversationId) => Object.values(this.state.bindings || {}).some((binding) =>
          binding?.status !== 'removed'
          && binding?.aionui_conversation_id === conversationId
          && binding?.chatgpt_conversation_id !== chatId),
        // 只有“真跑过任务”的占位才不允许让位。判断放在 Bridge 这一层，
        // 因为只有这里同时看得到任务历史和绑定记录。
        hasRealWork: (conversationId) => this._conversationHasRealWork(conversationId),
      });
      if (result?.ok) {
        return {
          ok: true,
          workspace,
          agent,
          slot_outcome: result.slot_outcome || null,
          ...(result.replaced?.conversation_id
            ? { replaced_conversation_id: result.replaced.conversation_id } : {}),
        };
      }
      return {
        ok: false,
        reason: result?.reason || 'conflict',
        // 真正冲突时（这条会话已经属于另一个项目），把占着的那条如实回传。
        ...(result?.session?.conversation_id
          ? { routed_to_conversation_id: result.session.conversation_id } : {}),
        ...(result?.session?.conversation_id
          && this._realWorkFor(result.session.conversation_id)
          ? { occupied_by_task_id: this._realWorkFor(result.session.conversation_id) } : {}),
      };
    } catch {
      return { ok: false, reason: 'project_session_store_error' };
    }
  }

  async _pair(req, res, origin, cors) {
    if (origin !== this.extensionOrigin || !extensionIdentity(origin)) {
      return sendJson(res, 403, { error: 'legacy_pairing_origin_rejected' }, cors);
    }
    const body = await readJson(req);
    const pair = readJsonSafe(this.files.pairing, null);
    if (!pair || pair.used || pair.expires_at <= this.now()
      || typeof body.code !== 'string' || !safeEqual(digest(body.code), pair.code_hash)) {
      return sendJson(res, 401, { error: 'pairing_rejected' }, cors);
    }
    const deviceToken = crypto.randomBytes(32).toString('base64url');
    atomicWriteJson(this.files.pairing, { ...pair, used: true, used_at: new Date(this.now()).toISOString() });
    this._saveDeviceToken(origin, deviceToken, { replace: false });
    return sendJson(res, 200, { ok: true, device_token: deviceToken }, cors);
  }

  _localOrigin(req) {
    const port = Number(this.localPort());
    const expectedHost = `127.0.0.1:${port}`;
    if (!Number.isInteger(port) || req.headers.host !== expectedHost) return null;
    return `http://${expectedHost}`;
  }

  _expireAuthorizations() {
    for (const [id, authorization] of this.authorizations) {
      if (authorization.expires_at <= this.now()) this.authorizations.delete(id);
    }
  }

  async _startAuthorization(req, res, cors, identity) {
    const body = await readJson(req);
    if (typeof body.verifier !== 'string' || !/^[A-Za-z0-9_-]{40,100}$/u.test(body.verifier)) {
      return sendJson(res, 400, { error: 'authorization_verifier_invalid' }, cors);
    }
    this._expireAuthorizations();
    if (this.authorizations.size >= 10) return sendJson(res, 429, { error: 'authorization_limit_reached' }, cors);
    const requestId = crypto.randomBytes(24).toString('base64url');
    const csrfToken = crypto.randomBytes(32).toString('base64url');
    const expiresAt = this.now() + AUTHORIZATION_TTL_MS;
    this.authorizations.set(requestId, {
      extension_origin: identity.origin,
      extension_id: identity.extension_id,
      verifier_hash: digest(body.verifier),
      csrf_hash: digest(csrfToken),
      csrf_token: csrfToken,
      csrf_used: false,
      expires_at: expiresAt,
      approved: false,
      device_token: null,
    });
    const origin = this._localOrigin(req);
    if (!origin) {
      this.authorizations.delete(requestId);
      return sendJson(res, 400, { error: 'local_bridge_origin_invalid' }, cors);
    }
    return sendJson(res, 200, {
      ok: true,
      request_id: requestId,
      approval_url: `${origin}/authorize#${requestId}`,
      expires_at: new Date(expiresAt).toISOString(),
    }, cors);
  }

  _approvalRequestAllowed(req) {
    const localOrigin = this._localOrigin(req);
    return Boolean(localOrigin && req.headers.origin === localOrigin
      && req.headers['sec-fetch-site'] === 'same-origin'
      && String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json'));
  }

  async _authorizationChallenge(req, res) {
    if (!this._approvalRequestAllowed(req)) {
      return sendJson(res, 403, { error: 'authorization_approval_origin_rejected' });
    }
    const body = await readJson(req);
    const authorization = typeof body.request_id === 'string' ? this.authorizations.get(body.request_id) : null;
    if (!authorization || authorization.expires_at <= this.now() || authorization.approved || authorization.csrf_used) {
      return sendJson(res, 410, { error: 'authorization_request_expired' });
    }
    return sendJson(res, 200, {
      ok: true,
      extension_id: authorization.extension_id,
      extension_origin: authorization.extension_origin,
      csrf_token: authorization.csrf_token,
      expires_at: new Date(authorization.expires_at).toISOString(),
    }, { 'cache-control': 'no-store' });
  }

  async _authorizationDecision(req, res, decision) {
    if (!this._approvalRequestAllowed(req)) {
      return sendJson(res, 403, { error: 'authorization_approval_origin_rejected' });
    }
    const body = await readJson(req);
    const authorization = typeof body.request_id === 'string' ? this.authorizations.get(body.request_id) : null;
    if (!authorization || authorization.expires_at <= this.now() || authorization.approved
      || authorization.csrf_used || typeof body.csrf_token !== 'string'
      || !safeEqual(digest(body.csrf_token), authorization.csrf_hash)) {
      return sendJson(res, 410, { error: 'authorization_request_expired' });
    }
    authorization.csrf_used = true;
    authorization.csrf_token = null;
    if (decision === 'reject') {
      this.authorizations.delete(body.request_id);
      return sendJson(res, 200, { ok: true, rejected: true });
    }
    authorization.approved = true;
    authorization.device_token = crypto.randomBytes(32).toString('base64url');
    return sendJson(res, 200, {
      ok: true,
      approved: true,
      callback_url: `${authorization.extension_origin}/approval-complete.html#${body.request_id}`,
    });
  }

  async _completeAuthorization(req, res, cors, origin) {
    const body = await readJson(req);
    const authorization = typeof body.request_id === 'string' ? this.authorizations.get(body.request_id) : null;
    if (!authorization || authorization.expires_at <= this.now() || !authorization.approved
      || origin !== authorization.extension_origin
      || typeof body.verifier !== 'string' || !safeEqual(digest(body.verifier), authorization.verifier_hash)) {
      return sendJson(res, 401, { error: 'authorization_rejected' }, cors);
    }
    if (!authorization.device_token) return sendJson(res, 409, { error: 'authorization_already_completed' }, cors);
    const deviceToken = authorization.device_token;
    this._saveDeviceToken(origin, deviceToken);
    this.authorizations.delete(body.request_id);
    return sendJson(res, 200, { ok: true, device_token: deviceToken }, cors);
  }

  async _sidebar({ fresh = false } = {}) {
    // 用户点「刷新」时绕过侧边栏以外的缓存（项目名缓存），保证看到的是此刻的
    // AionUi 状态而不是上一次打开弹窗时的快照。`fresh` 不改变任何判定语义，
    // 只是让这一次读取真的去问 AionUi。
    if (fresh) resetProjectNameCache();
    let reason = 'unavailable';
    try {
      const result = await this.sidebarDirectory();
      if (result && result.available === true
        && Array.isArray(result.conversations) && Array.isArray(result.projects)) {
        // 供同步的派发解析器使用：只当作身份字段的来源，不参与任何「要不要派」的
        // 判断。读不到就保留上一份快照；从未读到过就是空数组，解析器会把
        // 没有侧边栏身份、也没有落盘身份的绑定判成无法确认。
        this._sidebarCache = result.conversations;
        await this._refreshIdentityCache();
        this._backfillIdentities();
        return result;
      }
      // 目录模块已经区分了「没配对」和「AionUi 拒绝了这份凭据」。原因要一路
      // 带到弹窗，否则两种情况都只能显示同一句「读不到侧边栏」。
      if (typeof result?.reason === 'string' && result.reason) reason = result.reason;
    } catch {}
    // 侧边栏整个读不到时也要补详情快照：归档会话的绑定同样需要身份，
    // 否则读一次失败就把一条好绑定降级成「无法确认」。
    await this._refreshIdentityCache();
    await this._backfillIdentities();
    return { available: false, reason, projects: [], conversations: [] };
  }

  /**
   * 为「有绑定、但侧边栏里看不见」的会话补身份快照。
   *
   * 典型情形是用户把会话归档了：`/api/sidebar` 只列界面上可见的会话，归档之后
   * 就查不到，但会话本身还在、Agent 归属也没变，详情接口照样读得到。只信侧边栏
   * 会把这些绑定判成「身份无法确认」而拒绝派发——安全，但等于把用户已有的绑定
   * 弄坏了。这里用详情接口补齐，仍然只认 AionUi 元数据。
   *
   * 读不到就保留上一份快照（不把「这次没读到」当成「身份变了」）。
   */
  async _refreshIdentityCache() {
    if (typeof this.identityDirectory !== 'function') return;
    const visible = new Set((this._sidebarCache || []).map((item) => item?.id));
    const missing = [...new Set(Object.values(this.state.bindings || {})
      .filter((binding) => binding && binding.status !== 'removed'
        && validAionConversationId(binding.aionui_conversation_id)
        && !visible.has(binding.aionui_conversation_id))
      .map((binding) => binding.aionui_conversation_id))];
    const known = new Map((this._identityCache || []).map((item) => [item.id, item]));
    if (missing.length === 0) {
      this._identityCache = [];
      return;
    }
    let result;
    try {
      result = await this.identityDirectory({ conversationIds: missing });
    } catch {
      return;
    }
    if (!result || result.available !== true || !Array.isArray(result.conversations)) return;
    const next = new Map();
    for (const item of result.conversations) {
      if (!validAionConversationId(item?.id)) continue;
      next.set(item.id, item);
    }
    // 这次没读到、但上一份快照里有的，保留旧值：读失败不等于身份变了。
    for (const id of missing) {
      if (!next.has(id) && known.has(id)) next.set(id, known.get(id));
    }
    // 只保留当前仍然缺在侧边栏里的，避免快照无限增长。
    this._identityCache = [...next.values()].filter((item) => !visible.has(item.id));
    this._backfillIdentities();
  }

  /**
   * 把实时核验到的身份补写到还没有身份字段的绑定上。
   *
   * 只补 `identity`，不动 auto_submit / permission_preset / status 等任何用户选择。
   * 意义在于：解析器用的是同步快照，进程刚起来时快照还是空的；如果绑定里也
   * 没有身份，那么重启后第一条任务就会被判成「无法确认」而拒绝派发。身份来自
   * AionUi 元数据本身，落下来是如实记录，不是猜测。
   */
  _backfillIdentities() {
    const byId = new Map();
    for (const item of this._sidebarCache || []) if (item?.id) byId.set(item.id, item);
    for (const item of this._identityCache || []) if (item?.id && !byId.has(item.id)) byId.set(item.id, item);
    let changed = false;
    for (const binding of Object.values(this.state.bindings || {})) {
      if (!binding || binding.status === 'removed' || binding.identity) continue;
      const entry = byId.get(binding.aionui_conversation_id);
      if (!entry || !['codex', 'claude'].includes(entry.backend)) continue;
      binding.identity = {
        backend_type: entry.backend,
        agent_id: entry.agent_id || null,
        native_conversation_id: binding.aionui_conversation_id,
        target_type: entry.backend,
        workspace: entry.workspace || null,
        verified_from: entry.live ? 'live_detail' : 'live_sidebar',
        verified_at: new Date(this.now()).toISOString(),
      };
      changed = true;
    }
    if (changed) this._persist();
  }

  /**
   * 预热身份快照。`submit()` 是同步 API，解析器只能读缓存；进程刚起来时缓存是
   * 空的。启动时主动读一次，让第一条任务就能按真实身份解析。
   * 读失败不影响任何判定：解析器会退回绑定里已落盘的身份。
   */
  async warm() {
    await this._sidebar();
    this._backfillIdentities();
  }

  /**
   * 用户在 AionUi 里现在能看见、并且可以用来接收任务的会话。
   *
   * 唯一来源是 AionUi 桌面端自己的侧边栏（`/api/sidebar`）。它按项目分组列出
   * 当前可见的会话，服务端默认就过滤掉已归档的。旧实现把任务历史、SQLite 全量
   * 会话、空项目都拼进候选：AionUi 界面上 3 条会话，扩展里列了 66 条，其中 65
   * 条已归档、1 条已经删除。
   *
   * 三条硬规则：
   * 1. 侧边栏读不到时 `available:false` 且列表为空。不退回任务历史——「读不到」
   *    和「没有会话」是两件事，混在一起用户永远不知道该修哪里。
   * 2. Team 成员的会话不是可绑定目标，一条都不列。AionUi 界面里它们挂在 Team
   *    下面，不在普通会话列表里。
   * 3. 看得见但派不进去的会话照样列出，带 `dispatchable:false` 与原因，由弹窗
   *    灰显。丢掉它才是「界面有、扩展没有」。
   *
   * 能不能绑只由 `_bindability` 决定，绑定时用的是同一个函数；列表不额外加
   * 「必须属于某个项目」这种绑定侧没有的条件。
   *
   * 每条只给弹窗需要的字段：会话 ID、名字、Agent、项目名。`project_key` 是
   * Bridge 的内部路由键，由它在绑定时自己推导，不交给前端传。
   */
  async _conversations({ fresh = false, chatId = null } = {}) {
    if (fresh) resetProjectNameCache();
    const sidebar = await this._sidebar({ fresh });
    if (!sidebar.available) {
      return {
        available: false,
        reason: sidebar.reason || 'unavailable',
        conversations: [],
        binding: chatId ? await this._describedBinding(chatId) : null,
      };
    }

    const projects = new Map();
    for (const project of sidebar.projects) {
      if (project?.project_id && project.project_name) projects.set(project.project_id, project);
    }
    // Team 成员有两处证据：侧边栏 team 项列出的成员，以及会话自己的 extra.teamId。
    // 两者都要认——侧边栏的 team 项有时只列一部分成员。
    const teamMembers = new Set();
    for (const team of sidebar.teams || []) {
      for (const id of team.member_conversation_ids || []) teamMembers.add(id);
    }
    for (const conversation of sidebar.conversations) {
      if (conversation.team_id) teamMembers.add(conversation.id);
    }

    const anchors = this._taskAnchors();
    const conversations = [];
    const seen = new Set();
    for (const conversation of sidebar.conversations) {
      const id = conversation.id;
      if (!validAionConversationId(id) || seen.has(id) || teamMembers.has(id)) continue;
      seen.add(id);
      const project = conversation.project_id ? projects.get(conversation.project_id) || null : null;
      // 判据只有一处：`_bindability`。绑定走的是同一个函数，所以这里显示的
      // 灰显原因和真正调绑定接口时的拒绝原因必然一致。
      //
      // 历史任务锚点不参与判据。它只能证明「这条会话过去能用」，而 Agent 归属、
      // 工作目录、目录授权都可能已经变了；拿它当通行证等于跳过一次真实核验。
      // 锚点只用来补「最近一次活动的任务」这一条展示信息。
      const anchor = anchors.get(id) || null;
      const verdict = this._bindability(conversation, project);
      conversations.push({
        aionui_conversation_id: id,
        conversation_name: conversation.name,
        agent: verdict.agent,
        project_name: project?.project_name || conversation.project_name || null,
        aionui_project_id: conversation.project_id || project?.project_id || null,
        dispatchable: verdict.dispatchable,
        dispatch_reason: verdict.reason,
        // 目录没授权时把会话自己的工作目录带出去：用户在弹窗里能直接看出该授权
        // 哪个目录，而不是只看到「不在允许范围」。
        ...(verdict.reason === 'workspace_not_allowed' && verdict.workspace
          ? { workspace: verdict.workspace } : {}),
        last_run_at: conversation.modified_at
          ? new Date(conversation.modified_at).toISOString()
          : (anchor?.task.updated_at || anchor?.task.created_at || null),
        ...(anchor ? { anchor_task_id: anchor.task.id } : {}),
      });
    }
    this._markBoundElsewhere(conversations, chatId);
    conversations.sort(byRecency);
    return {
      available: true,
      reason: null,
      conversations,
      binding: chatId ? await this._describedBinding(chatId) : null,
    };
  }

  /**
   * 会话 ID → 最近一次真实跑在该会话里的任务。
   *
   * 只用来给候选补「这条会话以前跑通过」与「最近活动时间」。它不参与任何
   * 可绑定判定：历史任务证明不了此刻的 Agent 归属和目录授权，拿它当通行证
   * 等于跳过一次真实核验。也不参与「列哪些会话」——那是侧边栏的事。
   */
  _taskAnchors() {
    const anchors = new Map();
    for (const task of this.manager.store.all()) {
      // mika 任务的 `conversation_id` 装的是 issue ID，不是 AionUi 会话。
      // 混进锚点表会让一个撞号的会话被当成「最近跑过任务」，进而挡住绑定。
      if (task.target_type === MIKA_TARGET) continue;
      if (task.backend !== 'aionui' || !PROJECT_RE.test(task.project_key || '')
        || !validAionConversationId(task.conversation_id)
        || task.accepted_native_conversation_id !== task.conversation_id
        || !TASK_RE.test(task.id || '')) continue;
      let normalized;
      try { normalized = normalizeProjectKey(task.project_key); } catch {}
      if (normalized !== task.project_key) continue;
      const previous = anchors.get(task.conversation_id);
      const at = timestamp(task.created_at || task.started_at || task.updated_at);
      if (!previous || at >= previous.at) {
        anchors.set(task.conversation_id, { task, at, projectKey: task.project_key });
      }
    }
    return anchors;
  }

  /**
   * 给候选打上「已被另一条 ChatGPT 对话占着」的标记。
   *
   * 候选列表是用户做选择的地方，那里的信息和绑定结果必须一致：否则用户点了
   * 「绑定」才被告知「已经连接到另一条对话」。空占位（没跑过真实任务）可以在
   * 绑定时让位，所以只有跑过任务的才带 `blocked_by_task_id`。
   *
   * `chatId` 是发起这次读取的那条 ChatGPT 对话。它自己绑着的那条会话不是
   * 「被另一条对话占用」——把它也标成灰的，用户会看到自己当前的绑定变成
   * 不可选，而实际上那条绑定就是他自己的。所以只标别的对话的绑定。
   */
  _markBoundElsewhere(candidates, chatId = null) {
    const bound = new Map();
    for (const binding of Object.values(this.state.bindings)) {
      if (binding.status === 'removed') continue;
      // 候选列表是 AionUi 会话。mika 绑定那一格装的是 issue ID，形状不同、
      // 语义也不同，混进来只会让一个巧合撞号的会话显示成「已被占用」。
      if (binding.identity?.target_type === MIKA_TARGET) continue;
      if (chatId && binding.chatgpt_conversation_id === chatId) continue;
      bound.set(binding.aionui_conversation_id, binding);
    }
    for (const candidate of candidates) {
      const existing = bound.get(candidate.aionui_conversation_id);
      if (!existing) continue;
      candidate.bound_to_other_conversation = true;
      candidate.bound_to_conversation_id = existing.chatgpt_conversation_id;
      // 标题是扩展现场看到的 ChatGPT 页面标题。有就带上，让用户知道是「哪条
      // 对话」占着，而不是只有一个内部 ID。
      const title = this._titleFields(existing.chatgpt_conversation_id).chatgpt_conversation_title;
      if (title) candidate.bound_to_conversation_title = title;
      const realWork = this._realWorkFor(candidate.aionui_conversation_id);
      if (realWork) candidate.blocked_by_task_id = realWork;
    }
    return candidates;
  }

  // 绑定里只存 project_key / 会话 ID。名字要从 AionUi 侧边栏补，否则弹窗会一直
  // 显示内部 slug。侧边栏里没有这条会话（已归档、或此刻读不到）就退回
  // project_key 的显示名，不编造会话名。
  async _describedBinding(chatId) {
    const binding = this.state.bindings[chatId];
    // 已解除的绑定只是留档，不是还活着的连接。返回给扩展的话，它会在下次
    // presence 时把这条已删除的绑定写回本地，用户解除之后再打开对话就会
    // 「自己又绑上了」。解除就是解除。
    if (!binding || binding.status === 'removed') return null;
    // mika 绑定的 `aionui_conversation_id` 是 issue ID，AionUi 侧不存在这条
    // 会话。名字/项目名一律来自绑定自己，既不去侧边栏找一条撞号的会话顶上，
    // 也不因为 AionUi 此刻读不到就让一条健康的绑定显示成不可用。
    if (binding.identity?.target_type === MIKA_TARGET) {
      return {
        ...binding,
        project_name: displayProjectName(binding.project_key),
        conversation_name: binding.multica_issue_identifier || binding.identity?.multica?.issue_identifier || null,
        target_type: MIKA_TARGET,
        issue_identifier: binding.identity?.multica?.issue_identifier || null,
        workspace: binding.identity?.workspace || null,
        ...this._titleFields(chatId),
      };
    }
    // 走一次侧边栏：既补名字，也顺手刷新城界解析器要用的身份快照
    // （侧边栏 + 侧边栏看不见的已有绑定）。
    const sidebar = await this._sidebar();
    if (this.state.bindings[chatId] !== binding || binding.status === 'removed') return null;
    const known = (sidebar.conversations || []).find((item) => item.id === binding.aionui_conversation_id)
      || (this._identityCache || []).find((item) => item.id === binding.aionui_conversation_id)
      || null;
    // 原生会话最近活动时刻（AionUi 侧边栏的 modified_at）。用户直接在 AionUi
    // 里驱动 Agent 时不会有 Bridge 任务，这条时间戳是「Agent 正在被人工推进」
    // 的唯一证据；监控端用它把旧一轮的失败报警压成「已接管」。只在变化时落盘。
    if (Number.isFinite(known?.modified_at)) {
      const nativeActivityAt = new Date(known.modified_at).toISOString();
      if (binding.native_activity_at !== nativeActivityAt) {
        binding.native_activity_at = nativeActivityAt;
        binding.updated_at = nativeActivityAt;
        this._persist();
      }
    }
    const project = known?.project_id
      ? (sidebar.projects || []).find((item) => item.project_id === known.project_id) || null
      : null;
    return {
      ...binding,
      project_name: project?.project_name || known?.project_name || displayProjectName(binding.project_key),
      conversation_name: known?.name || null,
      ...this._titleFields(chatId),
    };
  }

  /**
   * 扩展亲眼看到的 ChatGPT 页面标题。
   *
   * 标题只有浏览器知道（标签的 `document.title` / `tab.title`），Bridge 不生成、
   * 不推断，也不拿项目名或会话名冒充它。扩展上报什么就存什么；没有就是没有，
   * 界面如实显示「未获取到标题」。
   */
  _titleFields(chatId) {
    const entry = this.state.conversation_titles?.[chatId];
    if (!entry || typeof entry !== 'object') return { chatgpt_conversation_title: null };
    const title = normalizeConversationTitle(entry.title);
    if (!title) return { chatgpt_conversation_title: null };
    return {
      chatgpt_conversation_title: title,
      chatgpt_conversation_title_observed_at: typeof entry.observed_at === 'string' ? entry.observed_at : null,
    };
  }

  /** 记录一批扩展观测到的标题。无效条目整条丢弃，不接受空标题覆盖已有值。 */
  recordConversationTitles(entries) {
    if (!Array.isArray(entries)) return { ok: false, error: 'invalid_titles' };
    const now = new Date(this.now()).toISOString();
    let changed = 0;
    for (const entry of entries.slice(0, 200)) {
      const chatId = entry?.chatgpt_conversation_id;
      if (!validConversationId(chatId)) continue;
      const title = normalizeConversationTitle(entry?.title);
      if (!title) continue;
      const previous = this.state.conversation_titles?.[chatId];
      if (previous && previous.title === title && typeof previous.observed_at === 'string'
        && Date.parse(previous.observed_at) > this.now() - 5 * 60 * 1000) continue;
      this.state.conversation_titles = this.state.conversation_titles || {};
      this.state.conversation_titles[chatId] = { title, observed_at: now, source: 'extension' };
      changed += 1;
    }
    const cutoff = this.now() - CONVERSATION_TITLE_TTL_MS;
    for (const [chatId, entry] of Object.entries(this.state.conversation_titles || {})) {
      if (!entry || Date.parse(entry.observed_at || '') < cutoff) {
        delete this.state.conversation_titles[chatId];
        changed += 1;
      }
    }
    if (changed) this._persist();
    return { ok: true, updated: changed };
  }

  /**
   * 找到一个正在这条 AionUi 会话里跑的任务。
   *
   * 「运行中」只按任务自己的状态判定，不看绑定上记的锚点：锚点是历史证据，一个
   * 已完成的任务不会因为它被记在绑定上就变成在跑。解绑不会取消任何任务，所以
   * 界面必须先告诉用户「那边还在干活」。
   */
  _runningTaskFor(conversationId) {
    if (typeof conversationId !== 'string' || !conversationId) return null;
    // 真正在跑的优先；没有在跑的才报排队中的那条。之前取到哪条算哪条，
    // queued 的任务会被下游当成「在跑」（RUIJIE-170：飞牛 R7 排队却显示执行中）。
    let pending = null;
    for (const task of this.manager.store?.all?.() || []) {
      if (!task || TASK_TERMINAL_STATUSES.has(task.status)) continue;
      if (task.conversation_id !== conversationId
        && task.accepted_native_conversation_id !== conversationId) continue;
      const row = { id: typeof task.id === 'string' ? task.id : null, status: task.status || null, task };
      if (task.status === 'running') return row;
      pending ||= row;
    }
    return pending;
  }

  /**
   * 「绑定管理」用的全量视图：只列当前有效绑定（`status === 'removed'` 一律不列），
   * 每条带上界面要显示的四件事——AionUi 会话名、Agent、ChatGPT 对话标题、自动回传
   * 状态——以及是否有任务正在跑。
   *
   * 名字和 Agent 来自 AionUi 侧边栏/详情快照，标题来自扩展上报，两者都没有就如实
   * 返回 null；不拿 project_key、会话 ID 或历史任务编一个出来。
   */
  async _bindingManagement() {
    const sidebar = await this._sidebar();
    const projects = new Map();
    for (const project of sidebar.projects || []) {
      if (project?.project_id && project.project_name) projects.set(project.project_id, project);
    }
    const known = new Map();
    for (const item of sidebar.conversations || []) if (item?.id) known.set(item.id, item);
    // 侧边栏看不见的（归档）会话仍可能有绑定，身份快照里补。
    for (const item of this._identityCache || []) if (item?.id && !known.has(item.id)) known.set(item.id, item);

    const bindings = [];
    for (const binding of Object.values(this.state.bindings || {})) {
      if (!binding || typeof binding !== 'object') continue;
      if (binding.status === 'removed') continue;
      const conversation = known.get(binding.aionui_conversation_id) || null;
      const project = conversation?.project_id ? projects.get(conversation.project_id) || null : null;
      const identity = binding.identity && typeof binding.identity === 'object' ? binding.identity : {};
      // mika 绑定的 `aionui_conversation_id` 是 Multica issue ID：AionUi 侧边栏
      // 找不到这条会话（也不该去、不能去），`agent` 只能由目标类型直接给出。
      // 过去这里只认 claude/codex，mika 绑定于是变成 `agent: null`，设置页显示
      // 「Agent 未确认」——一条完全健康的绑定看起来像没核验过。
      const mika = identity.target_type === MIKA_TARGET;
      const agent = mika ? MIKA_TARGET
        : ['claude', 'codex'].includes(identity.backend_type) ? identity.backend_type
          : ['claude', 'codex'].includes(conversation?.backend) ? conversation.backend : null;
      const running = this._runningTaskFor(binding.aionui_conversation_id);
      bindings.push({
        chatgpt_conversation_id: binding.chatgpt_conversation_id,
        aionui_conversation_id: binding.aionui_conversation_id,
        // 目标种类显式带出去：同一个 `aionui_conversation_id` 格里装的可能是
        // AionUi 会话号，也可能是 Multica issue ID，界面必须能分清。
        target_type: mika ? MIKA_TARGET
          : ['claude', 'codex'].includes(identity.backend_type) ? identity.backend_type : null,
        ...(mika ? {
          issue_identifier: identity.multica?.issue_identifier || binding.multica_issue_identifier || null,
          workspace: identity.workspace || null,
        } : {}),
        conversation_name: mika
          // mika 没有 AionUi 会话名。用 issue 标识（CWH-12）；撞号的 AionUi
          // 会话名不能顶上来，那不是这条绑定指向的东西。
          ? (identity.multica?.issue_identifier || binding.multica_issue_identifier || null)
          : (typeof conversation?.name === 'string' && conversation.name ? conversation.name : null),
        project_name: mika
          ? displayProjectName(binding.project_key)
          : (project?.project_name || conversation?.project_name || displayProjectName(binding.project_key)),
        agent,
        status: binding.status === 'paused' ? 'paused' : 'active',
        auto_submit: binding.auto_submit === true,
        permission_preset: Object.values(PERMISSION_PRESETS).includes(binding.permission_preset)
          ? binding.permission_preset : null,
        binding_id: binding.binding_id || bindingIdFor(binding.chatgpt_conversation_id, binding.aionui_conversation_id),
        binding_revision: Number.isInteger(binding.binding_revision) ? binding.binding_revision : null,
        updated_at: binding.updated_at || null,
        running_task_id: running?.id || null,
        running_task_status: running?.status || null,
        // 协同停滞判定用：用户最后一次在这条对话亲手发消息的时刻。角标用它区分
        // 「用户刚催过、ChatGPT 还在想」和「两边真的都停了」。
        last_user_turn_at: this.state.user_turns?.[binding.chatgpt_conversation_id]?.observed_at || null,
        ...this._titleFields(binding.chatgpt_conversation_id),
      });
    }
    bindings.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    return {
      // mika 目标不依赖 AionUi 侧边栏。侧边栏读不到时整块列表报 unavailable，
      // 安装页会据此说「读不到」；但只要台账里有 mika 绑定，这个原因就不能
      // 连它们一起否定。`mika_only` 让界面知道：列表里的 mika 条目是完整的。
      available: sidebar.available !== false || bindings.some((item) => item.target_type === MIKA_TARGET),
      reason: typeof sidebar.reason === 'string' ? sidebar.reason : null,
      bindings,
    };
  }

  /**
   * 当前 profile 能进的全部 Multica 工作区，以及每个工作区里的 Mika agent。
   *
   * 过去工作区与 assignee 都写死在配置里；账号换了工作区（或旧工作区被移除）
   * 之后，Bridge 带着一个进不去的 workspace id 去查，弹窗就「看不到 Mika」。
   * 现在由 CLI 实查：`workspace list` + 每个工作区的 `agent list`，按名字
   * （cfg.multica.agentName，默认 Mika）找到执行者。缓存一分钟。
   */
  async _mikaWorkspaces({ refresh = false } = {}) {
    const base = this.manager?.multica;
    if (!base || base.configured !== true) {
      return { available: false, reason: 'multica_not_configured', workspaces: [] };
    }
    const now = this.now();
    if (!refresh && this._mikaWorkspaceCache && now - this._mikaWorkspaceCache.at < 60_000) {
      return this._mikaWorkspaceCache.result;
    }
    const conf = this.cfg.multica || {};
    if (typeof base.listWorkspaces !== 'function') {
      // 旧客户端（测试桩）：只有客户端自己那一个工作区，行为与改动前一致。
      return {
        available: true,
        reason: null,
        workspaces: [{
          id: base.workspaceId || conf.workspaceId || null, name: null, slug: null, legacy: true,
          // 没实查就不断言里面有 Mika：界面上「（没有 Mika）」是个明确结论，
          // 不能由配置里的 assigneeId 推出来。
          mika_agent_id: null, mika_agent_name: null,
        }],
      };
    }
    let listed;
    try {
      listed = await base.listWorkspaces();
    } catch (err) {
      return { available: false, reason: err?.code || 'multica_unavailable', workspaces: [] };
    }
    const wanted = String(conf.agentName || 'Mika').trim().toLowerCase();
    const preferredAgent = typeof conf.targetDefaults?.assigneeId === 'string' ? conf.targetDefaults.assigneeId : null;
    const workspaces = [];
    for (const ws of listed) {
      let agent = null;
      try {
        const client = base.forWorkspace(ws.id);
        const agents = (await client.listAgents()).filter((a) => !a.archived);
        agent = agents.find((a) => a.id === preferredAgent)
          || agents.find((a) => String(a.name || '').trim().toLowerCase() === wanted)
          || null;
      } catch { /* 读不到这个工作区的 agent：照样列出，只是没有执行者 */ }
      workspaces.push({
        ...ws,
        mika_agent_id: agent?.id || null,
        mika_agent_name: agent?.name || null,
      });
    }
    const result = { available: true, reason: null, workspaces };
    this._mikaWorkspaceCache = { at: now, result };
    return result;
  }

  /**
   * 只读的工作区候选列表（id/name/slug/has_mika）。出错时返回空数组——它只
   * 用于界面上把选项摆出来，不能因为一次读取失败把错误原因覆盖成「读不到
   * 工作区列表」。刷新时也走它，缓存与 _mikaWorkspaces 共用。
   */
  async _mikaWorkspaceOptions() {
    try {
      const listing = await this._mikaWorkspaces({});
      return (listing.workspaces || []).map((ws) => ({
        id: ws.id, name: ws.name, slug: ws.slug, has_mika: Boolean(ws.mika_agent_id),
      }));
    } catch {
      return [];
    }
  }

  /**
   * 选出这次要用的工作区。顺序：请求显式指定 > 配置默认（且仍可进入）>
   * 第一个有 Mika 的工作区 > 第一个工作区。显式指定了一个不在列表里的工作区
   * 时拒绝，不悄悄换成别的——那会把任务派到用户没选的地方。
   */
  async _mikaResolveWorkspace(requested = null, { refresh = false } = {}) {
    const base = this.manager?.multica;
    if (!base || base.configured !== true) {
      throw Object.assign(new Error('multica_not_configured'), { statusCode: 503 });
    }
    const listing = await this._mikaWorkspaces({ refresh });
    const list = listing.workspaces || [];
    const want = typeof requested === 'string' && requested ? requested : null;
    let chosen = null;
    if (want) {
      chosen = list.find((ws) => ws.id === want || ws.slug === want || ws.legacy) || null;
      if (!chosen) {
        if (listing.available) {
          throw Object.assign(new Error('multica_workspace_not_found'), {
            statusCode: 409, payload: { workspace_id: want },
          });
        }
        chosen = { id: want, name: null, slug: null, mika_agent_id: null };
      }
    } else {
      const configured = this.cfg.multica?.workspaceId || null;
      chosen = list.find((ws) => ws.id === configured)
        || list.find((ws) => ws.mika_agent_id)
        || list[0]
        || null;
    }
    if (!chosen) {
      throw Object.assign(new Error(listing.reason || 'multica_workspace_unknown'), {
        statusCode: 503, payload: { reason: listing.reason || 'multica_workspace_unknown' },
      });
    }
    const client = typeof base.forWorkspace === 'function' && chosen.id ? base.forWorkspace(chosen.id) : base;
    return { workspace: chosen, client, workspaces: list };
  }

  /**
   * 可作为 Mika 执行目标的 issue 列表。
   *
   * 数据源是 Multica CLI（Bridge 是唯一持有凭据的一方）。弹窗只需要摘要：
   * 标识、标题、状态、项目名。分页由 `limit/offset` 控制，**默认只给 20 条**，
   * 不把整个工作区一次吐给弹窗；`has_more` 如实带回，界面据此提示「还有更多」。
   *
   * 已被另一条 ChatGPT 对话绑定的 issue 也列出来，但标上占用关系——那和
   * AionUi 会话的候选列表是同一套规则：能不能选由界面按占用情况决定，列表
   * 本身不隐藏事实。
   */
  async _mikaTargets({ limit = null, offset = null, workspaceId = null, refresh = false } = {}) {
    let resolved;
    try {
      resolved = await this._mikaResolveWorkspace(workspaceId, { refresh });
    } catch (err) {
      // 选中的工作区进不去时，工作区列表本身是有用的事实：界面要能把它列出来
      // 让用户改选，而不是只显示一句错误、下拉框空着。
      return {
        available: false,
        reason: err?.payload?.reason || err?.message || 'multica_unavailable',
        targets: [],
        workspaces: await this._mikaWorkspaceOptions(),
        workspace_id: workspaceId || null,
        default_workspace: path.resolve(this.cfg.defaultWorkspace),
      };
    }
    const client = resolved.client;
    const wsFields = {
      workspaces: resolved.workspaces.map((ws) => ({
        id: ws.id, name: ws.name, slug: ws.slug, has_mika: Boolean(ws.mika_agent_id),
      })),
      workspace_id: resolved.workspace.id,
      workspace_name: resolved.workspace.name || null,
      mika_agent_id: resolved.workspace.mika_agent_id || null,
    };
    const pageSize = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const skip = Math.max(Number(offset) || 0, 0);
    let listing;
    try {
      listing = await client.listIssues({ limit: pageSize, offset: skip });
    } catch (err) {
      // 读不到 ≠ 没有 issue。503 让界面说「暂时读不到 Multica」，而不是显示
      // 一个空列表让用户以为工作区里一条 issue 都没有。
      return {
        available: false,
        reason: err?.code || 'multica_unavailable',
        targets: [],
        ...wsFields,
        default_workspace: path.resolve(this.cfg.defaultWorkspace),
      };
    }
    const projectNames = await this._mikaProjectNames(client);
    const bound = new Map();
    for (const binding of Object.values(this.state.bindings || {})) {
      if (!binding || binding.status === 'removed') continue;
      if (binding.identity?.target_type !== MIKA_TARGET) continue;
      bound.set(binding.aionui_conversation_id, binding.chatgpt_conversation_id);
    }
    const targets = listing.issues.map((issue) => {
      const occupiedBy = bound.get(issue.id) || null;
      return {
        id: issue.id,
        identifier: issue.identifier || null,
        title: typeof issue.title === 'string' ? issue.title : null,
        status: issue.status || null,
        status_category: issue.status_category || null,
        project_id: issue.project_id || null,
        project_name: issue.project_id ? projectNames.get(issue.project_id) || null : null,
        updated_at: issue.updated_at || null,
        ...(occupiedBy ? {
          bound_to_conversation_id: occupiedBy,
          ...(this._titleFields(occupiedBy).chatgpt_conversation_title
            ? { bound_to_conversation_title: this._titleFields(occupiedBy).chatgpt_conversation_title }
            : {}),
        } : {}),
      };
    });
    return {
      available: true,
      reason: null,
      targets,
      has_more: listing.has_more === true,
      total: listing.total,
      limit: pageSize,
      offset: skip,
      ...wsFields,
      // 不带 workspace 绑定时任务落在哪里。界面必须把它显示出来——用户看不到
      // 目录时会默认「任务跑在 AionUi 那个会话里」，而 mika 目标根本没有会话。
      default_workspace: path.resolve(this.cfg.defaultWorkspace),
    };
  }

  /**
   * 项目 ID → 名字。建单和列目标都用它把 `project_id` 翻成人看得懂的一行字。
   *
   * 读不到就当没有名字：项目名只是显示用，不能因为一次 CLI 抖动就让整张
   * 候选表报失败。缓存一分钟，弹窗反复打开不会每次都多打一次 CLI。
   */
  async _mikaProjectNames(client) {
    const now = this.now();
    const cacheKey = client?.workspaceId || '';
    if (!this._mikaProjectCache || typeof this._mikaProjectCache.get !== 'function') this._mikaProjectCache = new Map();
    const cached = this._mikaProjectCache.get(cacheKey);
    if (cached && now - cached.at < 60_000) return cached.names;
    const names = new Map();
    if (typeof client.listProjects === 'function') {
      try {
        const projects = await client.listProjects();
        for (const project of projects) {
          if (project?.id && typeof project.title === 'string' && project.title) {
            names.set(project.id, project.title);
          }
        }
      } catch { /* 名字拿不到就用 null，不影响任何判定 */ }
    }
    this._mikaProjectCache.set(cacheKey, { at: now, names });
    return names;
  }

  /**
   * 新建一条可作为 Mika 执行目标的 issue。
   *
   * 创建参数**全部显式**，一项都不留给 CLI 默认：
   *
   *   - assignee：没有 assignee 的 issue 不会因为评论触发 run，绑上去等于每条
   *     任务都静默失败。配置里没给出就直接拒绝，不建一条注定跑不起来的 issue。
   *   - status：默认 `backlog`。被赋值的 issue 在非 backlog 状态创建会立刻触发
   *     一轮 run（赋值本身不是任务），而 backlog 只挡住「赋值触发」，人写的
   *     派发评论照样触发（这两条都在 2026-12-02 实测过）。
   *   - project / priority：按配置，可为空；给了 project 就先核验它存在。
   *   - 描述模板：写明这是从 ChatGPT 对话绑定出来的目标，写清派发方式。
   *
   * 幂等：带 `idempotency_key` 时，十分钟内同一个键只会建一条 issue。扩展在
   * 超时后重试是常态，重复建单比建单失败更难收拾（用户会看到两条一模一样的
   * 目标，却分不清绑的是哪条）。
   */
  async _createMikaTarget(body = {}) {
    const { client, workspace } = await this._mikaResolveWorkspace(body?.workspace_id || null);
    const defaults = this.cfg.multica?.targetDefaults || {};
    // 执行者按工作区自动找到的 Mika 为准；找不到时才退回配置里的 assigneeId，
    // 且只在配置默认工作区里用它——别的工作区里那个 id 根本不存在。
    const configuredWs = this.cfg.multica?.workspaceId || null;
    const isDefaultWs = workspace.legacy === true || workspace.id === configuredWs;
    const assigneeId = workspace.mika_agent_id
      || (isDefaultWs && typeof defaults.assigneeId === 'string' ? defaults.assigneeId : '');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(assigneeId)) {
      // 这不是配置错误能事后补救的场景：没有 assignee 的 issue 根本不会跑。
      // 建了它只会让用户在几条任务之后才发现「Mika 从没接过活」。
      throw Object.assign(new Error('multica_target_defaults_incomplete'), {
        statusCode: 500,
        payload: { reason: 'assignee_id_missing' },
      });
    }
    const title = typeof body?.title === 'string' ? body.title.trim().slice(0, 200) : '';
    if (!title) throw Object.assign(new Error('invalid_title'), { statusCode: 400 });
    const note = typeof body?.description === 'string' ? body.description.trim().slice(0, 4000) : '';
    const projectId = body?.project_id !== undefined && body.project_id !== null && body.project_id !== ''
      ? String(body.project_id)
      : (isDefaultWs && typeof defaults.projectId === 'string' && defaults.projectId
        ? defaults.projectId : null);
    if (projectId) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(projectId)) {
        throw Object.assign(new Error('invalid_project_id'), { statusCode: 400 });
      }
      try {
        await client.getProject(projectId);
      } catch (err) {
        if (err?.code === 'project_not_found') {
          throw Object.assign(new Error('multica_project_not_found'), {
            statusCode: 409, payload: { project_id: projectId },
          });
        }
        throw Object.assign(new Error('multica_unavailable'), {
          statusCode: 503, payload: { reason: err?.code || 'multica_unavailable' },
        });
      }
    }
    const status = typeof defaults.status === 'string' && ['backlog', 'todo'].includes(defaults.status)
      ? defaults.status : 'backlog';
    const priority = typeof defaults.priority === 'string' && defaults.priority ? defaults.priority : null;

    // 幂等键：十分钟内同一个键返回已建的那条，不再打第二次 CLI。
    const key = typeof body?.idempotency_key === 'string' && /^[A-Za-z0-9_-]{8,64}$/u.test(body.idempotency_key)
      ? body.idempotency_key : null;
    if (key) {
      const cached = this._mikaTargetCreations?.get(key);
      if (cached && this.now() - cached.at < 10 * 60 * 1000) return cached.result;
    }

    const description = [
      typeof defaults.describe === 'string' && defaults.describe ? defaults.describe : null,
      note || null,
    ].filter(Boolean).join('\n\n');

    let created;
    try {
      created = await client.createIssue({
        title,
        description,
        assigneeId,
        projectId,
        priority,
        status,
      });
    } catch (err) {
      throw Object.assign(new Error('multica_target_create_failed'), {
        statusCode: err?.temporary ? 503 : 400,
        payload: { reason: err?.code || 'multica_error', message: String(err?.message || '').slice(0, 300) || null },
      });
    }
    const issueId = created?.id || created?.issue?.id || null;
    if (typeof issueId !== 'string' || !issueId) {
      throw Object.assign(new Error('multica_target_create_unconfirmed'), { statusCode: 502 });
    }
    const projectNames = await this._mikaProjectNames(client);
    const result = {
      ok: true,
      target: {
        id: issueId,
        workspace_id: workspace.id,
        identifier: created?.identifier || created?.issue?.identifier || null,
        title: created?.title || title,
        status: created?.status || status,
        project_id: created?.project_id || projectId,
        project_name: (created?.project_id || projectId)
          ? projectNames.get(created?.project_id || projectId) || null : null,
      },
      workspace_id: workspace.id,
      // 这条 issue 现在还不能被绑定吗？能——建单本身不触发 run（backlog），
      // 绑定时会再核验一次它的归属。这里如实说明接下来会发生什么。
      default_workspace: path.resolve(this.cfg.defaultWorkspace),
    };
    if (key) {
      if (!this._mikaTargetCreations) this._mikaTargetCreations = new Map();
      this._mikaTargetCreations.set(key, { at: this.now(), result });
    }
    return result;
  }

  /**
   * 把用户在弹窗里选的权限档位落到这条绑定指向的 AionUi 会话上。
   *
   * 这是 AionUi 界面里那个「授权模式」下拉的同一个后端字段，Bridge 只是替
   * 用户点一下。用户抱怨的「在 AionUi 里能直接干、走 ChatGPT 就一条条批」
   * 根因就在这里：Bridge 建的会话 session_mode 是空的，等于走 Agent 出厂
   * 默认。
   *
   * 落不上绝不能当成已放开：返回结构会原样存进绑定并回给弹窗，用户能看到
   * 是没设上、还是设上了但要下一轮才生效。
   *
   * `exact` 只在用户在已绑定状态下主动改下拉时为 true。绑定时用的 `read` 是
   * 下限（不把用户自己调宽的会话压回去）；而他明确选「只读」时就是要收紧，
   * 包括从「全部放开」收回来。
   */
  async _applyBindingPermission(binding, { exact = false } = {}) {
    const preset = binding?.permission_preset;
    if (preset == null) return { status: 'unchanged' };
    const result = await this.applyPermission({
      store: this.permissionStore || (this.permissionStore = createPairedSessionStore()),
      conversationId: binding.aionui_conversation_id,
      preset,
      exact,
    });
    const at = new Date(this.now()).toISOString();
    if (!result?.ok) {
      return {
        status: 'not_applied',
        preset,
        reason: result?.reason || 'unknown',
        ...(result?.backend ? { backend: result.backend } : {}),
        at,
      };
    }
    if (result.retained) {
      return {
        status: 'kept_wider',
        preset,
        mode: result.mode,
        backend: result.backend,
        at,
      };
    }
    return {
      status: result.changed ? 'applied' : 'already_set',
      preset,
      mode: result.mode ?? null,
      backend: result.backend ?? null,
      ...(result.effective ? { effective: result.effective } : {}),
      at,
    };
  }

  /**
   * 只读的绑定视图，给 MCP 的 `binding_context` 用。
   *
   * 它回答的问题和「这次调用来自哪条对话」是两件事，这里刻意分开：
   *   - 有哪些绑定：直接读台账，逐条给出核验过的 Agent / 原生会话 / 工作目录 /
   *     绑定版本。这是确定的。
   *   - 这次调用来自哪条：只有 `resolve:true` 才回答，而且只报「按现有证据会
   *     推断成哪条」，并带上证据强度与推断不出来的原因。工具本身没有、也不假装
   *     有调用方对话标识。
   *
   * 全程不写盘：不消费用户输入窗口、不推进 presence、不改绑定。调用方拿它做
   * 决策，不能因为「查了一下」就改变了下一轮派发的对象。
   */
  describeBindingsForMcp({ chatgpt_conversation_id: onlyChatId = null, resolve = false } = {}) {
    const wanted = typeof onlyChatId === 'string' && onlyChatId ? onlyChatId : null;
    if (wanted && !validConversationId(wanted)) {
      return { ok: false, error: 'invalid_chatgpt_conversation_id' };
    }
    const describeOne = (binding) => {
      const identity = binding.identity && typeof binding.identity === 'object' ? binding.identity : {};
      return {
        chatgpt_conversation_id: binding.chatgpt_conversation_id,
        binding_id: binding.binding_id
          || bindingIdFor(binding.chatgpt_conversation_id, binding.aionui_conversation_id),
        binding_revision: Number.isInteger(binding.binding_revision) ? binding.binding_revision : null,
        status: binding.status || null,
        project_key: binding.project_key || null,
        agent: identity.backend_type || null,
        agent_id: identity.agent_id || null,
        conversation_id: binding.aionui_conversation_id || null,
        workspace: identity.workspace || null,
        identity_verified_from: identity.verified_from || null,
        identity_verified_at: identity.verified_at || null,
        last_task_id: binding.last_task_id || null,
        updated_at: binding.updated_at || null,
      };
    };
    const all = Object.values(this.state.bindings || {});
    const active = all.filter((binding) => binding && binding.status !== 'removed');
    const bindings = (wanted
      ? [this.state.bindings[wanted]].filter((binding) => binding && binding.status !== 'removed')
      : active
    ).map(describeOne);

    const payload = {
      ok: true,
      // 工具没有调用方身份，也不声称有。这一点必须写在返回里，否则调用方会把
      // 「列出绑定」误读成「知道我在哪条对话」。
      caller_identity: {
        available: false,
        reason: 'mcp_transport_carries_no_chatgpt_conversation_id',
      },
      bound_count: bindings.length,
      bindings,
      ...(wanted && bindings.length === 0
        ? { requested: { chatgpt_conversation_id: wanted, bound: false } }
        : {}),
    };
    if (!resolve) return payload;

    // 只读推断：与派发侧使用同一对解析器，但这里只取结论，不消费任何窗口。
    let outcome;
    try {
      const armed = typeof this.manager?.userTurnResolver === 'function' ? this.manager.userTurnResolver() : null;
      if (armed?.ambiguous === true) {
        outcome = { resolved: null, ambiguous: true, reason: armed.reason || 'several_conversations_with_recent_user_turn', candidates: armed.candidates || [] };
      } else if (armed?.unbound_caller === true) {
        // 用户刚在一条没绑定的对话里发过消息。它带着 chatgpt_conversation_id，
        // 但那是「用户在那儿说过话」，不是「那儿能派」——派发侧会拒绝。只读视图
        // 必须给同一个结论，否则调用方会把一个必然失败的派发当成已确定的目标。
        outcome = {
          resolved: null,
          reason: 'unbound_caller',
          chatgpt_conversation_id: armed.chatgpt_conversation_id || null,
        };
      } else if (armed?.chatgpt_conversation_id) {
        outcome = {
          resolved: armed.chatgpt_conversation_id,
          source: 'user_turn_window',
          confidence: armed.confidence || 'user_message_observed',
        };
      } else {
        const presence = typeof this.manager?.chatContextResolver === 'function' ? this.manager.chatContextResolver() : null;
        if (presence?.ambiguous === true) {
          outcome = { resolved: null, ambiguous: true, reason: presence.reason || 'presence_ambiguous', candidates: presence.candidates || [] };
        } else if (presence?.unbound_caller === true) {
          outcome = { resolved: null, reason: 'visible_conversation_not_bound', chatgpt_conversation_id: presence.chatgpt_conversation_id };
        } else if (presence?.chatgpt_conversation_id) {
          outcome = {
            resolved: presence.chatgpt_conversation_id,
            source: 'presence_heartbeat',
            confidence: presence.confidence || null,
          };
        } else if (active.length === 1) {
          outcome = { resolved: active[0].chatgpt_conversation_id, source: 'single_active_binding', confidence: 'weak' };
        } else if (active.length === 0) {
          outcome = { resolved: null, reason: 'no_active_binding' };
        } else {
          outcome = { resolved: null, ambiguous: true, reason: 'multiple_active_bindings_no_evidence' };
        }
      }
    } catch {
      outcome = { resolved: null, reason: 'resolver_unavailable' };
    }
    return {
      ...payload,
      resolution: {
        ...outcome,
        // 推断只影响「这一轮首派」，不改变任何绑定；调用方仍应把结论与 bindings
        // 对着看，而不是把 resolved 当成已核验的调用方身份。
        advisory_only: true,
      },
    };
  }

  /**
   * 只读：两侧全量的统一状态行，供 MCP `monitor_overview` 使用。
   *
   * 状态判定只有一份引擎——BridgeWatch（菜单栏监控）。它每 10 秒把结论发布到
   * `attention.json`，这里读同一份文件，不另写一套规则：两处显示的「在跑/停滞」
   * 必须是同一个结论，否则用户看到两个互相矛盾的数字。
   *
   * BridgeWatch 没在跑或结论过期时如实降级：仍列出绑定与目标，但状态标成
   * `unknown`（或 Bridge 自己能看到「有任务在跑」时标 `running`），并带
   * `source: 'bridge_fallback'`。绝不把「读不到」画成「空闲」。
   *
   * 返回结构稳定：每条都是对话标题、目标、目标标识、状态、依据、持续时长六件事；
   * 不塞原始台账（事件队列、审批快照、任务内部字段都不出现）。
   */
  async describeMonitorOverview() {
    const bindings = await this._monitorBindingRows();

    // BridgeWatch 发布的注意级结论。与 /v1/attention 用同一条新鲜度规则
    // （2 分钟），过期就等于没有——旧结论会被误读成现状。
    const published = this._publishedAttentionVerdicts();
    const byChat = new Map();
    for (const entry of published.conversations) {
      if (entry && typeof entry.chatgpt_conversation_id === 'string') {
        byChat.set(entry.chatgpt_conversation_id, entry);
      }
    }

    const now = this.now();
    const conversations = bindings.map((binding) => {
      const mika = binding.target_type === MIKA_TARGET;
      const chatId = binding.chatgpt_conversation_id;
      const identifier = mika
        ? firstNonEmpty(binding.issue_identifier, binding.conversation_name)
        : (binding.conversation_name || null);
      const title = firstNonEmpty(
        binding.chatgpt_conversation_title,
        // mika 没有 AionUi 会话名可借：issue 标识就是它在这侧的名字。
        mika ? (identifier ? `Issue ${identifier}` : null) : binding.conversation_name,
        binding.project_name,
        typeof chatId === 'string' ? chatId.slice(0, 8) : null,
      );

      const verdict = byChat.get(chatId) || null;
      let status;
      let statusLabel;
      let evidence;
      let since = null;
      let level = null;
      let source = 'bridgewatch';
      if (verdict) {
        level = Number.isInteger(verdict.level) ? verdict.level : null;
        status = verdict.kind || 'unknown';
        statusLabel = ATTENTION_LABELS[level] || null;
        evidence = typeof verdict.evidence === 'string' ? verdict.evidence : '';
        since = typeof verdict.since === 'string' ? verdict.since : null;
      } else if (binding.running_task_id) {
        // 没有判定引擎，但任务确实在跑。这是一条可核实的证据，不是猜测。
        source = 'bridge_fallback';
        level = 1;
        status = 'running';
        statusLabel = ATTENTION_LABELS[1];
        evidence = `Bridge 侧有任务在跑（${binding.running_task_status || '运行中'}）`;
      } else {
        source = 'bridge_fallback';
        status = 'unknown';
        statusLabel = null;
        evidence = published.available
          ? 'BridgeWatch 没有发布这条对话的结论'
          : 'BridgeWatch 未运行或结论已过期，读不到判定结果';
      }

      // 这条对话的任务其实还在本地排队（没派发、没有 started_at）：不管
      // BridgeWatch 怎么判，都不能说「执行中」。改成排队中并写明原因。
      if (binding.running_task_status === 'queued' && (status === 'running' || source === 'bridge_fallback')) {
        source = 'bridge_queue';
        level = 2;
        status = 'queued';
        statusLabel = '排队中';
        const q = binding.queue;
        const why = !q ? '等待调度'
          : q.reason === 'same_lane_busy' ? `同一项目还有任务在跑（${q.blocked_by.join('、')}）`
            : q.reason === 'earlier_task_in_lane' ? `排在同一项目更早的任务之后（${q.blocked_by.join('、')}）`
              : q.reason === 'remote_run_still_active' ? `同一项目上一轮在 Multica 上还没结束（${q.blocked_by.join('、')}）`
              : q.reason === 'global_limit' ? `全局并发已满（${q.running_total}/${q.max_concurrent}）`
                : '等待调度';
        evidence = `任务 ${binding.running_task_id} 排队中，尚未派发：${why}`;
        since = null;
      }

      if (mika && binding.running_task_status === 'running' && binding.remote_started === false
        && (status === 'running' || source === 'bridge_fallback')) {
        source = 'bridge_queue';
        level = 2;
        status = 'dispatched';
        statusLabel = '已派发';
        evidence = `任务 ${binding.running_task_id} 已发到 issue，Multica 还没有开始执行`;
        since = null;
      }

      const sinceMs = since ? Date.parse(since) : NaN;
      return {
        chatgpt_conversation_id: chatId,
        title,
        target: mika ? MIKA_TARGET : 'aion',
        target_identifier: identifier,
        status,
        status_label: statusLabel,
        evidence,
        since,
        duration_seconds: Number.isFinite(sinceMs) ? Math.max(0, Math.round((now - sinceMs) / 1000)) : null,
        attention_level: level,
        source,
        binding_status: binding.status || null,
        auto_submit: binding.auto_submit === true,
      };
    });

    // 排序与菜单一致：需要人看的在前，同级等得久的在前。没有等级的排最后。
    conversations.sort((a, b) => {
      const left = a.attention_level == null ? -1 : a.attention_level;
      const right = b.attention_level == null ? -1 : b.attention_level;
      if (left !== right) return right - left;
      return (b.duration_seconds || 0) - (a.duration_seconds || 0);
    });

    const count = (predicate) => conversations.filter(predicate).length;
    return {
      ok: true,
      generated_at: new Date(now).toISOString(),
      // 判定结论的来源：`bridgewatch` 表示六件事都齐了；`bridge_fallback`
      // 表示只读到绑定与运行中的任务。调用方据此决定要不要相信 status。
      // 没有绑定就没有可断言的结论，不因为「空集合 all() 为真」报成 bridgewatch。
      source: conversations.length > 0 && published.available
        && conversations.every((item) => item.source === 'bridgewatch')
        ? 'bridgewatch'
        : 'bridge_fallback',
      // BridgeWatch 结论本身是否新鲜。为空列表时 source 也如实说降级。
      verdict_available: published.available,
      counts: {
        total: conversations.length,
        aion: count((item) => item.target === 'aion'),
        mika: count((item) => item.target === MIKA_TARGET),
        needs_action: count((item) => item.attention_level === 5),
        blocked: count((item) => item.attention_level === 4),
        stalled: count((item) => item.attention_level === 3),
        waiting: count((item) => item.attention_level === 2),
        running: count((item) => item.attention_level === 1),
        queued: count((item) => item.status === 'queued'),
        dispatched: count((item) => item.status === 'dispatched'),
        idle: count((item) => item.attention_level === 0),
        unknown: count((item) => item.attention_level == null),
      },
      conversations,
    };
  }

  /**
   * 读 BridgeWatch 发布的结论，应用与 `/v1/attention` 相同的新鲜度规则。
   * 读不到或过期时返回 `{ available: false, conversations: [] }`。
   */
  _publishedAttentionVerdicts() {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(this.files.attention, 'utf8'));
    } catch {
      return { available: false, conversations: [] };
    }
    const age = this.now() - (Date.parse(payload.generated_at) || 0);
    if (!Number.isFinite(age) || age < 0 || age > 120_000) {
      return { available: false, conversations: [] };
    }
    return {
      available: true,
      conversations: Array.isArray(payload.conversations) ? payload.conversations : [],
    };
  }

  /**
   * `monitor_overview` 用的绑定行：只从内存里的台账与已缓存的侧边栏快照读，
   * 不发起侧边栏请求、不补身份、不写盘。
   *
   * 与 `/v1/bindings`（`_bindingManagement`）的区别就在这一点：那个接口服务于
   * 绑定管理弹窗，会顺手刷新身份快照并落盘；监控工具是只读的，调一次不能改变
   * 任何绑定状态。代价是 AionUi 会话名只用得到已有快照——这与菜单用缓存同一
   * 口径，读不到就是 null，不编。
   */
  async _monitorBindingRows() {
    const known = new Map();
    for (const item of this._sidebarCache || []) if (item?.id) known.set(item.id, item);
    for (const item of this._identityCache || []) if (item?.id && !known.has(item.id)) known.set(item.id, item);

    const rows = [];
    for (const binding of Object.values(this.state.bindings || {})) {
      if (!binding || typeof binding !== 'object') continue;
      if (binding.status === 'removed') continue;
      const identity = binding.identity && typeof binding.identity === 'object' ? binding.identity : {};
      const mika = identity.target_type === MIKA_TARGET;
      const conversation = known.get(binding.aionui_conversation_id) || null;
      const running = this._runningTaskFor(binding.aionui_conversation_id);
      const queueInfo = running?.status === 'queued' && typeof this.manager.queueReason === 'function'
        ? this.manager.queueReason(running.task) : null;
      rows.push({
        chatgpt_conversation_id: binding.chatgpt_conversation_id,
        target_type: mika ? MIKA_TARGET
          : ['claude', 'codex'].includes(identity.backend_type) ? identity.backend_type : null,
        issue_identifier: mika
          ? (identity.multica?.issue_identifier || binding.multica_issue_identifier || null)
          : null,
        // mika 的 `aionui_conversation_id` 是 issue UUID，侧边栏里没有这条会话；
        // AionUi 侧没有可读快照时如实 null，不拿 project_key 编一个会话名。
        conversation_name: mika ? null
          : (typeof conversation?.name === 'string' && conversation.name ? conversation.name : null),
        project_name: binding.project_key ? displayProjectName(binding.project_key) : null,
        status: binding.status === 'paused' ? 'paused' : 'active',
        auto_submit: binding.auto_submit === true,
        running_task_id: running?.id || null,
        running_task_status: running?.status || null,
        queue: queueInfo,
        // mika 任务进了 running 只说明 Bridge 已经把评论发到 issue 上；Multica
        // 侧真正接手（有 run id）之前不算「在执行」。
        remote_started: mika && running?.status === 'running'
          ? Boolean(running.task?.multica_run_id) : null,
        ...this._titleFields(binding.chatgpt_conversation_id),
      });
    }
    return rows;
  }

  /**
   * 只读：这条对话已核验绑定的标题，供停摆提醒的卡片使用。
   *
   * 标题只来自扩展亲眼看过的 `document.title`（`conversation_titles`），不读
   * 聊天正文、不从项目名或会话名冒充。绑定不存在/已解除/不在允许范围，一律
   * 返回 null——提醒卡片应当退回「项目 + 短任务号」，而不是编一个标题。
   */
  conversationTitleFor(chatId) {
    const wanted = typeof chatId === 'string' ? chatId : '';
    if (!validConversationId(wanted)) return null;
    const binding = this.state.bindings?.[wanted];
    if (!binding || binding.status === 'removed') return null;
    const title = this._titleFields(wanted).chatgpt_conversation_title;
    // 标题里可能带着这一轮聊天的具体内容；只在它短、且不含换行时用，长标题
    // 截断即可（normalizeConversationTitle 已截到上限）。
    return typeof title === 'string' && title ? title : null;
  }

  _authorized(req) {
    const identity = requestIdentity(req);
    const device = identity ? this._deviceForOrigin(identity.origin) : null;
    const value = req.headers.authorization || '';
    const token = value.toLowerCase().startsWith('bearer ') ? value.slice(7).trim() : '';
    if (!device || !token) return false;
    const presented = digest(token);
    let accepted = false;
    for (const expected of device.token_hashes) accepted = safeEqual(presented, expected) || accepted;
    return accepted;
  }

  _eventsFor(chatId) {
    return Object.values(this.state.events)
      .filter((event) => event.chatgpt_conversation_id === chatId)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  // 浏览器扩展每次进入某个 ChatGPT 对话都会上报一次 presence（含 tab 与 URL）。
  // 存在恰好一个活跃对话且该对话尚未绑定时，新任务落在这个项目上就自动绑定，
  // 用户不必再选项目。多个对话同时开着时不猜，保留手动绑定。
  _activePresence() {
    const cutoff = this.now() - 30 * 60 * 1000;
    return Object.values(this.state.presence || {})
      .filter((entry) => validConversationId(entry.chatgpt_conversation_id)
        && timestamp(entry.updated_at) >= cutoff);
  }

  /**
   * 一个用户输入窗口只解释一次调用。
   *
   * 任务真的带着 user_turn_window 来源落地时，把那个窗口标记为已消费：用户在
   * 同一对话里只说过一句「开始」，后面由这条回传引出的三四轮续派不该继续被
   * 算成「就是那句话派发的」。续派有自己的身份来源（parent_task_id），不需要
   * 借用这个窗口。标记而不是删除，是因为任务记录里要能对上「当时是哪个窗口」。
   */
  _consumeUserTurn(task) {
    const chatId = task?.chatgpt_conversation_id;
    if (typeof chatId !== 'string' || !chatId) return;
    if (task.chatgpt_conversation_source !== 'user_turn_window') return;
    const entry = this.state.user_turns?.[chatId];
    if (!entry) return;
    if (entry.consumed_by_task_id === task.id) return;
    entry.consumed_by_task_id = task.id;
    entry.consumed_at = new Date(this.now()).toISOString();
    this._persist();
  }

  _autoBindPresence(task) {
    // 只绑定本次任务观察中刚出现或正在运行的任务，避免把历史任务绑到当前对话。
    if (task.backend !== 'aionui' || !['running', 'completed'].includes(task.status)) return;
    // mika 任务虽然也走 aionui 后端，但它的 `accepted_native_conversation_id`
    // 是 issue ID，不是 AionUi 会话。按 presence 自动把它写成一条「会话绑定」
    // 会让后者永远指向一条不存在的会话——mika 绑定只能由用户显式选定。
    if (task.target_type === MIKA_TARGET) return;
    if (!validAionConversationId(task.accepted_native_conversation_id)
      || !PROJECT_RE.test(task.project_key || '')) return;
    const active = this._activePresence();
    if (active.length !== 1) return;
    const presence = active[0];
    const chatId = presence.chatgpt_conversation_id;
    const existing = this.state.bindings[chatId];
    // 已有绑定（无论 active 还是 paused）都不自动改；**已解除的更是如此**：
    // 解除是用户的明确决定，这条对话之后再出现任务也不能把它复活。
    // 过去的写法只挡住 active，removed 反而漏过去，于是「解除绑定后只要
    // 浏览器标签还开着，下一条任务就会把绑定重新绑回来」。
    if (existing) return;
    const taskCreatedAt = timestamp(task.created_at || task.started_at);
    // presence 记录时间之前就结束的任务不属于这个对话本轮工作。
    if (!taskCreatedAt || taskCreatedAt < timestamp(presence.first_seen_at) - 60_000) return;
    if (task.status === 'completed' && timestamp(task.finished_at) < timestamp(presence.first_seen_at)) return;
    const reused = Object.values(this.state.bindings).find((binding) =>
      binding.status !== 'removed' && binding.chatgpt_conversation_id !== chatId
      && binding.aionui_conversation_id === task.accepted_native_conversation_id);
    if (reused) return;
    const now = new Date(this.now()).toISOString();
    // 自动绑定同样是绑定，也要带身份与版本：否则派发遇到这条绑定仍然不知道
    // 该派给哪个 Agent。身份取自刚跑过任务的那个会话本身。
    this.state.bindings[chatId] = {
      chatgpt_conversation_id: chatId,
      binding_id: bindingIdFor(chatId, task.accepted_native_conversation_id),
      // 能走到这里说明这条对话没有任何绑定记录（上面 `if (existing) return;`），
      // 所以没有上一代可继承，版本从 1 开始。
      binding_revision: 1,
      identity: {
        backend_type: task.agent || null,
        agent_id: null,
        native_conversation_id: task.accepted_native_conversation_id,
        target_type: task.agent || null,
        workspace: task.workspace || null,
        verified_from: 'observed_task',
        verified_at: now,
      },
      project_key: task.project_key,
      aionui_conversation_id: task.accepted_native_conversation_id,
      anchor_task_id: task.id,
      last_task_id: task.id,
      status: 'active',
      // 自动绑定建立的绑定和手工绑定是同一件事，默认值也必须一致：11-19 的 P0
      // 口径是「新绑定默认开启自动发送」，用户可在设置页对单条关闭。这里曾经写成
      // false，于是只靠 presence 绑上的对话永远只填草稿，用户看到的「回传填好了
      // 却没发出去」就是这条默认值造成的。
      auto_submit: true,
      auto_bound: true,
      created_at: now,
      updated_at: now,
    };
    this._persist();
  }

  /**
   * 记录扩展对「ChatGPT 是否回复了」的观察，并把回复里的审查裁决交给 Agent Loop。
   *
   * 送达与回复是两层独立证据：这里只写 `reply_observation`，不改 event.status。
   * 回复正文截到 12k：审查工件在回复末尾，只留 500 字会把代码块截掉，等于永远
   * 取不到结论。原文不落盘，只留可解析的那一段摘要与裁决本身。
   */
  _recordReplyObservation(event, reply) {
    // 代码块单独带着走：真实页面上 markdown 围栏被渲染成 <pre><code>，正文里
    // 没有反引号，审查工件只能从这两个字段里的代码块识别。每块只留语言名和
    // 有界正文（观察器已截到 12k），不落整页内容。
    const codeBlocks = Array.isArray(reply.reply_code_blocks)
      ? reply.reply_code_blocks
        .filter((block) => block && typeof block === 'object' && typeof block.text === 'string' && block.text)
        .slice(0, 20)
        .map((block) => ({
          ...(typeof block.language === 'string' && /^[A-Za-z0-9_+-]{1,40}$/u.test(block.language)
            ? { language: block.language } : {}),
          text: block.text.slice(0, 12_000),
        }))
      : [];
    event.reply_observation = {
      user_seen: reply.user_seen === true,
      reply_seen: reply.reply_seen === true,
      reply_complete: reply.reply_complete === true,
      reply_message_id: typeof reply.reply_message_id === 'string'
        && /^[A-Za-z0-9-]{8,64}$/u.test(reply.reply_message_id) ? reply.reply_message_id : null,
      ...(typeof reply.reply_text === 'string'
        ? { reply_excerpt: reply.reply_text.slice(0, 12_000) } : {}),
      ...(codeBlocks.length ? { reply_code_blocks: codeBlocks } : {}),
      observed_at: new Date(this.now()).toISOString(),
    };
    this._persist();
    // 观察结果是事实，裁决由 AgentLoop 解析；这里不做判断，也不等待它完成——
    // 浏览器的一条 ack 不该被 Bridge 内部的审查状态机阻塞。
    if (typeof this.manager?.agentLoop?.onChatGptReply === 'function') {
      try {
        void Promise.resolve(this.manager.agentLoop.onChatGptReply(event, event.reply_observation))
          .catch(() => { /* 解析失败时保持 pending，等下一次观察 */ });
      } catch { /* 同步抛出同样不能影响这条回执 */ }
    }
  }

  /**
   * 任务被登记成 ChatGPT 审查之后，把还没送出的那条回传改写成审查版正文。
   *
   * 现实顺序通常是「任务先完成、回传先入队，ChatGPT 之后才决定要看这一轮」。
   * 入队时按当时的状态渲染，正文不带回填要求；不改写的话，这条回传投出去以后
   * ChatGPT 根本不会输出审查工件，循环只能等到超时。只动尚未投递的事件：
   * 已经发出去的那条无法追回，改写它等于篡改已发生的事实。
   */
  refreshReturnMessage(taskId) {
    let changed = false;
    for (const event of Object.values(this.state.events)) {
      if (event.task_id !== taskId || !BLOCKING_DELIVERY.has(event.status) || !event.message) continue;
      const task = this.manager.store?.get?.(taskId);
      if (!task) continue;
      const binding = this.state.bindings[event.chatgpt_conversation_id];
      if (!binding) continue;
      const review = this.manager?.agentLoop?.reviewModeFor?.(taskId) === 'chatgpt';
      if (!review) continue;
      // 迟到完成的任务上 artifacts 是空的，产出在持久化的完成证据里；改写正文
      // 时必须用同一份产物，否则审查版回传会写「没有登记交付物」。
      const lateArtifacts = task.aionui_status?.late_completion?.artifacts;
      event.message = createReturnMessage(event.project_key, taskId, event.business_result || null, {
        agent: task.agent || null,
        targetType: task.target_type || null,
        issueIdentifier: task.multica_issue_identifier || null,
        runId: task.multica_run_id || null,
        conversationId: task.accepted_native_conversation_id || task.conversation_id || null,
        goal: typeof task.prompt === 'string' ? task.prompt : null,
        artifacts: Array.isArray(lateArtifacts) && lateArtifacts.length > 0
          ? lateArtifacts
          : (Array.isArray(task.artifacts) ? task.artifacts : []),
        parentTaskId: task.parent_id || null,
        review: true,
      });
      event.updated_at = new Date(this.now()).toISOString();
      changed = true;
    }
    if (changed) this._persist();
    return changed;
  }

  async handle(req, res, url) {
    this._expireAuthorizations();
    if (url.pathname === '/authorize' && req.method === 'GET') {
      const localOrigin = this._localOrigin(req);
      if (!localOrigin) {
        sendJson(res, 403, { error: 'local_bridge_origin_rejected' });
        return true;
      }
      const nonce = crypto.randomBytes(18).toString('base64');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
        'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      });
      res.end(authorizationPageHtml(nonce));
      return true;
    }
    if (url.pathname === '/authorize/challenge' && req.method === 'POST') {
      try { await this._authorizationChallenge(req, res); }
      catch (error) { sendJson(res, error.statusCode || 400, { error: error.message || 'authorization_challenge_failed' }); }
      return true;
    }
    if (url.pathname === '/authorize/approve' && req.method === 'POST') {
      try { await this._authorizationDecision(req, res, 'approve'); }
      catch (error) { sendJson(res, error.statusCode || 400, { error: error.message || 'authorization_approval_failed' }); }
      return true;
    }
    if (url.pathname === '/authorize/reject' && req.method === 'POST') {
      try { await this._authorizationDecision(req, res, 'reject'); }
      catch (error) { sendJson(res, error.statusCode || 400, { error: error.message || 'authorization_rejection_failed' }); }
      return true;
    }
    if (!url.pathname.startsWith('/v1/')) return false;
    const origin = req.headers.origin;
    const identity = requestIdentity(req);
    if (!identity) {
      sendJson(res, 403, { error: 'origin_rejected' });
      return true;
    }
    const cors = {
      ...(origin ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}),
      'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type, x-bridge-extension-id',
      'access-control-max-age': '600',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/v1/pair') {
      try {
        res.setHeader('access-control-allow-origin', origin);
        res.setHeader('vary', 'Origin');
        await this._pair(req, res, origin, cors);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: err.message || 'pairing_failed' }, cors);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/v1/authorization/start') {
      try { await this._startAuthorization(req, res, cors, identity); }
      catch (err) { sendJson(res, err.statusCode || 400, { error: err.message || 'authorization_start_failed' }, cors); }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/v1/authorization/complete') {
      // 用识别出来的扩展身份，而不是原始 Origin 头：service worker 对某些请求
      // 不带 Origin（见 requestIdentity 注释），而这条路由同样只能由发起授权的
      // 那个扩展完成——verifier 也只在它手里。
      try { await this._completeAuthorization(req, res, cors, identity.origin); }
      catch (err) { sendJson(res, err.statusCode || 400, { error: err.message || 'authorization_complete_failed' }, cors); }
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/v1/status') {
      sendJson(res, 200, { ok: true, paired: Boolean(this._deviceForOrigin(identity.origin)) }, cors);
      return true;
    }
    if (!this._authorized(req)) {
      sendJson(res, 401, { error: 'unauthorized' }, cors);
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/v1/health') {
      sendJson(res, 200, { ok: true, paired: true }, cors);
      return true;
    }
    if (req.method === 'DELETE' && url.pathname === '/v1/device') {
      delete this.state.devices[identity.origin];
      this._persist();
      sendJson(res, 200, { ok: true, revoked: true }, cors);
      return true;
    }
    try {
      if (req.method === 'GET' && url.pathname === '/v1/conversations') {
        // 唯一用途：列出用户此刻在 AionUi 侧边栏里真的看得见的会话。
        // `?refresh=1` 来自弹窗的「刷新」，跳过缓存真的问一次 AionUi；不带时
        // 走短缓存，避免每次打开弹窗都去开一次库。
        //
        // `chatgpt_conversation_id` 可选：给了就顺带返回这条对话的权威绑定，
        // 弹窗因此只需一次请求就能画出「选择会话」或「当前绑定」。
        const fresh = url.searchParams.get('refresh') === '1';
        const chatId = url.searchParams.get('chatgpt_conversation_id');
        const listing = await this._conversations({
          fresh,
          chatId: validConversationId(chatId) ? chatId : null,
        });
        return sendJson(res, 200, listing, cors);
      }
      // 误发/探针任务会在本地跑完；这里提供唯一的闸门，避免它的结果回传进
      // 用户的真实 ChatGPT 对话。只登记，不删除任务或事件。
      if (req.method === 'POST' && url.pathname === '/v1/suppress-task') {
        const body = await readJson(req);
        const taskId = body?.task_id;
        if (typeof taskId !== 'string' || !TASK_RE.test(taskId)) {
          return sendJson(res, 400, { error: 'invalid_task_id' }, cors);
        }
        const reason = typeof body?.reason === 'string' ? body.reason.slice(0, 200) : null;
        this.state.suppressed_tasks = this.state.suppressed_tasks || {};
        this.state.suppressed_tasks[taskId] = {
          reason,
          suppressed_at: new Date(this.now()).toISOString(),
        };
        // 已经生成的事件一并作废：抑制的意义就是「不要发出去」。
        for (const event of Object.values(this.state.events || {})) {
          if (event.task_id !== taskId) continue;
          if (!BLOCKING_DELIVERY.has(event.status)) continue;
          event.status = 'skipped';
          event.reason = 'task_suppressed';
          event.updated_at = new Date(this.now()).toISOString();
        }
        // 抑制还必须撤回这条任务已经写下的因果证据。`_linkContinuation` 在任务
        // 落盘时就把它登记成父回传的 continuations，早于任何抑制动作；只作废它
        // 自己的事件、留着父事件上那一笔，等于一边宣布「这条任务不该存在」，
        // 一边永久保留「第三轮确实引出了它」的记录。2026-11-23 实测过：那条
        // 被抑制的探针仍然挂在 evt_7da26c 的 continuation_task_ids 上，重投检查
        // 还会把它当真实的下一轮。
        for (const event of Object.values(this.state.events || {})) {
          if (!Array.isArray(event.continuation_task_ids)) continue;
          if (!event.continuation_task_ids.includes(taskId)) continue;
          const kept = event.continuation_task_ids.filter((id) => id !== taskId);
          if (kept.length) event.continuation_task_ids = kept;
          else delete event.continuation_task_ids;
          event.updated_at = new Date(this.now()).toISOString();
        }
        this._persist();
        return sendJson(res, 200, { ok: true, task_id: taskId, suppressed: true }, cors);
      }
      if (req.method === 'POST' && url.pathname === '/v1/user-turn') {
        // 用户在页面里亲手发了一条消息。这不是「哪个标签可见」的又一种说法：
        // 它是工具调用在因果上的上游——没有这条消息，就没有这一轮调用。
        const body = await readJson(req);
        const chatId = body?.chatgpt_conversation_id;
        if (!validConversationId(chatId)) return sendJson(res, 400, { error: 'invalid_user_turn' }, cors);
        const now = new Date(this.now()).toISOString();
        const previous = this.state.user_turns[chatId];
        this.state.user_turns[chatId] = {
          chatgpt_conversation_id: chatId,
          // 每次新的用户输入都是一个新窗口：上一轮就算没被任务消费，也已经
          // 不该再解释后面的调用。
          observed_at: now,
          updated_at: now,
          message_id: typeof body?.message_id === 'string' && /^[A-Za-z0-9-]{8,64}$/u.test(body.message_id)
            ? body.message_id : null,
          reason: body?.reason === 'user_message_added' ? 'user_message_added' : null,
        };
        if (previous?.consumed_by_task_id) delete this.state.user_turns[chatId].consumed_by_task_id;
        const cutoff = this.now() - 30 * 60 * 1000;
        for (const [id, entry] of Object.entries(this.state.user_turns)) {
          if (timestamp(entry.updated_at) < cutoff) delete this.state.user_turns[id];
        }
        this._persist();
        return sendJson(res, 200, {
          ok: true,
          bound: Boolean(this.state.bindings[chatId]) && this.state.bindings[chatId].status !== 'removed',
        }, cors);
      }
      if (req.method === 'POST' && url.pathname === '/v1/presence') {
        const body = await readJson(req);
        const chatId = body?.chatgpt_conversation_id;
        const tabId = Number(body?.tab_id);
        if (!validConversationId(chatId)) {
          return sendJson(res, 400, { error: 'invalid_presence' }, cors);
        }
        const previous = this.state.presence[chatId];
        const sameTab = previous && (!Number.isInteger(tabId) || previous.tab_id === tabId);
        // 这个「一分钟内同一标签重复上报就跳过」是为了省磁盘写入，但它只对
        // 「什么都没变」的心跳成立。可见性变了必须落盘：扩展在切换/关闭标签时
        // 会立刻补报一次，如果这次被当成重复丢掉，派发侧就还在用上一轮的
        // 「哪条对话在前台」——正是「刚切到这条对话，却被告知无法确定来自哪条」。
        const visibleNow = body?.visible === true;
        const sameVisibility = Boolean(previous) && previous.visible === visibleNow;
        // 能力协商（communication-compact-r2）：扩展心跳带 client_version。
        // 版本变化必须落盘——新版本扩展第一次心跳要立刻反映到投递格式选择上，
        // 不能被「一分钟去重」吞掉。
        const clientVersion = typeof body?.client_version === 'string' && body.client_version.trim()
          ? body.client_version.trim().slice(0, 40) : null;
        const versionChanged = (previous?.client_version || null) !== clientVersion;
        if (sameTab && sameVisibility && !versionChanged
          && timestamp(previous.updated_at) > this.now() - 60_000) {
          return sendJson(res, 200, {
            ok: true,
            binding: await this._describedBinding(chatId),
            unchanged: true,
          }, cors);
        }
        this.state.presence[chatId] = {
          chatgpt_conversation_id: chatId,
          ...(Number.isInteger(tabId) ? { tab_id: tabId } : {}),
          // 可见性是判定「本次调用来自哪条对话」的关键区分度：开着不等于在用。
          // 旧版扩展不上报这个字段，缺省按「未声明」处理，不当成可见。
          visible: visibleNow,
          // 回传格式协商：有版本号 = 新版扩展，可投精简格式；没有 = 旧扩展，
          // 一律旧八项格式。缺省 null（保守回退）。
          ...(clientVersion ? { client_version: clientVersion } : {}),
          first_seen_at: sameTab && previous.first_seen_at ? previous.first_seen_at : new Date(this.now()).toISOString(),
          updated_at: new Date(this.now()).toISOString(),
        };
        const cutoff = this.now() - 30 * 60 * 1000;
        for (const [id, entry] of Object.entries(this.state.presence)) {
          if (timestamp(entry.updated_at) < cutoff) delete this.state.presence[id];
        }
        this._persist();
        return sendJson(res, 200, { ok: true, binding: await this._describedBinding(chatId) }, cors);
      }
      if (req.method === 'GET' && url.pathname === '/v1/bindings') {
        // 全局绑定管理。台账是唯一来源；扩展不再用本地缓存拼一份列表。
        return sendJson(res, 200, await this._bindingManagement(), cors);
      }
      // ------------------------------------------------------------------
      // Mika 绑定目标（mika-targets-r1）：弹窗里「选一个 Mika 执行目标」要用
      // 的两件事——列出现有的 issue，和直接新建一条 issue。
      //
      // 两条都在既有 Bearer 设备令牌网关之后，扩展仍然只跟 Bridge 讲话；它
      // 手里没有任何 Multica 凭据，也不该有。Bridge 用配置里的 profile 去查。
      if (url.pathname === '/v1/mika-targets') {
        if (req.method === 'GET') {
          const listing = await this._mikaTargets({
            limit: url.searchParams.get('limit'),
            offset: url.searchParams.get('offset'),
            workspaceId: url.searchParams.get('workspace_id'),
            refresh: url.searchParams.has('refresh'),
          });
          // 与 `/v1/conversations` 一致：读不到时也是 200 + `available:false`，
          // 由界面说清原因。用 5xx 会让「读不到 Multica」和「Bridge 坏了」在
          // 扩展里变成同一种错误。
          return sendJson(res, 200, listing, cors);
        }
        if (req.method === 'POST') {
          const body = await readJson(req);
          try {
            const created = await this._createMikaTarget(body);
            return sendJson(res, 201, created, cors);
          } catch (err) {
            return sendJson(res, err.statusCode || 400, {
              error: err.message || 'mika_target_create_failed',
              ...(err.payload && typeof err.payload === 'object' ? err.payload : {}),
            }, cors);
          }
        }
        return sendJson(res, 405, { error: 'method_not_allowed' }, cors);
      }
      // ------------------------------------------------------------------
      // 附件字节通道（attachment-transfer-r1）：浏览器扩展把用户明确指定的
      // 附件原字节交给既有上传台账（manager.transfers），下游 submit_task 的
      // input_files 引用逻辑零改动。
      //
      // 安全线（全部沿用既有机制）：
      //   - 认证：/v1/ 统一 Bearer 设备令牌（配对时用户亲手批准的那台扩展）；
      //   - 目标：FileTransferStore.init 内部经 resolveTarget 按绑定台账核对
      //     会话、工作目录与绑定代际——扩展不能指定任意 workspace；
      //   - 完整性：commit 按声明的 size + SHA-256 重组校验，字节不符不落盘；
      //   - 最小权限：只开 init/chunk/status/commit 四个只增不改的入口，
      //     不提供列目录、读任意文件或删除能力；凭证、绑定台账等不在读取面内。
      if (req.method === 'POST' && url.pathname === '/v1/transfers/init') {
        const body = await readJson(req);
        try {
          const result = await this.manager.transfers.init({
            chatId: body?.chatgpt_conversation_id,
            conversationId: body?.aionui_conversation_id ?? undefined,
            filename: body?.filename,
            relativePath: body?.relative_path ?? undefined,
            size: body?.size,
            sha256: body?.sha256,
            chunkSize: body?.chunk_size ?? undefined,
            // replaces 不从扩展侧开放：版本取代链是模型侧上传工具的语义，
            // 扩展通道只做「新文件」，重复内容由 init 的同哈希去重处理。
            replaces: null,
          });
          return sendJson(res, 200, result, cors);
        } catch (error) {
          return sendJson(res, 400, { error: error.code || 'transfer_init_failed', message: error.message }, cors);
        }
      }
      if (req.method === 'POST' && url.pathname === '/v1/transfers/chunk') {
        const body = await readJson(req, 2_000_000);
        try {
          const result = this.manager.transfers.writeChunk({
            transferId: body?.transfer_id,
            index: body?.chunk_index,
            dataBase64: body?.data_base64,
            sha256: body?.sha256 ?? null,
          });
          return sendJson(res, 200, result, cors);
        } catch (error) {
          return sendJson(res, 400, { error: error.code || 'transfer_chunk_failed', message: error.message }, cors);
        }
      }
      if (req.method === 'POST' && url.pathname === '/v1/transfers/commit') {
        const body = await readJson(req);
        try {
          const result = await this.manager.transfers.commit({ transferId: body?.transfer_id });
          return sendJson(res, 200, result, cors);
        } catch (error) {
          return sendJson(res, 400, { error: error.code || 'transfer_commit_failed', message: error.message }, cors);
        }
      }
      if (req.method === 'GET' && url.pathname === '/v1/transfers/status') {
        const transferId = url.searchParams.get('transfer_id') || '';
        try {
          const result = this.manager.transfers.status({ transferId });
          return sendJson(res, 200, result, cors);
        } catch (error) {
          return sendJson(res, 404, { error: error.code || 'transfer_status_failed', message: error.message }, cors);
        }
      }
      // ------------------------------------------------------------------
      // ChatGPT 生成文件导入（generated-file-import-r1）。
      //
      // ChatGPT 调 import_generated_file 只登记请求；原字节由扩展在用户自己
      // 已登录的 ChatGPT 页面里取，再走上面同一套 /v1/transfers/*。这里只开
      // 四个入口：列待办、领取、回报完成、回报失败。
      //   - 待办只列「当前有效绑定」的对话：暂停/解绑的对话不取文件；
      //   - 完成回报不被信任：Bridge 按传输台账复核 committed + 同一对话。
      if (req.method === 'GET' && url.pathname === '/v1/generated-files/pending') {
        const store = this.manager.generatedFiles;
        if (!store) return sendJson(res, 200, { requests: [] }, cors);
        const active = Object.entries(this.state.bindings || {})
          .filter(([, binding]) => binding && binding.status === 'active')
          .map(([chatId]) => chatId);
        return sendJson(res, 200, { requests: active.length ? store.pending({ chatIds: active }) : [] }, cors);
      }
      const generatedMatch = url.pathname.match(/^\/v1\/generated-files\/(gfr_[a-f0-9]{24})\/(claim|complete|fail)$/u);
      if (req.method === 'POST' && generatedMatch) {
        const store = this.manager.generatedFiles;
        if (!store) return sendJson(res, 404, { error: 'generated_files_unavailable' }, cors);
        const [, requestId, action] = generatedMatch;
        const body = await readJson(req);
        try {
          if (action === 'claim') {
            const current = store.get(requestId);
            const binding = current ? this.state.bindings?.[current.chatgpt_conversation_id] : null;
            if (!binding || binding.status !== 'active') {
              return sendJson(res, 409, { error: 'binding_not_active' }, cors);
            }
            return sendJson(res, 200, { ok: true, request: store.claim(requestId) }, cors);
          }
          if (action === 'complete') {
            return sendJson(res, 200, { ok: true, request: store.complete(requestId, { transferId: body?.transfer_id, source: body?.source }) }, cors);
          }
          return sendJson(res, 200, { ok: true, request: store.fail(requestId, { code: body?.error, detail: body?.detail }) }, cors);
        } catch (error) {
          return sendJson(res, 400, { error: error.code || `generated_file_${action}_failed`, message: error.message }, cors);
        }
      }
      if (req.method === 'POST' && url.pathname === '/v1/conversation-titles') {
        // 标题由扩展从 ChatGPT 页面读到后上报。Bridge 不生成标题，只保存亲眼
        // 看到的这一条，供标签关掉之后仍能显示。
        const body = await readJson(req);
        const result = this.recordConversationTitles(body?.titles);
        if (result.ok !== true) return sendJson(res, 400, { error: result.error }, cors);
        return sendJson(res, 200, result, cors);
      }
      if (req.method === 'POST' && url.pathname === '/v1/bindings') {
        const body = await readJson(req);
        const validated = this._bindingFrom(body);
        if (body.permission_preset !== undefined
          && !Object.values(PERMISSION_PRESETS).includes(body.permission_preset)) {
          return sendJson(res, 400, { error: 'invalid_permission_preset' }, cors);
        }
        let reuse = null;
        let identityEntry = null;
        // mika 目标：`aionui_conversation_id` 这一格装的是 Multica issue ID。
        // 核验方式完全不同——不查 AionUi 侧边栏（那里根本没有这条会话），
        // 而是用 CLI 实查 issue 存在、属于本工作区、目录在白名单内。
        let mikaIdentity = null;
        if (validated.targetType === 'mika') {
          const verified = await this._verifyMikaIssue(validated.aionuiConversationId, {
            workspace: body?.workspace,
            projectKey: validated.projectKey,
            workspaceId: typeof body?.multica_workspace_id === 'string' ? body.multica_workspace_id : null,
          });
          validated.projectKey = verified.derivedKey;
          mikaIdentity = verified.identity;
        } else if (!validated.anchorTaskId) {
          const verified = await this._verifySidebarConversation(
            validated.aionuiConversationId, validated.projectKey,
          );
          // 项目路由位一律用 AionUi 侧边栏推导出的那个，请求里带的只做过校验。
          validated.projectKey = verified.derivedKey;
          // `_verifySidebarConversation` 已经证明 backend 是 codex/claude 且工作目录
          // 在白名单内。这就是身份的唯一来源，直接落进绑定，派发侧不再猜。
          identityEntry = verified.entry;
          reuse = this._bindProjectSession({
            projectKey: verified.derivedKey, entry: verified.entry, project: verified.project,
            // 用户在自己的 ChatGPT 对话里点了“绑定当前对话”，这是明确选择。
            takeover: true,
            chatId: validated.chatId,
          });
          // 唯一仍然拒绝的情况：这条会话已经登记在同一 workspace 的另一个项目
          // 下。同一个原生会话属于两个项目，等于两个项目的上下文混在一起，
          // 回传也分不清该回哪里。
          //
          // 「项目默认位被另一条会话占着」不再是失败：同项目同 Agent 下本来就
          // 允许多条会话，这条对话的任务按自己的绑定派发，默认位只影响「只给
          // project_key」的复用请求。
          if (!reuse.ok && reuse.reason === 'conversation_bound_to_other_project') {
            return sendJson(res, 409, {
              error: 'project_session_already_bound',
              ...(reuse.routed_to_conversation_id
                ? { routed_to_conversation_id: reuse.routed_to_conversation_id } : {}),
              ...(reuse.occupied_by_task_id
                ? { occupied_by_task_id: reuse.occupied_by_task_id } : {}),
            }, cors);
          }
        }
        const previous = this.state.bindings[validated.chatId];
        // 同一个目标被另一条 ChatGPT 对话占着时必须处理。两种目标分别看：
        // AionUi 会话靠「会话号 + 它的工作证据」，mika 靠「issue ID」——
        // 拿 issue ID 去 AionUi 的占用检查里比对只会查不到任何东西。
        const wantMika = validated.targetType === MIKA_TARGET;
        const reusedAionUiConversation = Object.values(this.state.bindings).find((binding) =>
          binding.status !== 'removed'
          && binding.chatgpt_conversation_id !== validated.chatId
          && (binding.identity?.target_type === MIKA_TARGET) === wantMika
          && binding.aionui_conversation_id === validated.aionuiConversationId
        );
        // 同一个 AionUi 会话被另一条 ChatGPT 对话占着时，通常必须拒绝：两条
        // 对话抢一个会话，回传只能去一处。但如果那条对话从未跑过任何任务
        // （只是误点过一次绑定、或已经不用了），而用户现在在自己的对话里
        // 明确选定它，就没有任何在途工作会被打断——这时应当允许接管，并把
        // 占着的那条如实解除。否则用户会被永久锁死：绑也绑不上、建也建不了。
        if (reusedAionUiConversation) {
          const displacedHasWork = this._conversationHasRealWork(validated.aionuiConversationId);
          if (!displacedHasWork) {
            reusedAionUiConversation.status = 'removed';
            reusedAionUiConversation.auto_submit = false;
            reusedAionUiConversation.replaced_by = validated.chatId;
            reusedAionUiConversation.updated_at = new Date(this.now()).toISOString();
          } else {
            return sendJson(res, 409, {
              error: 'aionui_conversation_already_bound',
              ...(this._realWorkFor(validated.aionuiConversationId)
                ? { occupied_by_task_id: this._realWorkFor(validated.aionuiConversationId) } : {}),
            }, cors);
          }
        }
        // 冲突只看「目标是谁」：项目路由位和 AionUi 会话。锚点任务不算目标。
        //
        // 锚点由 Bridge 自己维护：每跑完一轮就推进到下一条任务（见 _observeTask
        // 里更新 anchor_task_id 的那处），而扩展重绑时只传两个 ID、从不传锚点。
        // 把锚点算进冲突判据，等于「这条对话跑过任务之后就再也无法重新确认绑定」：
        // 请求不带锚点、绑定上有锚点，判据永远不等，返回 409
        // binding_conflict_unbind_first，弹窗照这句提示让用户「先解除再重新绑定」。
        // 2026-11-25 17:39 的失败就是这么发生的——解绑把一条已经完成、正等投递的
        // 回传作废成 binding_removed，两秒后重绑回来，任务结果永久留在台账里。
        //
        // 请求主动声明了锚点时仍然要求它能对上（_bindingFrom 已核对它确实跑在
        // 这条会话里），那是调用方对目标的断言；没声明就沿用绑定上已有的锚点。
        if (previous && previous.status !== 'removed' && (previous.project_key !== validated.projectKey
          || previous.aionui_conversation_id !== validated.aionuiConversationId
          || (previous.identity?.target_type === MIKA_TARGET) !== wantMika
          || (validated.anchorTaskId !== null
            && (previous.anchor_task_id || null) !== validated.anchorTaskId))) {
          return sendJson(res, 409, { error: 'binding_conflict_unbind_first' }, cors);
        }
        // 带锚点任务的绑定没有经过侧边栏校验（那条路要求会话在侧边栏里可见）。
        // 但锚点任务本身就是身份证据：它的 agent/conversation/workspace 已经在
        // `_bindingFrom` 里逐项比对过。用任务上的值补身份，绝不从名字推断。
        if (!identityEntry && validated.task) {
          identityEntry = {
            backend: validated.task.agent || null,
            agent_id: null,
            workspace: validated.task.workspace || null,
          };
        }
        // 版本号只在「绑定的目标真的变了」时递增。
        //
        // 递增的目的是让上一版绑定留下的事件作废（见 GET /v1/events 的 stale
        // 判定）。如果目标没变，递增就只剩下副作用：一次重复确认式的绑定会把
        // 一条本来还能投出去的回传判成 binding_superseded，任务做完了却永远
        // 不会回到对话里。同一身份重复绑定不改变任何投递语义，因此不递增。
        //
        // 「目标」只有三样：哪条 ChatGPT 对话、哪个 AionUi 会话、哪个项目路由位。
        // 锚点任务不在此列——它由 Bridge 自己随任务推进，扩展重绑时根本不传。
        // 把它算进目标，就会出现「绑定跑过一轮之后再确认一次，版本就 +1」，
        // 而那一次确认恰好是用户在弹窗里重新选同一条会话、或扩展重建本地缓存。
        // 版本一涨，同一条会话上还在等投递的回传就被判成上一代，永久丢弃。
        //
        // 解绑后重绑同一会话必须算新的一代，所以版本跨解绑继续递增、不回退到 1。
        // 回退会让上一代的事件「看起来」属于这一代：binding_id 只由
        // (chatId, aionuiConversationId) 推出，重绑同一会话时它完全相同，只有
        // 版本号分得开。分不开的后果是刚解绑重绑的对话里又冒出上一轮的回传状态。
        const sameBindingTarget = Boolean(previous)
          && previous.status !== 'removed'
          && previous.project_key === validated.projectKey
          && previous.aionui_conversation_id === validated.aionuiConversationId
          && (previous.identity?.target_type === MIKA_TARGET) === wantMika;
        this.state.bindings[validated.chatId] = {
          chatgpt_conversation_id: validated.chatId,
          binding_id: bindingIdFor(validated.chatId, validated.aionuiConversationId),
          binding_revision: (Number.isInteger(previous?.binding_revision) && previous.binding_revision >= 1
            ? (sameBindingTarget ? previous.binding_revision : previous.binding_revision + 1) : 1),
          identity: mikaIdentity || {
            backend_type: identityEntry?.backend || null,
            agent_id: identityEntry?.agent_id || null,
            native_conversation_id: validated.aionuiConversationId,
            target_type: identityEntry?.backend || null,
            workspace: identityEntry?.workspace || null,
            verified_from: validated.task ? 'anchor_task' : 'live_sidebar',
            verified_at: new Date(this.now()).toISOString(),
          },
          project_key: validated.projectKey,
          aionui_conversation_id: validated.aionuiConversationId,
          // 请求没带锚点时沿用绑定上已有的那条。锚点是「这条绑定曾经亲自
          // 观察到的工作证据」，由 Bridge 随任务推进；扩展重绑只传两个 ID，
          // 不是「我要把锚点清空」。写成 null 会让下一次重绑的冲突判据失去
          // 可比对象，也让回传的上一轮连续性断在这里。
          anchor_task_id: validated.anchorTaskId !== null
            ? validated.anchorTaskId
            : (sameBindingTarget ? (previous.anchor_task_id ?? null) : null),
          last_task_id: this._carriedLastTask(previous, validated.aionuiConversationId, validated.anchorTaskId),
          status: 'active',
          // 自动发送默认开启（2026-11-19 P0 的口径）：用户在自己对话里点「绑定
          // 当前对话」，就是把这条对话交给回传链路，完成通知应当自动填入并发送。
          // 曾经把这里改成默认关闭，结果是每条新绑定的对话都只填草稿，需要人再
          // 去设置页逐条打开——跳过了「用户已经点过绑定」这个授权事实。
          //
          // 显式传布尔值才改变；重复绑定同一身份时保留用户此前对该对话的显式
          // 选择，避免擅自改回去；解绑后重绑回到默认开启，因为解绑已经作废了上
          // 一代授权（见 DELETE 分支把 auto_submit 置 false 的那处）。
          auto_submit: typeof body.auto_submit === 'boolean' ? body.auto_submit
            : (previous?.status !== 'removed' && typeof previous?.auto_submit === 'boolean'
              ? previous.auto_submit : true),
          // 权限档位同理：显式传才改，否则沿用这条对话之前的选择；两者都没有
          // 就落默认档位，绝不留下「没有档位」的绑定（那会让任务退回逐个要批准）。
          permission_preset: Object.values(PERMISSION_PRESETS).includes(body.permission_preset)
            ? body.permission_preset
            : (Object.values(PERMISSION_PRESETS).includes(previous?.permission_preset)
              ? previous.permission_preset
              : DEFAULT_PERMISSION_PRESET),
          created_at: previous?.created_at || new Date(this.now()).toISOString(),
          updated_at: new Date(this.now()).toISOString(),
        };
        if (body.permission_preset !== undefined
          && !Object.values(PERMISSION_PRESETS).includes(body.permission_preset)) {
          delete this.state.bindings[validated.chatId];
          return sendJson(res, 400, { error: 'invalid_permission_preset' }, cors);
        }
        if (this.state.bindings[validated.chatId].permission_preset !== undefined) {
          // 权限档位是 AionUi 配对会话的安全设置。mika 目标没有那条会话，
          // 去调用只会失败并把一条健康的绑定标成 not_applied。如实写
          // not_applicable：目标类型本身就不吃这个档位，不是「应用失败」。
          this.state.bindings[validated.chatId].permission_status = wantMika
            ? { status: 'not_applicable', reason: 'target_has_no_aionui_session', at: new Date(this.now()).toISOString() }
            : await this._applyBindingPermission(this.state.bindings[validated.chatId]);
        }
        // 接管了一个从未跑过任务的路由位时，原来指向那个会话的绑定已经收不到
        // 任务了。它还在别的 ChatGPT 对话里显示“已绑定”，必须如实解除，否则
        // 用户那边会一直等一条永远不会到的回传。跑过任务的占位不会走到这里
        // （上面已经 409 拒绝），所以这里不会有误伤。
        if (reuse?.replaced_conversation_id) {
          for (const displaced of Object.values(this.state.bindings)) {
            if (displaced.chatgpt_conversation_id === validated.chatId) continue;
            if (displaced.status === 'removed') continue;
            if (displaced.aionui_conversation_id !== reuse.replaced_conversation_id) continue;
            displaced.status = 'removed';
            displaced.auto_submit = false;
            displaced.replaced_by = validated.aionuiConversationId;
            displaced.updated_at = new Date(this.now()).toISOString();
          }
        }
        this._persist();
        return sendJson(res, 200, {
          ok: true,
          binding: this.state.bindings[validated.chatId],
          // 复用到项目会话映射时如实说明；失败也只是“手动绑定可用、自动复用不可用”。
          project_session: wantMika
            ? { ok: false, reason: 'target_is_multica_issue' }
            : (reuse || { ok: false, reason: 'anchor_task_binding' }),
        }, cors);
      }

      // 人工恢复：把一条卡住的事件放回队列，由用户明确点击触发。
      //
      // 需求要求「需要可观察的待处理队列、失败原因、人工恢复入口」。自动重试
      // 是禁止的（发送结果不明的事件绝不能盲目重发），但人看过之后判断「这条
      // 其实没送出去，重来」是合法的。这里只允许从停在原地的状态回到 queued：
      //   · sent 是终态，没有「重发」这回事；
      //   · queued/prepared 本来就在流程里，不需要恢复。
      // 计数记在 requeues 上，事件 ID 不变，`seen` 不重置——不会因为恢复而
      // 变成一条「全新事件」被投第二次到别的对话。
      const requeueMatch = url.pathname.match(/^\/v1\/events\/(br_evt_[a-f0-9]{32})\/requeue$/u);
      if (req.method === 'POST' && requeueMatch) {
        const event = this.state.events[requeueMatch[1]];
        if (!event) return sendJson(res, 404, { error: 'event_not_found' }, cors);
        const binding = this.state.bindings[event.chatgpt_conversation_id];
        if (!binding || binding.status === 'removed') {
          return sendJson(res, 409, { error: 'binding_not_active' }, cors);
        }
        if (!['needs_attention', 'uncertain'].includes(event.status)) {
          return sendJson(res, 409, { error: 'event_state_conflict', status: event.status }, cors);
        }
        // 没有消息模板的事件（比如绑定被删除时生成的纯提示）重排也没有东西可投，
        // 会变成一条永远清不掉的 queued，挡住后面真正的事件。这类只能用「跳过」。
        // 这条先判：它说的是事件本身可不可投，与绑定后来变没变无关。
        if (typeof event.message !== 'string' || !event.message) {
          return sendJson(res, 409, { error: 'event_has_no_message' }, cors);
        }
        // 解绑时留下的失败事件即使对话后来又绑上了新会话，也不能重投：那条事件
        // 属于解绑前的绑定，投进去就是把旧任务的结果塞给一条新会话。
        if (event.reason === 'binding_removed') {
          return sendJson(res, 409, { error: 'event_binding_removed' }, cors);
        }
        const requeues = Number(event.requeues || 0);
        if (requeues >= 5) return sendJson(res, 429, { error: 'requeue_limit_reached' }, cors);
        event.status = 'queued';
        event.requeues = requeues + 1;
        event.requeued_at = new Date(this.now()).toISOString();
        event.updated_at = event.requeued_at;
        this._persist();
        return sendJson(res, 200, { ok: true, event_id: event.event_id, status: event.status, requeues: event.requeues }, cors);
      }

      const bindingMatch = url.pathname.match(/^\/v1\/bindings\/([A-Za-z0-9_-]{8,128})$/u);
      if (bindingMatch) {
        const chatId = bindingMatch[1];
        if (req.method === 'GET') {
          return sendJson(res, 200, { binding: await this._describedBinding(chatId) }, cors);
        }
        const binding = this.state.bindings[chatId];
        if (!binding || binding.status === 'removed') return sendJson(res, 404, { error: 'binding_not_found' }, cors);
        if (req.method === 'PATCH') {
          const body = await readJson(req);
          if (body.status !== undefined && !['active', 'paused'].includes(body.status)) {
            return sendJson(res, 400, { error: 'invalid_binding_status' }, cors);
          }
          if (body.auto_submit !== undefined && typeof body.auto_submit !== 'boolean') {
            return sendJson(res, 400, { error: 'invalid_auto_submit' }, cors);
          }
          if (body.permission_preset !== undefined
            && !Object.values(PERMISSION_PRESETS).includes(body.permission_preset)) {
            return sendJson(res, 400, { error: 'invalid_permission_preset' }, cors);
          }
          if (body.status !== undefined) binding.status = body.status;
          if (body.auto_submit !== undefined) binding.auto_submit = body.auto_submit;
          if (body.permission_preset !== undefined) {
            binding.permission_preset = body.permission_preset;
            // 档位改了就要真的落到会话上，而不是只记在本地——记在本地而没落盘，
            // 用户会以为已经放开，实际还在一条条批。
            binding.permission_status = await this._applyBindingPermission(binding, { exact: true });
          }
          binding.updated_at = new Date(this.now()).toISOString();
          this._persist();
          return sendJson(res, 200, { ok: true, binding }, cors);
        }
        if (req.method === 'DELETE') {
          binding.status = 'removed';
          binding.auto_submit = false;
          binding.updated_at = new Date(this.now()).toISOString();
          // 这条会话的显式登记随解绑一起过期。不释放的话，它会一直参与
          // 「这条会话属于哪个项目」的判定，把后来的合法绑定挡在外面。
          //
          // 同一条会话如果还被别的 ChatGPT 对话绑着，两条记录都不能删：那条对话
          // 的登记和项目默认位还靠它们工作。跑过任务的项目默认位同样不动——那是
          // 实际工作状态，不是这次绑定留下的痕迹。
          const stillBound = Object.values(this.state.bindings).some((other) =>
            other !== binding && other.status !== 'removed'
            && other.aionui_conversation_id === binding.aionui_conversation_id);
          this.manager.store?.releaseExplicitBindingForConversation?.(
            binding.aionui_conversation_id, { stillBound },
          );
          for (const event of this._eventsFor(chatId)) {
            if (BLOCKING_DELIVERY.has(event.status)) {
              event.status = 'skipped';
              event.reason = 'binding_removed';
              event.updated_at = binding.updated_at;
            }
          }
          this._persist();
          return sendJson(res, 200, { ok: true }, cors);
        }
      }

      if (req.method === 'GET' && url.pathname === '/v1/attention') {
        // BridgeWatch 是注意级判定的唯一引擎（它有任务/回传/心跳/接管全套
        // 证据），这里只做转发。文件不在或过期都如实报 unavailable：扩展读不到
        // 时回退到自己的粗判定，而不是把旧结论当成现状。
        let payload;
        try {
          payload = JSON.parse(fs.readFileSync(this.files.attention, 'utf8'));
        } catch {
          return sendJson(res, 200, { available: false, reason: 'not_published' }, cors);
        }
        const age = this.now() - (Date.parse(payload.generated_at) || 0);
        if (!Number.isFinite(age) || age < 0 || age > 120_000) {
          return sendJson(res, 200, { available: false, reason: 'stale' }, cors);
        }
        return sendJson(res, 200, {
          available: true,
          generated_at: payload.generated_at,
          attention_count: payload.attention_count ?? 0,
          conversations: Array.isArray(payload.conversations) ? payload.conversations : [],
        }, cors);
      }

      if (req.method === 'GET' && url.pathname === '/v1/events') {
        this._expireOldEvents();
        const chatId = url.searchParams.get('conversation_id') || '';
        if (!validConversationId(chatId)) return sendJson(res, 400, { error: 'invalid_conversation_id' }, cors);
        const binding = this.state.bindings[chatId];
        if (!binding || binding.status !== 'active') return sendJson(res, 200, { event: null, events: [] }, cors);
        const events = this._eventsFor(chatId);
        // 投递前复核：这条事件是不是仍然属于「当前这一版绑定」。
        // 解绑重绑、或同一对话改绑到另一个会话之后，旧事件仍然留在台账里，
        // 直接投出去就是把上一轮任务的结果塞进一条已经不存在的连接里。
        // 只作废、不改投——绝不能把它改送到新绑定的会话。
        //
        // 没有版本字段的老事件（升级前写入的）不靠版本判定：那时候还没有版本
        // 概念，凭一个不存在的版本号拒绝比按原样投递更糟。
        //
        // 但「没有版本」不等于「没有身份」——每条回传都记着它是哪个任务的结果，
        // 而任务本身记着自己跑在哪个原生会话里。那条证据和版本字段无关，升级
        // 前后都成立。用过它才不会出现：解绑、换绑到另一个会话之后，一条属于
        // 旧会话的老回传被当成这一代的状态投出去。投递侧和列表侧的 superseded
        // 用的是同一个判断，两边不会给出互相矛盾的说法。
        const belongsToOtherConversation = (event) => {
          if (!event.task_id) return false;
          const task = this.manager.store?.get?.(event.task_id);
          if (!task) return false;
          const taskConversation = task.accepted_native_conversation_id || task.conversation_id;
          return Boolean(taskConversation) && taskConversation !== binding.aionui_conversation_id;
        };
        const stale = (event) => (Boolean(event.binding_id)
          && (event.binding_id !== bindingIdFor(chatId, binding.aionui_conversation_id)
            || (Number.isInteger(event.binding_revision)
              && Number.isInteger(binding.binding_revision)
              && event.binding_revision !== binding.binding_revision)))
          || belongsToOtherConversation(event);
        let invalidated = false;
        for (const event of events) {
          if (!BLOCKING_DELIVERY.has(event.status) || !stale(event)) continue;
          event.status = 'skipped';
          event.reason = 'binding_superseded';
          event.updated_at = new Date(this.now()).toISOString();
          invalidated = true;
        }
        if (invalidated) this._persist();
        const pending = events.filter((event) => BLOCKING_DELIVERY.has(event.status));
        // 交给扩展的事件必须是「还能往下走」的那种。
        //
        // `prepared` 也算：它只说明正文已经写进输入框、没有提交。打开自动发送
        // 之后同一份草稿要能被接着提交（先只补点发送），页面把草稿丢了则退回
        // 全新投递。过去这里只发 queued，prepared 一旦产生就再也没人看它，
        // 事件永久卡死，还以队首身份挡住这条对话后面所有排队的事件。
        //
        // `uncertain` / `needs_attention` 不发：那两种要人核对，扩展自动重发
        // 正是需求里禁止的。但它们也不再挡路：它们已经停在自己那一轮上，后面
        // 的事件是之后才产生的轮次（ChatGPT 收到了更晚的回传才会派发），
        // 让一轮失败顺带把整条协作链堵死，就是这次要修的那个故障。
        const deliverable = pending.find((event) => event.status === 'queued' || event.status === 'prepared') || null;
        const event = deliverable ? {
          event_id: deliverable.event_id,
          chatgpt_conversation_id: deliverable.chatgpt_conversation_id,
          project_key: deliverable.project_key,
          task_id: deliverable.task_id,
          message: deliverable.message,
          // 明确告诉扩展：正文可能已经在输入框里，先试「只提交」，别重写一遍。
          prepared: deliverable.status === 'prepared',
          attempts: Number(deliverable.attempts) || 0,
          ...(deliverable.reason ? { reason: deliverable.reason } : {}),
          ...(deliverable.business_result ? { business_result: deliverable.business_result } : {}),
          auto_submit: binding.auto_submit === true,
        } : null;
        return sendJson(res, 200, {
          event,
          events: events.slice(-20).map(({ event_id, task_id, status, reason, created_at, delivered_at, reply_observation, continuation_task_ids, requeues, business_result, binding_id }) => ({
            event_id, task_id, status, ...(reason ? { reason } : {}),
            ...(delivered_at ? { delivered_at } : {}),
            ...(business_result ? { business_result } : {}),
            ...(reply_observation ? { reply_observation } : {}),
            ...(Array.isArray(continuation_task_ids) && continuation_task_ids.length
              ? { continuation_task_ids } : {}),
            ...(requeues ? { requeues } : {}),
            ...(status === 'prepared' ? { message: this.state.events[event_id]?.message } : {}),
            // 解绑重绑之后，这条对话下的旧事件仍然留在台账里（审计要看得到），
            // 但它们不属于当前这一版绑定。弹窗据此只把当前这一代的状态给用户看，
            // 否则刚绑好的对话会显示上一轮遗留的「最近一条回传已跳过」。
            // 判定和投递前的 stale 一致：binding_id 对不上、版本对不上、或它记录的
            // 那条任务实际跑在另一个原生会话里，都算旧一代。
            // 解绑当场作废的事件（binding_removed）一定属于上一代，版本递增之后
            // stale 也分得开，这里再显式带上它，是为了让「刚解绑」和「绑过又解绑」
            // 两种历史都稳定显示成旧一代，而不依赖版本字段恰好存在。
            ...(reason === 'binding_removed' || stale(this.state.events[event_id])
              ? { superseded: true } : {}),
            created_at,
          })),
        }, cors);
      }

      const ackMatch = url.pathname.match(/^\/v1\/events\/(br_evt_[a-f0-9]{32})\/ack$/u);
      if (req.method === 'POST' && ackMatch) {
        const body = await readJson(req);
        const event = this.state.events[ackMatch[1]];
        // `queued` 是回退，不是前进：扩展声明「开始自动发送」之后页面明确回报
        // 没发出去（按钮不可用、输入框写不进去）。页面给过证据，事件就该回队列
        // 等下一轮，而不是留下一条要人手清的结果不明。
        const allowed = new Set(['queued', 'prepared', 'sent', 'uncertain', 'needs_attention', 'skipped']);
        if (!event || !allowed.has(body.status)) return sendJson(res, 400, { error: 'invalid_event_ack' }, cors);
        if (event.status === 'sent') {
          // 已确认送达的事件仍允许补记回复观察：送达和「ChatGPT 真的回了」是
          // 两件事，后者要在页面渲染出回复之后才拿得到。这是唯一允许在终态上
          // 追加的证据，且不会改变 status。
          if (body.reply && typeof body.reply === 'object' && !Array.isArray(body.reply)) {
            this._recordReplyObservation(event, body.reply);
          }
          return sendJson(res, 200, { ok: true, status: 'sent' }, cors);
        }
        const advances = ['prepared', 'sent', 'uncertain', 'needs_attention', 'skipped'];
        // `uncertain → queued` 是允许的，但只有一种情况会用到：扩展先声明「开始
        // 自动发送」（事件变 uncertain），页面随后明确回报没发出去。那是页面给过
        // 证据的「没有发」，不是「不知道」，退回队列比留一条要人清的结果不明更
        // 接近事实。原因记在 reason 上，可查。
        const mayAdvance = (event.status === 'queued' && advances.includes(body.status))
          || (event.status === 'prepared' && [...advances, 'queued'].includes(body.status))
          || (event.status === 'uncertain' && ['sent', 'needs_attention', 'skipped', 'queued'].includes(body.status))
          || (event.status === 'needs_attention' && ['needs_attention', 'skipped'].includes(body.status));
        if (!mayAdvance) return sendJson(res, 409, { error: 'event_state_conflict', status: event.status }, cors);
        const wasSent = event.status === 'sent';
        event.status = body.status;
        // 「什么时候真的送达」必须单独记一笔。`updated_at` 会被续派挂接、回复
        // 观察反复重写：2026-11-26 午休那次，task_20261126044821_e8bc7b 的
        // updated_at 是 05:36:34——那是下一轮任务的创建时间，不是回传送出的时间。
        // 只看台账就只能得出「延迟 40 分钟」，看不出这 40 分钟里到底卡在哪。
        if (body.status === 'sent' && !wasSent) {
          event.delivered_at = new Date(this.now()).toISOString();
        }
        if (body.status === 'queued') {
          // 退回队列时把原因记下来：它是「页面确认没发出去」，不是「不知道」。
          // 保留在事件上，诊断与因果链都能看出这一轮为什么又排了一次。
          event.reason = String(body.reason || 'page_confirmed_not_sent').slice(0, 80).replace(/[^A-Za-z0-9_-]/gu, '_');
        }
        if (body.reason && body.status === 'needs_attention') {
          event.reason = String(body.reason).slice(0, 80).replace(/[^A-Za-z0-9_-]/gu, '_');
        }
        // 回执里可以带上「ChatGPT 是否真的回复了」的观察结果。这是独立于
        // 「消息已提交」的第二层证据：扩展在发送前拍了基线，发送后用页面真实
        // 渲染的用户消息和 assistant 回复体核对。我们把事实原样记下来，供
        // get_task / 诊断读取，不据此自行改写事件状态。
        if (body.reply && typeof body.reply === 'object' && !Array.isArray(body.reply)) {
          this._recordReplyObservation(event, body.reply);
        }
        event.attempts = Math.min(20, (event.attempts || 0) + 1);
        event.updated_at = new Date(this.now()).toISOString();
        this._persist();
        return sendJson(res, 200, { ok: true, status: event.status }, cors);
      }
      return sendJson(res, 404, { error: 'not_found' }, cors);
    } catch (err) {
      // 绑定被拒时把具体原因一并回给调用方（现在只有「不能派发」带 payload）。
      // 弹窗要能说清是 Agent 不支持、目录未知还是目录没授权，而不是一个笼统的
      // 错误码——灰显和点击后的提示必须说的是同一件事。
      return sendJson(res, err.statusCode || 400, {
        error: err.message || 'request_failed',
        ...(err.payload && typeof err.payload === 'object' ? err.payload : {}),
      }, cors);
    }
  }
}

export function createBrowserReturnServer({ cfg, manager, extensionOrigin = LEGACY_BROWSER_RETURN_ORIGIN, host = BROWSER_RETURN_HOST, port = BROWSER_RETURN_PORT, now = () => Date.now(), sidebarDirectory = listPairedAionUiSidebar, applyPermission = applyConversationPermission, identityDirectory = inspectPairedConversationIdentities }) {
  if (host !== '127.0.0.1') throw new TypeError('browser_return_must_bind_loopback');
  let server;
  const broker = new BrowserReturnBroker({
    cfg, manager, extensionOrigin, now, sidebarDirectory, applyPermission, identityDirectory,
    localPort: () => server?.address()?.port || port,
  });
  server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, `http://${BROWSER_RETURN_HOST}:${port}`); } catch {
      sendJson(res, 400, { error: 'invalid_url' });
      return;
    }
    try {
      const operation = () => broker.handle(req, res, url);
      const handled = broker._isBindingMutation(req, url)
        ? await broker._serializeBindingMutation(operation)
        : await operation();
      if (!handled) sendJson(res, 404, { error: 'not_found' });
    } catch {
      sendJson(res, 500, { error: 'internal_error' });
    }
  });
  return { server, broker, host, port };
}
