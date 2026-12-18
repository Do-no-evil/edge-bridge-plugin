/**
 * ChatGPT 生成文件的导入请求台账（generated-file-import-r1）。
 *
 * 为什么需要它：`import_attachment` 依赖平台在 tools/call 里注入 file.download_url
 * （OpenAI「file params」）。实测平台只给「用户上传的附件」注入签名地址；
 * ImageGen 图片、Python 在沙箱里生成的 PDF/DOCX/HTML 等「模型生成的交付物」，
 * 模型手里只有 file_id 或 sandbox:/mnt/data/... 路径，平台不注入 download_url，
 * Bridge 也没有任何凭据能凭 file_id 去 OpenAI 取字节——这就是 2026-12-17 联调里
 * 「缺少 file.download_url」的根因。
 *
 * 唯一合法拿到原字节的地方，是用户自己已登录的 ChatGPT 页面：页面里点「下载」
 * 用的就是这份会话权限。所以链路设计成：
 *
 *   ChatGPT 调 import_generated_file（只带文件引用）
 *     → Bridge 在这里登记一条请求（pending）
 *     → 浏览器扩展轮询到请求，在该对话所在的 ChatGPT 页面里，用页面自己的下载
 *       能力取原字节（claim → fetching）
 *     → 扩展把字节交给既有上传台账 /v1/transfers/*（init/chunk/commit，
 *       size + SHA-256 双端校验，落盘到绑定会话 .bridge/inbox/）
 *     → 扩展回报 transfer_id，Bridge 复核传输确实 committed、属于同一条对话后
 *       才把请求记成 committed（complete）。
 *
 * 这里不碰字节，也不做第二套上传：字节、哈希、落盘、幂等全部由 FileTransferStore
 * 负责；本台账只记「谁要了哪个文件、走到哪一步、证据是什么」。
 *
 * 状态（每一步只由对应的证据推进，不互相推断）：
 *   pending   已登记，等扩展领取；
 *   fetching  扩展已领取，正在页面里取字节（带租约，超时自动退回 pending）；
 *   committed 扩展回报的传输已由 Bridge 复核：committed、同一对话、哈希/大小在账；
 *   failed    扩展如实回报失败（页面取不到、所有权核对不过、字节与声明类型不符等）。
 *
 * committed 只代表「源文件已取到 + 已完成传输」。Agent 能否读取、是否完成最终交付，
 * 要分别由 submit_task 的 input_files 校验与 Agent 回合结果证明，这里不替它们表态。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson, readJsonSafe } from './util.mjs';

const CHAT_RE = /^[A-Za-z0-9_-]{8,128}$/u;
// ChatGPT 文件标识两种形态都见过：新的 `file_00000000…`，旧的 `file-AbC…`。
const FILE_ID_RE = /^file[-_][A-Za-z0-9_-]{6,120}$/u;
const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{6,100}$/u;
const REQUEST_RE = /^gfr_[a-f0-9]{24}$/u;
const NAME_RE = /^[^/\\\u0000-\u001f\u007f]{1,120}$/u;
const MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/u;
const SANDBOX_PREFIX = '/mnt/data/';
export const SOURCE_TYPES = Object.freeze(['auto', 'image_gen', 'code_interpreter', 'uploaded']);
const LEASE_MS = 3 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 500;

function bad(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** 接受 `sandbox:/mnt/data/x.pdf` 或 `/mnt/data/x.pdf`，规范成后者；越界一律拒绝。 */
export function normalizeSandboxPath(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > 300) return undefined;
  const value = raw.startsWith('sandbox:') ? raw.slice('sandbox:'.length) : raw;
  if (!value.startsWith(SANDBOX_PREFIX)) return undefined;
  const rest = value.slice(SANDBOX_PREFIX.length);
  if (!rest || /[\u0000-\u001f\u007f\\]/u.test(rest)) return undefined;
  const parts = rest.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return undefined;
  return value;
}

function cleanCode(value, fallback) {
  const text = typeof value === 'string' ? value : '';
  const cleaned = text.slice(0, 80).replace(/[^A-Za-z0-9_.:-]/gu, '_');
  return cleaned || fallback;
}

