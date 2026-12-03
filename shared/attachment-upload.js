/**
 * 用户指定附件 → Bridge 上传台账（attachment-transfer-r1）。
 *
 * 字节来源只有一种：用户在扩展页面里亲手通过 <input type="file"> 选中的文件。
 * 不扫描磁盘、不猜路径、不截取页面图像——「精确指定」由浏览器的文件选择器
 * 本身保证，扩展拿到的 File 句柄就是用户选中的那几个。
 *
 * 两个入口，同一套上传逻辑：
 *   - 页面上下文（popup）：直接传 File/Blob，这里负责读字节、算哈希；
 *   - MV3 service worker（controller）：页面把 File 读成 Base64 经 message
 *     转交（SW 拿不到页面里的 File 对象），这里收预读字节与页面算好的哈希。
 *
 * 流程（全部复用既有机制）：
 *   1. init：Bridge 按绑定台账核对目标会话与工作目录——扩展不能指定磁盘路径；
 *   2. 分块 Base64 上传，每块带 SHA-256 逐块校验（失败可用 status 的
 *      missing_chunks 续传）；
 *   3. commit：Bridge 按 size + SHA-256 重组校验后落盘到绑定会话工作目录
 *      .bridge/inbox/<transfer_id>/，返回的 transfer_id 就是 submit_task
 *      input_files 用的文件引用。
 *
 * 上限沿用 Bridge 台账：单文件 ≤ 512MB、分块 ≤ 1MB；MCP 同一套存储，下游
 * 引用语义零改动。
 */

import { BridgeError } from './bridge-client.js';

/** 与 Bridge DEFAULT_CHUNK_BYTES 一致的默认请求值。 */
export const DEFAULT_CHUNK_BYTES = 262_144;
/** 单块 wire 大小硬上限（Bridge 端点 readJson 上限 2MB，留余量）。 */
const MAX_CHUNK_WIRE_BYTES = 1_048_576;
const MAX_FILE_BYTES = 512 * 1024 * 1024;

export class AttachmentUploadError extends Error {
  constructor(code, { stage = null, detail = null } = {}) {
    super(code);
    this.code = code;
    this.stage = stage;
    this.detail = detail;
  }
}

