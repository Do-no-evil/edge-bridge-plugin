// 最小 CDP 客户端：通过本机 Edge/Chrome 的 remote-debugging 端口驱动一个标签页。
// 只用于本机验证与已授权的人工等价操作，不绕过登录、验证码或平台风控。
import crypto from 'node:crypto';

export async function connectBrowser({ port = 9222, host = '127.0.0.1' } = {}) {
  const version = await (await fetch(`http://${host}:${port}/json/version`)).json();
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  let nextId = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(Object.assign(new Error(message.error.message), { cdp: message.error }));
      else resolve(message.result);
      return;
    }
    for (const listener of listeners) listener(message);
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  function onEvent(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  const { targetInfos } = await send('Target.getTargets');
  return {
    version,
    send,
    onEvent,
    targets: targetInfos,
    async openPage(url) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      await send('Page.enable', {}, sessionId);
      await send('Runtime.enable', {}, sessionId);
      if (url) await send('Page.navigate', { url }, sessionId);
      return {
        targetId,
        sessionId,
        send: (method, params) => send(method, params, sessionId),
        async evaluate(expression, { awaitPromise = true, returnByValue = true } = {}) {
          const result = await send('Runtime.evaluate', {
            expression, awaitPromise, returnByValue, userGesture: true,
          }, sessionId);
          if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description || 'evaluate_failed');
          }
          return result.result?.value;
        },
        async close() { await send('Target.closeTarget', { targetId }).catch(() => {}); },
      };
    },
    close() { try { ws.close(); } catch {} },
  };
}

export function randomId(bytes = 16) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export async function waitFor(page, expression, { timeoutMs = 30_000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await page.evaluate(expression);
      if (last) return last;
    } catch (error) { last = { error: String(error.message || error) }; }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw Object.assign(new Error('wait_timeout'), { last });
}
