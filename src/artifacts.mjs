import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { conversationScopeCovers } from './aionui-conversation-scope.mjs';

const PRIVATE_DIRS = new Set(['.aws', '.ssh', '.gnupg', '.config', '.private', 'private', 'secrets', 'secret', 'credentials', 'credential', 'keychain', 'keys', '.git', 'node_modules', '.venv', '__pycache__', 'dist', '.next', '.bridge']);
const PRIVATE_FILES = /^(?:\.env(?:\..*)?|.*(?:secret|credential|private|token|password|passwd|cookie|id_rsa|id_ed25519|(?:^|[._-])keys?(?:$|[._-])).*)$/iu;
const PRIVATE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.keystore', '.kdbx']);
const DEFAULT_LIMITS = Object.freeze({ maxFiles: 200, maxBytesPerFile: 5_000_000, maxHashBytes: 25_000_000, maxScanEntries: 5_000, maxScanMs: 500, maxDepth: 8, maxBaselineFiles: 5_000 });

function isInside(root, target, allowRoot = false) {
  const rel = path.relative(root, target);
  return (allowRoot && rel === '') || (rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function unsafeRelativePath(relative) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || path.normalize(relative) !== relative
    || relative.split(path.sep).some((part) => !part || part === '.' || part === '..')) return true;
  const parts = relative.split(path.sep);
  const lower = parts.map((part) => part.toLowerCase());
  if (lower.slice(0, -1).some((part) => PRIVATE_DIRS.has(part)
    || /(?:secret|credential|private|keychain)/u.test(part)
    || /(?:^|[._-])keys?(?:$|[._-])/u.test(part) || part.startsWith('.env'))) return true;
  if (lower.includes('.bridge')) return true;
  const base = lower.at(-1);
  return PRIVATE_FILES.test(base) || PRIVATE_EXTENSIONS.has(path.extname(base));
}

function canonicalWorkspace(workspace, cfg) {
  try {
    const real = fs.realpathSync(workspace);
    if (!fs.statSync(real).isDirectory()) return null;
    const hasAllowlist = Array.isArray(cfg?.allowedWorkspaceRoots);
    const inAllowlist = hasAllowlist && cfg.allowedWorkspaceRoots.some((root) => {
      try { return isInside(fs.realpathSync(root), real, true); } catch { return false; }
    });
    // AionUi 自动会话目录走的是范围授权（不是白名单条目）。收集产物与派发共用
    // 同一个判据，否则会话能绑定、能跑，产物却永远读不到。没有配置白名单时保持
    // 原有行为：不额外设限。
    if (hasAllowlist && !inAllowlist
      && !conversationScopeCovers(cfg?.aionuiConversationScope, workspace)) return null;
    return real;
  } catch { return null; }
}

function artifactLimits(cfg) {
  const configured = cfg?.artifacts || {};
  const limits = { ...DEFAULT_LIMITS, ...configured };
  return {
    configured,
    maxFiles: Math.max(1, Math.min(500, Number(limits.maxFiles) || DEFAULT_LIMITS.maxFiles)),
    maxBytesPerFile: Math.max(0, Number(limits.maxBytesPerFile) || DEFAULT_LIMITS.maxBytesPerFile),
    maxHashBytes: Math.max(0, Number(limits.maxHashBytes) || DEFAULT_LIMITS.maxHashBytes),
    maxScanEntries: Math.max(1, Math.min(20_000, Number(limits.maxScanEntries) || DEFAULT_LIMITS.maxScanEntries)),
    maxScanMs: Math.max(25, Math.min(2_000, Number(limits.maxScanMs) || DEFAULT_LIMITS.maxScanMs)),
    maxDepth: Math.max(1, Math.min(16, Number(limits.maxDepth) || DEFAULT_LIMITS.maxDepth)),
    maxBaselineFiles: Math.max(1, Math.min(10_000, Number(limits.maxBaselineFiles) || DEFAULT_LIMITS.maxBaselineFiles)),
    ignoredDirs: new Set([...(Array.isArray(configured.ignoreDirs) ? configured.ignoreDirs : []), ...PRIVATE_DIRS].map((part) => String(part).toLowerCase())),
  };
}

