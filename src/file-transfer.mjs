/**
 * ChatGPT → AionUi 的文件传输。
 *
 * 传输模型刻意做得笨：分块写字节、按声明的 SHA-256 校验、校验通过才落进会话
 * 工作目录。原因很实际——这条链上没有任何一环能替我们证明「这些字节就是那个
 * 文件」：MCP 调用可能重试、TCP 会断、base64 会截断。所以完整性由调用方声明的
 * 大小与哈希来判定，Bridge 只负责如实比对，不通过就不给 Agent 看见。
 *
 * 落盘位置固定在会话工作目录下的 `.bridge/inbox/<传输ID>/`：
 * - 不往工作目录根部写，避免和项目文件重名；
 * - `.bridge` 本来就在产物收集的忽略列表里，收进来的输入不会被误报成交付物；
 * - 每个传输一个独立目录，天然隔离，不需要靠文件名去猜归属。
 *
 * 传输与身份绑定：chat_id、conversation_id、workspace 三者在 init 时定格。
 * 之后绑定被解绑、改指到别的会话，或工作目录变了，commit 直接拒绝——把文件塞进
 * 一条已经不属于这条对话的会话，比失败更糟。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson, readJsonSafe, shortId } from './util.mjs';
import { conversationScopeCovers } from './aionui-conversation-scope.mjs';

const CHAT_RE = /^[A-Za-z0-9_-]{8,128}$/u;
const CONV_RE = /^[A-Za-z0-9_-]{4,100}$/u;
// 传输 ID 直接参与目录拼接，所以只允许字母、数字、下划线：没有点，也就没有
// `..`；没有斜杠，也就没有路径穿越。
const TRANSFER_RE = /^xfer_[A-Za-z0-9_]{6,60}$/u;
const NAME_RE = /^[^/\\\u0000-\u001f\u007f]{1,120}$/u;
const RELATIVE_RE = /^[A-Za-z0-9._\-一-鿿 /]{1,200}$/u;
const SHA256_RE = /^[a-f0-9]{64}$/u;
const MAX_CHUNK_BYTES = 1_048_576;
const DEFAULT_CHUNK_BYTES = 262_144;
const MAX_FILE_BYTES = 512 * 1024 * 1024;
const MAX_CHUNKS = 20_000;
const OPEN_TTL_MS = 24 * 60 * 60 * 1000;
// 一次持锁只覆盖「读索引—改索引—写回」或「重组一份文件」，正常都在秒级。
// 超过这个时长还占着锁，又不属于任何活进程，就按崩溃残留回收。
const LOCK_STALE_MS = 10 * 60 * 1000;
const INBOX_SEGMENT = '.bridge';
const ARCHIVE_SEGMENT = '_archive';

function bad(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** 只允许相对、规范、非隐藏目录穿越的路径。 */
export function safeRelativePath(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  if (raw.length > 200 || !RELATIVE_RE.test(raw)) return null;
  if (raw.startsWith('/') || raw.includes('\\') || raw.includes('//')) return null;
  const parts = raw.split('/');
  if (parts.length > 6) return null;
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return null;
    if (part.startsWith('.') && part !== '.gitignore') return null;
  }
  return parts.join('/');
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function emptyIndex() {
  return { version: 1, transfers: {} };
}

export class FileTransferStore {
  /**
   * @param {object} options
   * @param {object} options.cfg Bridge 配置
   * @param {function} [options.resolveTarget] 把 chatId 解析成 {ok, conversation_id, workspace, binding_id}；
   *   不传则只做本存储内的隔离校验，不做绑定交叉核对。
   */
  constructor({ cfg, resolveTarget = null, allowedRoots = null, now = () => Date.now() } = {}) {
    this.cfg = cfg;
    this.now = now;
    this.resolveTarget = resolveTarget;
    // 派发白名单。传了就在这里再核一次：绑定台账里记的工作目录可能来自一次
    // 已经过期的侧边栏快照，或旁路写进来的旧值。文件不能因为「绑定这么写」
    // 就落进一个 Bridge 根本不允许 Agent 执行的目录。
    this.allowedRoots = Array.isArray(allowedRoots) ? allowedRoots.map((root) => path.resolve(root)) : null;
    // Bridge 自己的数据目录永远不是会话工作目录。它常常落在某个允许的根下面
    // （默认配置下 `data/` 就在仓库根里），只靠白名单会把它当成合法目标；台账、
    // token、审批记录都在里面，用户文件不能写进去。
    this.dataRoot = cfg?.dataDir ? path.resolve(cfg.dataDir) : null;
    this.dir = path.join(cfg.dataDir, 'file-transfers');
    this.indexFile = path.join(this.dir, 'index.json');
    this.lockFile = `${this.indexFile}.lock`;
    fs.mkdirSync(this.dir, { recursive: true });
  }

