import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { CardActionListener, classifyConsumeFailure } from '../src/approval-feishu-callback.mjs';

/**
 * 假的子进程：只记录 spawn 选项，并允许测试手动触发 stdout/close，
 * 这样不会真的去起 lark-cli。
 */
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { ended: false, end() { this.ended = true; } };
  child.killed = null;
  child.kill = (signal) => { child.killed = signal; };
  return child;
}

function spawnRecorder() {
  const calls = [];
  const children = [];
  const spawnImpl = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    const child = fakeChild();
    children.push(child);
    return child;
  };
  return { calls, children, spawnImpl };
}

test('stdin stays an open pipe — lark-cli treats stdin EOF as "shut down"', () => {
  // 真实事故：stdio[0] 用 'ignore' 会指向 /dev/null，子进程一出生就读到 EOF，
  // lark-cli 于是立刻退出（code 0、没有任何输出）。症状看起来像「订阅没生效」，
  // 实际是我们自己把 stdin 关了。这条断言锁死这个前提。
  const rec = spawnRecorder();
  const listener = new CardActionListener({
    cliPath: '/fake/lark-cli', onAction: () => {}, spawnImpl: rec.spawnImpl,
  });
  listener.start();

  assert.equal(rec.calls.length, 1);
  const { args, options } = rec.calls[0];
  // 不加 --quiet：ready 横幅只走 stderr，而 --quiet 会把它一起吞掉。
  assert.deepEqual(args, ['event', 'consume', 'card.action.trigger', '--as', 'bot']);
  assert.equal(options.stdio[0], 'pipe', 'stdin must be a live pipe, never /dev/null');
  assert.equal(options.stdio[1], 'pipe');
  assert.equal(options.shell, false);
  listener.close();
});

test('the CLI ready banner is what unlocks buttons — not the first click', () => {
  // 死锁场景：按钮要 listening 才渲染，而第一条业务事件只能来自那个按钮。
  // 所以 readiness 必须由 lark-cli 的 ready 横幅决定，否则永远点不到。
  const rec = spawnRecorder();
  const listener = new CardActionListener({
    cliPath: '/fake/lark-cli', onAction: () => {}, spawnImpl: rec.spawnImpl,
  });
  listener.start();
  const child = rec.children[0];
  assert.equal(listener.status.state, 'starting');

  child.stderr.emit('data', Buffer.from('[event] listening for events (key=card.action.trigger)\n'));
  assert.equal(listener.status.state, 'starting', 'banner alone is not enough');

  child.stderr.emit('data', Buffer.from('[event] ready event_key=card.action.trigger\n'));
  assert.equal(listener.status.state, 'listening');
  assert.equal(listener.status.ready_via, 'cli_banner');
  listener.close();
});

test('a second consumer for the same subscription is named, not retried blindly', () => {
  const rec = spawnRecorder();
  const listener = new CardActionListener({
    cliPath: '/fake/lark-cli', onAction: () => {}, spawnImpl: rec.spawnImpl,
    restartBaseMs: 1_000_000,
  });
  listener.start();
  rec.children[0].stderr.emit('data', Buffer.from(
    'another consumer (pid 96078) is already running for this subscription',
  ));
  assert.equal(listener.status.state, 'blocked');
  assert.equal(listener.status.reason, 'consumer_conflict');
  listener.close();
});

test('a JSON event line flips the status to listening and reaches onAction', async () => {
  const rec = spawnRecorder();
  const seen = [];
  const statuses = [];
  const listener = new CardActionListener({
    cliPath: '/fake/lark-cli',
    onAction: (event) => seen.push(event),
    onStatus: (status) => statuses.push(status.state),
    spawnImpl: rec.spawnImpl,
  });
  listener.start();
  const child = rec.children[0];
  child.stdout.emit('data', Buffer.from(`${JSON.stringify({ action_tag: 'button', action_value: { a: 'deny' } })}\n`));

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listener.status.state, 'listening');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].action_value.a, 'deny');
  listener.close();
});

test('torn or interleaved chunks are reassembled per line, not dropped', async () => {
  const rec = spawnRecorder();
  const seen = [];
  const listener = new CardActionListener({
    cliPath: '/fake/lark-cli', onAction: (e) => seen.push(e), spawnImpl: rec.spawnImpl,
  });
  listener.start();
  const child = rec.children[0];
  const line = JSON.stringify({ action_tag: 'button', action_value: { a: 'approve_once' } });
  child.stdout.emit('data', Buffer.from(line.slice(0, 12)));
  child.stdout.emit('data', Buffer.from(`${line.slice(12)}\n`));

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.length, 1, 'a split line must still parse as one event');
  listener.close();
});

test('non-JSON banner lines do not masquerade as events', async () => {
  const rec = spawnRecorder();
  const seen = [];
  const listener = new CardActionListener({
    cliPath: '/fake/lark-cli', onAction: (e) => seen.push(e), spawnImpl: rec.spawnImpl,
  });
  listener.start();
  rec.children[0].stdout.emit('data', Buffer.from('[event] listening for events (key=card.action.trigger)\n'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.length, 0);
  assert.equal(listener.status.state, 'starting', 'banners alone must not claim readiness');
  listener.close();
});

test('an unsubscribed callback is classified honestly and backs off', () => {
  const rec = spawnRecorder();
  const listener = new CardActionListener({
    cliPath: '/fake/lark-cli', onAction: () => {}, spawnImpl: rec.spawnImpl,
    restartBaseMs: 1_000_000, // 别真的重连
  });
  listener.start();
  const child = rec.children[0];
  child.stderr.emit('data', Buffer.from('EventKey card.action.trigger requires callbacks not subscribed in console'));
  child.emit('close', 2);

  assert.equal(listener.status.state, 'stopped');
  assert.equal(listener.status.reason, 'callbacks_not_subscribed');
  // 前提缺失时状态必须如实是「未就绪」，绝不能因为进程起过就当成能用。
  assert.notEqual(listener.status.state, 'listening');
  listener.close();
});

test('close ends stdin then SIGTERMs, per lark-cli guidance', () => {
  const rec = spawnRecorder();
  const listener = new CardActionListener({
    cliPath: '/fake/lark-cli', onAction: () => {}, spawnImpl: rec.spawnImpl,
  });
  listener.start();
  const child = rec.children[0];
  listener.close();
  assert.equal(child.stdin.ended, true, 'stdin closed first so the CLI can shut down cleanly');
  assert.equal(child.killed, 'SIGTERM', 'never SIGKILL: it leaks the server-side subscription');
  assert.equal(listener.status.state, 'closed');
});

test('failure classification maps the real CLI strings', () => {
  assert.equal(classifyConsumeFailure('requires callbacks not subscribed in console: card.action.trigger', ''), 'callbacks_not_subscribed');
  assert.equal(classifyConsumeFailure('', 'failed_precondition'), 'precondition_failed');
  assert.equal(classifyConsumeFailure('token invalid or expired', ''), 'auth_required');
  assert.equal(classifyConsumeFailure('keychain locked', ''), 'keychain_unavailable');
  assert.equal(classifyConsumeFailure('', ''), 'cli_error');
});