/**
 * 工作目录里属于 Bridge 自己的运行数据目录。
 *
 * 工作目录被设成 Bridge 仓库根时（本机就是这样），`dataDir` 就在工作目录内：
 * 里面是任务台账、浏览器回传状态、配对凭据和日志。把它们当「本任务的产出」
 * 有两重问题——条目数把扫描预算吃光，导致基线不完整、收集静默失联；就算扫描
 * 完整，`data/browser-return/pairing.json` 这类文件也会被算成交付物。
 * 所以这个目录整体不进快照，和 `.bridge` 同等对待。
 */
function bridgeDataReal(cfg) {
  const configured = typeof cfg?.dataDir === 'string' && cfg.dataDir ? path.resolve(cfg.dataDir) : null;
  if (!configured) return null;
  try {
    return fs.realpathSync(configured);
  } catch {
    // 目录还没建出来时 realpath 会失败。此时用父目录的真实路径拼回去，否则
    // macOS 上 `/var` → `/private/var` 这类差异会让排除静默失效——正好是这次
    // 故障的形状（静默失效，不是报错）。
    try { return path.join(fs.realpathSync(path.dirname(configured)), path.basename(configured)); } catch { return configured; }
  }
}

function bridgeDataRoot(cfg, root) {
  const real = bridgeDataReal(cfg);
  if (!real) return null;
  // 只有确实在工作目录内部才排除；工作目录之外的 dataDir 与本次扫描无关。
  return isInside(root, real) ? real : null;
}

/** Bounded metadata-only snapshot used to distinguish pre-existing files from task output. */
export function snapshotWorkspaceFiles({ workspace, cfg } = {}) {
  const root = canonicalWorkspace(workspace, cfg);
  if (!root) return { status: 'unavailable', files: [], reason: 'workspace_unavailable_or_outside_allowed_roots' };
  // 工作区等于 dataDir 或落在它内部时，扫描对象就是 Bridge 自己的运行数据。
  // 这种工作区本来就不该被当成任务产出目录，直接拒绝而不是「扫完再过滤」。
  if (insideBridgeData(cfg, root)) {
    return { status: 'unavailable', files: [], reason: 'workspace_inside_bridge_data_dir' };
  }
  const limits = artifactLimits(cfg);
  const started = Date.now();
  const skipRoot = bridgeDataRoot(cfg, root);
  let scannedEntries = 0;
  let complete = true;
  // 记录第一个触发限制的原因：只说 incomplete 不说为什么，调用方无法判断该
  // 调配置还是该拆工作区，只能看到一条静默的 unknown。
  let reason = null;
  const stop = (why) => { complete = false; if (!reason) reason = why; };
  const files = [];

  function walk(dir, depth = 0) {
    if (depth > limits.maxDepth) { stop('max_depth_exceeded'); return; }
    if (scannedEntries >= limits.maxScanEntries) { stop('scan_entry_budget_exceeded'); return; }
    if (Date.now() - started >= limits.maxScanMs) { stop('scan_time_budget_exceeded'); return; }
    let handle;
    try { handle = fs.opendirSync(dir); } catch { stop('directory_unreadable'); return; }
    try {
      let entry;
      while ((entry = handle.readSync())) {
        if (scannedEntries >= limits.maxScanEntries) { stop('scan_entry_budget_exceeded'); break; }
        if (Date.now() - started >= limits.maxScanMs) { stop('scan_time_budget_exceeded'); break; }
        scannedEntries += 1;
        if (entry.name.toLowerCase().startsWith('.env') || entry.isSymbolicLink()) continue;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (limits.ignoredDirs.has(entry.name.toLowerCase())) continue;
          if (abs === skipRoot) continue;
          if (depth >= limits.maxDepth) { stop('max_depth_exceeded'); continue; }
          walk(abs, depth + 1);
        } else if (entry.isFile()) {
          const relative = path.relative(root, abs);
          if (unsafeRelativePath(relative)) continue;
          const safe = safeFileStat(root, relative);
          if (!safe) { stop('entry_unreadable_or_unsafe'); continue; }
          if (files.length >= limits.maxBaselineFiles) { stop('baseline_file_budget_exceeded'); break; }
          files.push({
            path: relative,
            size: safe.stat.size,
            mtime_ms: safe.stat.mtimeMs,
            ctime_ms: safe.stat.ctimeMs,
            dev: String(safe.stat.dev),
            ino: String(safe.stat.ino),
          });
        }
      }
    } catch {
      stop('directory_unreadable');
    } finally {
      try { handle.closeSync(); } catch {}
    }
  }

  walk(root);
  return { status: complete ? 'complete' : 'incomplete', files, reason: complete ? null : (reason || 'scan_incomplete') };
}