/** SHA-256（页面与 MV3 service worker 都有 crypto.subtle；Node 18+ 测试亦可用）。 */
export async function sha256Hex(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * 把一份用户指定的附件完整传到 Bridge。
 *
 * @param {BridgeClient} client 已带设备 token 的客户端。
 * @param {Object} params
 * @param {string} params.chatgptConversationId 目标 ChatGPT 对话（必须已绑定）。
 * @param {Blob} [params.file] 用户文件选择器返回的 File（页面上下文用）。
 * @param {Uint8Array} [params.bytes] 预读原字节（service worker 转交场景）。
 * @param {string} [params.filename] bytes 场景必填；file 场景省略（用 file.name）。
 * @param {string} [params.sha256HexPrecomputed] bytes 场景传入页面算好的整文件哈希。
 * @param {string} [params.relativePath] 传输目录内的相对路径；省略用原文件名。
 * @param {number} [params.chunkSize]
 * @param {(progress: {sentChunks: number, totalChunks: number}) => void} [params.onProgress]
 * @returns {Promise<{transferId: string, sha256: string, size: number, duplicate: boolean, destination: string|null}>}
 */
export async function uploadAttachment(client, {
  chatgptConversationId,
  file = null,
  bytes = null,
  filename = null,
  sha256HexPrecomputed = null,
  relativePath = null,
  chunkSize = DEFAULT_CHUNK_BYTES,
  onProgress = null,
} = {}) {
  if (!client) throw new AttachmentUploadError('client_required');
  if (!(typeof chatgptConversationId === 'string' && chatgptConversationId)) {
    throw new AttachmentUploadError('conversation_required');
  }

  // 字节来源二选一：真实 Blob（用户选择器产物）或预读字节（SW 转交）。
  let buffer;
  let name;
  let size;
  let sha256;
  if (file != null) {
    if (typeof Blob === 'undefined' || !(file instanceof Blob)) {
      throw new AttachmentUploadError('file_required');
    }
    size = file.size;
    if (!Number.isSafeInteger(size) || size < 0) throw new AttachmentUploadError('file_size_unknown');
    if (size > MAX_FILE_BYTES) throw new AttachmentUploadError('file_too_large');
    buffer = await file.arrayBuffer();
    name = typeof file.name === 'string' && file.name.trim() ? file.name.trim() : 'attachment.bin';
    sha256 = await sha256Hex(buffer);
  } else if (bytes instanceof Uint8Array) {
    size = bytes.length;
    if (size > MAX_FILE_BYTES) throw new AttachmentUploadError('file_too_large');
    buffer = bytes;
    name = typeof filename === 'string' && filename.trim() ? filename.trim() : 'attachment.bin';
    // 页面算好的哈希必须带上：后台不重算整文件哈希就少了「双端一致」的一半。
    if (typeof sha256HexPrecomputed === 'string' && /^[a-f0-9]{64}$/u.test(sha256HexPrecomputed)) {
      sha256 = sha256HexPrecomputed;
    } else {
      sha256 = await sha256Hex(buffer);
    }
  } else {
    throw new AttachmentUploadError('file_or_bytes_required');
  }

  // 1. init：Bridge 按绑定台账核对目标会话与工作目录，扩展不能指定路径。
  let init;
  try {
    init = await client.request('/v1/transfers/init', {
      method: 'POST',
      body: {
        chatgpt_conversation_id: chatgptConversationId,
        filename: name,
        ...(relativePath ? { relative_path: relativePath } : {}),
        size,
        sha256,
        chunk_size: chunkSize,
      },
    });
  } catch (error) {
    if (error instanceof BridgeError) {
      throw new AttachmentUploadError(error.code, { stage: 'init', detail: error.detail });
    }
    throw error;
  }
  const transfer = init?.transfer;
  if (!transfer?.transfer_id) throw new AttachmentUploadError('init_invalid_response', { stage: 'init', detail: init });
  if (init.duplicate) {
    // 同哈希同名的已提交传输直接复用：不产生第二份文件。
    return { transferId: transfer.transfer_id, sha256, size, duplicate: true, destination: transfer.destination || null };
  }

  // 2. 分块上传。每块原字节再算一次 sha256，Bridge 端逐块校验。
  const wireChunk = Math.min(transfer.chunk_size || chunkSize, MAX_CHUNK_WIRE_BYTES);
  const totalChunks = transfer.total_chunks;
  const view = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  for (let index = 0; index < totalChunks; index += 1) {
    const slice = view.subarray(index * wireChunk, (index + 1) * wireChunk);
    const chunkDigest = await sha256Hex(slice);
    try {
      await client.request('/v1/transfers/chunk', {
        method: 'POST',
        body: {
          transfer_id: transfer.transfer_id,
          chunk_index: index,
          data_base64: bytesToBase64(slice),
          sha256: chunkDigest,
        },
      });
    } catch (error) {
      if (error instanceof BridgeError) {
        throw new AttachmentUploadError(error.code, { stage: `chunk:${index}`, detail: error.detail });
      }
      throw error;
    }
    onProgress?.({ sentChunks: index + 1, totalChunks });
  }

  // 3. commit：重组校验通过才落盘；返回的 transfer_id 即 input_files 引用。
  try {
    const committed = await client.request('/v1/transfers/commit', {
      method: 'POST',
      body: { transfer_id: transfer.transfer_id },
    });
    if (committed?.transfer?.status !== 'committed') {
      throw new AttachmentUploadError('commit_invalid_response', { stage: 'commit', detail: committed });
    }
    return {
      transferId: transfer.transfer_id,
      sha256: committed.transfer.sha256 || sha256,
      size: committed.transfer.size ?? size,
      duplicate: false,
      destination: committed.transfer.destination || null,
    };
  } catch (error) {
    if (error instanceof BridgeError) {
      throw new AttachmentUploadError(error.code, { stage: 'commit', detail: error.detail });
    }
    throw error;
  }
}

/** 无依赖 Base64 编码（service worker 与页面都可用；分块 ≤1MB，无栈深问题）。 */
export function bytesToBase64(bytes) {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** 无依赖 Base64 解码（service worker 可用）。 */
export function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
