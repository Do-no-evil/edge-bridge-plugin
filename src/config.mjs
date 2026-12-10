import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { conversationScopeCovers } from './aionui-conversation-scope.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CONFIG_FILE = path.join(ROOT, 'bridge.config.json');

/**
 * lark-cli 的默认位置。写死过 `/Users/sirius/.local/bin/lark-cli`——那只是作者
 * 机器上的安装位置。换机器后默认路径失效，飞书通知会在没人配置过的情况下静默
 * 停发。按当前用户主目录算，语义不变（本机结果仍是同一个路径）。
 */
function defaultLarkCliPath() {
  return path.join(os.homedir(), '.local', 'bin', 'lark-cli');
}

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8765,
  basePath: '',
  dataDir: 'data',
  defaultWorkspace: 'workspaces/demo-research',
  allowedWorkspaceRoots: ['workspaces'],
  auth: {
    token: '',
    // ChatGPT 的“无鉴权”自定义连接器无法发送 Authorization 头时，可改为
    // 使用不可猜测的 URL 路径（/mcp/<secret>）并把 allowNoAuth 设为 false。
    allowNoAuth: false,
    secretPath: '',
  },
  codex: {
    command: 'codex',
    sandbox: 'danger-full-access',
    autoApprove: true,
    networkAccess: true,
    model: null,
    extraArgs: [],
    env: {},
  },
  execution: {
    backend: 'aionui',
    timeoutSeconds: 1800,
    maxTimeoutSeconds: 7200,
    maxConcurrentPerWorkspace: 1,
    maxOutputEvents: 5000,
  },
  aionui: {
    helperCommand: null,
    pollIntervalMs: 1200,
    approvalTimeoutSeconds: 3600,
  },
  // Multica CLI 通道：mika 执行目标用它派发/轮询/取消。
  //
  // profile 与 workspaceId 必须显式写死在这里：LaunchAgent 启动的进程没有
  // `MULTICA_*` 环境变量，CLI 在这种环境下会以退出码 0 输出「No server
  // configured」。凭据本身不落在这份配置里——token 由 CLI profile 自己的
  // config.json 持有。
  multica: {
    profile: 'desktop-agent.jjput.com-3000',
    workspaceId: 'bfeb8276-4200-4429-92fa-358ddb83b2ea',
    cliPath: null,
    // 多工作区：Bridge 用 `workspace list` 找出 profile 能进的全部工作区，再在
    // 每个工作区里按这个名字找执行者 agent。上面的 workspaceId 只是默认选项；
    // 它不在可进入的工作区里时自动改用第一个有 Mika 的工作区。
    agentName: 'Mika',
    timeoutMs: 30_000,
    retries: 1,
    retryBaseMs: 400,
    // 派发后的轮询节奏与上限。run 从评论写入到出现通常几秒；`--active` 查询
    // 本身也要 90ms 左右，所以 3 秒一次既不会漏掉短 run，也不会把 CLI 打满。
    pollIntervalMs: 3000,
    dispatchTimeoutSeconds: 120,
    runTimeoutSeconds: 1800,
    // 跨机器文件互传：执行方（Multica agent）不一定和 Bridge 在同一台机器上。
    //   - uploadInputFiles：派发时把输入文件作为评论附件上传；
    //   - downloadResultFiles：run 结束后把执行方结果评论上的附件下载到
    //     `<工作目录>/mika-results/<任务ID>/`，按普通产物登记回传。
    uploadInputFiles: true,
    downloadResultFiles: true,
    maxResultFiles: 20,
    maxResultFileBytes: 100 * 1024 * 1024,
    // 执行方主动发起：轮询已绑定的 mika issue，把 agent 发的、以 [→ChatGPT]
    // 开头的评论投递进绑定的 ChatGPT 对话。maxPerHour 是每条对话的上限，
    // 防止两边互相触发形成死循环。
    agentInitiated: {
      enabled: true,
      pollIntervalMs: 15_000,
      marker: '[→ChatGPT]',
      maxPerHour: 6,
    },
    // 「新建 Mika 目标」时的建单默认值。全部显式写在这里，不留给 CLI 默认：
    //
    //   - assignee：必须显式指定。Multica 上一条没有 assignee 的 issue 永远不会
    //     因为评论而跑起来（实测：无 assignee + 人写评论 → 没有 run），那样绑
    //     上去的对话每条任务都会静默失败。默认是 Mika 本 agent。
    //   - status：`backlog`。赋给 agent 的 issue 在非 backlog 状态创建时会立刻
    //     触发一轮 run（`issue_assignment`），而建单本身不是一次任务；`backlog`
    //     恰好只挡住「赋值触发」，人写的派发评论仍然会触发 run（实测过）。
    //   - project：新建 issue 归到哪个项目。留空就建在工作区根上，不猜。
    //   - priority：不设，交给用户在看板上调整。
    //   - 描述模板：写明这是从 ChatGPT 对话绑定出来、由 Bridge 派发的目标。
    targetDefaults: {
      assigneeId: '64684ed7-426b-475b-9593-f7b7a2fcced0',
      projectId: null,
      status: 'backlog',
      priority: null,
      describe: '由 ChatGPT 对话经本机 Bridge 绑定为 Mika 执行目标。任务的每一轮以评论形式派发到本 issue。',
    },
  },
  agentLoop: {
    mode: 'mock',
    realReviewEnabled: false,
    autoContinueEnabled: false,
    // ChatGPT 原生审查：结论来自 ChatGPT 在真实对话里的回复，不调用本地模型。
    // 三个开关相互独立——只开这一个不会产生任何模型费用，也不会让本地 Reviewer
    // 被启用。默认全关：没有显式登记的任务永远不会被要求回填审查工件。
    chatgptReviewEnabled: false,
    chatgptReviewAutoContinue: false,
    chatgptReviewTimeoutMinutes: 180,
    maxRounds: 3,
    maxConcurrent: 1,
    maxReviews: 100,
    maxPaidCalls: 0,
    reviewerProjectKey: 'agent-loop-reviewer',
    reviewerAgent: 'codex',
    reviewerTimeoutSeconds: 300,
    workspaceAllowlist: [],
    allowedProjectKeys: [],
  },
  approvalFeishuNotifications: {
    enabled: false,
    cliPath: defaultLarkCliPath(),
    pollIntervalMs: 15_000,
    maxWatchMs: 21_600_000,
    retryCount: 2,
    retryBaseMs: 500,
    workspaceAllowlist: [],
    // 开启后审批通知发成可点击的卡片，并在飞书里直接完成批准/拒绝。
    // 前提：飞书开发者后台已订阅 card.action.trigger 回调，否则卡片会自动退化为
    // 「请去 AionUi 处理」的纯通知——不会出现点了没反应的按钮。
    cardActions: false,
  },
  // 日报/周报/月报卡片。selfChatId 是与机器人的私聊会话 id（oc_…）：机器人身份
  // 不能列 p2p 会话，配置里写一次即可用于扫描 ChatGPT 的「【ChatGPT 今日成果】」
  // 素材消息；没配时按已发卡片的消息反查。
  reportCards: {
    selfChatId: null,
  },
  // Mika 报告新工作流默认隔离关闭。周/月汇报原规则时刻未在仓库配置中找到，
  // 所以相应时间保持 null；HAW 按周末工作日 15:50 作为候选项，仍需路由授权后才能运行。
  reportWorkflow: {
    enabled: false,
    pollIntervalMs: 30_000,
    workdayCalendar: { holidays: [], workdays: [] },
    schedules: {
      daily: { enabled: false, time: '17:00' },
      hawWeekly: { enabled: false, time: '15:50' },
      weekly: { enabled: false, time: null },
      monthly: { enabled: false, time: null },
    },
  },
  // ChatGPT ↔ AionUi 多轮协同的停摆提醒。和上面的审批通知是两件独立的事：
  // 审批通知负责「AionUi 在等人批操作」，这里负责「ChatGPT 回完一轮之后停了」。
  // 默认关闭：新能力不能因为一次升级就开始往用户飞书里发消息。关闭时登记照收，
  // 只是不发。
  collaborationStallNotifications: {
    enabled: false,
    cliPath: defaultLarkCliPath(),
    pollIntervalMs: 60_000,
    graceSeconds: 900,
    retryCount: 1,
    retryBaseMs: 500,
    // 与 approvalFeishuNotifications.workspaceAllowlist 同义、互相独立：非空时
    // 精确匹配工作目录。不配就用该对话绑定的工作目录，不额外放宽。
    workspaceAllowlist: [],
  },
  artifacts: {
    maxFiles: 200,
    maxBytesPerFile: 5_000_000,
    ignoreDirs: ['.git', 'node_modules', '.bridge', '.venv', '__pycache__', 'dist', '.next'],
  },
  mcp: {
    path: '/mcp',
    // Secure MCP Tunnel（以及多数 MCP 网关）对单次工具调用有几十秒的响应上限，
    // 超时会直接返回 504。因此 wait_task 必须做成"短轮询"而不是长阻塞。
    maxWaitSeconds: 15,
  },
};