/** 扩展回报的取数证据只留白名单字段，且全部截短：不收任何 URL、token 或正文。 */
function cleanSource(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const out = {};
  const str = (key, max = 80) => {
    if (typeof source[key] === 'string' && source[key]) out[key] = source[key].slice(0, max).replace(/[\u0000-\u001f\u007f]/gu, '');
  };
  str('method');
  str('content_type', 120);
  str('detected_type', 40);
  str('ownership');
  str('message_id', 100);
  if (typeof source.source_hash_verified === 'boolean') out.source_hash_verified = source.source_hash_verified;
  for (const key of ['width', 'height', 'bytes']) {
    if (Number.isSafeInteger(source[key]) && source[key] >= 0) out[key] = source[key];
  }
  return Object.keys(out).length ? out : null;
}

export class GeneratedFileRequestStore {
  /**
   * @param {object} options
   * @param {object} options.cfg Bridge 配置（取 dataDir）
   * @param {object} options.transfers FileTransferStore：complete 时复核传输。
   */
  constructor({ cfg, transfers = null, now = () => Date.now() } = {}) {
    this.transfers = transfers;
    this.now = now;
    this.dir = path.join(cfg.dataDir, 'generated-file-requests');
    this.file = path.join(this.dir, 'index.json');
    fs.mkdirSync(this.dir, { recursive: true });
    const data = readJsonSafe(this.file, null);
    this.records = data && data.version === 1 && data.requests && typeof data.requests === 'object'
      ? data.requests : {};
  }

  _persist() {
    const cutoff = this.now() - KEEP_MS;
    const rows = Object.values(this.records)
      .filter((item) => Date.parse(item.updated_at || item.created_at || 0) >= cutoff
        || item.status === 'pending' || item.status === 'fetching')
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
      .slice(0, MAX_RECORDS);
    this.records = Object.fromEntries(rows.map((item) => [item.id, item]));
    atomicWriteJson(this.file, { version: 1, requests: this.records });
  }

  _iso() {
    return new Date(this.now()).toISOString();
  }

  /** 租约过期的 fetching 视同没人领：扩展被关、页面被冻结都会留下这种记录。 */
  _expireLeases() {
    let changed = false;
    for (const record of Object.values(this.records)) {
      if (record.status !== 'fetching') continue;
      if (Date.parse(record.lease_until || 0) > this.now()) continue;
      if ((record.attempts || 0) >= MAX_ATTEMPTS) {
        record.status = 'failed';
        record.error = { code: 'fetch_lease_expired', detail: '扩展多次领取后都没有回报结果（页面关闭、冻结或扩展未运行）。' };
      } else {
        record.status = 'pending';
      }
      delete record.lease_until;
      record.updated_at = this._iso();
      changed = true;
    }
    if (changed) this._persist();
  }

