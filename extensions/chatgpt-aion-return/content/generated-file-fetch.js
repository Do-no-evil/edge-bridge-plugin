/**
 * ChatGPT 生成文件 → 原字节（generated-file-import-r1）。
 *
 * 只在用户自己已登录的 ChatGPT 页面里、只用页面自己「下载」按钮走的那条路取
 * 文件：同源请求、用户自己的会话。不读 cookie 以外的任何凭据，不跨域借权限，
 * 不碰其它对话。
 *
 * 规则：
 *   1. 所有权先行：文件引用（file_id 或 /mnt/data 沙箱路径）必须出现在目标对话
 *      自己的消息记录里，否则拒绝——防止 A 项目的对话把 B 对话的文件拉进来。
 *   2. 取原文件，不取预览：只认下载接口返回的 download_url，不读页面上 <img>
 *      的 src（那可能是缩放后的预览）、不把资产指针或沙箱路径本身当文件。
 *   3. 字节自证：按文件头判类型，与声明的 MIME 对不上就拒绝（下载到 HTML 错误
 *      页、JSON 报错都会在这里被挡住）；PNG 顺带读出宽高，便于验收。
 *
 * 这些 /backend-api 接口是 ChatGPT 网页自己用的内部接口，没有公开契约，
 * 平台改版时可能失效；失效时如实回报 `download_endpoint_unavailable`，不猜。
 *
 * 普通脚本（内容脚本不能 import），导出到 globalThis.BridgeGeneratedFile，
 * 由 content-entry.js 的消息通道调用。
 */