function deepMerge(base, patch) {
  if (Array.isArray(patch)) return patch;
  if (patch && typeof patch === 'object') {
    const out = { ...(base && typeof base === 'object' ? base : {}) };
    for (const [k, v] of Object.entries(patch)) out[k] = deepMerge(out[k], v);
    return out;
  }
  return patch === undefined ? base : patch;
}

export function resolvePath(p, root = ROOT) {
  if (!p) return p;
  return path.isAbsolute(p) ? p : path.resolve(root, p);
}

export function loadConfig({ create = true } = {}) {
  let raw = null;
  if (fs.existsSync(CONFIG_FILE)) {
    raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  }

  let cfg = deepMerge(DEFAULTS, raw || {});
  let changed = !raw;

  if (!cfg.auth.token) {
    cfg.auth.token = crypto.randomBytes(24).toString('hex');
    changed = true;
  }
  if (!cfg.auth.secretPath) {
    cfg.auth.secretPath = crypto.randomBytes(16).toString('hex');
    changed = true;
  }

  if (changed && create) {
    // 首次运行时固化 token，后续重启保持不变。
    const toWrite = {
      ...cfg,
      dataDir: path.relative(ROOT, resolvePath(cfg.dataDir)) || cfg.dataDir,
      defaultWorkspace: path.relative(ROOT, resolvePath(cfg.defaultWorkspace)) || cfg.defaultWorkspace,
      allowedWorkspaceRoots: cfg.allowedWorkspaceRoots.map(
        (p) => path.relative(ROOT, resolvePath(p)) || '.'
      ),
    };
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(toWrite, null, 2) + '\n', { mode: 0o600 });
  }

  cfg.root = ROOT;
  cfg.configFile = CONFIG_FILE;
  cfg.dataDir = resolvePath(cfg.dataDir);
  cfg.defaultWorkspace = resolvePath(cfg.defaultWorkspace);
  cfg.allowedWorkspaceRoots = (cfg.allowedWorkspaceRoots || []).map((p) => resolvePath(p));
  // AionUi 自动创建的会话目录范围授权（`node bridge.mjs grant-conversation-scope`）。
  // 它只解释「这个配对用户的会话目录」，不是白名单条目：缺失、格式不符、用户
  // 或真实根对不上都会让它整条失效，外部目录照旧只能靠 allowedWorkspaceRoots。
  cfg.aionuiConversationScope = raw?.aionuiConversationScope && typeof raw.aionuiConversationScope === 'object'
    ? raw.aionuiConversationScope : null;
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.mkdirSync(path.join(cfg.dataDir, 'tasks'), { recursive: true });
  return cfg;
}

export function isWorkspaceAllowed(cfg, workspace) {
  const ws = path.resolve(workspace);
  if (cfg.allowedWorkspaceRoots.some(
    (root) => ws === path.resolve(root) || ws.startsWith(path.resolve(root) + path.sep)
  )) return true;
  // 范围授权只覆盖 AionUi 自动创建的会话目录本身，且按真实路径判定：区内的
  // 子目录、指向区外的符号链接都不算。外部自定义目录不经过这里。
  return conversationScopeCovers(cfg.aionuiConversationScope, ws);
}