  /**
   * 登记一次导入。同一对话、同一文件引用重复调用是幂等的：进行中或已完成的
   * 直接返回原记录（ChatGPT 靠再调一次来查进度）；失败的重新排队再试一次。
   */
  request({ chatId, fileId = null, sandboxPath = null, messageId = null, filename = null, mimeType = null, sourceType = 'auto', expectedSha256 = null, expectedSize = null } = {}) {
    if (!CHAT_RE.test(String(chatId || ''))) throw bad('invalid_chat_id', 'chatgpt_conversation_id 格式不合法');
    // 模型常把资产指针原样传进来（sediment://file_… / file-service://file-…），
    // 去掉前缀只留文件标识；其余形态仍按格式校验拒绝。
    if (typeof fileId === 'string') fileId = fileId.trim().replace(/^(?:sediment|file-service):\/\//u, '');
    const sandbox = normalizeSandboxPath(sandboxPath);
    if (sandbox === undefined) throw bad('invalid_sandbox_path', 'sandbox_path 只接受 /mnt/data/ 下的相对文件路径（可带 sandbox: 前缀）');
    if (fileId != null && fileId !== '' && !FILE_ID_RE.test(String(fileId))) {
      throw bad('invalid_file_id', 'file_id 应形如 file_xxx 或 file-xxx（ChatGPT 文件标识），不是资产指针或沙箱路径');
    }
    const file = fileId || null;
    if (!file && !sandbox) throw bad('file_reference_required', 'file_id 与 sandbox_path 至少给一个');
    if (messageId != null && messageId !== '' && !MESSAGE_ID_RE.test(String(messageId))) {
      throw bad('invalid_message_id', 'message_id 格式不合法');
    }
    const source = sourceType == null || sourceType === '' ? 'auto' : String(sourceType);
    if (!SOURCE_TYPES.includes(source)) throw bad('invalid_source_type', `source_type 只能是 ${SOURCE_TYPES.join(' / ')}`);
    let name = null;
    if (filename != null && filename !== '') {
      name = String(filename).split(/[\\/]/u).pop().trim();
      if (!NAME_RE.test(name) || name === '.' || name === '..') throw bad('invalid_filename', 'filename 为空或包含非法字符');
    }
    if (!name && sandbox) name = sandbox.split('/').pop();
    let mime = null;
    if (mimeType != null && mimeType !== '') {
      mime = String(mimeType).split(';')[0].trim().toLowerCase();
      if (!MIME_RE.test(mime)) throw bad('invalid_mime_type', 'mime_type 格式不合法');
    }

    let expectedSha = null;
    if (expectedSha256 != null && expectedSha256 !== '') {
      expectedSha = String(expectedSha256).trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/u.test(expectedSha)) throw bad('invalid_expected_sha256', 'expected_sha256 必须是 64 位十六进制');
    }
    if (expectedSize != null && (!Number.isSafeInteger(expectedSize) || expectedSize < 0)) {
      throw bad('invalid_expected_size', 'expected_size 必须是非负整数');
    }

    this._expireLeases();
    // 源头哈希参与幂等键：同一路径的文件被重新生成后（哈希变了）是一次新的导入，
    // 不能把上一版的已完成记录当成这次的结果返回。
    const key = crypto.createHash('sha256')
      .update(`${chatId}\n${file || ''}\n${sandbox || ''}${expectedSha ? `\n${expectedSha}` : ''}`).digest('hex');
    const existing = Object.values(this.records).find((item) => item.key === key);
    if (existing && existing.status !== 'failed') return { duplicate: true, request: this.public(existing) };
    const at = this._iso();
    if (existing) {
      existing.status = 'pending';
      existing.attempts = 0;
      existing.retries = (existing.retries || 0) + 1;
      delete existing.error;
      // 重试时允许补全上一次缺的提示信息（比如补上 message_id）。
      if (messageId) existing.message_id = messageId;
      if (name) existing.filename = name;
      if (mime) existing.mime_type = mime;
      existing.updated_at = at;
      this._persist();
      return { duplicate: false, retried: true, request: this.public(existing) };
    }
    const record = {
      id: `gfr_${crypto.randomBytes(12).toString('hex')}`,
      key,
      chat_id: chatId,
      file_id: file,
      sandbox_path: sandbox,
      message_id: messageId || null,
      filename: name,
      mime_type: mime,
      source_type: source,
      expected_sha256: expectedSha,
      expected_size: expectedSize ?? null,
      status: 'pending',
      attempts: 0,
      created_at: at,
      updated_at: at,
    };
    this.records[record.id] = record;
    this._persist();
    return { duplicate: false, request: this.public(record) };
  }

  get(requestId) {
    if (!REQUEST_RE.test(String(requestId || ''))) return null;
    this._expireLeases();
    const record = this.records[requestId];
    return record ? this.public(record) : null;
  }

  /** 给扩展的待办：只列 chatIds（当前有效绑定）里的、等人领的请求。 */
  pending({ chatIds = null, limit = 5 } = {}) {
    this._expireLeases();
    const allowed = chatIds ? new Set(chatIds) : null;
    return Object.values(this.records)
      .filter((item) => item.status === 'pending')
      .filter((item) => !allowed || allowed.has(item.chat_id))
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
      .slice(0, Math.max(1, Math.min(20, limit)))
      .map((item) => this.forExtension(item));
  }

  claim(requestId) {
    if (!REQUEST_RE.test(String(requestId || ''))) throw bad('invalid_request_id', 'request_id 格式不合法');
    this._expireLeases();
    const record = this.records[requestId];
    if (!record) throw bad('request_not_found', '导入请求不存在');
    if (record.status !== 'pending') throw bad('request_not_pending', `导入请求当前是 ${record.status}，不能领取`);
    record.status = 'fetching';
    record.attempts = (record.attempts || 0) + 1;
    record.lease_until = new Date(this.now() + LEASE_MS).toISOString();
    record.updated_at = this._iso();
    this._persist();
    return this.forExtension(record);
  }

