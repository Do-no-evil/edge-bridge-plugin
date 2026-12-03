/**
 * import_attachment 的安全下载层。
 *
 * 平台（ChatGPT）把用户上传的对话附件作为 file 参数传进来：download_url 是
 * 短时效的签名下载地址，file_id 是平台侧文件标识。Bridge 拿到 URL 后下载
 * 原字节，交给传输台账（FileTransferStore）走与 upload_artifact_* 完全相同
 * 的校验与落盘。
 *
 * 安全面（每一项都在 tests/attachment-transfer-r3.test.mjs 实测）：
 *   - 只接受 https:；带 userinfo、本机/内网/链路本地地址、.local/.internal
 *     主机名一律拒绝（SSRF）；
 *   - DNS 解析结果逐个地址复核，解析到私有地址直接拒绝；真实连接用钉住的
 *     地址（自研 lookup），消除「解析时公网、连接时被换内网」的窗口；
 *   - 重定向默认最多 3 跳，每一跳重新过全套校验（scheme、主机、DNS）；
 *   - 大小上限沿用台账的 512MB，响应头超限直接拒绝，响应体边收边计；
 *   - 整体超时（默认 30 秒）由 deadline 统一管，超时不留半截文件；
 *   - 签名 URL 绝不进错误消息、日志或任何持久化记录：本模块的所有错误只带
 *     错误码与固定文案，连主机名都不带。
 */

import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { MAX_FILE_BYTES } from './file-transfer.mjs';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// 与 file-transfer.mjs 的 NAME_RE 同一口径：不许路径分隔符与控制字符。
const FILENAME_RE = /^[^/\\\u0000-\u001f\u007f]{1,120}$/u;

const MIME_EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'application/json': '.json',
  'application/zip': '.zip',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
};