function safeFileStat(workspace, relative) {
  if (unsafeRelativePath(relative)) return null;
  const abs = path.resolve(workspace, relative);
  if (!isInside(workspace, abs)) return null;
  let current = workspace;
  try {
    const parts = relative.split(path.sep);
    for (let i = 0; i < parts.length; i += 1) {
      current = path.join(current, parts[i]);
      const st = fs.lstatSync(current);
      if (st.isSymbolicLink() || (i < parts.length - 1 ? !st.isDirectory() : !st.isFile())) return null;
    }
    if (fs.realpathSync(abs) !== abs) return null;
    return { abs, stat: fs.statSync(abs) };
  } catch { return null; }
}

function secureSha256(workspace, relative, expectedStat, maxBytes) {
  if (expectedStat.size > maxBytes) return null;
  const safe = safeFileStat(workspace, relative);
  if (!safe || safe.stat.dev !== expectedStat.dev || safe.stat.ino !== expectedStat.ino) return null;
  let fd;
  try {
    fd = fs.openSync(safe.abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.dev !== expectedStat.dev || before.ino !== expectedStat.ino) return null;
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < before.size) {
      const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, before.size - offset), offset);
      if (!count) return null;
      hash.update(chunk.subarray(0, count));
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) return null;
    return hash.digest('hex');
  } catch { return null; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch {} } }
}

/**
 * 这个绝对路径是不是落在 Bridge 自己的运行数据目录里。
 *
 * 收集侧已经不产出这类条目，但历史台账里还留着 858 条 `data/...` 登记路径。
 * 读取侧如果只看「任务记录里登记过」，这些路径就还能被 get_artifact 取出来——
 * 那是任务台账、浏览器回传状态和配对凭据。所以读取也要用同一个排除规则。
 *
 * 只针对实际 `cfg.dataDir`：工作区里的同名 `data` 目录、`data-archive` 这类
 * 相似前缀都不算内部数据，不能误伤。没传 cfg（例如交付物解析）时不做额外限制，
 * 保持原有契约。
 *
 * 判据不能要求「dataDir 在工作区内部」：工作区本身就可以被设成 dataDir 或它的
 * 子目录（submit_task 的 workspace 参数没有任何一层拦这个）。那种情况下
 * `bridgeDataRoot` 返回 null，整条排除会失效。所以这里直接对整个真实 dataDir 判定。
 */
function insideBridgeData(cfg, abs) {
  const real = bridgeDataReal(cfg);
  if (!real || typeof abs !== 'string' || !abs) return false;
  if (abs === real || isInside(real, abs)) return true;
  // 路径别名与符号链接：按真实路径再判一次。
  try {
    const resolved = fs.realpathSync(abs);
    return resolved === real || isInside(real, resolved);
  } catch { return false; }
}

/**
 * 迟到完成证据是不是「这一回合」的那一份。
 *
 * 两种执行目标的锚点形状不同，但要求同一件事：证据里记的那个对象，必须与任务
 * 上已经接受的那个对象逐字相同。
 *
 *   - AionUi 原生回合：conversation + turn + msg 三元组（msg 证明是那条用户
 *     消息引出的回合）。
 *   - mika：一条 Multica run。它由 Bridge 亲手发出的一条评论触发，`multica_run_id`
 *     就是这一轮的锚点；mika 没有原生 msg，`msg_id` 必须为空而不是随便填一个。
 *
 * 把这段判断收在一处，是因为 get_task、get_artifact、回传正文三处都要用它。
 * 过去各写一份的后果已经出现过：回传按一份视图生成、读取按另一份，正文里点名
 * 的文件读不到。
 */