  /**
   * 扩展回报「字节已经按既有台账传完」。Bridge 不信回报本身，只信台账：
   * 传输必须存在、已 committed、属于同一条 ChatGPT 对话。
   */
  complete(requestId, { transferId, source = null } = {}) {
    if (!REQUEST_RE.test(String(requestId || ''))) throw bad('invalid_request_id', 'request_id 格式不合法');
    const record = this.records[requestId];
    if (!record) throw bad('request_not_found', '导入请求不存在');
    if (record.status === 'committed' && record.transfer_id === transferId) return this.public(record);
    if (record.status !== 'fetching' && record.status !== 'pending') {
      throw bad('request_not_active', `导入请求当前是 ${record.status}，不接受完成回报`);
    }
    if (!this.transfers) throw bad('transfers_unavailable', '传输台账不可用');
    let transfer;
    try {
      transfer = this.transfers.status({ transferId }).transfer;
    } catch (error) {
      throw bad(error?.code || 'transfer_not_found', '回报的传输不存在');
    }
    if (transfer.status !== 'committed') throw bad('transfer_not_committed', '回报的传输尚未提交');
    if (transfer.chatgpt_conversation_id !== record.chat_id) {
      throw bad('transfer_wrong_owner', '回报的传输属于另一条对话；拒绝把它记到这条请求上');
    }
    if (record.expected_sha256 && transfer.sha256 !== record.expected_sha256) {
      throw bad('source_hash_mismatch', '传输的 SHA-256 与 ChatGPT 在沙箱里算出的不一致');
    }
    if (Number.isSafeInteger(record.expected_size) && transfer.size !== record.expected_size) {
      throw bad('source_size_mismatch', '传输的大小与 ChatGPT 在沙箱里算出的不一致');
    }
    record.status = 'committed';
    record.transfer_id = transfer.transfer_id;
    record.size = transfer.size;
    record.sha256 = transfer.sha256;
    record.stored_filename = transfer.filename;
    record.destination = transfer.destination || null;
    record.file_ref = transfer.file_ref || null;
    record.source = cleanSource(source);
    record.committed_at = this._iso();
    record.updated_at = record.committed_at;
    delete record.lease_until;
    delete record.error;
    this._persist();
    return this.public(record);
  }

  fail(requestId, { code, detail = null } = {}) {
    if (!REQUEST_RE.test(String(requestId || ''))) throw bad('invalid_request_id', 'request_id 格式不合法');
    const record = this.records[requestId];
    if (!record) throw bad('request_not_found', '导入请求不存在');
    if (record.status !== 'fetching' && record.status !== 'pending') {
      throw bad('request_not_active', `导入请求当前是 ${record.status}，不接受失败回报`);
    }
    record.status = 'failed';
    record.error = {
      code: cleanCode(code, 'fetch_failed'),
      ...(typeof detail === 'string' && detail ? { detail: detail.slice(0, 300).replace(/[\u0000-\u001f\u007f]/gu, ' ') } : {}),
    };
    delete record.lease_until;
    record.updated_at = this._iso();
    this._persist();
    return this.public(record);
  }

  forExtension(record) {
    return {
      request_id: record.id,
      chatgpt_conversation_id: record.chat_id,
      file_id: record.file_id,
      sandbox_path: record.sandbox_path,
      message_id: record.message_id,
      filename: record.filename,
      mime_type: record.mime_type,
      source_type: record.source_type,
      expected_sha256: record.expected_sha256 || null,
      expected_size: Number.isSafeInteger(record.expected_size) ? record.expected_size : null,
      attempts: record.attempts || 0,
    };
  }

  public(record) {
    const committed = record.status === 'committed';
    return {
      request_id: record.id,
      status: record.status,
      chatgpt_conversation_id: record.chat_id,
      file_id: record.file_id,
      sandbox_path: record.sandbox_path,
      ...(record.message_id ? { message_id: record.message_id } : {}),
      filename: record.stored_filename || record.filename,
      mime_type: record.mime_type,
      source_type: record.source_type,
      ...(record.expected_sha256 ? { expected_sha256: record.expected_sha256 } : {}),
      ...(Number.isSafeInteger(record.expected_size) ? { expected_size: record.expected_size } : {}),
      attempts: record.attempts || 0,
      // 四个环节分开说，任何一个成立都不代表后面的成立。
      stages: {
        source_acquired: committed,
        transferred: committed,
        agent_readable: committed ? 'pending_submit_task' : false,
        delivered: false,
      },
      ...(committed ? {
        transfer_id: record.transfer_id,
        size: record.size,
        sha256: record.sha256,
        destination: record.destination,
        ...(record.file_ref ? { file_ref: record.file_ref } : {}),
        ...(record.source ? { source: record.source } : {}),
        committed_at: record.committed_at,
      } : {}),
      ...(record.error ? { error: record.error } : {}),
      created_at: record.created_at,
      updated_at: record.updated_at,
    };
  }
}
