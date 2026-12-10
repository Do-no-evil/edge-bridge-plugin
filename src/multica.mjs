import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

/**
 * Multica CLI 封装：Bridge 把一轮任务交给 Multica 里的 agent 执行时，唯一
 * 的对外通道就是 `multica` 命令行。
 *
 * 为什么要有这一层，而不是在 tasks.mjs 里直接拼命令：
 *
 *   1. 生产 Bridge 由 LaunchAgent 启动，它的环境里没有 `MULTICA_*` 变量。
 *      CLI 在这种情况下不会自己找到服务器与凭据——实测输出
 *      `No server configured. Run 'multica setup' first.`，退出码却是 0。
 *      所以每次调用都必须显式带 `--profile` 与 `--workspace-id`，且不能拿
 *      退出码当成功证据，必须解析 stdout。
 *   2. CLI 的失败不是一种东西。任务不存在（exit 4）、超时、daemon 暂时不可用、
 *      凭据没配，对应的处置完全不同：前两种要如实失败，后两种值得重试。
 *      把它们混成一个 "multica failed" 会让「网络抖一下就永远失败」和
 *      「issue 真的不在」看起来一模一样。
 *
 * 凭据不在这里落盘：token 由 CLI profile 自己持有（`config.json`）。Bridge
 * 只记 profile 名，不复制、不缓存密钥。
 */

/** CLI 自己声明的「找不到资源」退出码。实测：`issue get <bad-id>` → 4。 */
const EXIT_NOT_FOUND = 4;

// 只在这几种情况下重试：命令根本没跑起来（spawn 失败）、超时、daemon/网络
// 暂时不可用。明确的拒绝（资源不存在、参数被拒）重试多少次结果都一样，
// 重试只会把一次失败放大成多次调用。
const TEMPORARY_PATTERNS = [
  /timed? ?out|ETIMEDOUT|ESOCKETTIMEDOUT/iu,
  /ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN/iu,
  /dial tcp|connection refused|connection reset|no route to host/iu,
  /\b50[0234]\b/u,
  /daemon (?:not running|unavailable|is not)/iu,
];

const NOT_CONFIGURED_PATTERNS = [
  /No server configured/iu,
  /not logged in|run 'multica (?:login|setup)'/iu,
];

export class MulticaError extends Error {
  /**
   * @param {string} code 机器可读的失败类别（见 classifyFailure）
   * @param {string} message 人能读懂的原因，原样带回给调用方
   * @param {{temporary?: boolean, exitCode?: number|null, stderr?: string, stdout?: string}} detail
   */
  constructor(code, message, detail = {}) {
    super(message || code);
    this.name = 'MulticaError';
    this.code = code;
    this.temporary = detail.temporary === true;
    this.exitCode = detail.exitCode ?? null;
    this.stderr = typeof detail.stderr === 'string' ? detail.stderr.slice(0, 2000) : null;
    this.stdout = typeof detail.stdout === 'string' ? detail.stdout.slice(0, 2000) : null;
  }
}

/**
 * 把一次 CLI 调用的结果分成「值得重试」和「明确结论」两类。
 *
 * 依据按可靠程度排序：已知退出码 > 明确的「没配置」文案 > 临时性文案 > 兜底。
 * 兜底是「不重试、不猜」：一个看不懂的失败重试一次仍然看不懂，只会让调用方
 * 多等一个超时周期，还会把真正的错误信息埋掉。
 */
export function classifyFailure({ exitCode = null, stdout = '', stderr = '' } = {}) {
  const text = `${stderr}\n${stdout}`;
  if (exitCode === EXIT_NOT_FOUND) return { code: 'not_found', temporary: false };
  if (NOT_CONFIGURED_PATTERNS.some((pattern) => pattern.test(text))) {
    return { code: 'not_configured', temporary: false };
  }
  if (TEMPORARY_PATTERNS.some((pattern) => pattern.test(text))) {
    return { code: 'temporarily_unavailable', temporary: true };
  }
  return { code: 'command_failed', temporary: false };
}

function looksLikeUuid(value) {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);
}

/** issue 既可以用 UUID，也可以用工作区标识（CWH-3）。两者都接受，其余拒绝。 */
function validIssueRef(value) {
  return looksLikeUuid(value) || (typeof value === 'string' && /^[A-Z][A-Z0-9]*-\d+$/u.test(value));
}

