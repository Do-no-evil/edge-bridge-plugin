#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { loadConfig, ROOT } from './src/config.mjs';
import { aionuiRuntimeReady } from './src/aionui.mjs';
import { TaskManager } from './src/tasks.mjs';
import { createServer } from './src/http.mjs';
import { AgentLoop, createMockReviewer } from './src/agent-loop.mjs';
import { AionUiReviewerAdapter } from './src/agent-loop-reviewer-adapter.mjs';
import { BridgeWorkerDispatcherAdapter } from './src/agent-loop-dispatcher-adapter.mjs';
import { ApprovalFeishuNotifier } from './src/approval-feishu-notifier.mjs';
import { CollaborationWatchdog } from './src/collaboration-watchdog.mjs';
import { createBrowserReturnPairingCode, createBrowserReturnServer } from './src/browser-return.mjs';
import { MikaInbox } from './src/mika-inbox.mjs';
import { ReportCardService } from './src/report-card.mjs';
import { ReportFactsIndex } from './src/report-facts.mjs';
import { ReportWorkflowScheduler } from './src/report-workflow.mjs';
import { readChatgptPushMessages, resolveFeishuChatId } from './src/feishu-send.mjs';
import { WorkLogService } from './src/work-log.mjs';
import { createBridgeTaskRouteAdapters, FixedTaskRouteRegistry } from './src/task-routes.mjs';
import {
  grantConversationScope,
  grantWorkspaceRoot,
  inspectConversationScopeGrant,
  inspectWorkspaceGrant,
  revokeConversationScope,
  revokeWorkspaceRoot,
  verifyConversationScopeAnchor,
} from './src/workspace-allowlist.mjs';
import {
  inspectPairedConversationIdentities,
  listPairedAionUiProjects,
} from './src/aionui-conversation-directory.mjs';

const HELP = `chatgpt-aion-bridge — ChatGPT 网页版 ↔ AionUi/Codex 轻量任务中转

用法:
  node bridge.mjs init                         初始化配置（生成 token 与默认工作目录）
  node bridge.mjs serve [--port 8765]          启动本地服务（仅监听 127.0.0.1）
  node bridge.mjs doctor                       自检 Codex / 配置 / 工作目录
  node bridge.mjs info                         查看服务与默认工作目录
  node bridge.mjs submit --prompt "..."        提交任务
        [--workspace DIR] [--thread THREAD_ID] [--round N]
        [--backend aionui|codex_cli] [--conversation-id AIONUI_ID]
        [--idem KEY] [--timeout SECONDS] [--wait SECONDS]
        [-f FILE | -]                          从文件或 stdin 读取 prompt
  node bridge.mjs status <task_id>             查看状态
  node bridge.mjs wait <task_id> [--timeout S] 等待到终态（默认 50 秒）
  node bridge.mjs answer <task_id> --text "..." 人工补充信息并继续
  node bridge.mjs cancel <task_id>             取消任务
  node bridge.mjs list [--limit N]             最近任务
  node bridge.mjs cat <task_id> <rel_path>     读取产出文件
  node bridge.mjs relay [--new] [--with-files] 网页版接力：读剪贴板 → 执行 → 结果写回剪贴板
  node bridge.mjs token                        打印本地 API token
  node bridge.mjs mcp-url                      打印 MCP 连接地址
  node bridge.mjs extension-pair               生成一次性浏览器扩展配对码（10 分钟有效）
  node bridge.mjs allow-workspace DIR [--yes]  授权 AionUi 会话的工作目录（先预检，--yes 才写入）
  node bridge.mjs deny-workspace DIR [--yes]   撤销某条已授权的目录
  node bridge.mjs grant-conversation-scope [--yes]
                                               一次性授权「当前配对用户的 AionUi 会话目录范围」，
                                               之后新建的普通 Claude/Codex 会话可直接绑定
  node bridge.mjs revoke-conversation-scope [--yes]
                                               撤销上面的范围授权（外部目录白名单不动）

所有命令可加 --json 输出原始 JSON。
`;

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.flags.json = true;
    else if (a === '--quiet') out.flags.quiet = true;
    else if (a === '--new') out.flags.new = true;
    else if (a === '--with-files') out.flags.withFiles = true;
    else if (a === '--no-copy') out.flags.noCopy = true;
    else if (a === '--resume') out.flags.resume = true;
    else if (a === '-f' || a === '--file') out.flags.file = argv[++i];
    else if (a === '--prompt') out.flags.prompt = argv[++i];
    else if (a === '--text') out.flags.text = argv[++i];
    else if (a === '--answer') out.flags.answer = argv[++i];
    else if (a === '--workspace') out.flags.workspace = argv[++i];
    else if (a === '--backend') out.flags.backend = argv[++i];
    else if (a === '--conversation-id') out.flags.conversationId = argv[++i];
    else if (a === '--thread') out.flags.thread = argv[++i];
    else if (a === '--round') out.flags.round = argv[++i];
    else if (a === '--idem') out.flags.idem = argv[++i];
    else if (a === '--timeout') out.flags.timeout = argv[++i];
    else if (a === '--wait') out.flags.wait = argv[++i];
    else if (a === '--limit') out.flags.limit = argv[++i];
    else if (a === '--port') out.flags.port = argv[++i];
    else if (a === '--yes') out.flags.yes = true;
    else out._.push(a);
  }
  return out;
}

