import { BRIDGE_URL } from './protocol.js';

/**
 * 扩展访问本机 Bridge 的唯一 HTTP 客户端。
 *
 * 所有请求都在这里过一遍：统一超时、统一错误分类、统一带设备 token 与扩展
 * ID。别处再写 fetch 就会出现「这条路径超时了但那条没超时」这种无法解释的
 * 差异。
 *
 * 错误分类是这套代码里最重要的约定：
 *   - `timeout`：不知道 Bridge 收到没有。绑定/解绑后必须重新读一次权威状态，
 *     不能当失败；
 *   - `status`：Bridge 明确回了一个 HTTP 错误码，按 `code` 区分；
 *   - 其它（连不上、被拒）：`offline`，重试没有代价。
 */

const REQUEST_TIMEOUT_MS = 10_000;

export class BridgeError extends Error {
  constructor(code, { status = null, timeout = false, stage = null, detail = null } = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.timeout = timeout;
    this.stage = stage;
    this.detail = detail;
  }
}

export class BridgeClient {
  constructor({
    fetchImpl = globalThis.fetch.bind(globalThis),
    baseUrl = BRIDGE_URL,
    timeoutMs = REQUEST_TIMEOUT_MS,
    extensionId = null,
    tokenProvider = null,
  } = {}) {
    this.fetch = fetchImpl;
    this.baseUrl = String(baseUrl).replace(/\/+$/u, '');
    this.timeoutMs = timeoutMs;
    this.extensionId = extensionId;
    this.tokenProvider = tokenProvider;
  }

  /**
   * 发一次请求。`token` 显式传 null 表示「这次不带凭据」（授权前的那几条路由）；
   * 不传则用 tokenProvider 现取的设备 token——凭据只有一处来源，调用点不需要
   * 各自记得带上它。
   */
  async request(path, { method = 'GET', body, token = undefined } = {}) {
    const credential = token === undefined && this.tokenProvider ? await this.tokenProvider() : token;
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    // MV3 service worker 的 GET 没有 Origin 头，Bridge 靠这个头认出是哪个扩展。
    if (typeof this.extensionId === 'string' && /^[a-p]{32}$/u.test(this.extensionId)) {
      headers['x-bridge-extension-id'] = this.extensionId;
    }
    if (credential) headers.authorization = `Bearer ${credential}`;
    const canAbort = typeof AbortSignal?.timeout === 'function';
    let timer = null;
    try {
      const response = await Promise.race([
        this.fetch(`${this.baseUrl}${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          ...(canAbort ? { signal: AbortSignal.timeout(this.timeoutMs) } : {}),
        }),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(TIMEOUT), this.timeoutMs);
          timer?.unref?.();
        }),
      ]);
      if (response === TIMEOUT) throw new BridgeError('bridge_request_timeout', { timeout: true, stage: path });
      const result = await this._json(response, path);
      if (!response.ok) {
        throw new BridgeError(
          typeof result.error === 'string' ? result.error : `bridge_http_${response.status}`,
          { status: response.status, stage: path, detail: result },
        );
      }
      return result;
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      // fetch 自己因 signal 中止时抛 AbortError/TimeoutError，与竞速超时同义：
      // 这次请求没有结果，不是「Bridge 说不行」。
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new BridgeError('bridge_request_timeout', { timeout: true, stage: path });
      }
      throw new BridgeError('bridge_offline', { stage: path, detail: error?.message || null });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * 读响应正文，也给一个上限：Bridge 有可能发完响应头就停住，`json()` 会一直等。
   */
  async _json(response, path) {
    let timer = null;
    try {
      const settled = await Promise.race([
        response.json().then((value) => ({ ok: true, value }), (error) => ({ ok: false, error })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ ok: false, timeout: true }), this.timeoutMs);
          timer?.unref?.();
        }),
      ]);
      if (settled.timeout) throw new BridgeError('bridge_request_timeout', { timeout: true, stage: path });
      return settled.ok ? settled.value : {};
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 只有真正的凭据失效才清 token：401，或 Origin 被拒的 403。 */
  static invalidatesToken(error) {
    return error?.status === 401 || (error?.status === 403 && error?.code === 'origin_rejected');
  }

  static describe(error) {
    if (error?.timeout) return 'timeout';
    if (error?.code === 'bridge_offline') return 'offline';
    if (error?.status === 401) return 'unauthorized';
    if (error?.status === 403 && error?.code === 'origin_rejected') return 'origin_rejected';
    if (Number.isInteger(error?.status)) return 'service_error';
    return 'unknown';
  }
}

const TIMEOUT = Symbol('timeout');