export function lateAnchorMatches(task, late) {
  if (!late || typeof late !== 'object' || late.message_anchor_verified !== true) return false;
  if (task?.target_type === 'mika') {
    const runId = task?.multica_run_id;
    if (typeof runId !== 'string' || !runId) return false;
    if (late.turn_id !== runId) return false;
    return late.msg_id == null || late.msg_id === '';
  }
  if (typeof late.turn_id !== 'string' || late.turn_id.length === 0) return false;
  if (late.turn_id !== task?.accepted_native_turn_id) return false;
  if (typeof late.msg_id !== 'string' || late.msg_id.length === 0) return false;
  return late.msg_id === task?.accepted_native_msg_id;
}

/**
 * 一条任务当前可读、可引用的成果清单。
 *
 * 正常完成的任务用 `task.artifacts`。迟到完成（任务停在 timeout，但锚点证明同一
 * 回合确实结束）的产物在 `aionui_status.late_completion.artifacts` 里——那是完成
 * 收集时按基线、白名单和哈希算出来的，和正常完成走同一条收集路径。读取侧、
 * get_task 顶层和回传正文都必须用这一份视图，否则「回传列出了文件、却读不到」
 * 会一直存在。
 *
 * 只认四种条件都成立的证据：状态 ready、消息锚点已核实、锚点与本轮接受的锚点
 * 完全一致（见 `lateAnchorMatches`）、没有待审批。scan_incomplete /
 * attribution_refused 没有可归属的文件；none 没有文件；这些都不给出可读清单。
 */
export function effectiveArtifacts(task) {
  const late = task?.aionui_status?.late_completion;
  if (task?.status === 'timeout' && late && typeof late === 'object'
    && late.status === 'ready'
    && late.awaiting_approval !== true
    && lateAnchorMatches(task, late)
    && Array.isArray(late.artifacts) && late.artifacts.length > 0) {
    return late.artifacts;
  }
  return Array.isArray(task?.artifacts) ? task.artifacts : [];
}

/** 这条路径的清单条目是否来自迟到完成证据。 */
export function lateArtifactEntry(task, artifactPath) {
  if (!Array.isArray(task?.aionui_status?.late_completion?.artifacts)) return null;
  const listed = effectiveArtifacts(task);
  if (listed === task.artifacts) return null;
  return listed.find((item) => item?.path === artifactPath) || null;
}

export function openArtifactFile(task, artifactPath, cfg) {
  const listedSources = effectiveArtifacts(task);
  const entry = Array.isArray(listedSources)
    ? listedSources.find((item) => item?.path === artifactPath
      && (item.task_id === undefined || item.task_id === task?.id)) : null;
  const listed = Boolean(entry);
  if (typeof artifactPath !== 'string' || !artifactPath || !listed || path.isAbsolute(artifactPath)) {
    throw new Error('artifact path is not listed for this task');
  }
  if (unsafeRelativePath(artifactPath)) throw new Error('invalid artifact path');
  // 迟到完成的文件必须在收集之后没有被替换或改写：清单里存了大小、mtime 和
  // 收集时算出的哈希，开文件时逐项比对。只比对路径会让「上一条任务的文件被
  // 后来同名文件覆盖」照样可读。
  const lateEntry = lateArtifactEntry(task, artifactPath);

  const workspace = canonicalWorkspace(task.workspace, cfg);
  if (!workspace) throw new Error('artifact workspace is unavailable or outside allowed roots');

  const candidate = path.resolve(workspace, artifactPath);
  if (!isInside(workspace, candidate)) throw new Error('invalid artifact path');
  // 登记过也不代表可以读：内部运行数据目录一律拒绝。
  if (insideBridgeData(cfg, candidate)) throw new Error('artifact path is inside bridge runtime data');

  let current = workspace;
  const parts = path.relative(workspace, candidate).split(path.sep);
  let linkStat;
  try {
    for (let i = 0; i < parts.length; i++) {
      current = path.join(current, parts[i]);
      linkStat = fs.lstatSync(current);
      if (linkStat.isSymbolicLink()) throw new Error('symbolic links are not allowed');
      if (i < parts.length - 1 ? !linkStat.isDirectory() : !linkStat.isFile()) {
        throw new Error('artifact is not a regular file');
      }
    }
  } catch {
    throw new Error('artifact file is unavailable or unsafe');
  }

  let realFile;
  let targetStat;
  try {
    realFile = fs.realpathSync(candidate);
    if (!isInside(workspace, realFile)) throw new Error('artifact escapes workspace');
    // 大小写不敏感的卷上 `DATA/x` 也能解析到真实数据目录，所以按真实路径再判一次。
    if (insideBridgeData(cfg, realFile)) throw new Error('artifact path is inside bridge runtime data');
    targetStat = fs.statSync(realFile);
    if (!targetStat.isFile()) throw new Error('artifact is not a regular file');
  } catch {
    throw new Error('artifact file is unavailable or unsafe');
  }
  let fd;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(realFile, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== targetStat.dev || stat.ino !== targetStat.ino) {
      throw new Error('artifact changed during open');
    }
    // 迟到完成的清单是事后写的：文件在收集之后被改写、截断，或换成另一个同尺寸
    // 的文件，清单里的 size/mtime/hash 就会对不上。这时按「文件已变」拒绝读取，
    // 而不是把新字节当成那一回合的成果交出去。
    if (lateEntry) {
      const expectedSize = Number(lateEntry.size);
      const expectedMtime = Date.parse(lateEntry.mtime || '');
      if (!Number.isSafeInteger(expectedSize) || expectedSize !== stat.size
        || !Number.isFinite(expectedMtime) || Math.abs(stat.mtimeMs - expectedMtime) > 1500) {
        throw new Error('late artifact changed after collection');
      }
    }
    return { fd, stat };
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    if (err?.message === 'late artifact changed after collection') throw err;
    throw new Error('artifact file is unavailable or unsafe');
  }
}