  _readIndex() {
    if (!fs.existsSync(this.indexFile)) return emptyIndex();
    const data = readJsonSafe(this.indexFile, null);
    if (!data || data.version !== 1 || !data.transfers || typeof data.transfers !== 'object') {
      throw bad('transfer_index_unreadable', '文件传输台账不可读；拒绝覆盖它。');
    }
    return data;
  }

  /**
   * 判断一份现存锁是不是「上一个进程崩溃时留下的」。
   *
   * 判据是持锁 pid 已经不在了，**并且**锁的时间戳也超过了正常持锁时长。两条都
   * 满足才回收：只按 pid 判会在 pid 被复用后误抢一把还活着的锁，只按时间判会在
   * 一次慢请求（重组大文件）途中把别人的锁抢走。
   */
  _lockIsStale(lock) {
    // 锁文件存在但不含可解析的 pid/token：不是本模块写出的锁，无从判活，
    // 按残留处理（正常写法永远带这两项）。
    if (!lock || typeof lock !== 'object') return true;
    const at = Number(lock.at);
    // 时长不够就不动它。慢请求可能正在重组一份大文件，按时间抢锁会把活锁抢走。
    if (!Number.isFinite(at) || this.now() - at <= LOCK_STALE_MS) return false;
    const pid = Number(lock.pid);
    if (!Number.isInteger(pid) || pid <= 0) return true;
    if (pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return false; // 进程还在：锁是活的，哪怕已经持了很久。
    } catch (error) {
      // EPERM：进程存在但不是我能发的信号，仍算活着；只有 ESRCH 才是「没有这个进程」。
      return error?.code === 'ESRCH';
    }
  }

