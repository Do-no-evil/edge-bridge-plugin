import { ExtensionController } from './controller.js';

/**
 * MV3 service worker。只做三件事：装配控制器、把消息转给它、在闹钟到点时跑一轮。
 *
 * 所有状态都在 chrome.storage.local 与 Bridge 上，这里不持有任何跨事件的内存
 * 事实——service worker 随时会被回收，靠内存记账的多步流程会在半路断掉。
 */

const controller = new ExtensionController(chrome);
const POLL_ALARM = 'bridge-poll';

// 装配失败必须留下痕迹。过去这里 `void init()`：一次动态导入被 service worker
// 拒绝，装配就永远停在半路，轮询每分钟静默返回，而控制台什么都没有。
void controller.init().catch((error) => console.error('bridge init failed', error));

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // 内容脚本与扩展页面走同一条通道。回执必须异步：Bridge 请求要几毫秒到几秒。
  void controller.handleMessage(message, sender).then(
    (value) => sendResponse(value && typeof value === 'object' ? { ok: value.ok !== false, ...value } : { ok: true, value }),
    (error) => sendResponse({ ok: false, error: error?.code || error?.message || 'unknown_error' }),
  );
  return true;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === POLL_ALARM) void controller.pollAll();
});

// 浏览器重启后闹钟可能已被清掉，装上或更新时补一次，并立刻跑一轮。
chrome.runtime.onInstalled.addListener(() => {
  void controller.init().then(() => controller.pollAll());
});

chrome.runtime.onStartup?.addListener(() => {
  void controller.init().then(() => controller.pollAll());
});
