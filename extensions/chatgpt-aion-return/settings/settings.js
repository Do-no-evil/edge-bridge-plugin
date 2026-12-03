import { UI_MESSAGE } from '../shared/protocol.js';

/**
 * 设置页：放所有「会改变授权范围」的操作。
 *
 * 弹窗只回答「绑到哪、正常不正常」；自动发送、权限档位、撤销授权这些都在这
 * 里，因为每一条都会扩大或缩小 Bridge 能替你做的事。没有二次确认弹窗——把
 * 后果直接写在按钮旁边比再点一次「确定」更清楚。
 */

const $ = (id) => document.getElementById(id);

const el = {
  status: $('bridge-status'),
  url: $('bridge-url'),
  extensionId: $('extension-id'),
  hint: $('bridge-hint'),
  connect: $('connect'),
  revoke: $('revoke'),
  killOn: $('kill-on'),
  killOff: $('kill-off'),
  killState: $('kill-state'),
  bindings: $('bindings'),
  diagnostics: $('diagnostics'),
  copy: $('copy'),
  version: $('version'),
};

const BRIDGE_LABEL = {
  connected: '已连接',
  offline: 'Bridge 未运行',
  timeout: 'Bridge 无响应',
  unauthorized: '授权失效',
  origin_rejected: '扩展身份被拒',
  service_error: 'Bridge 报错',
};

async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response || response.ok === false) throw new Error(response?.error || 'unknown_error');
  return response;
}

function hint(text = '') {
  el.hint.hidden = !text;
  el.hint.textContent = text;
}

function renderBindings(bindings) {
  el.bindings.replaceChildren();
  if (bindings.length === 0) {
    const li = document.createElement('li');
    li.className = 'sub';
    li.textContent = '还没有绑定任何 ChatGPT 对话。';
    el.bindings.append(li);
    return;
  }
  for (const binding of bindings) {
    const li = document.createElement('li');
    // mika 绑定的目标是一条 Multica issue，不是 AionUi 会话。两者在列表里
    // 必须一眼可分，否则用户会把一条 issue 当成一个会话去找。
    const mika = binding.targetType === 'mika' || binding.agent === 'mika';
    const targetName = mika
      ? (binding.issueIdentifier
        ? `Mika / ${binding.issueIdentifier}`
        : 'Mika')
      : (binding.conversationName || binding.aionuiConversationId);

    const title = document.createElement('div');
    title.className = 'title';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = targetName;
    const state = document.createElement('span');
    state.className = 'sub';
    state.textContent = binding.status === 'paused' ? '已暂停' : '正常';
    title.append(name, state);

    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = [
      binding.projectName || null,
      // 目标类型本身就是 Agent：mika 不再显示「Agent 未确认」，也不显示
      // Claude/Codex——那条会话从来不是这个绑定的目标。
      mika ? 'Mika' : binding.agent === 'claude' ? 'Claude' : binding.agent === 'codex' ? 'Codex' : 'Agent 未确认',
      `对话 ${binding.chatgptConversationId.slice(0, 8)}…`,
    ].filter(Boolean).join(' · ');

    const row = document.createElement('div');
    row.className = 'row';

    const autoLabel = document.createElement('label');
    const auto = document.createElement('input');
    auto.type = 'checkbox';
    auto.checked = binding.autoSubmit === true;
    auto.addEventListener('change', () => void patch(binding, { autoSubmit: auto.checked }, auto));
    autoLabel.append(auto, document.createTextNode('自动发送回传'));

    row.append(autoLabel);

    // 权限档位是 AionUi 配对会话的安全设置。mika 目标没有那条会话，Bridge
    // 上它的 permission_status 恒为 not_applicable；给一个点了永远不生效的
    // 下拉，比不给更糟——用户会以为已经放开了。
    if (!mika) {
      const presetLabel = document.createElement('label');
      presetLabel.append(document.createTextNode('权限档位'));
      const preset = document.createElement('select');
      for (const [value, text] of [['read', 'read：写入仍需批准'], ['full', 'full：不再逐条询问']]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = text;
        option.selected = binding.permissionPreset === value;
        preset.append(option);
      }
      preset.addEventListener('change', () => void patch(binding, { permissionPreset: preset.value }, preset));
      presetLabel.append(preset);
      row.append(presetLabel);
    }

    li.append(title, sub, row);
    el.bindings.append(li);
  }
}

async function patch(binding, change, control) {
  control.disabled = true;
  try {
    await send({ type: UI_MESSAGE.PATCH_BINDING, chatId: binding.chatgptConversationId, patch: change });
    await refresh();
  } catch (error) {
    hint(`修改没有生效：${error.message}`);
    control.disabled = false;
  }
}

function renderDiagnostics(diagnostics) {
  el.diagnostics.textContent = JSON.stringify(diagnostics, null, 2);
}

async function refresh() {
  let overview;
  try {
    overview = await send({ type: UI_MESSAGE.OVERVIEW });
  } catch (error) {
    hint(`读不到本机 Bridge 状态：${error.message}`);
    return;
  }
  el.status.textContent = BRIDGE_LABEL[overview.bridge] || overview.bridge;
  el.url.textContent = overview.bridgeUrl;
  el.extensionId.textContent = chrome.runtime.id;
  el.killState.textContent = overview.killSwitch
    ? '全部回传已暂停：扩展不会从 Bridge 取任何待投递事件。'
    : '回传正常运行。';
  el.revoke.disabled = !overview.paired;
  renderBindings(overview.bindings || []);
  try {
    renderDiagnostics(await send({ type: UI_MESSAGE.DIAGNOSTICS }));
  } catch { /* 诊断读不到不影响主界面 */ }
}

el.connect.addEventListener('click', async () => {
  el.connect.disabled = true;
  try {
    await send({ type: UI_MESSAGE.CONNECT });
    hint('已打开本机确认页，允许连接后回到这里刷新。');
  } catch (error) {
    hint(`无法发起连接：${error.message}`);
  } finally {
    el.connect.disabled = false;
  }
});

el.revoke.addEventListener('click', async () => {
  el.revoke.disabled = true;
  try {
    await send({ type: UI_MESSAGE.REVOKE_DEVICE });
    hint('本机授权已撤销。已绑定的对话保持原样，重新连接即可恢复回传。');
    await refresh();
  } catch (error) {
    hint(`撤销没有完成：${error.message}`);
  }
});

el.killOn.addEventListener('click', async () => {
  await send({ type: UI_MESSAGE.KILL_SWITCH, enabled: true });
  await refresh();
});

el.killOff.addEventListener('click', async () => {
  await send({ type: UI_MESSAGE.KILL_SWITCH, enabled: false });
  await refresh();
});

el.copy.addEventListener('click', async () => {
  await navigator.clipboard.writeText(el.diagnostics.textContent);
  el.copy.textContent = '已复制';
  setTimeout(() => { el.copy.textContent = '复制诊断信息'; }, 1500);
});

el.version.textContent = `扩展 ${chrome.runtime.getManifest().version} · ${chrome.runtime.id}`;

void refresh();
