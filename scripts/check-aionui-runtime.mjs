const requiredVariables = [
  'AIONUI_BASE_URL',
  'AIONUI_USER_ID',
  'AIONUI_CONVERSATION_ID',
  'AIONUI_RUNTIME_TOKEN',
];

const status = Object.fromEntries(
  requiredVariables.map((name) => [name, Boolean(process.env[name]?.trim())]),
);

status.helper_bin_configured = Boolean(process.env.AIONUI_HELPER_BIN?.trim());

console.log(JSON.stringify(status, null, 2));
console.log('提示：本检查只反映当前脚本进程的环境，不代表正在运行的 Bridge 进程。AionUi 注入的令牌不宜固定保存。');
console.log('运行：node scripts/check-aionui-runtime.mjs');