  _withLock(change) {
    let fd;
    const token = crypto.randomBytes(12).toString('hex');
    try {
      fd = fs.openSync(this.lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: this.now() }));
    } catch (error) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      if (error.code !== 'EEXIST') throw error;
      // 持锁进程崩溃会让锁文件永远留在原处，之后每一次上传都报「正被写入」——
      // 用户看到的是「文件功能坏了」，实际只是一个没有主人的锁。回收一次再试，
      // 只回收一次：第二次仍被占就是真的有活进程在写。
      const stale = this._lockIsStale(readJsonSafe(this.lockFile, null));
      if (!stale) throw bad('transfer_busy', '文件传输台账正被另一个请求写入；请稍后重试。');
      try { fs.unlinkSync(this.lockFile); } catch {}
      try {
        fd = fs.openSync(this.lockFile, 'wx', 0o600);
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: this.now() }));
      } catch (retry) {
        if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
        if (retry.code === 'EEXIST') throw bad('transfer_busy', '文件传输台账正被另一个请求写入；请稍后重试。');
        throw retry;
      }
    }
    try {
      const data = this._readIndex();
      const outcome = change(data);
      if (outcome?.changed) atomicWriteJson(this.indexFile, data);
      return outcome?.value;
    } finally {
      try { fs.closeSync(fd); } catch {}
      const lock = readJsonSafe(this.lockFile, null);
      if (lock?.token === token) {
        try { fs.unlinkSync(this.lockFile); } catch {}
      }
    }
  }

  _transferDir(id) {
    return path.join(this.dir, id);
  }

  _chunkPath(id, index) {
    return path.join(this._transferDir(id), 'chunks', `${index}.part`);
  }

  /** 在已持有锁、已读出的索引上清掉过期未提交的传输。返回清掉的条数。 */
  _pruneLocked(data, { olderThanMs = OPEN_TTL_MS } = {}) {
    const now = this.now();
    let removed = 0;
    for (const [id, record] of Object.entries(data.transfers || {})) {
      if (record.status !== 'open') continue;
      const created = Date.parse(record.created_at || '');
      if (!Number.isFinite(created) || now - created < olderThanMs) continue;
      try { fs.rmSync(this._transferDir(id), { recursive: true, force: true }); } catch {}
      delete data.transfers[id];
      removed += 1;
    }
    return removed;
  }

  _public(record) {
    const received = Array.isArray(record.received) ? record.received : [];
    return {
      transfer_id: record.id,
      status: record.status,
      chatgpt_conversation_id: record.chat_id,
      conversation_id: record.conversation_id,
      filename: record.filename,
      relative_path: record.relative_path,
      size: record.size,
      sha256: record.sha256,
      chunk_size: record.chunk_size,
      total_chunks: record.total_chunks,
      received_chunks: received.filter(Boolean).length,
      missing_chunks: record.status === 'open'
        ? received.map((ok, index) => (ok ? null : index)).filter((value) => value !== null).slice(0, 200)
        : [],
      ...(record.binding_id ? { binding_id: record.binding_id } : {}),
      ...(Number.isInteger(record.binding_revision) ? { binding_revision: record.binding_revision } : {}),
      ...(record.committed_at ? { committed_at: record.committed_at } : {}),
      ...(record.destination ? { destination: record.destination } : {}),
      ...(record.file_ref ? { file_ref: record.file_ref } : {}),
      ...(record.version ? { version: record.version } : {}),
      ...(record.previous_file_ref ? { previous_file_ref: record.previous_file_ref } : {}),
      created_at: record.created_at,
      updated_at: record.updated_at,
    };
  }

  /** 目标会话必须仍然是这条对话此刻的绑定，工作目录必须一致，且仍是同一代绑定。 */
  async _verifyTarget(record) {
    if (typeof this.resolveTarget !== 'function') return null;
    let target;
    try {
      target = await this.resolveTarget(record.chat_id);
    } catch {
      return 'target_unresolved';
    }
    if (!target || target.ok !== true) return target?.code || 'target_unresolved';
    if (target.conversation_id !== record.conversation_id) return 'binding_target_changed';
    if (path.resolve(target.workspace || '') !== path.resolve(record.workspace)) return 'workspace_changed';
    if (record.binding_id && target.binding_id && target.binding_id !== record.binding_id) {
      return 'binding_target_changed';
    }
    // 绑定代际：解绑后重绑同一条 AionUi 会话时 binding_id 完全相同（它只由
    // 「哪条对话 + 哪个会话」推出），只有版本号分得开。不核这一项，上一代绑定
    // 期间上传的文件会在新绑定里继续可用。
    //
    // 缺版本号的老记录按「身份不足」处理，不按「免检」处理：它只能证明自己在
    // 某次绑定期间上传过，不能证明是这一代。放行等于让历史附件跨新绑定继续
    // 可用，而新绑定可能是另一轮授权的结果。拒绝后重新上传即可。
    if (Number.isInteger(target.binding_revision)) {
      if (!Number.isInteger(record.binding_revision)) return 'binding_generation_unknown';
      if (target.binding_revision !== record.binding_revision) return 'binding_target_changed';
    }
    // 工作目录本身可能在这期间被换成符号链接，或掉出派发白名单。
    const problem = this._resolveWorkspace(record.workspace);
    if (!problem.ok) return problem.code;
    return null;
  }

  /**
   * 把目标工作目录规范化成真实路径，并核它是否在派发白名单内。
   *
   * 返回 `{ ok: true, workspace }` 或 `{ ok: false, code }`。规范化是必需的：
   * macOS 上 `/tmp`、`/var` 本身就是符号链接，按字面路径比较会把正常目录判成
   * 「有链接」。判定与落盘用同一个真实路径，就不存在「允许的和写入的不是一处」。
   *
   * 白名单之外还要认 AionUi 自动会话目录的范围授权：普通会话的工作目录是
   * `~/.aionui/conversations/users/<uid>/...`，它不在 `allowedWorkspaceRoots`
   * 里，但派发侧（`isWorkspaceAllowed`）已经认这条授权。这里若只认静态白名单，
   * 就会出现「任务能派进去、文件却传不进去」——同一个工作目录两套判定，用户看到
   * 的是「Bridge 有时允许有时不允许」。两处必须用同一套边界。
   */
  _resolveWorkspace(workspace) {
    let real;
    try {
      real = fs.realpathSync(workspace);
    } catch {
      return { ok: false, code: 'workspace_unresolved' };
    }
    let stat;
    try {
      stat = fs.statSync(real);
    } catch {
      return { ok: false, code: 'workspace_unresolved' };
    }
    if (!stat.isDirectory()) return { ok: false, code: 'workspace_unresolved' };
    if (this.dataRoot) {
      let realData = null;
      try { realData = fs.realpathSync(this.dataRoot); } catch { realData = this.dataRoot; }
      if (real === realData || real.startsWith(realData + path.sep)) {
        return { ok: false, code: 'workspace_not_allowed' };
      }
    }
    if (this.allowedRoots && this.allowedRoots.length > 0) {
      const inside = this.allowedRoots.some((root) => {
        let realRoot;
        try { realRoot = fs.realpathSync(root); } catch { realRoot = path.resolve(root); }
        return real === realRoot || real.startsWith(realRoot + path.sep);
      });
      if (inside) return { ok: true, workspace: real };
    } else {
      // 没有配置白名单的调用方（独立使用、测试）保持原语义：只核真实路径。
      return { ok: true, workspace: real };
    }
    const scope = this.cfg?.aionuiConversationScope;
    if (scope && conversationScopeCovers(scope, path.resolve(workspace))) return { ok: true, workspace: real };
    return { ok: false, code: 'workspace_not_allowed' };
  }

  async init({
    chatId,
    conversationId = null,
    filename,
    relativePath = null,
    size,
    sha256,
    chunkSize = DEFAULT_CHUNK_BYTES,
    replaces = null,
  } = {}) {
    if (!CHAT_RE.test(String(chatId || ''))) throw bad('invalid_chat_id', 'chatgpt_conversation_id 格式不合法');
    if (conversationId != null && !CONV_RE.test(String(conversationId))) {
      throw bad('invalid_conversation_id', 'conversation_id 格式不合法');
    }
    if (!NAME_RE.test(String(filename || ''))) throw bad('invalid_filename', 'filename 为空或包含非法字符');
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) {
      throw bad('invalid_size', `size 必须是 0 到 ${MAX_FILE_BYTES} 之间的整数`);
    }
    if (!SHA256_RE.test(String(sha256 || ''))) throw bad('invalid_sha256', 'sha256 必须是 64 位小写十六进制');
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 4096 || chunkSize > MAX_CHUNK_BYTES) {
      throw bad('invalid_chunk_size', `chunk_size 必须是 4096 到 ${MAX_CHUNK_BYTES} 之间的整数`);
    }
    const relative = relativePath == null ? filename : safeRelativePath(relativePath);
    if (!relative) throw bad('invalid_relative_path', 'relative_path 必须是工作目录内的相对路径');

    // 目标会话只能由绑定决定。调用方就算传了 conversation_id，也只用于交叉
    // 核对——它不能凭一个会话号把文件写进别的对话的目录。
    let target;
    if (typeof this.resolveTarget === 'function') {
      try { target = await this.resolveTarget(chatId); } catch { target = null; }
      if (!target || target.ok !== true) {
        throw bad(
          target?.code || 'binding_target_mismatch',
          '这条 ChatGPT 对话当前没有可用绑定（或绑定已暂停、工作目录无法确认）；未创建任何传输。'
        );
      }
      if (conversationId != null && target.conversation_id !== conversationId) {
        throw bad('binding_target_mismatch', `这条对话绑定的会话不是 ${conversationId}；未创建任何传输。`);
      }
    }
    const targetConversationId = target?.conversation_id || conversationId;
    if (!CONV_RE.test(String(targetConversationId || ''))) {
      throw bad('conversation_unresolved', '无法确定目标 AionUi 会话；未创建任何传输。');
    }
    const workspace = target?.workspace ? path.resolve(target.workspace) : null;
    if (!workspace) throw bad('workspace_unresolved', '无法确定目标会话的工作目录；未创建任何传输。');
    const resolved = this._resolveWorkspace(workspace);
    if (!resolved.ok) {
      throw bad(resolved.code, '目标会话的工作目录不是 Bridge 允许的位置；未创建任何传输。');
    }

    const totalChunks = size === 0 ? 0 : Math.ceil(size / chunkSize);
    if (totalChunks > MAX_CHUNKS) throw bad('too_many_chunks', '分块数量超出上限；请用更大的 chunk_size。');

    return this._withLock((data) => {
      // 顺手清掉过期未提交的传输：这类目录只在客户端放弃时留下，没有别的入口
      // 会碰它们，攒着就是白占磁盘。清掉了就必须落盘，否则下次读到的还是旧索引。
      const pruned = this._pruneLocked(data);
      // 同一份内容重新发起：直接复用已经提交的那次，不产生第二个文件。
      // 复用范围限于同一代绑定：解绑重绑之后旧文件不该再被当成「这次上传」，
      // 否则调用方拿到的是一条在派发时必然被拒的引用。
      if (replaces == null) {
        const same = Object.values(data.transfers).find((item) => item.status === 'committed'
          && item.chat_id === chatId && item.sha256 === sha256 && item.relative_path === relative
          && item.workspace === workspace
          && (item.binding_revision ?? null) === (target?.binding_revision ?? null));
        if (same) {
          return { changed: pruned > 0, value: { ok: true, duplicate: true, transfer: this._public(same) } };
        }
      }
      let previous = null;
      if (replaces != null) {
        if (!TRANSFER_RE.test(String(replaces))) throw bad('invalid_replaces', 'replaces 必须是已有传输 ID');
        previous = data.transfers[replaces];
        if (!previous || previous.status !== 'committed') throw bad('replaces_not_found', 'replaces 指向的传输不存在或未提交');
        if (previous.chat_id !== chatId) throw bad('replaces_wrong_owner', 'replaces 指向的传输属于另一条对话');
      }

      const id = shortId('xfer');
      const record = {
        id,
        status: 'open',
        chat_id: chatId,
        conversation_id: targetConversationId,
        ...(target?.binding_id ? { binding_id: target.binding_id } : {}),
        ...(Number.isInteger(target?.binding_revision) ? { binding_revision: target.binding_revision } : {}),
        workspace,
        filename,
        relative_path: relative,
        size,
        sha256,
        chunk_size: chunkSize,
        total_chunks: totalChunks,
        received: new Array(totalChunks).fill(false),
        ...(previous ? { replaces: previous.id } : {}),
        created_at: new Date(this.now()).toISOString(),
        updated_at: new Date(this.now()).toISOString(),
      };
      fs.mkdirSync(path.join(this._transferDir(id), 'chunks'), { recursive: true, mode: 0o700 });
      data.transfers[id] = record;
      return { changed: true, value: { ok: true, duplicate: false, transfer: this._public(record) } };
    });
  }

  writeChunk({ transferId, index, dataBase64, sha256 = null } = {}) {
    if (!TRANSFER_RE.test(String(transferId || ''))) throw bad('invalid_transfer_id', 'transfer_id 格式不合法');
    if (!Number.isSafeInteger(index) || index < 0) throw bad('invalid_chunk_index', 'chunk_index 必须是非负整数');
    if (typeof dataBase64 !== 'string' || !dataBase64) throw bad('invalid_chunk_data', 'data_base64 不能为空');
    let buffer;
    try {
      buffer = Buffer.from(dataBase64, 'base64');
    } catch {
      throw bad('invalid_chunk_data', 'data_base64 不是合法的 base64');
    }
    if (buffer.length === 0) throw bad('invalid_chunk_data', 'data_base64 解码后为空');
    if (buffer.length > MAX_CHUNK_BYTES) throw bad('chunk_too_large', '单个分块超出上限');
    if (sha256 != null && (!SHA256_RE.test(String(sha256)) || sha256Hex(buffer) !== sha256)) {
      throw bad('chunk_hash_mismatch', '分块内容的 SHA-256 与声明不一致；该分块未写入。');
    }

    const record = this._readIndex().transfers[transferId];
    if (!record) throw bad('transfer_not_found', '传输不存在');
    if (record.status !== 'open') throw bad('transfer_not_open', `传输状态为 ${record.status}，不能继续写入分块`);
    if (index >= record.total_chunks) throw bad('invalid_chunk_index', `chunk_index 超出范围（共 ${record.total_chunks} 块）`);
    const expected = Math.min(record.chunk_size, record.size - index * record.chunk_size);
    if (buffer.length !== expected) {
      throw bad('chunk_size_mismatch', `第 ${index} 块应为 ${expected} 字节，收到 ${buffer.length} 字节；未写入。`);
    }

    const target = this._chunkPath(transferId, index);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buffer, { mode: 0o600 });
    fs.renameSync(tmp, target);

    return this._withLock((data) => {
      const current = data.transfers[transferId];
      if (!current || current.status !== 'open') throw bad('transfer_not_open', '传输状态已变化，分块未记账');
      // 重复写同一块是幂等的：内容相同就只更新记账，不产生第二份。
      current.received[index] = true;
      current.updated_at = new Date(this.now()).toISOString();
      return { changed: true, value: { ok: true, transfer: this._public(current) } };
    });
  }

  status({ transferId } = {}) {
    if (!TRANSFER_RE.test(String(transferId || ''))) throw bad('invalid_transfer_id', 'transfer_id 格式不合法');
    const record = this._readIndex().transfers[transferId];
    if (!record) throw bad('transfer_not_found', '传输不存在');
    return { ok: true, transfer: this._public(record) };
  }

  list({ chatId } = {}) {
    if (chatId != null && !CHAT_RE.test(String(chatId))) throw bad('invalid_chat_id', 'chatgpt_conversation_id 格式不合法');
    const rows = Object.values(this._readIndex().transfers)
      .filter((item) => item.status === 'committed')
      .filter((item) => chatId == null || item.chat_id === chatId)
      .sort((a, b) => String(b.committed_at || '').localeCompare(String(a.committed_at || '')))
      .slice(0, 100)
      .map((item) => this._public(item));
    return { ok: true, count: rows.length, files: rows };
  }

  /** 校验并落盘。任何一步不成立都不把文件交给 Agent。 */
  /**
   * 目标路径里已经存在的每一级，真实路径都必须仍是工作目录之下的真实目录。
   *
   * 只对存在的部分判定：还没创建的目录由 mkdir 建，建完再核一次（调用方在
   * mkdir 之后会再调一次这个方法）。这样 `.bridge` 被换成符号链接、或中途
   * 有人把某一级换成链接，都会被拒绝，而不是把文件写到链接指向的地方。
   */
  _assertRealPathInside(workspace, target) {
    let realRoot;
    try {
      realRoot = fs.realpathSync(workspace);
    } catch {
      throw bad('workspace_unresolved', '工作目录不可读；未交给 Agent。');
    }
    const resolved = path.resolve(target);
    const relative = path.relative(path.resolve(workspace), resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw bad('unsafe_destination', '目标路径越出工作目录');
    }
    // 从工作目录往下逐级走，遇到的第一级不存在就停：再往下都还没创建。
    let cursor = path.resolve(workspace);
    for (const part of relative ? relative.split(path.sep) : []) {
      cursor = path.join(cursor, part);
      let stat;
      try {
        stat = fs.lstatSync(cursor);
      } catch {
        return;
      }
      if (stat.isSymbolicLink()) throw bad('unsafe_destination', '目标路径中存在符号链接；未交给 Agent。');
      let real;
      try {
        real = fs.realpathSync(cursor);
      } catch {
        throw bad('unsafe_destination', '无法确认目标路径的真实位置；未交给 Agent。');
      }
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        throw bad('unsafe_destination', '目标路径真实位置越出工作目录');
      }
      if (!stat.isDirectory() && cursor !== path.resolve(target)) {
        throw bad('unsafe_destination', '目标路径中间某一级不是目录');
      }
    }
  }

  async commit({ transferId } = {}) {
    if (!TRANSFER_RE.test(String(transferId || ''))) throw bad('invalid_transfer_id', 'transfer_id 格式不合法');
    const snapshot = this._readIndex().transfers[transferId];
    if (!snapshot) throw bad('transfer_not_found', '传输不存在');
    if (snapshot.status === 'committed') return { ok: true, duplicate: true, transfer: this._public(snapshot) };
    if (snapshot.status !== 'open') throw bad('transfer_not_open', `传输状态为 ${snapshot.status}，不能提交`);

    const blocked = await this._verifyTarget(snapshot);
    if (blocked) {
      throw bad(blocked, '目标会话的绑定或工作目录已变化；未提交文件，请重新发起传输。');
    }

    const missing = snapshot.received
      .map((ok, index) => (ok ? null : index))
      .filter((value) => value !== null);
    if (missing.length > 0) {
      throw bad('chunks_missing', `还有 ${missing.length} 个分块未收到：${missing.slice(0, 20).join(', ')}`);
    }

    const assembledDir = path.join(this._transferDir(transferId), 'assembled');
    fs.mkdirSync(assembledDir, { recursive: true, mode: 0o700 });
    const assembled = path.join(assembledDir, 'payload.bin');
    const hash = crypto.createHash('sha256');
    let total = 0;
    const out = fs.openSync(assembled, 'w', 0o600);
    try {
      for (let index = 0; index < snapshot.total_chunks; index += 1) {
        const part = fs.readFileSync(this._chunkPath(transferId, index));
        hash.update(part);
        fs.writeSync(out, part);
        total += part.length;
      }
    } finally {
      fs.closeSync(out);
    }
    if (total !== snapshot.size) {
      fs.rmSync(assembled, { force: true });
      throw bad('size_mismatch', `重组后大小 ${total} 字节与声明的 ${snapshot.size} 不一致；文件未交给 Agent。`);
    }
    const digest = hash.digest('hex');
    if (digest !== snapshot.sha256) {
      fs.rmSync(assembled, { force: true });
      throw bad('hash_mismatch', '重组后 SHA-256 与声明不一致；文件未交给 Agent。');
    }

    const inboxRoot = path.join(snapshot.workspace, INBOX_SEGMENT, 'inbox');
    const destinationDir = path.join(inboxRoot, transferId);
    if (!inside(snapshot.workspace, destinationDir)) throw bad('unsafe_destination', '目标路径越出工作目录');
    const destination = path.join(destinationDir, snapshot.relative_path);
    if (!inside(destinationDir, destination)) throw bad('unsafe_destination', '目标路径越出传输目录');
    // `.bridge` 或其子目录若被换成符号链接，path.join 算出来的路径仍然「看着」
    // 在工作目录内，实际却会写到链接指向的地方。逐级核真实路径：已经存在的
    // 每一级都必须是真实目录，且仍在这个工作目录里。
    this._assertRealPathInside(snapshot.workspace, destinationDir);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    this._assertRealPathInside(snapshot.workspace, path.dirname(destination));

    // 目标已存在就拒绝。上面核过真实路径，这里用 link 而不是 rename 落地：
    // rename 会静默覆盖在这两步之间被别人创建的同名文件，link 在目标存在时
    // 直接 EEXIST。竞态由文件系统自己判定，不靠「先查后写」的时间窗。
    let version = 1;
    let previousFileRef = null;
    if (fs.existsSync(destination)) {
      // 同一个传输目录内重名只可能来自重复 commit；不同传输各有目录，不会撞。
      throw bad('destination_exists', '目标路径已存在文件；拒绝静默覆盖。');
    }
    if (snapshot.replaces) {
      const previous = this._readIndex().transfers[snapshot.replaces];
      if (previous?.destination && fs.existsSync(previous.destination)) {
        version = (previous.version || 1) + 1;
        previousFileRef = previous.file_ref || previous.id;
        const archiveDir = path.join(inboxRoot, ARCHIVE_SEGMENT, previous.id);
        fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
        const archived = path.join(archiveDir, previous.filename);
        try {
          fs.renameSync(previous.destination, archived);
        } catch {
          // 归档失败不阻止新文件落地：旧路径已经不再被引用，但会如实留在原处。
        }
      }
    }

    // 用 link 落地：目标已存在时内核直接拒绝，不会覆盖。
    try {
      fs.linkSync(assembled, destination);
    } catch (error) {
      fs.rmSync(assembled, { force: true });
      if (error?.code === 'EEXIST') {
        throw bad('destination_exists', '目标路径已存在文件；拒绝静默覆盖。');
      }
      throw bad('destination_unavailable', '无法在目标路径落地文件；未交给 Agent。');
    }
    fs.rmSync(assembled, { force: true });

    return this._withLock((data) => {
      const record = data.transfers[transferId];
      if (!record || record.status !== 'open') throw bad('transfer_not_open', '传输状态已变化，提交未记账');
      record.status = 'committed';
      record.committed_at = new Date(this.now()).toISOString();
      record.updated_at = record.committed_at;
      record.destination = destination;
      record.file_ref = transferId;
      record.version = version;
      if (previousFileRef) record.previous_file_ref = previousFileRef;
      if (record.replaces && data.transfers[record.replaces]) {
        data.transfers[record.replaces].superseded_by = transferId;
      }
      fs.rmSync(path.join(this._transferDir(transferId), 'assembled'), { recursive: true, force: true });
      return { changed: true, value: { ok: true, duplicate: false, transfer: this._public(record) } };
    });
  }

  /**
   * 按路径读一个「必须是普通文件、且真实位置仍在工作目录内」的文件。
   *
   * 为什么不用 `statSync` + `readFileSync`：两者都跟随符号链接。提交之后只要有人
   * 把落盘文件（或它的某一级父目录）换成链接，`stat` 报的大小与哈希都来自链接
   * 目标，校验会通过，Agent 读到的却是工作目录外的另一份字节——校验本身成了
   * 「证明这份外部文件没问题」。
   *
   * 这里做两件事：
   *  1. `realpath` 父目录，必须仍在工作目录真实路径内、且不在 Bridge 数据目录里；
   *  2. 用 `O_NOFOLLOW` 打开：最后一级是符号链接时内核直接拒绝（ELOOP），
   *     不再是「先 lstat 再 open」的时间窗。
   * 打开后只认这个 fd 的 `fstat` 与内容，不再二次按路径读。
   */
  _readInsideWorkspace(workspace, target) {
    const directory = path.dirname(target);
    let realDir;
    try {
      realDir = fs.realpathSync(directory);
    } catch {
      throw bad('file_ref_missing', '文件的所在目录已不存在。');
    }
    let realRoot;
    try {
      realRoot = fs.realpathSync(workspace);
    } catch {
      throw bad('workspace_unresolved', '工作目录不可读。');
    }
    if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) {
      throw bad('file_ref_outside_workspace', '文件的真实位置已越出工作目录；拒绝读取。');
    }
    if (this.dataRoot) {
      let realData = null;
      try { realData = fs.realpathSync(this.dataRoot); } catch { realData = this.dataRoot; }
      if (realDir === realData || realDir.startsWith(realData + path.sep)) {
        throw bad('file_ref_outside_workspace', '文件位于 Bridge 数据目录内；拒绝读取。');
      }
    }
    let fd;
    try {
      fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    } catch (error) {
      if (error?.code === 'ELOOP') throw bad('file_ref_symlink', '文件已被替换成符号链接；拒绝读取。');
      if (error?.code === 'ENOENT') throw bad('file_ref_missing', '文件已不存在。');
      throw bad('file_ref_unreadable', '文件无法读取。');
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw bad('file_ref_changed', '目标不是普通文件。');
      return { stat, buffer: fs.readFileSync(fd) };
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  }

  /**
   * 把 transmission 记录解析成「可以交给 Agent 的真实文件」。
   *
   * 只有已提交、文件仍在原处、哈希仍然对得上的记录才算数。文件在提交后被改动
   * 或删除时返回 null——不能凭一条台账记录就声称某个路径上还是那份内容。
   */
  resolveFileRefs({ chatId, conversationId, workspace, fileRefs = [], bindingId = null, bindingRevision = null } = {}) {
    if (!Array.isArray(fileRefs) || fileRefs.length === 0) return { ok: true, files: [] };
    if (fileRefs.length > 50) return { ok: false, code: 'too_many_files', message: '单轮引用的文件不能超过 50 个。' };
    const index = this._readIndex().transfers;
    const files = [];
    for (const ref of fileRefs) {
      if (!TRANSFER_RE.test(String(ref || ''))) {
        return { ok: false, code: 'invalid_file_ref', message: `文件引用 ${String(ref).slice(0, 40)} 格式不合法。` };
      }
      const record = index[ref];
      if (!record || record.status !== 'committed') {
        return { ok: false, code: 'file_ref_not_committed', message: `文件引用 ${ref} 不存在或尚未提交。` };
      }
      if (record.chat_id !== chatId) {
        return { ok: false, code: 'file_ref_wrong_chat', message: `文件引用 ${ref} 属于另一条 ChatGPT 对话，拒绝跨对话使用。` };
      }
      if (conversationId && record.conversation_id !== conversationId) {
        return { ok: false, code: 'file_ref_wrong_conversation', message: `文件引用 ${ref} 属于另一条 AionUi 会话，拒绝跨会话使用。` };
      }
      if (workspace && path.resolve(record.workspace) !== path.resolve(workspace)) {
        return { ok: false, code: 'file_ref_wrong_workspace', message: `文件引用 ${ref} 的工作目录与本次目标不一致。` };
      }
      // 绑定代际：同一条对话解绑后重绑到同一条 AionUi 会话时，chat_id、
      // conversation_id、workspace 三者完全相同，只有版本号分得开。不核这一项，
      // 上一代绑定期间上传的文件会在新绑定里继续可用，而新绑定可能是另一个
      // 用户/另一轮授权的结果。
      if (bindingId && record.binding_id && record.binding_id !== bindingId) {
        return { ok: false, code: 'file_ref_wrong_binding', message: `文件引用 ${ref} 属于另一代绑定，拒绝在新绑定中使用。` };
      }
      if (Number.isInteger(bindingRevision)) {
        if (!Number.isInteger(record.binding_revision)) {
          return {
            ok: false,
            code: 'file_ref_legacy_generation',
            message: `文件引用 ${ref} 上传时没有记录绑定代际，无法证明属于当前这一代；请重新上传。`,
          };
        }
        if (record.binding_revision !== bindingRevision) {
          return { ok: false, code: 'file_ref_wrong_generation', message: `文件引用 ${ref} 由第 ${record.binding_revision} 代绑定上传，当前已是第 ${bindingRevision} 代；请重新上传。` };
        }
      }
      if (record.superseded_by) {
        return { ok: false, code: 'file_ref_superseded', message: `文件引用 ${ref} 已被 ${record.superseded_by} 取代，请使用新引用。` };
      }
      let read;
      try {
        read = this._readInsideWorkspace(record.workspace, record.destination);
      } catch (error) {
        return { ok: false, code: error?.code || 'file_ref_unreadable', message: `文件引用 ${ref}：${error?.message || '无法读取'}` };
      }
      if (read.stat.size !== record.size) {
        return { ok: false, code: 'file_ref_changed', message: `文件引用 ${ref} 的落盘文件与传输记录不一致。` };
      }
      if (sha256Hex(read.buffer) !== record.sha256) {
        return { ok: false, code: 'file_ref_hash_mismatch', message: `文件引用 ${ref} 的落盘内容已被修改，拒绝交给 Agent。` };
      }
      files.push({
        file_ref: ref,
        filename: record.filename,
        path: record.destination,
        // 所属工作目录随文件一起交给调用方：发消息前的复核要以它为界，不能靠
        // 「任务此刻的工作目录」倒推——那个值可能已经被改过。
        workspace: record.workspace,
        relative_path: path.relative(workspace || record.workspace, record.destination).split(path.sep).join('/'),
        size: record.size,
        sha256: record.sha256,
      });
    }
    return { ok: true, files };
  }

  /**
   * 发消息之前再核对一遍：提交之后文件可能被改过、删过、或者整个目录被挪走。
   * 这一步只读，不改任何状态。读取同样走 `O_NOFOLLOW`，与解析时同一套判据。
   */
  verifyFiles(files = [], { workspace = null } = {}) {
    for (const file of Array.isArray(files) ? files : []) {
      let read;
      try {
        read = this._readInsideWorkspace(workspace || path.dirname(file.path), file.path);
      } catch (error) {
        return `输入文件 ${file.filename} ${error?.message || '无法读取'}；未发送。`;
      }
      if (read.stat.size !== file.size) {
        return `输入文件 ${file.filename} 的大小与传输记录不一致；未发送。`;
      }
      if (sha256Hex(read.buffer) !== file.sha256) {
        return `输入文件 ${file.filename} 的内容与传输记录不一致；未发送。`;
      }
    }
    return null;
  }
}