/**
 * 子进程环境：去掉所有 `MULTICA_*`。
 *
 * 不是洁癖。Bridge 可能从 Terminal 手动启动，那时 shell 里带着 `MULTICA_TOKEN`、
 * `MULTICA_TASK_*` 等变量；把它们透给子进程等于让一次 Bridge 调用看起来像是
 * 「某个 agent run 内部发起的」，也可能让 profile 里的凭据被环境变量顶掉。
 * 目标语义只有一种：这就是一次普通的、以 profile 身份发起的 CLI 调用。
 * 清干净之后，`--profile` 与 `--workspace-id` 是唯一的身份来源。
 */
export function cleanChildEnv(base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base || {})) {
    if (key.startsWith('MULTICA_')) continue;
    env[key] = value;
  }
  return env;
}

/**
 * Multica 桌面版把 CLI 装在自己的 .app 包里，那个路径不在任何 LaunchAgent 的
 * PATH 上。生产环境（launchd 启动）里直接写 `multica` 会 ENOENT，而这时
 * Bridge 表面上一切正常——直到第一条 mika 任务提交时才报「找不到 CLI」。
 *
 * 解析顺序：显式配置 > `MULTICA_CLI_PATH` > 已知安装位置 > PATH 里的 `multica`。
 * 前两个是部署方的意愿，必须优先；最后一个是兜底（用户自己装了全局 CLI）。
 * 已知位置按存在性挑选，选不到就原样返回 `multica`，让真正的失败在调用时
 * 以 `cli_unavailable` 如实报出来，而不是在这里静默变成别的错误。
 */
export function resolveCliPath({ configured = null, env = process.env, exists = fs.existsSync } = {}) {
  if (typeof configured === 'string' && configured) return configured;
  const fromEnv = env?.MULTICA_CLI_PATH;
  if (typeof fromEnv === 'string' && fromEnv) return fromEnv;
  const home = env?.HOME || '';
  const candidates = [
    '/Applications/Multica.app/Contents/Resources/app.asar.unpacked/resources/bin/multica',
    home ? path.join(home, 'Applications/Multica.app/Contents/Resources/app.asar.unpacked/resources/bin/multica') : null,
    '/opt/homebrew/bin/multica',
    '/usr/local/bin/multica',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (exists(candidate)) return candidate;
    } catch {}
  }
  return 'multica';
}

/**
 * 子进程的工作目录。
 *
 * CLI 会从 cwd 往上找 `.multica/daemon_task_context.json`：那是 Multica daemon
 * 放进「这条任务的工作目录」的标记，看到它就认定自己正跑在某个 agent 任务里，
 * 进而要求 `MULTICA_TOKEN` 是这次任务专属的 mat_ token。Bridge 并不是任务，
 * 它只是一次普通的 profile 调用；而 Bridge 自己的 cwd 恰好就是这个仓库，里面
 * 常常留着 agent 任务写下的标记（本仓库实测就有）。
 *
 * 所以固定在一个中性目录里调用。`--profile` 与 `--workspace-id` 是显式参数，
 * 不依赖 cwd 推断任何东西，换目录不会改变调用的含义。
 */
function neutralCwd() {
  try {
    return fs.realpathSync(os.tmpdir());
  } catch {
    return os.tmpdir();
  }
}

export function defaultRunner({ cliPath, timeoutMs, cwd = neutralCwd() }) {
  return (args) => new Promise((resolve) => {
    execFile(cliPath, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: cleanChildEnv(),
      cwd,
    }, (error, stdout, stderr) => {
      const exitCode = error
        ? (typeof error.code === 'number' ? error.code : null)
        : 0;
      resolve({
        exitCode,
        stdout: typeof stdout === 'string' ? stdout : String(stdout || ''),
        stderr: typeof stderr === 'string' ? stderr : String(stderr || ''),
        spawnError: error && typeof error.code === 'string' ? error.code : null,
        killed: Boolean(error?.killed),
      });
    });
  });
}

function parseJsonOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {}
  // CLI 偶尔会在 JSON 前面打一行提示（例如 project get 的 resource 提示），
  // 它在 stderr；但保险起见再试一次「从第一个 { 或 [ 开始」的解析。
  const start = text.search(/[[{]/u);
  if (start > 0) {
    try {
      return JSON.parse(text.slice(start));
    } catch {}
  }
  return null;
}

/**
 * 创建一个 Multica 客户端。
 *
 * 所有方法都返回已解析的数据或抛出 `MulticaError`；不返回 `{ok:false}` 之类的
 * 半成品，调用方只需要处理一种失败形态。
 */
export function createMulticaClient({
  cfg,
  run = null,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  workspaceOverride = null,
} = {}) {
  const conf = cfg?.multica || {};
  const profile = typeof conf.profile === 'string' ? conf.profile : '';
  // 工作区可以按调用指定（多工作区：每条 Mika 绑定记住自己的工作区）。
  // 配置里的 workspaceId 只是默认值，不再是唯一能用的工作区。
  const workspaceId = typeof workspaceOverride === 'string' && workspaceOverride
    ? workspaceOverride
    : (typeof conf.workspaceId === 'string' ? conf.workspaceId : '');
  const cliPath = resolveCliPath({ configured: conf.cliPath });
  const timeoutMs = Number.isFinite(Number(conf.timeoutMs)) && Number(conf.timeoutMs) > 0
    ? Number(conf.timeoutMs) : 30_000;
  const retries = Number.isInteger(conf.retries) && conf.retries >= 0 ? conf.retries : 1;
  const retryBaseMs = Number.isFinite(Number(conf.retryBaseMs)) ? Number(conf.retryBaseMs) : 400;
  const invoke = run || defaultRunner({ cliPath, timeoutMs });

  function globalArgs() {
    const args = [];
    if (profile) args.push('--profile', profile);
    if (workspaceId) args.push('--workspace-id', workspaceId);
    return args;
  }

  async function call(args, { allowNotFound = false } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      let result;
      try {
        result = await invoke([...globalArgs(), ...args]);
      } catch (err) {
        // runner 自己抛错（实现方没有按契约返回结果）：当成临时失败，但不无限重试。
        lastError = new MulticaError('runner_threw', `multica 调用失败: ${err?.message || err}`, {
          temporary: attempt < retries,
        });
        if (attempt >= retries) throw lastError;
        await sleep(retryBaseMs * (attempt + 1));
        continue;
      }
      const { exitCode, stdout, stderr, spawnError, killed } = result || {};
      const parsed = exitCode === 0 ? parseJsonOutput(stdout) : null;

      if (exitCode === 0 && parsed !== null) return parsed;
      // 退出码 0 但 stdout 不是 JSON：production CLI 在「没配置服务器」时就是
      // 这样退出的，所以这里不能当成功。
      if (exitCode === 0 && parsed === null) {
        const classified = classifyFailure({ exitCode: 0, stdout, stderr });
        lastError = new MulticaError(
          classified.code === 'command_failed' ? 'unparseable_output' : classified.code,
          classified.code === 'unparseable_output'
            ? `multica 返回了无法解析的输出: ${String(stdout || stderr || '').slice(0, 200)}`
            : String(stderr || stdout || '').trim().slice(0, 400),
          { temporary: classified.temporary, exitCode, stdout, stderr },
        );
        if (!classified.temporary || attempt >= retries) throw lastError;
        await sleep(retryBaseMs * (attempt + 1));
        continue;
      }

      const classified = killed || spawnError === 'ETIMEDOUT'
        ? { code: 'timeout', temporary: true }
        : classifyFailure({ exitCode, stdout, stderr });
      if (allowNotFound && classified.code === 'not_found') {
        return { __notFound: true };
      }
      if (spawnError === 'ENOENT') {
        throw new MulticaError('cli_unavailable', `找不到 multica CLI: ${cliPath}`, {
          temporary: false, exitCode, stderr,
        });
      }
      lastError = new MulticaError(
        classified.code,
        String(stderr || stdout || '').trim().slice(0, 400) || `multica 退出码 ${exitCode}`,
        { temporary: classified.temporary, exitCode, stdout, stderr },
      );
      if (!classified.temporary || attempt >= retries) throw lastError;
      await sleep(retryBaseMs * (attempt + 1));
    }
    throw lastError || new MulticaError('command_failed', 'multica 调用失败');
  }

  // 绑定时要确认「这条 issue 真的属于本工作区」。调用方（browser-return）只
  // 需要一句布尔与一段原因，不需要知道 CLI 内部怎么查。
  async function getIssue(issueRef) {
    if (!validIssueRef(issueRef)) {
      throw new MulticaError('invalid_issue_ref', `issue 标识不合法: ${issueRef}`, { temporary: false });
    }
    const issue = await call(['issue', 'get', String(issueRef), '--output', 'json'], { allowNotFound: true });
    if (issue?.__notFound) {
      throw new MulticaError('issue_not_found', `Multica 里不存在这条 issue: ${issueRef}`, { temporary: false });
    }
    return issue;
  }

  async function getProject(projectId) {
    if (!looksLikeUuid(projectId)) {
      throw new MulticaError('invalid_project_id', `项目 ID 不合法: ${projectId}`, { temporary: false });
    }
    const project = await call(['project', 'get', String(projectId), '--output', 'json'], { allowNotFound: true });
    if (project?.__notFound) {
      throw new MulticaError('project_not_found', `Multica 里不存在这个项目: ${projectId}`, { temporary: false });
    }
    return project;
  }

  /**
   * 工作区里的 issue 摘要，供「选一个 Mika 执行目标」列表用。
   *
   * 为什么必须带 `--limit`：`issue list` 不带分页时会把整个工作区一次吐出来。
   * 弹窗只需要最近的一小段，吐全量既慢又让用户在一个几百条的列表里挑。
   * `--fields` 只影响输出体积（CLI 自己说的：过滤发生在客户端），所以这里
   * 靠 limit/offset 控制请求量，fields 控制回给 Bridge 的上下文量。
   *
   * 返回结构保留 `has_more`，由调用方决定要不要让用户「查看更多」；绝不把
   * 一批截断的结果说成「全部」。
   */
  async function listIssues({ limit = 20, offset = 0, status = null, projectId = null } = {}) {
    const pageSize = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const skip = Math.max(Number(offset) || 0, 0);
    const args = [
      'issue', 'list',
      '--fields', 'id,identifier,title,status,status_category,project_id,updated_at',
      '--limit', String(pageSize),
      '--offset', String(skip),
      // 默认按创建时间倒序：新建的目标排在最前，比看板位置更符合“我刚建的在哪”。
      '--sort', 'created_at', '--direction', 'desc',
    ];
    if (status) args.push('--status', String(status));
    if (projectId) args.push('--project', String(projectId));
    args.push('--output', 'json');
    const result = await call(args);
    const issues = Array.isArray(result?.issues)
      ? result.issues
      : (Array.isArray(result) ? result : []);
    return {
      issues: issues.filter((item) => item && typeof item === 'object'),
      has_more: result?.has_more === true,
      total: Number.isFinite(Number(result?.total)) ? Number(result.total) : issues.length,
      limit: pageSize,
      offset: skip,
    };
  }

  /** 项目列表。只用来把 `project_id` 翻成名字，读不到不影响任何判定。 */
  async function listProjects({ limit = 200 } = {}) {
    const pageSize = Math.min(Math.max(Number(limit) || 200, 1), 200);
    const projects = await call(['project', 'list', '--limit', String(pageSize), '--output', 'json']);
    return Array.isArray(projects) ? projects.filter((item) => item && typeof item === 'object') : [];
  }

  async function listRuns(issueRef, { active = false } = {}) {
    if (!validIssueRef(issueRef)) {
      throw new MulticaError('invalid_issue_ref', `issue 标识不合法: ${issueRef}`, { temporary: false });
    }
    const args = ['issue', 'runs', String(issueRef)];
    if (active) args.push('--active');
    args.push('--output', 'json');
    const runs = await call(args, { allowNotFound: true });
    if (runs?.__notFound) return [];
    return Array.isArray(runs) ? runs : [];
  }

  /** 单次 run 没有独立的 get 子命令；从该 issue 的执行历史里取。 */
  async function getRun(runId, issueRef) {
    if (typeof runId !== 'string' || !runId) {
      throw new MulticaError('invalid_run_id', 'run ID 为空', { temporary: false });
    }
    const runs = await listRuns(issueRef);
    return runs.find((item) => item?.id === runId) || null;
  }

  async function createIssue({
    title, description, descriptionFile = null, assigneeId = null, projectId = null,
    priority = null, status = null, parent = null, stage = null,
  } = {}) {
    const args = ['issue', 'create', '--title', String(title || '').slice(0, 200)];
    if (descriptionFile) args.push('--description-file', path.resolve(descriptionFile), '--allow-external-file');
    else if (typeof description === 'string' && description) args.push('--description', description);
    if (assigneeId) args.push('--assignee-id', assigneeId);
    if (projectId) args.push('--project', projectId);
    if (priority) args.push('--priority', String(priority));
    if (status) args.push('--status', String(status));
    if (parent) args.push('--parent', String(parent));
    if (Number.isInteger(stage) && stage >= 1) args.push('--stage', String(stage));
    args.push('--output', 'json');
    return call(args);
  }

  /**
   * 发一条评论。
   *
   * 正文走 `--content-file` 而不是 `--content`：派发正文是完整 prompt，可能几十
   * KB，塞进 argv 会撞上参数长度上限，而且换行与中文在 argv 里更容易被 shell
   * 层弄坏。文件由调用方写好并传绝对路径。
   *
   * `--allow-external-file` 是必须的，不是图省事：CLI 默认只允许读「当前工作
   * 目录内」的文件（防止误用别的 run 留下的陈旧文件），而这个子进程的 cwd 被
   * 刻意换成中性目录（见 `neutralCwd`），正文文件却在 Bridge 自己的
   * `data/tasks/<id>/` 下。这里不存在「陈旧文件」风险——这个文件是本次调用前
   * 几毫秒由 Bridge 自己以 0600 写下的，路径也只由 Bridge 生成。
   */
  async function postComment(issueRef, { contentFile, parent = null, attachments = [] } = {}) {
    if (!validIssueRef(issueRef)) {
      throw new MulticaError('invalid_issue_ref', `issue 标识不合法: ${issueRef}`, { temporary: false });
    }
    if (!contentFile) throw new MulticaError('missing_content', '评论正文文件缺失', { temporary: false });
    const args = [
      'issue', 'comment', 'add', String(issueRef),
      '--content-file', path.resolve(contentFile), '--allow-external-file',
    ];
    if (parent) args.push('--parent', String(parent));
    // 附件：执行方（Multica agent）可能不在本机，读不到 Bridge 工作目录里的
    // 文件。把输入文件随派发评论一起上传，对方用 `multica attachment download`
    // 取回。一个 `--attachment` 只带一条路径（CLI 约定）。
    for (const file of Array.isArray(attachments) ? attachments : []) {
      if (typeof file === 'string' && file) args.push('--attachment', path.resolve(file));
    }
    args.push('--output', 'json');
    return call(args);
  }

  /**
   * 读一条 issue 上的全部评论（含回复与附件元数据）。
   *
   * 与 `listComments` 的区别：那个只读根评论、且是 compact 形态（不带附件）。
   * 回收执行方产出文件、发现执行方主动发起的消息，都需要回复层级和附件列表。
   */
  async function listIssueComments(issueRef, { since = null } = {}) {
    if (!validIssueRef(issueRef)) {
      throw new MulticaError('invalid_issue_ref', `issue 标识不合法: ${issueRef}`, { temporary: false });
    }
    const args = ['issue', 'comment', 'list', String(issueRef)];
    if (since) args.push('--since', String(since));
    args.push('--output', 'json');
    const comments = await call(args, { allowNotFound: true });
    if (comments?.__notFound) return [];
    const list = Array.isArray(comments) ? comments : (Array.isArray(comments?.comments) ? comments.comments : []);
    return list.filter((item) => item && typeof item === 'object');
  }

  /**
   * 把一个附件下载到指定目录（绝对路径）。返回 CLI 报告的 `{ id, filename, path, size }`。
   * 目录由调用方保证已存在且在允许的工作目录内；这里不做路径推断。
   */
  async function downloadAttachment(attachmentId, { dir } = {}) {
    if (!looksLikeUuid(attachmentId)) {
      throw new MulticaError('invalid_attachment_id', `附件 ID 不合法: ${attachmentId}`, { temporary: false });
    }
    if (typeof dir !== 'string' || !dir) {
      throw new MulticaError('missing_dir', '附件下载目录缺失', { temporary: false });
    }
    return call(['attachment', 'download', String(attachmentId), '-o', path.resolve(dir)]);
  }

  async function listComments(issueRef, { since = null, limit = 200 } = {}) {
    const args = ['issue', 'comment', 'list', String(issueRef), '--roots-only', '--compact'];
    if (since) args.push('--since', since);
    args.push('--output', 'json');
    const comments = await call(args, { allowNotFound: true });
    if (comments?.__notFound) return [];
    const list = Array.isArray(comments) ? comments : [];
    return list.slice(0, limit);
  }

  /**
   * 当前 profile 能进的全部工作区。`workspace list` 不需要 `--workspace-id`，
   * 所以这里绕开 globalArgs 里的工作区参数，只带 profile。
   */
  async function listWorkspaces() {
    const list = await callWithoutWorkspace(['workspace', 'list', '--output', 'json']);
    const items = Array.isArray(list) ? list : (Array.isArray(list?.workspaces) ? list.workspaces : []);
    return items
      .filter((item) => item && typeof item.id === 'string' && looksLikeUuid(item.id))
      .map((item) => ({
        id: item.id,
        name: typeof item.name === 'string' ? item.name : null,
        slug: typeof item.slug === 'string' ? item.slug : null,
      }));
  }

  /** 本工作区（workspaceId）里的 agent 列表，用于自动找到 Mika。 */
  async function listAgents() {
    const list = await call(['agent', 'list', '--output', 'json']);
    const items = Array.isArray(list) ? list : (Array.isArray(list?.agents) ? list.agents : []);
    return items
      .filter((item) => item && typeof item.id === 'string')
      .map((item) => ({
        id: item.id,
        name: typeof item.name === 'string' ? item.name : null,
        // Keep the public JSON field visible to the fixed-route verifier. The capability
        // flag remains false until the deployed CLI contract is version-pinned and tested.
        runtime_id: typeof item.runtime_id === 'string' ? item.runtime_id : null,
        archived: Boolean(item.archived_at || item.archived),
      }));
  }

  async function callWithoutWorkspace(args) {
    if (!workspaceId) return call(args);
    const bare = createMulticaClient({ cfg: { ...cfg, multica: { ...conf, workspaceId: '' } }, run, now, sleep });
    return bare._call(args);
  }

  async function cancelTask(runId, { issueRef = null } = {}) {
    const args = ['issue', 'cancel-task', String(runId)];
    if (issueRef) args.push('--issue', String(issueRef));
    args.push('--output', 'json');
    return call(args);
  }

  return {
    // 只要 profile 在就能用：工作区由调用方按绑定指定，或者自动发现。
    configured: Boolean(profile),
    hasWorkspace: Boolean(workspaceId),
    // 原始 JSON 保留 issue/run 字段，但部署版 CLI 尚未有经过版本锁定的 identity
    // 输出合同。本机固定路由还要求 agent/runtime 双 pin；缺合同就维持 fail closed。
    verificationCapabilities: {
      issueAssigneeId: false,
      runAgentId: false,
      agentRuntimeId: false,
    },
    profile,
    workspaceId,
    cliPath,
    getIssue,
    getProject,
    listIssues,
    listProjects,
    listRuns,
    listActiveRuns: (issueRef) => listRuns(issueRef, { active: true }),
    getRun,
    createIssue,
    postComment,
    listComments,
    listIssueComments,
    downloadAttachment,
    cancelTask,
    listWorkspaces,
    listAgents,
    /** 同一套 profile / CLI，换一个工作区。空值返回默认工作区的客户端。 */
    forWorkspace: (id) => (typeof id === 'string' && id && id !== workspaceId
      ? createMulticaClient({ cfg, run, now, sleep, workspaceOverride: id })
      : createMulticaClient({ cfg, run, now, sleep, workspaceOverride: workspaceId || null })),
    _call: call,
    /** 便于诊断：不发起调用，只描述这套封装打算怎么调用。 */
    describe: () => ({ profile, workspace_id: workspaceId, cli_path: cliPath, timeout_ms: timeoutMs, retries }),
    _now: now,
  };
}
