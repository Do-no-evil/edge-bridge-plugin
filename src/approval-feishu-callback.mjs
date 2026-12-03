/**
 * 飞书卡片回调（card.action.trigger）的消费循环。
 *
 * 官方路径只有一条：`lark-cli event consume card.action.trigger --as bot` 会把每条
 * 事件打成一行 JSON 输出到 stdout。Bridge 自己不能收 Webhook（没有公网回调地址，
 * 也不该为这个开一个），所以只能靠这个长连接消费。
 *
 * 前提（必须由用户在飞书开发者后台一次性确认）：
 *   应用 → 事件与回调 → 回调配置 → 订阅 `card.action.trigger`
 * 未订阅时 lark-cli 会直接返回 `failed_precondition`，此时本模块**不启动**，
 * 而是把状态如实报给 notifier，让卡片退回「请去 AionUi 处理」的样式。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';

const MAX_LINE_CHARS = 256_000;

/** 判断 lark-cli 的失败是否属于「回调未在控制台订阅」这类可诊断前提缺失。 */
export function classifyConsumeFailure(stderr, stdout) {
  const text = `${stderr || ''}\n${stdout || ''}`;
  if (/another consumer \(pid \d+\) is already running/iu.test(text)) {
    // 同一个 EventKey 只允许一个 consumer。这几乎总是「上一份 Bridge 还没
    // 退干净」，或者有人在终端里手工起了一个。必须说清楚，否则会一直退避重试。
    return 'consumer_conflict';
  }
  if (/callback(s)? not subscribed|requires callbacks not subscribed/iu.test(text)) {
    return 'callbacks_not_subscribed';
  }
  if (/failed_precondition/iu.test(text)) return 'precondition_failed';
  if (/auth|login|credential|token/iu.test(text) && /(invalid|expired|missing|required)/iu.test(text)) {
    return 'auth_required';
  }
  if (/keychain/iu.test(text)) return 'keychain_unavailable';
  return 'cli_error';
}

export class CardActionListener {
  constructor({
    cliPath,
    onAction,
    onStatus = () => {},
    spawnImpl = spawn,
    restartBaseMs = 2_000,
    maxRestartMs = 60_000,
    now = () => Date.now(),
  }) {
    this.cliPath = cliPath;
    this.onAction = onAction;
    this.onStatus = onStatus;
    this.spawnImpl = spawnImpl;
    this.restartBaseMs = restartBaseMs;
    this.maxRestartMs = maxRestartMs;
    this.now = now;
    this.child = null;
    this.timer = null;
    this.failures = 0;
    this.closed = false;
    this.status = { state: 'idle' };
  }

  _setStatus(next) {
    this.status = { ...next, at: new Date(this.now()).toISOString() };
    try {
      this.onStatus(this.status);
    } catch {}
  }

  start() {
    if (this.closed || this.child || this.timer) return;
    let child;
    try {
      // 不加 --quiet：订阅成功的 `[event] ready event_key=...` 横幅只走 stderr，
      // 而 --quiet 恰好把 ready/exit 标记一起吞掉。没有那条横幅，我们就永远
      // 分不清「还在连」和「已经连上了」，于是永远不敢渲染按钮。
      child = this.spawnImpl(this.cliPath, [
        'event', 'consume', 'card.action.trigger',
        '--as', 'bot',
      ], {
        shell: false,
        windowsHide: true,
        // stdin 必须是一个**一直开着**的 pipe。
        // lark-cli 把 stdin EOF 当退出信号（"stdin closed — shutting down"），
        // 用 'ignore' 会指向 /dev/null，子进程一出生就读到 EOF，于是订阅刚
        // 建立就退出（实测 code 0、无任何输出）——看起来像「回调坏了」，其实
        // 是我们自己把 stdin 关了。父进程退出时 pipe 自然关闭，仍能干净收尾。
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      this._scheduleRestart({ state: 'failed', reason: error?.code || 'spawn_error' });
      return;
    }
    this.child = child;
    this._setStatus({ state: 'starting' });

    let buffer = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > MAX_LINE_CHARS * 2) buffer = buffer.slice(-MAX_LINE_CHARS);
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) this._consumeLine(line);
      }
    });
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4_000);
      // `[event] ready event_key=...` 是 lark-cli 唯一明确宣告「订阅已建立」的
      // 信号。只看第一条业务事件会死锁：卡片要有按钮才会被点，按钮又要
      // 先收到事件才渲染——而第一条事件恰恰只能来自按钮。
      if (/\[event\]\s+ready\b/u.test(stderr)) {
        this.failures = 0;
        this._setStatus({ state: 'listening', ready_via: 'cli_banner' });
      }
      const failure = classifyConsumeFailure(stderr, '');
      if (failure !== 'cli_error') {
        this._setStatus({ state: 'blocked', reason: failure });
      }
    });
    child.once('error', (error) => {
      this._scheduleRestart({ state: 'failed', reason: error?.code || 'spawn_error' });
    });
    child.once('close', (code) => {
      this.child = null;
      if (this.closed) return;
      const reason = code === 0 ? 'closed' : classifyConsumeFailure(stderr, buffer);
      // 前提缺失时不狂刷重试：退避到分钟级，并把原因留在状态里供诊断。
      this._scheduleRestart({ state: 'stopped', reason, code });
    });
  }

  _consumeLine(line) {
    if (line.startsWith('{')) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event?.error) {
        const reason = classifyConsumeFailure(JSON.stringify(event), '');
        this._setStatus({ state: 'blocked', reason });
        return;
      }
      this.failures = 0;
      this._setStatus({ state: 'listening' });
      // 现场调试用：把整条原始事件留一份（脱敏后），因为「用户点的是『同意这一次』，
      // 回调却送来 approve_always」这种问题，只看挑出来的字段永远查不清——必须
      // 看到飞书实际送来的完整结构。只在显式打开开关时写，平时不落盘。
      if (process.env.BRIDGE_DEBUG_CARD_EVENTS === '1') {
        try {
          fs.appendFileSync(
            process.env.BRIDGE_DEBUG_CARD_EVENTS_FILE || '/tmp/bridge-card-events.jsonl',
            `${JSON.stringify({ at: new Date().toISOString(), event })}\n`,
          );
        } catch {}
      }
      Promise.resolve()
        .then(() => this.onAction(event))
        .catch(() => {});
      return;
    }
    // 非 JSON 行通常是启动横幅；只在明显是错误时记录。
    if (/error|failed|not subscribed/iu.test(line)) {
      this._setStatus({ state: 'blocked', reason: classifyConsumeFailure(line, '') });
    }
  }

  _scheduleRestart(status) {
    if (this.closed) return;
    this._setStatus(status);
    this.failures = Math.min(this.failures + 1, 6);
    const delay = Math.min(this.maxRestartMs, this.restartBaseMs * 2 ** (this.failures - 1));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.start();
    }, delay);
    this.timer?.unref?.();
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = null;
    const child = this.child;
    this.child = null;
    if (child) {
      // lark-cli 官方建议用 SIGTERM 优雅退出（kill -9 会跳过清理并可能把服务端
      // 订阅泄漏掉）。先关 stdin 再发 SIGTERM，让它走正常收尾路径。
      try {
        child.stdin?.end();
      } catch {}
      try {
        child.kill('SIGTERM');
      } catch {}
    }
    this._setStatus({ state: 'closed' });
  }
}