/**
 * 交给 Agent 的文件位置说明。
 *
 * 这是位置声明，不是业务指令：只写文件在哪、多大、哈希是多少，任务本身仍然
 * 由调用方的 prompt 说了算。放在正文之前，避免被当成任务的一部分去「理解」。
 */
export function describeInputFiles(files = []) {
  if (!Array.isArray(files) || files.length === 0) return '';
  const lines = [
    '[BRIDGE INPUT FILES]',
    '以下文件由用户在 ChatGPT 对话中上传，已经过 Bridge 校验并写入本会话工作目录。',
    '直接按下面的路径读取，不需要向用户索要文件，也不要重新上传。',
  ];
  for (const file of files) {
    lines.push(`- ${file.relative_path}（${file.size} 字节，sha256 ${file.sha256}）`);
  }
  return `${lines.join('\n')}\n\n`;
}

/** 清理超过保留期仍未提交的传输目录（只清 open 状态）。 */
export function pruneOpenTransfers(store, { olderThanMs = OPEN_TTL_MS } = {}) {
  return store._withLock((data) => {
    const removed = store._pruneLocked(data, { olderThanMs });
    return { changed: removed > 0, value: removed };
  });
}

export { INBOX_SEGMENT, DEFAULT_CHUNK_BYTES, MAX_CHUNK_BYTES, MAX_FILE_BYTES };