(() => {
  const GUARD = '__bridgeGeneratedFileLoaded';
  if (globalThis[GUARD]) return;
  globalThis[GUARD] = true;

  const MAX_BYTES = 200 * 1024 * 1024;
  const HANDLE_TTL_MS = 5 * 60 * 1000;
  const MAX_CHUNK = 768 * 1024;
  const FETCH_TIMEOUT_MS = 60_000;
  const handles = new Map();
  // 当前这一轮的消息可能还没写进对话记录（ChatGPT 生成完文件紧接着在同一轮
  // 调工具）。读不到引用时隔几秒再读，最多三次。
  let retryDelays = [0, 3000, 6000];

  class FetchError extends Error {
    constructor(code, detail = null) {
      super(code);
      this.code = code;
      this.detail = detail;
    }
  }

  function origin() {
    return globalThis.location?.origin || 'https://chatgpt.com';
  }

  async function timedFetch(url, options = {}) {
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : undefined;
    return fetch(url, { cache: 'no-store', ...options, ...(signal ? { signal } : {}) });
  }

  function deviceId() {
    try {
      const match = String(document.cookie || '').match(/(?:^|;\s*)oai-did=([^;]+)/u);
      return match ? decodeURIComponent(match[1]) : null;
    } catch {
      return null;
    }
  }

  async function accessToken() {
    let response;
    try {
      response = await timedFetch(`${origin()}/api/auth/session`, { credentials: 'include' });
    } catch {
      throw new FetchError('session_unavailable');
    }
    if (!response.ok) throw new FetchError('session_unavailable', `http_${response.status}`);
    const body = await response.json().catch(() => null);
    if (!body || typeof body.accessToken !== 'string' || !body.accessToken) {
      throw new FetchError('not_signed_in');
    }
    return body.accessToken;
  }

  async function api(path, token) {
    const did = deviceId();
    let response;
    try {
      response = await timedFetch(`${origin()}${path}`, {
        credentials: 'include',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(did ? { 'oai-device-id': did } : {}),
        },
      });
    } catch {
      return { status: 0, json: null };
    }
    const json = await response.json().catch(() => null);
    return { status: response.status, json };
  }

  /** 遍历对话里的每条消息（mapping 是 ChatGPT 网页接口返回的消息树）。 */
  function messages(conversation) {
    const mapping = conversation && typeof conversation.mapping === 'object' ? conversation.mapping : {};
    return Object.values(mapping)
      .map((node) => node?.message)
      .filter((message) => message && typeof message.id === 'string');
  }

  function messageText(message) {
    try { return JSON.stringify(message); } catch { return ''; }
  }

  /** 含有这个引用的消息 ID，新的在前。 */
  function messagesMentioning(conversation, needle) {
    // 中文文件名在 Markdown 链接里常被百分号编码，两种写法都算提到。
    let encoded = needle;
    try { encoded = encodeURI(needle); } catch {}
    return messages(conversation)
      .filter((message) => {
        const text = messageText(message);
        return text.includes(needle) || (encoded !== needle && text.includes(encoded));
      })
      .sort((a, b) => (Number(b.create_time) || 0) - (Number(a.create_time) || 0))
      .map((message) => message.id);
  }

  /**
   * Python 执行相关的消息（代码、执行输出），新的在前。
   *
   * 沙箱文件名常常是代码里拼出来的（循环、f-string），完整路径不一定以字面
   * 形式出现在任何消息里。这时用这条对话自己的 Python 消息去问下载接口：
   * 接口按「对话 + 消息」定位沙箱，只会交出这条对话沙箱里的文件，所有权由
   * 平台保证。
   */
  function pythonMessages(conversation) {
    return messages(conversation)
      .filter((message) => message?.recipient === 'python'
        || (message?.author?.role === 'tool' && message?.author?.name === 'python')
        || ['code', 'execution_output'].includes(message?.content?.content_type))
      .sort((a, b) => (Number(b.create_time) || 0) - (Number(a.create_time) || 0))
      .map((message) => message.id);
  }

  function sleep(ms) {
    return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
  }

  /** ImageGen 资产在消息里的元数据（asset_pointer 以 file_id 结尾的那一项）。 */
  function assetMetadata(conversation, fileId) {
    for (const message of messages(conversation)) {
      const parts = Array.isArray(message?.content?.parts) ? message.content.parts : [];
      for (const part of parts) {
        if (!part || typeof part !== 'object' || typeof part.asset_pointer !== 'string') continue;
        if (!part.asset_pointer.endsWith(fileId)) continue;
        return {
          message_id: message.id,
          size_bytes: Number.isSafeInteger(part.size_bytes) ? part.size_bytes : null,
          width: Number.isSafeInteger(part.width) ? part.width : null,
          height: Number.isSafeInteger(part.height) ? part.height : null,
        };
      }
    }
    return null;
  }

  function sniff(bytes) {
    const b = bytes;
    const starts = (...sig) => sig.every((value, index) => b[index] === value);
    if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png';
    if (starts(0xff, 0xd8, 0xff)) return 'jpeg';
    if (starts(0x47, 0x49, 0x46, 0x38)) return 'gif';
    if (starts(0x52, 0x49, 0x46, 0x46) && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
    if (starts(0x25, 0x50, 0x44, 0x46)) return 'pdf';
    if (starts(0x50, 0x4b, 0x03, 0x04) || starts(0x50, 0x4b, 0x05, 0x06)) return 'zip';
    const head = b.subarray(0, Math.min(b.length, 4096));
    if (head.includes(0)) return 'binary';
    let text = '';
    try { text = new TextDecoder('utf-8', { fatal: false }).decode(head).replace(/^\uFEFF/u, '').trimStart().toLowerCase(); } catch {}
    if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!doctype svg[^>]*>\s*)?<svg[\s>]/u.test(text)) return 'svg';
    if (/^(<!doctype html|<html[\s>]|<head[\s>]|<body[\s>])/u.test(text)) return 'html';
    if (/^[{[]/u.test(text)) return 'json';
    return 'text';
  }

  /** 声明的 MIME → 允许的文件头类型。没列的类型只拦「明显是错误页」。 */
  function expectedKinds(mime) {
    const table = {
      'image/png': ['png'],
      'image/jpeg': ['jpeg'],
      'image/jpg': ['jpeg'],
      'image/gif': ['gif'],
      'image/webp': ['webp'],
      'image/svg+xml': ['svg'],
      'application/pdf': ['pdf'],
      'application/zip': ['zip'],
      'application/x-zip-compressed': ['zip'],
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['zip'],
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['zip'],
      'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['zip'],
      'text/html': ['html', 'text'],
      'text/markdown': ['text', 'html', 'json'],
      'text/plain': ['text', 'html', 'json'],
      'text/csv': ['text'],
      'application/json': ['json', 'text'],
    };
    return table[mime] || null;
  }

  const EXT = { png: 'png', jpeg: 'jpg', gif: 'gif', webp: 'webp', pdf: 'pdf', svg: 'svg', html: 'html' };

  function pngSize(bytes) {
    if (bytes.length < 24) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }

  function jpegSize(bytes) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) return null;
      const marker = bytes[i + 1];
      const length = (bytes[i + 2] << 8) | bytes[i + 3];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8] };
      }
      i += 2 + length;
    }
    return null;
  }

  async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
  }

  function cleanName(raw) {
    if (typeof raw !== 'string') return null;
    const name = raw.split(/[\\/]/u).pop().replace(/[\u0000-\u001f\u007f]/gu, '').trim().slice(0, 120);
    return name && name !== '.' && name !== '..' ? name : null;
  }

  /** 问 ChatGPT 自己的下载接口要原文件地址；按引用类型逐个试，第一个成功的为准。 */
  async function resolveDownload(request, token, conversation, sandboxCandidates = []) {
    const chatId = request.chatgpt_conversation_id;
    const attempts = [];
    if (request.file_id) {
      const id = encodeURIComponent(request.file_id);
      attempts.push({ method: 'files_download', path: `/backend-api/files/download/${id}?conversation_id=${encodeURIComponent(chatId)}&inline=false` });
      attempts.push({ method: 'files_download_legacy', path: `/backend-api/files/${id}/download` });
    }
    if (request.sandbox_path) {
      const candidates = [...new Set([request.message_id, ...sandboxCandidates].filter(Boolean))];
      for (const messageId of candidates.slice(0, 8)) {
        attempts.push({
          method: 'interpreter_download',
          message_id: messageId,
          path: `/backend-api/conversation/${encodeURIComponent(chatId)}/interpreter/download?message_id=${encodeURIComponent(messageId)}&sandbox_path=${encodeURIComponent(request.sandbox_path)}`,
        });
      }
    }
    let lastStatus = null;
    for (const attempt of attempts) {
      const { status, json } = await api(attempt.path, token);
      lastStatus = status;
      const url = typeof json?.download_url === 'string' ? json.download_url : null;
      if (status === 200 && url && json?.status !== 'error') {
        return { url, name: cleanName(json.file_name), method: attempt.method, message_id: attempt.message_id || null };
      }
    }
    throw new FetchError(attempts.length ? 'download_endpoint_unavailable' : 'file_reference_required',
      lastStatus != null ? `last_http_${lastStatus}` : null);
  }

  async function downloadBytes(url) {
    let target;
    try {
      target = new URL(url, origin());
    } catch {
      throw new FetchError('download_url_invalid');
    }
    if (target.protocol !== 'https:') throw new FetchError('download_url_not_https');
    const sameOrigin = target.origin === origin();
    let response;
    try {
      // 签名地址本身就是授权；只有同源时才带会话 cookie，跨域一律不带。
      response = await timedFetch(target.href, { credentials: sameOrigin ? 'include' : 'omit' });
    } catch {
      throw new FetchError(sameOrigin ? 'download_failed' : 'download_cross_origin_blocked');
    }
    if (!response.ok) throw new FetchError('download_http_error', `http_${response.status}`);
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_BYTES) throw new FetchError('file_too_large');
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.length > MAX_BYTES) throw new FetchError('file_too_large');
    if (buffer.length === 0) throw new FetchError('download_empty');
    return { bytes: buffer, contentType: (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() };
  }

  function sweep() {
    const now = Date.now();
    for (const [key, entry] of handles) if (entry.expires < now) handles.delete(key);
  }

  async function fetchFile(request) {
    sweep();
    const chatId = request?.chatgpt_conversation_id;
    if (typeof chatId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/u.test(chatId)) throw new FetchError('invalid_conversation');
    if (!request.file_id && !request.sandbox_path) throw new FetchError('file_reference_required');

    const token = await accessToken();
    // 1. 所有权。
    //    file_id：必须出现在这条对话自己的消息里。
    //    sandbox_path：路径出现在消息里最好；没出现（代码里拼出来的文件名）就用
    //    这条对话的 Python 消息去问下载接口，接口只交出本对话沙箱里的文件。
    let conv = null;
    let ownership = null;
    let sandboxCandidates = [];
    for (const delay of retryDelays) {
      await sleep(delay);
      conv = await api(`/backend-api/conversation/${encodeURIComponent(chatId)}`, token);
      if (conv.status !== 200 || !conv.json || typeof conv.json.mapping !== 'object') {
        throw new FetchError('conversation_unreadable', `http_${conv.status}`);
      }
      const fileOk = !request.file_id || messagesMentioning(conv.json, request.file_id).length > 0;
      if (!request.sandbox_path) {
        if (fileOk) { ownership = 'referenced_in_conversation'; break; }
        continue;
      }
      const mentioning = messagesMentioning(conv.json, request.sandbox_path);
      const python = pythonMessages(conv.json);
      sandboxCandidates = [...mentioning, ...python.filter((id) => !mentioning.includes(id))];
      if (fileOk && mentioning.length) { ownership = 'referenced_in_conversation'; break; }
      if (fileOk && !request.file_id && python.length) { ownership = 'served_by_conversation_sandbox'; break; }
    }
    if (!ownership) throw new FetchError('file_not_in_conversation');
    const asset = request.file_id ? assetMetadata(conv.json, request.file_id) : null;

    // 2. 取原文件。
    const resolved = await resolveDownload(request, token, conv.json, sandboxCandidates);
    const { bytes, contentType } = await downloadBytes(resolved.url);

    // 3. 字节自证。
    const detected = sniff(bytes);
    const expected = request.mime_type ? expectedKinds(request.mime_type) : null;
    if (expected && !expected.includes(detected)) {
      throw new FetchError('content_type_mismatch', `expected ${request.mime_type}, got ${detected}`);
    }
    // 没声明类型时只拦明显的错误响应：下载接口回了 JSON 报错。
    if (!expected && detected === 'json' && contentType === 'application/json'
      && /"(?:detail|error)"\s*:/u.test(new TextDecoder().decode(bytes.subarray(0, 512)))) {
      throw new FetchError('download_returned_error_body');
    }
    const dims = detected === 'png' ? pngSize(bytes) : detected === 'jpeg' ? jpegSize(bytes) : null;
    if (asset?.width && dims?.width && (asset.width !== dims.width || asset.height !== dims.height)) {
      // 消息里登记的原图尺寸与下载到的不一致，大概率拿到的是预览图。
      throw new FetchError('preview_not_original', `asset ${asset.width}x${asset.height}, got ${dims.width}x${dims.height}`);
    }

    let filename = cleanName(request.filename) || resolved.name
      || (request.sandbox_path ? cleanName(request.sandbox_path) : null)
      || `${request.file_id || 'generated'}`;
    if (!/\.[A-Za-z0-9]{1,8}$/u.test(filename) && EXT[detected]) filename = `${filename}.${EXT[detected]}`;

    const sha256 = await sha256Hex(bytes);
    // 4. 与源头对账：ChatGPT 在沙箱里算好的大小 / SHA-256 传进来时，取到的字节
    //    必须一模一样。同名文件被重新生成过、下载到旧版本，都会在这里被挡住。
    if (Number.isSafeInteger(request.expected_size) && request.expected_size !== bytes.length) {
      throw new FetchError('source_size_mismatch', `expected ${request.expected_size} bytes, got ${bytes.length}`);
    }
    if (typeof request.expected_sha256 === 'string' && request.expected_sha256 && request.expected_sha256 !== sha256) {
      throw new FetchError('source_hash_mismatch', `got ${bytes.length} bytes sha256 ${sha256.slice(0, 12)}…`);
    }
    const handle = `gfh_${crypto.getRandomValues(new Uint32Array(4)).join('')}`;
    handles.set(handle, { bytes, expires: Date.now() + HANDLE_TTL_MS });
    return {
      ok: true,
      handle,
      size: bytes.length,
      sha256,
      filename,
      source: {
        method: resolved.method,
        content_type: contentType || null,
        detected_type: detected,
        ownership,
        ...(request.expected_sha256 ? { source_hash_verified: request.expected_sha256 === sha256 } : {}),
        ...(resolved.message_id || asset?.message_id ? { message_id: resolved.message_id || asset.message_id } : {}),
        ...(dims ? { width: dims.width, height: dims.height } : {}),
        bytes: bytes.length,
      },
    };
  }

  function readChunk(handle, offset, length) {
    const entry = handles.get(handle);
    if (!entry) throw new FetchError('handle_expired');
    entry.expires = Date.now() + HANDLE_TTL_MS;
    const start = Math.max(0, Number(offset) || 0);
    const size = Math.max(1, Math.min(MAX_CHUNK, Number(length) || MAX_CHUNK));
    const slice = entry.bytes.subarray(start, start + size);
    let binary = '';
    for (let i = 0; i < slice.length; i += 0x8000) binary += String.fromCharCode(...slice.subarray(i, i + 0x8000));
    return { ok: true, offset: start, length: slice.length, data_base64: btoa(binary) };
  }

  function release(handle) {
    handles.delete(handle);
    return { ok: true };
  }

  globalThis.BridgeGeneratedFile = {
    fetchFile: (request) => fetchFile(request).catch((error) => ({
      ok: false,
      error: error?.code || 'fetch_failed',
      ...(error?.detail ? { detail: String(error.detail).slice(0, 200) } : {}),
    })),
    readChunk: (handle, offset, length) => {
      try { return readChunk(handle, offset, length); } catch (error) { return { ok: false, error: error?.code || 'read_failed' }; }
    },
    release,
    // 测试用：纯函数单独导出。
    _internals: { sniff, expectedKinds, pngSize, jpegSize, messagesMentioning, pythonMessages, assetMetadata },
    _setRetryDelays: (delays) => { retryDelays = Array.isArray(delays) && delays.length ? delays : [0]; },
  };
})();