function bad(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** 从 file 参数推导入台账用的文件名。file_name 优先（取末段），mime_type 兜底。 */
export function deriveAttachmentFilename(file = {}) {
  const rawName = typeof file.file_name === 'string' ? file.file_name.trim() : '';
  if (rawName) {
    const base = rawName.split(/[\\/]+/).pop().trim();
    if (base && FILENAME_RE.test(base)) return base;
  }
  const mime = typeof file.mime_type === 'string' ? file.mime_type.trim().toLowerCase() : '';
  if (MIME_EXTENSIONS[mime]) return `attachment${MIME_EXTENSIONS[mime]}`;
  return 'attachment.bin';
}

// ---- IP 地址判定：只放行真正公网的单播地址 ----

function isPublicV4(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return false; // 本网络 / 私有 / 回环
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64/10
  if (a === 169 && b === 254) return false; // 链路本地（含云元数据 169.254.169.254）
  if (a === 172 && b >= 16 && b <= 31) return false; // 私有 172.16/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // 192.0.0/24、TEST-NET-1
  if (a === 192 && b === 168) return false; // 私有 192.168/16
  if (a === 198 && (b === 18 || b === 19)) return false; // 基准测试 198.18/15
  if (a >= 224) return false; // 组播 + 保留 + 受限广播
  return true;
}

/** 把 IPv6 展开成 8 组 16 位整数；解析失败返回 null。 */
function expandV6(input) {
  let s = input.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (s.includes('.')) {
    // 尾部点分十进制（如 ::ffff:1.2.3.4）转成两组十六进制。
    const lastColon = s.lastIndexOf(':');
    const v4 = isPublicV4(s.slice(lastColon + 1));
    const parts = s.slice(lastColon + 1).split('.').map(Number);
    if (parts.length !== 4) return null;
    const hi = ((parts[0] << 8) | parts[1]).toString(16).padStart(4, '0');
    const lo = ((parts[2] << 8) | parts[3]).toString(16).padStart(4, '0');
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
    void v4;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => (part === '' ? [] : part.split(':'));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if (head.some((g) => !/^[0-9a-f]{1,4}$/u.test(g)) || tail.some((g) => !/^[0-9a-f]{1,4}$/u.test(g))) return null;
  const gap = 8 - head.length - tail.length;
  if (halves.length === 2 ? gap < 0 : gap !== 0) return null;
  const groups = halves.length === 2
    ? [...head, ...new Array(gap).fill('0'), ...tail]
    : head;
  if (groups.length !== 8) return null;
  return groups.map((g) => parseInt(g, 16));
}

export function isPublicIp(address) {
  const family = net.isIP(address);
  if (family === 4) return isPublicV4(address);
  if (family !== 6) return false;
  const groups = expandV6(address);
  if (!groups) return false;
  const isZeroPrefix = (count) => groups.slice(0, count).every((g) => g === 0);
  if (groups.every((g) => g === 0)) return false; // :: 未指定
  if (isZeroPrefix(7) && groups[7] === 1) return false; // ::1 回环
  if (isZeroPrefix(5)) {
    if (groups[5] === 0xffff) {
      // ::ffff:x.y.z.w 映射地址：按内嵌 IPv4 判定。
      const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
      return isPublicV4(v4);
    }
    if (groups[5] === 0x0064 && groups[6] === 0xff9b) {
      // 64:ff9b::/96 NAT64：按内嵌 IPv4 判定。
      const v4 = `${groups[7] >> 8}.${groups[7] & 0xff}.0.0`;
      return isPublicV4(v4);
    }
  }
  const h0 = groups[0];
  if ((h0 & 0xfe00) === 0xfc00) return false; // ULA fc00::/7
  if ((h0 & 0xffc0) === 0xfe80) return false; // 链路本地 fe80::/10
  if ((h0 & 0xff00) === 0xff00) return false; // 组播 ff00::/8
  if (h0 === 0x2002) {
    // 6to4 2002::/16：内嵌 IPv4 是真实目标，按它判定。
    const v4 = `${groups[1] >> 8}.${groups[1] & 0xff}.${groups[2] >> 8}.${groups[2] & 0xff}`;
    return isPublicV4(v4);
  }
  return true;
}

// ---- URL 校验 ----

function parseAndValidateUrl(urlString, { isRedirect = false } = {}) {
  let url;
  try {
    url = new URL(String(urlString));
  } catch {
    throw bad('invalid_url', '下载地址无法解析；未取得文件字节。');
  }
  if (url.protocol !== 'https:') {
    throw bad('url_scheme_not_https', '只接受 HTTPS 下载地址；未发起下载。');
  }
  if (url.username || url.password) {
    throw bad('url_credentials_not_allowed', '下载地址不允许携带凭据；未发起下载。');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/u, '').replace(/^\[|\]$/gu, '');
  if (!host) throw bad('invalid_url', '下载地址缺主机名；未发起下载。');
  if (host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal')) {
    throw bad('url_host_not_allowed', '下载地址指向本机或内部主机名；已拒绝。');
  }
  if (net.isIP(host)) {
    if (!isPublicIp(host)) throw bad('ssrf_private_address', '下载地址指向内网或本机地址；已拒绝。');
  }
  void isRedirect;
  return url;
}

async function resolveAndValidateHost(url, lookup) {
  const host = url.hostname.toLowerCase().replace(/\.$/u, '').replace(/^\[|\]$/gu, '');
  if (net.isIP(host)) {
    // 字面量地址在上面已判定为公网；无需再解析。
    return [{ address: host, family: net.isIP(host) }];
  }
  let entries;
  try {
    entries = await lookup(host);
  } catch {
    throw bad('dns_resolution_failed', '下载地址主机名解析失败；未发起下载。');
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw bad('dns_resolution_failed', '下载地址主机名没有可用解析结果；未发起下载。');
  }
  for (const entry of entries) {
    if (!entry || !isPublicIp(entry.address)) {
      throw bad('ssrf_private_address', '下载地址主机名解析到内网或本机地址；已拒绝。');
    }
  }
  return entries;
}

// ---- 响应体读取 ----

function destroyBody(res) {
  const body = res?.body;
  if (body && typeof body.destroy === 'function') {
    try { body.destroy(); } catch { /* 已结束的流销毁失败可以忽略 */ }
  }
}

async function readBody(res, { maxBytes, deadline }) {
  const body = res.body;
  if (body == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) {
    if (body.length > maxBytes) throw bad('response_too_large', '下载内容超出大小上限；未取得文件字节。');
    return body;
  }
  if (typeof body[Symbol.asyncIterator] !== 'function') {
    throw bad('download_failed', '下载响应不可读；未取得文件字节。');
  }
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) throw bad('response_too_large', '下载内容超出大小上限；未取得文件字节。');
      if (Date.now() > deadline) throw bad('download_timeout', '下载超时；未取得文件字节。');
      chunks.push(buf);
    }
  } catch (error) {
    if (error?.code) throw error;
    throw bad('download_failed', '下载中断；未取得文件字节。');
  }
  return Buffer.concat(chunks);
}

function raceTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(bad('download_timeout', '下载超时；未取得文件字节。')), Math.max(1, ms));
    }),
  ]).finally(() => clearTimeout(timer));
}

// ---- 真实传输（测试通过注入 get/lookup 替换） ----

async function defaultLookup(host) {
  return dns.promises.lookup(host, { all: true, verbatim: true });
}

function defaultGet(urlString, { addresses, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlString);
    } catch {
      reject(bad('invalid_url', '下载地址无法解析；未取得文件字节。'));
      return;
    }
    const req = https.request(url, {
      method: 'GET',
      // 钉住已核验的地址：连接阶段不再做自己的 DNS，消除解析与连接之间的换址窗口。
      lookup: (hostname, options, callback) => {
        const entry = addresses?.[0];
        if (!entry) {
          callback(new Error('no_validated_address'));
          return;
        }
        if (options && options.all) callback(null, addresses);
        else callback(null, entry.address, entry.family);
      },
      headers: {
        accept: '*/*',
        'user-agent': 'chatgpt-aion-bridge import_attachment',
      },
      timeout: Math.max(1, timeoutMs),
    }, (res) => {
      resolve({ status: res.statusCode, headers: res.headers, body: res });
    });
    req.on('timeout', () => req.destroy(bad('download_timeout', '下载超时；未取得文件字节。')));
    req.on('error', (err) => {
      reject(err?.code === 'download_timeout' ? err : bad('download_failed', '下载连接失败；未取得文件字节。'));
    });
    req.end();
  });
}

/**
 * 下载附件原字节。返回 { bytes, contentType }；所有错误都不携带 URL。
 * 测试注入 lookup / get 替换真实 DNS 与 HTTPS，编排在两条路径下完全一致。
 */
export async function downloadAttachmentFile(urlString, opts = {}) {
  const {
    lookup = defaultLookup,
    get = defaultGet,
    maxBytes = MAX_FILE_BYTES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
  } = opts;
  const deadline = Date.now() + timeoutMs;
  let current = parseAndValidateUrl(urlString);
  for (let redirects = 0; ; redirects += 1) {
    if (redirects > maxRedirects) {
      throw bad('too_many_redirects', '重定向次数超出上限；未取得文件字节。');
    }
    const addresses = await resolveAndValidateHost(current, lookup);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw bad('download_timeout', '下载超时；未取得文件字节。');
    const res = await raceTimeout(
      get(current.href, { addresses, timeoutMs: remaining }),
      remaining,
    );
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers?.location;
      destroyBody(res);
      if (typeof location !== 'string' || !location.trim()) {
        throw bad('redirect_without_location', '重定向响应缺少目标地址；未取得文件字节。');
      }
      // 每一跳都重新过全套校验：scheme、userinfo、主机名、地址段。
      current = parseAndValidateUrl(new URL(location, current).href, { isRedirect: true });
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      destroyBody(res);
      throw bad('http_status_error', `下载返回 HTTP ${res.status}；未取得文件字节。`);
    }
    const declared = Number(res.headers?.['content-length']);
    if (Number.isFinite(declared) && declared >= 0 && declared > maxBytes) {
      destroyBody(res);
      throw bad('response_too_large', '下载内容超出大小上限；未取得文件字节。');
    }
    const bytes = await readBody(res, { maxBytes, deadline });
    const contentType = typeof res.headers?.['content-type'] === 'string'
      ? res.headers['content-type']
      : null;
    return { bytes, contentType };
  }
}