function baseUrl(cfg) {
  return `http://127.0.0.1:${cfg.port}`;
}

async function api(cfg, method, p, body) {
  const res = await fetch(`${baseUrl(cfg)}${p}`, {
    method,
    headers: {
      authorization: `Bearer ${cfg.auth.token}`,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({ error: 'invalid_response' }));
  if (!res.ok) {
    const msg = json?.error || `HTTP ${res.status}`;
    const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    err.status = res.status;
    throw err;
  }
  return json;
}

function readPrompt(flags, positional) {
  if (flags.prompt != null) return String(flags.prompt);
  if (flags.file) return fs.readFileSync(flags.file, 'utf8');
  if (positional === '-') return fs.readFileSync(0, 'utf8');
  return null;
}

function fmtTask(t, verbose = false) {
  const lines = [];
  lines.push(`task_id   : ${t.task_id}`);
  lines.push(`status    : ${t.status}${t.user_action_required ? '  (需要人工输入)' : ''}`);
  lines.push(`backend   : ${t.backend || 'codex_cli'}`);
  lines.push(`round     : ${t.round ?? '-'}   attempts: ${t.attempts ?? 0}`);
  lines.push(`workspace : ${t.workspace}`);
  if (t.thread_id) lines.push(`thread_id : ${t.thread_id}`);
  if (t.conversation_id) lines.push(`conversation_id: ${t.conversation_id}`);
  if (t.aionui_status) {
    lines.push(`AionUi    : ${t.aionui_status.state || '-'}${t.aionui_status.task_status ? ` / ${t.aionui_status.task_status}` : ''}`);
  }
  if (t.created_at) lines.push(`created   : ${t.created_at}`);
  if (t.started_at) lines.push(`started   : ${t.started_at}`);
  if (t.finished_at) lines.push(`finished  : ${t.finished_at}`);
  if (t.error) lines.push(`error     : ${t.error}`);
  if (t.questions?.length) {
    lines.push('questions :');
    t.questions.forEach((q, i) => lines.push(`  ${i + 1}. ${q}`));
  }
  if (t.summary) {
    lines.push('summary   :');
    lines.push(
      t.summary
        .split('\n')
        .map((l) => `  ${l}`)
        .join('\n')
    );
  }
  if (t.artifacts?.length) {
    lines.push('artifacts :');
    for (const a of t.artifacts) lines.push(`  - ${a.path}  (${a.size} bytes)`);
  }
  if (verbose && t.prompt) {
    lines.push('prompt    :');
    lines.push(t.prompt.split('\n').map((l) => `  ${l}`).join('\n'));
  }
  return lines.join('\n');
}

const TERMINAL = ['completed', 'failed', 'timeout', 'cancelled', 'needs_input', 'interrupted'];

// 某些终端（如由脚本启动、无 LANG）下 pbcopy/pbpaste 会静默丢弃非 ASCII 文本，
// 这里显式补一个 UTF-8 locale。
const CLIP_ENV = {
  ...process.env,
  LANG: process.env.LANG || 'en_US.UTF-8',
  LC_ALL: process.env.LC_ALL || process.env.LANG || 'en_US.UTF-8',
};

function readClipboard() {
  try {
    return execFileSync('pbpaste', { encoding: 'utf8', env: CLIP_ENV });
  } catch {
    return '';
  }
}

function writeClipboard(text) {
  try {
    execFileSync('pbcopy', { input: text, env: CLIP_ENV });
    return true;
  } catch {
    return false;
  }
}

const SESSION_FILE = () => path.join(loadConfig({ create: false }).dataDir, 'session.json');

function readSession() {
  try {
    return JSON.parse(fs.readFileSync(SESSION_FILE(), 'utf8'));
  } catch {
    return { thread_id: null, round: 0, last_task_id: null, workspace: null };
  }
}

function writeSession(s) {
  const f = SESSION_FILE();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(s, null, 2), { mode: 0o600 });
}

/** 把终态任务渲染成可直接粘贴给 ChatGPT 的结果块。 */
async function renderRelayBlock(cfg, t, { withFiles }) {
  if (t.status === 'needs_input') {
    const qs = (t.questions || []).map((q, i) => `${i + 1}. ${q}`).join('\n');
    return [
      `[BRIDGE NEEDS INPUT] ${t.task_id}（第 ${t.round} 轮）`,
      '',
      '执行方已暂停，需要你补充以下信息：',
      '',
      qs || '(未给出结构化问题，请查看执行摘要)',
      '',
      t.summary ? `执行方说明：\n${t.summary}` : '',
      '',
      '答复后我会继续在同一线程执行。',
    ]
      .filter((l) => l !== undefined)
      .join('\n');
  }

  const out = [
    `[BRIDGE RESULT] ${t.task_id} | 第 ${t.round} 轮 | ${t.status}`,
    `thread_id: ${t.thread_id || '(无)'}`,
    `workspace: ${t.workspace}`,
    t.finished_at ? `完成时间: ${t.finished_at}` : '',
    '',
    '执行摘要：',
    t.summary || '(无)',
  ];

  if (t.error) out.push('', `错误：${t.error}`);

  if (t.artifacts?.length) {
    out.push('', '产出文件：');
    for (const a of t.artifacts) {
      out.push(`- ${a.path}  (${a.size} bytes, sha256 ${String(a.sha256 || '').slice(0, 12)})`);
    }
    if (withFiles) {
      for (const a of t.artifacts) {
        try {
          const r = await api(
            cfg,
            'GET',
            `/api/tasks/${t.task_id}/artifact?path=${encodeURIComponent(a.path)}&max_bytes=20000`
          );
          out.push('', `--- 文件内容：${a.path} ---`, r.content || '(空)');
          if (r.truncated) out.push(`（已截断，完整文件在 ${t.workspace}/${a.path}）`);
        } catch (e) {
          out.push('', `--- 文件内容：${a.path} ---`, `读取失败：${e.message}`);
        }
      }
    } else {
      out.push('', '（需要文件正文时，在终端运行：node bridge.mjs cat ' + t.task_id + ' <路径>）');
    }
  }

  out.push(
    '',
    t.status === 'completed'
      ? '请复核以上结果。若不满足要求，直接给出下一轮任务（我会在同一线程继续）；若达标，请输出最终结论。'
      : '本轮未成功完成，请判断是重试、换方案，还是需要我人工排查。'
  );

  return out.filter((l) => l !== '').join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));
  const cfg = loadConfig({ create: cmd === 'init' || cmd === 'serve' || cmd === 'doctor' });

  switch (cmd) {
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      console.log(HELP);
      return;

    case 'init': {
      console.log('配置已就绪：');
      console.log(`  配置文件 : ${cfg.configFile}`);
      console.log(`  数据目录 : ${cfg.dataDir}`);
      console.log(`  默认工作目录 : ${cfg.defaultWorkspace}`);
      console.log(`  监听地址 : http://${cfg.host}:${cfg.port} (仅本机)`);
      console.log('');
      console.log('本地 API token（请勿外传）：');
      console.log(`  ${cfg.auth.token}`);
      console.log('');
      console.log(`MCP 地址（本机）: ${baseUrl(cfg)}${cfg.mcp.path}`);
      console.log(`MCP 备用 secret 路径: ${baseUrl(cfg)}${cfg.mcp.path}/${cfg.auth.secretPath}`);
      return;
    }

    case 'serve': {
      if (args.flags.port) cfg.port = Number(args.flags.port);
      const manager = new TaskManager(cfg);
      const reviewer = cfg.agentLoop.realReviewEnabled
        ? new AionUiReviewerAdapter({ cfg, manager }) : createMockReviewer();
      // 两套续派开关各自需要派发器：本地模型审查用 autoContinueEnabled，
      // ChatGPT 原生审查用 chatgptReviewAutoContinue。只按前者构造派发器，
      // 会让后者的「自动续派」永远静默退化成 dry_run。
      const dispatcher = cfg.agentLoop.autoContinueEnabled || cfg.agentLoop.chatgptReviewAutoContinue
        ? new BridgeWorkerDispatcherAdapter({ cfg, manager }) : null;
      manager.agentLoop = new AgentLoop({ cfg, manager, reviewer, dispatcher });
      // 日报/周报/月报的可编辑卡片：卡片发送与「确认定稿」后的正文保存都在本机，
      // 不写飞书「汇报」、不建云文档。回调复用审批通知那条唯一的
      // card.action.trigger 消费连接（同一 EventKey 只允许一个 consumer）。
      // ChatGPT 每天定时推一次的工作记录（只在对话里完成的调研、讨论、决策）。
      // 只追加，供日报起草时和交付物台账、任务记录一起作为候选来源。
      manager.workLog = new WorkLogService({ cfg });
      manager.reportCards = new ReportCardService({
        cfg,
        workLog: manager.workLog,
        selfChatId: cfg.reportCards?.selfChatId || null,
        // 「今天有没有收到 ChatGPT 推送」不能只看 log_work：它 17:00 推的其实是
        // 私聊里一条「【ChatGPT 今日成果】」消息，只读只扫这条会话。
        scanPushes: readChatgptPushMessages,
        resolveChatId: resolveFeishuChatId,
      });
      manager.approvalFeishuNotifier = new ApprovalFeishuNotifier({
        cfg, manager, reportCards: manager.reportCards,
      });
      manager.approvalFeishuNotifier.start();
      const { server, mcpPath } = createServer({ cfg, manager });
      const browserReturn = createBrowserReturnServer({ cfg, manager });
      // Agent Loop 登记审查后要能把已入队的回传改写成审查版正文，走的就是这个引用。
      manager.browserReturn = browserReturn.broker;
      // 固定 task_key 路由只在显式登记、授权且身份可核验时工作。注册表缺省为空；
      // 这里仅提供 MCP 派发入口，不创建或启动任何定时器。
      manager.taskRouteRegistry = new FixedTaskRouteRegistry({
        cfg,
        adapters: createBridgeTaskRouteAdapters({ broker: browserReturn.broker, manager }),
      });
      manager.reportFacts = new ReportFactsIndex({
        ledgerPath: path.join(cfg.dataDir, 'report-facts.json'),
      });
      manager.reportWorkflow = new ReportWorkflowScheduler({
        cfg,
        manager,
        registry: manager.taskRouteRegistry,
        facts: manager.reportFacts,
        cards: manager.reportCards,
      });
      if (manager.reportWorkflow.start()) console.log('[bridge] independent Mika report scheduler enabled');
      else console.log('[bridge] independent Mika report scheduler disabled');
      // 协同停摆提醒要读绑定台账（判断「登记之后绑定有没有换代」），所以必须
      // 排在 browserReturn 之后。默认关闭：开关在 collaborationStallNotifications。
      manager.collaborationWatchdog = new CollaborationWatchdog({ cfg, manager });
      manager.collaborationWatchdog.start();
      // Mika 主动发起 → ChatGPT：读已绑定 issue 上 agent 发的 [→ChatGPT] 评论，
      // 登记后由浏览器回传链路投递。依赖绑定台账，所以排在 browserReturn 之后。
      manager.mikaInbox = new MikaInbox({ cfg, manager, broker: browserReturn.broker });
      if (manager.mikaInbox.start()) console.log('[bridge] mika inbox polling enabled');
      // 长任务超时后迟到完成的有界只读观察。只处理已接受、锚点齐备的 timeout
      // 任务，不重发、不重新调度；与审批通知的 timeout watch 共用同一个在途表。
      manager.startLateCompletionWatch?.({ intervalMs: 60_000, maxAgeMs: 24 * 60 * 60 * 1000 });
      server.listen(cfg.port, cfg.host, () => {
        console.log(`[bridge] listening on http://${cfg.host}:${cfg.port}`);
        console.log(`[bridge] MCP endpoint: http://${cfg.host}:${cfg.port}${mcpPath}`);
        console.log(`[bridge] default workspace: ${cfg.defaultWorkspace}`);
        console.log(`[bridge] 本地 API token: 运行 node bridge.mjs token 查看`);
      });
      browserReturn.server.listen(browserReturn.port, browserReturn.host, () => {
        console.log(`[bridge] browser return endpoint: http://${browserReturn.host}:${browserReturn.port}`);
        // 预热派发解析器要用的身份快照：解析器是同步的，缓存空着的时候
        // 重启后的第一条任务会因为「无法确认 Agent」被拒绝。
        browserReturn.broker.warm?.().catch(() => {});
      });
      browserReturn.server.on('error', (err) => {
        console.error(`[bridge] browser return listener unavailable (${err.code || 'error'})`);
      });
      const shutdown = (sig) => {
        console.log(`\n[bridge] ${sig} received, shutting down...`);
        manager.agentLoop?.close();
        manager.approvalFeishuNotifier?.close();
        manager.reportWorkflow?.close();
        manager.collaborationWatchdog?.close();
        manager.mikaInbox?.close();
        manager.closeLateCompletionWatch?.();
        browserReturn.broker.close();
        for (const t of manager.running.values()) {
          if (t.pid) {
            try {
              process.kill(-t.pid, 'SIGTERM');
            } catch {
              try {
                process.kill(t.pid, 'SIGTERM');
              } catch {}
            }
          }
        }
        if (browserReturn.server.listening) browserReturn.server.close();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 1500).unref();
      };
      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
      return;
    }

    case 'doctor': {
      const codexBin = cfg.codex.command || 'codex';
      const v = spawnSync(codexBin, ['--version'], { encoding: 'utf8' });
      console.log('== 环境自检 ==');
      console.log(`项目目录   : ${ROOT}`);
      console.log(`配置文件   : ${cfg.configFile}`);
      console.log(`数据目录   : ${cfg.dataDir}`);
      console.log(`默认工作目录: ${cfg.defaultWorkspace} ${fs.existsSync(cfg.defaultWorkspace) ? '✓' : '✗ 不存在'}`);
      console.log(`允许的工作目录根: ${cfg.allowedWorkspaceRoots.join(', ')}`);
      console.log(`Codex      : ${v.status === 0 ? v.stdout.trim() : `不可用 (${v.error?.message || v.stderr})`}`);
      console.log(`Codex 沙箱 : ${cfg.codex.sandbox} (network=${cfg.codex.networkAccess})`);
      const aionui = aionuiRuntimeReady(cfg);
      console.log(`AionUi CLI : ${aionui.ready ? '可用（原生会话后端）' : '当前运行时上下文不可用'}`);
      console.log(`监听       : ${cfg.host}:${cfg.port}`);
      const codexHome = process.env.CODEX_HOME || path.join(process.env.HOME || '', '.codex');
      console.log(`CODEX_HOME : ${codexHome} ${fs.existsSync(path.join(codexHome, 'config.toml')) ? '(config.toml ✓)' : ''}`);
      return;
    }

    case 'token':
      console.log(cfg.auth.token);
      return;

    case 'extension-pair': {
      const pairing = createBrowserReturnPairingCode(cfg);
      console.log('一次性浏览器扩展配对码（10 分钟内在目标 ChatGPT 页面中输入）：');
      console.log(pairing.code);
      console.log(`有效期至：${pairing.expires_at}`);
      return;
    }

    // 授权一条 AionUi 会话的工作目录。两步：先预检并原样打印将要写入的内容，
    // 带 --yes 才落盘。拒绝根目录和过浅的路径——那不是「授权一个目录」，是
    // 把整个白名单关掉。
    case 'allow-workspace': {
      const dir = args._[0];
      if (!dir) {
        console.error('用法: node bridge.mjs allow-workspace /绝对路径 [--yes]');
        process.exitCode = 2;
        return;
      }
      let inspection;
      try { inspection = inspectWorkspaceGrant(cfg, dir); } catch (err) {
        console.error(`拒绝授权：${err.message}`);
        process.exitCode = 2;
        return;
      }
      console.log('== 工作目录授权预检 ==');
      console.log(`目标目录   : ${inspection.path}`);
      if (inspection.symlinked) console.log(`真实路径   : ${inspection.real_path}（目标本身是符号链接）`);
      console.log(`目录存在   : ${inspection.exists ? '是' : '否'}`);
      console.log(`配置文件   : ${inspection.config_file}`);
      console.log(`现有白名单 : ${inspection.allowed_workspace_roots.join(', ') || '（空）'}`);
      console.log(`当前状态   : ${inspection.already_allowed
        ? `已被 ${inspection.covered_by} 覆盖，无需重复授权`
        : '不在白名单内'}`);
      if (inspection.already_allowed) return;
      if (!inspection.exists) {
        console.error('目录不存在，不能授权一个不存在的路径。');
        process.exitCode = 2;
        return;
      }
      if (!args.flags.yes) {
        console.log('');
        console.log('确认这是你要授权的目录后，加上 --yes 重新执行才会写入配置。');
        return;
      }
      let result;
      try { result = grantWorkspaceRoot(cfg, dir); } catch (err) {
        console.error(`授权未完成：${err.message}`);
        process.exitCode = 1;
        return;
      }
      console.log(`已写入。新的白名单：${result.allowed_workspace_roots.join(', ')}`);
      console.log('Bridge 需要重启才能生效：launchctl kickstart -k gui/$(id -u)/com.sirius.chatgpt-aion-bridge');
      return;
    }

    case 'deny-workspace': {
      const dir = args._[0];
      if (!dir) {
        console.error('用法: node bridge.mjs deny-workspace /绝对路径 [--yes]');
        process.exitCode = 2;
        return;
      }
      let target;
      try { target = inspectWorkspaceGrant(cfg, dir); } catch (err) {
        console.error(`拒绝处理：${err.message}`);
        process.exitCode = 2;
        return;
      }
      if (!args.flags.yes) {
        console.log(`将撤销精确路径 ${target.path} 的授权（其它根目录不动）。加 --yes 执行。`);
        return;
      }
      let result;
      try { result = revokeWorkspaceRoot(cfg, dir); } catch (err) {
        console.error(`撤销未完成：${err.message}`);
        process.exitCode = 1;
        return;
      }
      console.log(result.removed
        ? `已撤销。当前白名单：${result.allowed_workspace_roots.join(', ') || '（空）'}`
        : `配置里没有这条精确路径，未改动。`);
      return;
    }

    // 一次性授权「当前配对用户的 AionUi 会话目录范围」。
    //
    // AionUi 每新建一条普通会话就在 `~/.aionui/conversations/users/<uid>/<Y>/<M>/<D>/`
    // 下多一个 `<backend>-temp-<convId>` 目录，逐个 allow-workspace 永远跟不上。
    // 这里不放宽白名单，而是另记一条有边界的范围授权；外部自定义目录仍然只能
    // 走 allow-workspace。
    //
    // 三步核验，任何一步拿不到就拒绝：
    //   1. 配对用户：只认 AionUi 自己报告的 user_id（`/api/auth/user`，或库里唯一
    //      的非系统用户）；
    //   2. 真实会话归属：锚点会话必须真实存在，其详情里的工作目录必须就是那条
    //      temp 目录，且该会话属于上面这个用户；
    //   3. 规范化路径：形状、深度、日期段、backend、会话号全部固定，真实路径
    //      不得被符号链接改道到范围外。
    case 'grant-conversation-scope': {
      const directory = await listPairedAionUiProjects({ cacheMs: 0 });
      if (!directory.available) {
        console.error(`无法核验当前配对用户（${directory.reason || 'unavailable'}），未做任何写入。`);
        console.error('请先在 AionUi 里完成桌面端配对，再重试。');
        process.exitCode = 2;
        return;
      }
      // 三步核验收敛在 `verifyConversationScopeAnchor` 一处，CLI 只负责展示与写入。
      let verified;
      try {
        verified = await verifyConversationScopeAnchor({
          directory,
          inspectIdentities: inspectPairedConversationIdentities,
        });
      } catch {
        verified = { ok: false, reason: 'identity_unavailable' };
      }
      if (!verified.ok) {
        const hints = {
          user_unknown: 'AionUi 没有报告当前用户，拒绝猜测。',
          no_conversation_dir: `配对用户 ${directory.user_id || '未知'} 名下没有可核验的 AionUi 自动会话目录；先让 AionUi 新建一条普通 Claude/Codex 会话。`,
          conversation_not_found: '锚点会话在 AionUi 详情接口里读不到，无法核验真实归属。',
          conversation_workspace_mismatch: '会话详情里的工作目录与库/侧边栏列出的不一致。',
          identity_unavailable: '读取 AionUi 会话详情失败，无法核验归属。',
        };
        console.error(`拒绝授权：${verified.reason}${hints[verified.reason] ? `——${hints[verified.reason]}` : ''}`);
        console.error('未做任何写入。');
        process.exitCode = 2;
        return;
      }
      const userId = verified.user_id;
      const anchorWorkspace = verified.workspace;
      const configFile = cfg.configFile;
      let inspection;
      try {
        inspection = inspectConversationScopeGrant({ userId, workspace: anchorWorkspace, configFile });
      } catch (err) {
        console.error(`拒绝授权：${err.message}`);
        process.exitCode = 2;
        return;
      }
      if (args.flags.json) {
        console.log(JSON.stringify(inspection, null, 2));
        if (args.flags.yes && !inspection.already_granted) {
          grantConversationScope({ userId, workspace: anchorWorkspace, configFile });
        }
        return;
      }
      console.log('== AionUi 会话目录范围授权预检 ==');
      console.log(`配对用户   : ${inspection.user_id}（来自 AionUi）`);
      console.log(`锚点会话   : ${inspection.conversation_id}（${inspection.backend}）`);
      console.log(`锚点目录   : ${inspection.conversation_workspace}`);
      console.log(`授权范围   : ${inspection.root}`);
      console.log(`真实根     : ${inspection.real_root}`);
      console.log(`配置文件   : ${inspection.config_file}`);
      console.log(`当前状态   : ${inspection.already_granted
        ? '这个用户的范围已经授权过，无需重复写入'
        : (inspection.previous_user_id
          ? `将替换另一个用户（${inspection.previous_user_id}）的范围授权`
          : '未授权')}`);
      console.log('');
      console.log('范围只覆盖这个用户的 conversations/users/<uid>/<Y>/<M>/<D>/<backend>-temp-<id> 目录；');
      console.log('家目录、文件系统根、外部自定义目录都不在范围内，也不改动 allowedWorkspaceRoots。');
      if (inspection.already_granted) return;
      if (!args.flags.yes) {
        console.log('确认无误后加上 --yes 重新执行才会写入配置。');
        return;
      }
      const result = grantConversationScope({ userId, workspace: anchorWorkspace, configFile });
      console.log(`已写入。范围：${result.root}`);
      console.log('Bridge 需要重启才能生效：launchctl kickstart -k gui/$(id -u)/com.sirius.chatgpt-aion-bridge');
      return;
    }

    case 'revoke-conversation-scope': {
      if (!args.flags.yes) {
        console.log('将删除 AionUi 会话目录范围授权（allowedWorkspaceRoots 里的条目一条都不动）。加 --yes 执行。');
        return;
      }
      let result;
      try { result = revokeConversationScope({ configFile: cfg.configFile }); } catch (err) {
        console.error(`撤销未完成：${err.message}`);
        process.exitCode = 1;
        return;
      }
      if (!result.removed) {
        console.log('配置里没有范围授权，未改动。');
        return;
      }
      console.log(`已撤销 ${result.scope?.user_id || ''} 的会话目录范围授权。`);
      console.log('Bridge 需要重启才能生效：launchctl kickstart -k gui/$(id -u)/com.sirius.chatgpt-aion-bridge');
      return;
    }

    case 'mcp-url': {
      console.log(`local : ${baseUrl(cfg)}${cfg.mcp.path}`);
      console.log(`secret: ${baseUrl(cfg)}${cfg.mcp.path}/${cfg.auth.secretPath}`);
      console.log(`token : ${cfg.auth.token}`);
      return;
    }

    case 'info': {
      const r = await api(cfg, 'GET', '/api/info');
      console.log(JSON.stringify(r, null, 2));
      return;
    }

    case 'submit': {
      const prompt = readPrompt(args.flags, args._[0]);
      if (!prompt || !prompt.trim()) throw new Error('缺少 prompt：用 --prompt / -f FILE / - 传入');
      const body = {
        prompt,
        backend: args.flags.backend,
        workspace: args.flags.workspace,
        thread_id: args.flags.thread,
        conversation_id: args.flags.conversationId,
        round: args.flags.round ? Number(args.flags.round) : undefined,
        idempotency_key: args.flags.idem,
        timeout_seconds: args.flags.timeout ? Number(args.flags.timeout) : undefined,
        wait_seconds: args.flags.wait ? Number(args.flags.wait) : 0,
      };
      const r = await api(cfg, 'POST', '/api/tasks', body);
      if (args.flags.json) console.log(JSON.stringify(r, null, 2));
      else {
        console.log(`已提交: ${r.task_id}  status=${r.status}${r.duplicate ? ' (重复请求，返回已有任务)' : ''}`);
        if (args.flags.wait) console.log(fmtTask(r));
      }
      return;
    }

    case 'relay': {
      const session = readSession();

      // 模式一：回答 needs_input 后继续
      if (args.flags.answer != null) {
        const text = String(args.flags.answer);
        if (!text.trim()) throw new Error('answer 不能为空');
        const answered = await api(cfg, 'POST', `/api/tasks/${session.last_task_id}/input`, {
          answer: text,
        });
        console.log(`已提交人工答复，继续执行 ${answered.task_id} …`);
        const done = await api(cfg, 'GET', `/api/tasks/${answered.task_id}/wait?timeout=240`);
        let final = done;
        while (!TERMINAL.includes(final.status)) {
          final = await api(cfg, 'GET', `/api/tasks/${final.task_id}/wait?timeout=240`);
          process.stderr.write('.');
        }
        const block = await renderRelayBlock(cfg, final, { withFiles: args.flags.withFiles });
        const copied = args.flags.noCopy ? false : writeClipboard(block);
        console.log('');
        console.log(block);
        console.log('');
        console.log(copied ? '✅ 结果已复制到剪贴板，回到 ChatGPT 直接 Cmd+V 粘贴。' : '（未能写入剪贴板，请手动复制上面的内容）');
        writeSession({ ...session, thread_id: final.thread_id, round: final.round, last_task_id: final.task_id });
        if (final.status !== 'completed' && final.status !== 'needs_input') process.exitCode = 1;
        return;
      }

      // 模式二：提交新一轮
      let prompt = readPrompt(args.flags, args._[0]);
      if (!prompt || !prompt.trim()) {
        prompt = readClipboard();
        if (!prompt.trim()) {
          throw new Error('剪贴板为空。请先在 ChatGPT 里复制任务，或使用 --prompt / -f FILE / -。');
        }
        console.log('已读取剪贴板内容作为本轮任务。');
      }

      const startNew = args.flags.new || !session.thread_id;
      const thread = startNew ? undefined : session.thread_id;
      const round = startNew ? 1 : (session.round || 1) + 1;

      const submitted = await api(cfg, 'POST', '/api/tasks', {
        prompt,
        backend: 'codex_cli',
        thread_id: thread,
        workspace: args.flags.workspace || session.workspace || undefined,
        round,
        idempotency_key: args.flags.idem,
        timeout_seconds: args.flags.timeout ? Number(args.flags.timeout) : undefined,
      });

      console.log(
        `已提交 ${submitted.task_id}（第 ${round} 轮${thread ? '，续接线程 ' + thread.slice(0, 8) + '…' : '，新线程'}）`
      );

      let final = submitted;
      const deadline = Date.now() + (args.flags.timeout ? Number(args.flags.timeout) * 1000 : 3_600_000);
      while (!TERMINAL.includes(final.status) && Date.now() < deadline) {
        final = await api(cfg, 'GET', `/api/tasks/${final.task_id}/wait?timeout=240`);
        if (!TERMINAL.includes(final.status)) process.stderr.write('.');
      }

      writeSession({
        thread_id: final.thread_id || session.thread_id,
        round: final.round || round,
        last_task_id: final.task_id,
        workspace: final.workspace,
      });

      const block = await renderRelayBlock(cfg, final, { withFiles: args.flags.withFiles });
      const copied = args.flags.noCopy ? false : writeClipboard(block);
      console.log('');
      console.log(block);
      console.log('');
      if (final.status === 'needs_input') {
        console.log('⏸  任务需要你补充信息。答复后运行：');
        console.log('   node bridge.mjs relay --answer "你的答复"');
        console.log('   或者：node bridge.mjs answer ' + final.task_id + ' --text "你的答复"');
      } else {
        console.log(
          copied
            ? '✅ 结果已复制到剪贴板，回到 ChatGPT 直接 Cmd+V 粘贴。'
            : '（未能写入剪贴板，请手动复制上面的内容）'
        );
      }
      if (final.status !== 'completed' && final.status !== 'needs_input') process.exitCode = 1;
      return;
    }

    case 'status': {
      const id = args._[0];
      if (!id) throw new Error('缺少 task_id');
      const r = await api(cfg, 'GET', `/api/tasks/${id}`);
      console.log(args.flags.json ? JSON.stringify(r, null, 2) : fmtTask(r, true));
      return;
    }

    case 'wait': {
      const id = args._[0];
      if (!id) throw new Error('缺少 task_id');
      const secs = args.flags.timeout ? Number(args.flags.timeout) : 50;
      const r = await api(cfg, 'GET', `/api/tasks/${id}/wait?timeout=${secs}`);
      console.log(args.flags.json ? JSON.stringify(r, null, 2) : fmtTask(r));
      return;
    }

    case 'answer': {
      const id = args._[0];
      const text = args.flags.text || args._.slice(1).join(' ');
      if (!id || !text.trim()) throw new Error('用法: answer <task_id> --text "..."');
      const r = await api(cfg, 'POST', `/api/tasks/${id}/input`, { answer: text });
      console.log(args.flags.json ? JSON.stringify(r, null, 2) : fmtTask(r));
      return;
    }

    case 'cancel': {
      const id = args._[0];
      if (!id) throw new Error('缺少 task_id');
      const r = await api(cfg, 'POST', `/api/tasks/${id}/cancel`);
      console.log(args.flags.json ? JSON.stringify(r, null, 2) : fmtTask(r));
      return;
    }

    case 'list': {
      const limit = args.flags.limit ? Number(args.flags.limit) : 10;
      const r = await api(cfg, 'GET', `/api/tasks?limit=${limit}`);
      if (args.flags.json) console.log(JSON.stringify(r, null, 2));
      else {
        for (const t of r.tasks) {
          const s = (t.summary || '').replace(/\s+/g, ' ').slice(0, 50);
          console.log(`${t.task_id}  ${t.status.padEnd(11)} r${t.round}  ${t.created_at}  ${s}`);
        }
      }
      return;
    }

    case 'cat': {
      const [id, rel] = args._;
      if (!id || !rel) throw new Error('用法: cat <task_id> <相对路径>');
      const r = await api(
        cfg,
        'GET',
        `/api/tasks/${id}/artifact?path=${encodeURIComponent(rel)}`
      );
      process.stdout.write(r.content || '');
      if (!(r.content || '').endsWith('\n')) process.stdout.write('\n');
      return;
    }

    default:
      console.error(`未知命令: ${cmd}\n`);
      console.log(HELP);
      process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error(`错误: ${err.message}`);
  process.exitCode = 1;
});