/** Read one bounded base64 chunk from a task artifact without decoding file bytes as text. */
export function getArtifactBinaryChunk({ task, path: artifactPath, offset_bytes = 0, max_bytes = 49_152, cfg } = {}) {
  if (!Number.isSafeInteger(offset_bytes) || offset_bytes < 0) {
    throw new Error('offset_bytes must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(max_bytes) || max_bytes < 1 || max_bytes > 49_152) {
    throw new Error('max_bytes must be an integer between 1 and 49152');
  }

  const { fd, stat: openedStat } = openArtifactFile(task, artifactPath, cfg);
  try {
    if (!Number.isSafeInteger(openedStat.size)) throw new Error('artifact size is unsafe');
    if (offset_bytes > openedStat.size) throw new Error('offset_bytes exceeds artifact size');

    const expectedBytes = Math.min(max_bytes, openedStat.size - offset_bytes);
    const buffer = Buffer.alloc(expectedBytes);
    let bytesRead = 0;
    while (bytesRead < expectedBytes) {
      const count = fs.readSync(fd, buffer, bytesRead, expectedBytes - bytesRead, offset_bytes + bytesRead);
      if (count === 0) break;
      bytesRead += count;
    }
    const data = buffer.subarray(0, bytesRead);
    const nextOffset = offset_bytes + bytesRead;
    // 整份文件的声明哈希取自任务当前有效的产物清单（正常完成是 task.artifacts，
    // 迟到完成是 late_completion.artifacts），收集时按同一份字节算出来的。
    // 分块自带 chunk_sha256：调用方拼完可以对比声明值，不必相信「拼对了」。
    const declaredList = effectiveArtifacts(task);
    const declared = declaredList.find((item) => item?.path === artifactPath) || null;
    // 一次读完整份文件时顺手核对声明哈希：清单是收集时算的，文件后来被换成
    // 同尺寸内容（大小、mtime 都能伪造）也能在这里被发现，而不是交出去。
    const declaredHash = typeof declared?.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(declared.sha256)
      ? declared.sha256 : null;
    const wholeFile = offset_bytes === 0 && nextOffset >= openedStat.size;
    if (declaredHash && wholeFile) {
      const actual = crypto.createHash('sha256').update(data).digest('hex');
      if (actual !== declaredHash) throw new Error('artifact content does not match its recorded hash');
    }
    return {
      ok: true,
      path: artifactPath,
      offset_bytes,
      bytes_read: bytesRead,
      total_size: openedStat.size,
      next_offset_bytes: nextOffset,
      eof: nextOffset >= openedStat.size,
      encoding: 'base64',
      data_base64: data.toString('base64'),
      chunk_sha256: crypto.createHash('sha256').update(data).digest('hex'),
      ...(typeof declared?.sha256 === 'string' ? { sha256: declared.sha256 } : {}),
    };
  } catch (err) {
    if (err?.message === 'offset_bytes exceeds artifact size') throw err;
    if (err?.message === 'offset_bytes must be a non-negative safe integer') throw err;
    if (err?.message === 'max_bytes must be an integer between 1 and 49152') throw err;
    // 哈希核对失败必须原样穿透：这是「内容与清单不符」的拒绝理由，调用方要
    // 据此判断这份文件不可信。归并成笼统的 read safely 会把篡改和读失败混在一起。
    if (err?.message === 'artifact content does not match its recorded hash') throw err;
    throw new Error('artifact could not be read safely');
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

/**
 * Collect only files that differ from complete task-start and task-end snapshots.
 *
 * 不能收集时必须说清为什么。以前四种不同的失败都返回同一个 `unknown`，调用方
 * 只能看到「不知道」，分不清是基线没拍全、工作目录超出授权、还是这次扫描超了
 * 预算——这三种要采取的动作完全不同。现在每种都带 `reason`，`unknown` 只作为
 * 兜底保留。
 */
export function collectArtifactsWithStatus({ workspace, sinceMs, hints = [], cfg, taskId, taskStatus, baseline } = {}) {
  if (taskStatus !== 'completed') return { artifacts: [], status: 'not_completed', reason: 'task_not_completed' };
  if (typeof taskId !== 'string' || !taskId) return { artifacts: [], status: 'unknown', reason: 'task_id_missing' };
  if (!baseline || typeof baseline !== 'object' || !Array.isArray(baseline.files)) {
    return { artifacts: [], status: 'unknown', reason: 'baseline_missing' };
  }
  if (baseline.status !== 'complete') {
    // 基线本身就是不完整的：把当时的原因原样带出来，别在这里退化成一句 unknown。
    return {
      artifacts: [],
      status: 'unknown',
      reason: baseline.status === 'unavailable' ? 'baseline_workspace_unavailable' : 'baseline_incomplete',
      baseline_reason: typeof baseline.reason === 'string' ? baseline.reason : null,
    };
  }
  const root = canonicalWorkspace(workspace, cfg);
  if (!root) return { artifacts: [], status: 'unknown', reason: 'workspace_unavailable_or_outside_allowed_roots' };
  if (!Number.isFinite(sinceMs)) return { artifacts: [], status: 'unknown', reason: 'task_start_time_missing' };

  const limits = artifactLimits(cfg);
  if (baseline.files.length > limits.maxBaselineFiles) {
    return {
      artifacts: [], status: 'unknown', reason: 'baseline_exceeds_file_budget', baseline_files: baseline.files.length,
    };
  }
  let hashBudget = limits.maxHashBytes;
  const declared = [];
  const declFile = path.join(root, '.bridge', 'ARTIFACTS.json');
  try {
    const dirStat = fs.lstatSync(path.join(root, '.bridge'));
    const fileStat = fs.lstatSync(declFile);
    if (dirStat.isDirectory() && !dirStat.isSymbolicLink() && fileStat.isFile() && !fileStat.isSymbolicLink() && fileStat.size <= 64_000) {
      const values = JSON.parse(fs.readFileSync(declFile, 'utf8'));
      if (Array.isArray(values)) for (const value of values.slice(0, limits.maxFiles * 10)) if (typeof value === 'string') declared.push(value);
    }
  } catch {}

  const baselineFiles = new Map(baseline.files
    .filter((file) => file && typeof file.path === 'string' && !unsafeRelativePath(file.path))
    .map((file) => [file.path, file]));
  const changedFiles = new Map();
  const currentSnapshot = snapshotWorkspaceFiles({ workspace: root, cfg });
  if (currentSnapshot.status !== 'complete') {
    return {
      artifacts: [],
      status: 'unknown',
      reason: 'current_scan_incomplete',
      scan_reason: typeof currentSnapshot.reason === 'string' ? currentSnapshot.reason : null,
    };
  }
  const hintsToCheck = Array.isArray(hints) ? hints.slice(0, limits.maxScanEntries) : [];
  // 快照跳过 dataDir，hint 与 .bridge/ARTIFACTS.json 这两条旁路也必须跳过，
  // 否则「排除内部数据目录」只挡住了常规扫描：任务只要声明 data/... 或让
  // agent 报一次文件变更，就能把任务台账、配对凭据重新拉进产物清单。
  // 2026-11-26 审查实测：声明 data/browser-return/pairing.json 会被收集并列出。
  // 判据与读取侧共用 insideBridgeData，避免两处规则漂移。
  const hintPaths = new Set();
  for (const hint of hintsToCheck) {
    if (typeof hint !== 'string') continue;
    const abs = path.resolve(path.isAbsolute(hint) ? hint : path.join(root, hint));
    if (isInside(root, abs) && !insideBridgeData(cfg, abs)) hintPaths.add(path.relative(root, abs));
  }

  function addChanged(relative, source) {
    if (unsafeRelativePath(relative)) return;
    const safe = safeFileStat(root, relative);
    if (!safe) return;
    const current = {
      path: relative,
      size: safe.stat.size,
      mtime_ms: safe.stat.mtimeMs,
      ctime_ms: safe.stat.ctimeMs,
      dev: String(safe.stat.dev),
      ino: String(safe.stat.ino),
    };
    const prior = baselineFiles.get(relative);
    const changed = !prior || prior.size !== current.size || prior.mtime_ms !== current.mtime_ms
      || prior.ctime_ms !== current.ctime_ms || prior.dev !== current.dev || prior.ino !== current.ino;
    if (!changed) return;
    changedFiles.set(relative, {
      rel: relative,
      stat: safe.stat,
      source: source || (prior ? 'modified_since_task_start' : 'new_since_task_start'),
    });
  }

  for (const file of currentSnapshot.files) {
    const hinted = hintPaths.has(file.path);
    addChanged(file.path, hinted ? 'codex_file_change' : undefined);
  }
  for (const relative of hintPaths) addChanged(relative, 'codex_file_change');
  for (const declaration of declared) {
    const abs = path.resolve(path.isAbsolute(declaration) ? declaration : path.join(root, declaration));
    if (!isInside(root, abs) || insideBridgeData(cfg, abs)) continue;
    const rel = path.relative(root, abs);
    addChanged(rel, 'declared');
  }

  const artifacts = [...changedFiles.values()]
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
    .slice(0, limits.maxFiles)
    .map(({ rel, stat, source }) => {
      let sha256 = null;
      if (stat.size <= limits.maxBytesPerFile && stat.size <= hashBudget) {
        sha256 = secureSha256(root, rel, stat, hashBudget);
        if (sha256) hashBudget -= stat.size;
      }
      return {
        ...(taskId ? { task_id: taskId } : {}),
        path: rel,
        size: stat.size,
        mtime: new Date(stat.mtimeMs).toISOString(),
        sha256,
        format: path.extname(rel).slice(1).toLowerCase() || 'extensionless',
        source,
        declared: source === 'declared',
      };
    });
  return { artifacts, status: 'ready', reason: null };
}

/** Backwards-compatible array API. */
export function collectArtifacts(args = {}) {
  return collectArtifactsWithStatus(args).artifacts;
}

/** 读取工作目录中的 .bridge/NEEDS_INPUT.md，并把它移出工作目录以免污染下一轮。 */
export function consumeNeedsInput({ workspace, taskDir, attempt }) {
  const file = path.join(workspace, '.bridge', 'NEEDS_INPUT.md');
  if (!fs.existsSync(file)) return null;
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8').trim();
  } catch {}
  const questions = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:\d+[.)、]|[-*])\s+(.*\S)\s*$/);
    if (m) questions.push(m[1]);
    else if (line.trim() && !line.trim().startsWith('#') && questions.length === 0) {
      // 允许没有编号的短问句
      if (line.trim().length > 4) questions.push(line.trim());
    }
  }
  try {
    fs.mkdirSync(taskDir, { recursive: true });
    fs.copyFileSync(file, path.join(taskDir, `needs_input_${attempt}.md`));
    fs.unlinkSync(file);
  } catch {}
  return { text, questions: questions.length ? questions : [text] };
}
