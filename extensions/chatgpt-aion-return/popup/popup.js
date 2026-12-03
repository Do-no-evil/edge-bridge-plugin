import { UI_MESSAGE } from '../shared/protocol.js';

/**
 * 弹窗：只有两种屏，一个选择屏和一个已绑定屏。
 *
 * 这里不做任何判断——哪个会话能绑、绑定是否还活着、回传去哪，全部由 Bridge 定。
 * 弹窗只做三件事：把 Bridge 的答复如实画出来、把用户的选择发回去、把失败原因
 * 用人话写出来。
 */

const $ = (id) => document.getElementById(id);

const el = {
  connection: $('connection'),
  notice: $('notice'),
  unbound: $('unbound'),
  bound: $('bound'),
  disconnected: $('disconnected'),
  targetAion: $('target-aion'),
  targetMika: $('target-mika'),
  paneAion: $('pane-aion'),
  paneMika: $('pane-mika'),
  search: $('search'),
  list: $('conversations'),
  bind: $('bind'),
  refresh: $('refresh'),
  mikaSearch: $('mika-search'),
  mikaList: $('mika-targets'),
  mikaBind: $('mika-bind'),
  mikaRefresh: $('mika-refresh'),
  mikaWorkspace: $('mika-workspace'),
  mikaCreate: $('mika-create'),
  mikaTitle: $('mika-title'),
  mikaDescription: $('mika-description'),
  mikaCreateSubmit: $('mika-create-submit'),
  mikaWs: $('mika-ws'),
  connect: $('connect'),
  boundName: $('bound-name'),
  boundAgent: $('bound-agent'),
  boundStatus: $('bound-status'),
  boundAuto: $('bound-auto'),
  togglePause: $('toggle-pause'),
  unbind: $('unbind'),
  attachment: $('attachment'),
  attachmentInput: $('attachment-input'),
  attachmentProgress: $('attachment-progress'),
  settings: $('settings'),
  manage: $('manage'),
  manageEmpty: $('manage-empty'),
  manageNote: $('manage-note'),
  managed: $('managed-bindings'),
};

const CONNECTION_LABEL = {
  connected: ['已连接', 'ok'],
  offline: ['Bridge 未运行', 'bad'],
  unconfirmed: ['状态未确认', 'warn'],
  origin_rejected: ['扩展身份被拒', 'bad'],
  unpaired: ['未授权', 'warn'],
};

const DISPATCH_REASON = {
  agent_not_supported: '这个会话的 Agent 不是 Claude 或 Codex，Bridge 暂时不能往它派发任务',
  workspace_unknown: 'AionUi 没有给出这个会话的工作目录，无法核验授权',
  workspace_not_allowed: '这个会话的工作目录不在 Bridge 允许的目录内',
};

/**
 * 一条会话为什么不能选。灰掉的选项必须能自己说清原因——用户看到的是一行
 * 灰字，没有解释就只能去猜是插件坏了还是 AionUi 配错了。
 *
 * 顺序与 Bridge 的判据一致：先 Agent/目录（Bridge 侧），再占用（绑定台账）。
 * 目录没授权时附上具体路径，用户可以直接拿它去授权。
 */
function disabledReason(item) {
  if (!item.dispatchable) {
    const base = DISPATCH_REASON[item.reason] || 'Bridge 没有说明这个会话为什么不能接收任务';
    return item.reason === 'workspace_not_allowed' && item.workspace
      ? `${base}：${item.workspace}`
      : base;
  }
  if (item.boundElsewhere) {
    // 说清是「哪条对话」占着。没有标题时退回对话 ID 的末几位——那是 Bridge 台账
    // 里真实存在的标识，不是猜出来的名字。取末位不取开头：ID 前缀都是
    // `chatgpt_`，对辨认没有帮助。
    const who = item.boundToTitle
      ? `「${item.boundToTitle}」`
      : item.boundToChatId ? `对话 …${item.boundToChatId.slice(-8)}` : '另一条 ChatGPT 对话';
    return item.blockedByTaskId
      ? `已被${who}绑定，那边还有没跑完或刚跑完的任务；可在下方「绑定管理」里解除`
      : `已被${who}绑定；可在下方「绑定管理」里解除`;
  }
  return '';
}

const ERROR_LABEL = {
  bridge_offline: '连接不上本机 Bridge。确认 Bridge 正在运行。',
  bridge_request_timeout: 'Bridge 没有及时回应，稍后重试。',
  unauthorized: '本机授权已失效，需要重新连接。',
  origin_rejected: 'Bridge 不认这个扩展身份。',
  extension_not_paired: '扩展还没有连接 Bridge。',
  chat_url_invalid: '当前标签页不是一条 ChatGPT 对话。',
  binding_target_invalid: '选择的目标无效，请刷新后重选。',
  aionui_directory_unavailable: 'AionUi 侧边栏读不到，无法核验这条会话。',
  aionui_conversation_not_found: 'AionUi 里找不到这条会话，请刷新后重选。',
  aionui_conversation_is_team_member: '这条会话属于 Team，不能作为绑定目标。',
  aionui_conversation_not_dispatchable: '这条会话当前不能接收任务。',
  aionui_conversation_already_bound: '这条会话已被另一条 ChatGPT 对话绑定，且那边有真实任务。',
  project_session_already_bound: '这个项目已经路由到另一条会话。',
  binding_conflict_unbind_first: '这条对话已经绑了一个目标。一个对话只能绑一个目标，请先解除再选新的。',
  // mika 目标（mika-targets-r1）。扩展不直连 Multica，这些原因都来自 Bridge。
  multica_not_configured: 'Bridge 没有配置 Multica，暂时不能用 Mika 目标。',
  multica_unavailable: 'Bridge 暂时读不到 Multica，请稍后点「刷新」。',
  multica_issue_not_found: 'Multica 里找不到这条 issue，请刷新后重选。',
  multica_issue_wrong_workspace: '这条 issue 不属于所选的 Multica 工作区，不能绑定。',
  multica_workspace_not_found: '当前账号进不了所选的 Multica 工作区，请刷新后重选。',
  multica_workspace_unknown: 'Bridge 没找到任何可用的 Multica 工作区，请检查 Multica 登录。',
  multica_project_not_found: '这条 issue 所属的项目已经不存在，不能绑定。',
  mika_target_title_required: '新建 issue 需要先填标题。',
  mika_target_create_unconfirmed: 'Bridge 没有确认新 issue 建成了没有，请刷新列表核对后再操作。',
  multica_target_create_failed: 'Bridge 没能建出这条 issue，请重试或到 Multica 里手动新建。',
  multica_target_defaults_incomplete: 'Bridge 的 Mika 建单默认值不完整（缺少 assignee），没有建单——没有指派人的 issue 不会执行任务。',
  invalid_title: '新建 issue 的标题不合法。',
  invalid_project_id: '项目 ID 不合法。',
  binding_not_found: '这条绑定已经不存在。',
  binding_remove_not_confirmed: '解除没有生效，请重试。',
  binding_state_unconfirmed: 'Bridge 没有确认结果，请刷新查看实际状态。',
  authorization_request_not_found: '授权请求已失效，请重新连接。',
  authorization_rejected: 'Bridge 拒绝了这次授权。',
  bridge_authorization_invalid: 'Bridge 返回的授权地址无效。',
  // 附件上传（attachment-transfer-r1）。
  chatgpt_conversation_not_bound: '这条对话当前没有可用绑定，先绑定再传附件。',
  binding_paused: '绑定已暂停，恢复后再传附件。',
  binding_workspace_unverified: '绑定会话的工作目录无法确认，附件没有上传。',
  file_too_large: '附件超过 512MB 上限，没有上传。',
  hash_mismatch: 'Bridge 校验发现上传内容与原文件不一致，附件没有交给 Agent。',
  size_mismatch: '上传字节数与声明不一致，附件没有交给 Agent。',
  chunks_missing: '有分块没有传完，附件没有提交；请重试。',
};

let tab = null;
let state = null;
let conversations = [];
let selectedId = null;
// 列表「读不到」和「真的没有会话」是两件事。只有前者为真时才允许说读不到；
// 后者才可以说「没有可见的会话」。
let listingAvailable = false;

// ---- Mika 目标 -----------------------------------------------------------
//
// 一个对话只绑一个目标，所以「Aion 会话 / Mika」是互斥的两块面板，不是多选。
// 默认停在 Aion 面板：已有的绑定体验完全不变，用户不切就看不到任何新东西。
let targetPane = 'aion';
let mikaTargets = [];
let mikaSelectedId = null;
let mikaAvailable = false;
let mikaDefaultWorkspace = null;
// 当前选中的 Multica 工作区。null = 交给 Bridge 自动选（有 Mika 的那个）。
let mikaWorkspaceId = null;
let mikaWorkspaces = [];
// 新建 issue 的幂等键：同一次编辑只生成一次。用户点「新建并绑定」超时重试时，
// Bridge 靠它认出这是同一次建单，不会再建第二条。
let mikaIdempotencyKey = null;

function say(text, tone = '') {
  if (!text) { el.notice.hidden = true; el.notice.textContent = ''; return; }
  el.notice.hidden = false;
  el.notice.textContent = text;
  el.notice.className = `notice${tone ? ` ${tone}` : ''}`;
}

function errorText(error) {
  return ERROR_LABEL[error] || '操作没有完成，请重试。';
}

async function send(message) {
  const response = await chrome.runtime.sendMessage({ ...message, tabId: tab?.id });
  if (!response || response.ok === false) throw new Error(response?.error || 'unknown_error');
  return response;
}

function agentLabel(agent) {
  if (agent === 'mika') return 'Mika';
  if (agent === 'claude') return 'Claude';
  if (agent === 'codex') return 'Codex';
  return 'Agent 未确认';
}

function isMikaBinding(binding) {
  return Boolean(binding) && (binding.targetType === 'mika' || binding.agent === 'mika');
}

/**
 * 已绑定屏的「目标」一行。mika 绑定的目标是 Multica issue，显示 `Mika / CWH-12`
 * ——绝不显示一个 AionUi 会话号，那条会话从来不是目标。
 */
function targetLabel(binding) {
  if (isMikaBinding(binding)) {
    const id = binding.issueIdentifier || binding.conversationName;
    return id ? `Mika / ${id}` : 'Mika';
  }
  return binding.conversationName || '（AionUi 未给出名称）';
}

function showScreen(name) {
  el.unbound.hidden = name !== 'unbound';
  el.bound.hidden = name !== 'bound';
  el.disconnected.hidden = name !== 'disconnected';
}

function renderConnection() {
  const [label, tone] = CONNECTION_LABEL[state?.bridge] || ['未知', 'warn'];
  el.connection.textContent = label;
  el.connection.className = `pill ${tone}`;
}

function renderBound(binding) {
  el.boundName.textContent = targetLabel(binding);
  el.boundAgent.textContent = agentLabel(binding.agent);
  el.boundStatus.textContent = binding.status === 'paused' ? '已暂停' : '正常';
  el.boundAuto.textContent = binding.autoSubmit ? '开启' : '关闭（只填入，不发送）';
  el.togglePause.textContent = binding.status === 'paused' ? '恢复' : '暂停';
}

function renderConversations() {
  el.list.replaceChildren();
  const needle = el.search.value.trim().toLowerCase();
  const visible = conversations.filter((item) =>
    !needle || (item.name || '').toLowerCase().includes(needle)
    || (item.projectName || '').toLowerCase().includes(needle));
  if (visible.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    // 「读不到侧边栏」绝不能显示成「AionUi 里没有会话」——用户会去 AionUi 里
    // 找一条本来就在的会话。读不到就说读不到，原因在上面的提示条里。
    empty.textContent = !listingAvailable
      ? '读不到 AionUi 会话列表。'
      : conversations.length === 0 ? 'AionUi 里没有可见的会话' : '没有匹配的会话';
    el.list.append(empty);
    // 列表空的时候也必须把按钮关掉。走到这里就 return，按钮会留着上一次的
    // 可用状态——读不到侧边栏时用户仍能点到「绑定」。
    el.bind.disabled = true;
    return;
  }
  for (const item of visible) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'conversation';
    radio.value = item.id;
    radio.checked = selectedId === item.id;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = item.name || item.id;
    name.title = item.projectName ? `${item.name || item.id} · ${item.projectName}` : (item.name || item.id);
    const agent = document.createElement('span');
    agent.className = 'agent';
    agent.textContent = item.agent === 'claude' ? 'Claude' : item.agent === 'codex' ? 'Codex' : '—';
    if (!item.dispatchable || item.boundElsewhere) {
      // 灰掉的同时把原因写进 title，并在名字后面补一行短说明。只靠 title 在
      // 触屏和键盘下看不到；只靠灰显等于没解释。
      const reason = disabledReason(item);
      label.classList.add('disabled');
      radio.disabled = true;
      label.title = reason;
      const why = document.createElement('span');
      why.className = 'reason';
      why.textContent = reason;
      label.append(radio, name, agent, why);
    } else {
      radio.addEventListener('change', () => {
        selectedId = item.id;
        el.bind.disabled = false;
      });
      label.append(radio, name, agent);
    }
    li.append(label);
    el.list.append(li);
  }
  // 选中项必须同时可派发、且没被别的对话占用——只看 dispatchable 会把一条
  // 已被占用的会话当成可绑目标，用户点下去才被 Bridge 拒。
  el.bind.disabled = !visible.some((item) =>
    item.id === selectedId && item.dispatchable && !item.boundElsewhere);
}

/**
 * 切换「Aion 会话 / Mika」面板。切换本身不改变任何绑定——它只决定用户接下来
 * 要选哪一类目标。已经绑定时弹窗根本不显示这块面板，要换目标必须先解除。
 */
function showTargetPane(name) {
  targetPane = name === 'mika' ? 'mika' : 'aion';
  const mika = targetPane === 'mika';
  el.paneAion.hidden = mika;
  el.paneMika.hidden = !mika;
  el.targetAion.setAttribute('aria-selected', mika ? 'false' : 'true');
  el.targetMika.setAttribute('aria-selected', mika ? 'true' : 'false');
  // 出错提示跟着面板走：切到 Mika 后还留着上一块面板的错误，用户会以为是
  // 当前这块坏了。
  say('');
  if (mika && !mikaLoaded) return loadMikaTargets(false);
  return undefined;
}

/**
 * Mika 目标列表。每条只有四件事要显示：编号（CWH-12）、标题、状态、项目名。
 * 已被别的对话绑定的照样列出，但灰掉并说清是谁占着——隐藏事实会让用户
 * 以为 issue 不见了。
 */
function renderMikaTargets() {
  el.mikaList.replaceChildren();
  const needle = el.mikaSearch.value.trim().toLowerCase();
  const visible = mikaTargets.filter((item) =>
    !needle || (item.identifier || '').toLowerCase().includes(needle)
    || (item.title || '').toLowerCase().includes(needle)
    || (item.projectName || '').toLowerCase().includes(needle));
  if (visible.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    // 和 Aion 面板同一条规矩：读不到 ≠ 没有。Bridge 说读不到就只说读不到。
    empty.textContent = !mikaAvailable
      ? '读不到 Multica 的 issue 列表。'
      : mikaTargets.length === 0 ? '这个工作区里还没有 issue，可以新建一条。' : '没有匹配的 issue';
    el.mikaList.append(empty);
    el.mikaBind.disabled = true;
    return;
  }
  for (const item of visible) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'mika-target';
    radio.value = item.id;
    radio.checked = mikaSelectedId === item.id;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = [item.identifier || item.id, item.title || ''].filter(Boolean).join(' · ');
    name.title = name.textContent;
    const agent = document.createElement('span');
    agent.className = 'agent';
    agent.textContent = item.status || '—';
    if (item.boundElsewhere) {
      const who = item.boundToTitle
        ? `「${item.boundToTitle}」`
        : item.boundToChatId ? `对话 …${item.boundToChatId.slice(-8)}` : '另一条 ChatGPT 对话';
      const why = document.createElement('span');
      why.className = 'reason';
      why.textContent = `已被${who}绑定；可在下方「绑定管理」里解除`;
      label.classList.add('disabled');
      label.title = why.textContent;
      radio.disabled = true;
      label.append(radio, name, agent, why);
    } else {
      radio.addEventListener('change', () => {
        mikaSelectedId = item.id;
        el.mikaBind.disabled = false;
      });
      label.append(radio, name, agent);
    }
    li.append(label);
    el.mikaList.append(li);
  }
  el.mikaBind.disabled = !visible.some((item) => item.id === mikaSelectedId && !item.boundElsewhere);
}

let mikaLoaded = false;

/** 工作区下拉框：Bridge 列出 profile 能进的全部工作区，没有 Mika 的标出来。 */
function renderMikaWorkspaces() {
  el.mikaWs.replaceChildren();
  for (const ws of mikaWorkspaces) {
    const option = document.createElement('option');
    option.value = ws.id;
    option.textContent = `${ws.name || ws.slug || ws.id}${ws.hasMika ? '' : '（没有 Mika）'}`;
    option.selected = ws.id === mikaWorkspaceId;
    el.mikaWs.append(option);
  }
  el.mikaWs.disabled = mikaWorkspaces.length < 2;
}

el.mikaWs.addEventListener('change', () => wrapped(async () => {
  mikaWorkspaceId = el.mikaWs.value || null;
  mikaSelectedId = null;
  await loadMikaTargets(false);
}));

async function loadMikaTargets(refresh) {
  let result;
  try {
    result = await send({ type: UI_MESSAGE.MIKA_TARGETS, refresh, workspaceId: mikaWorkspaceId });
  } catch (error) {
    mikaAvailable = false;
    mikaTargets = [];
    mikaLoaded = true;
    renderMikaTargets();
    say(errorText(error?.message), 'error');
    return;
  }
  mikaLoaded = true;
  mikaAvailable = result.available === true;
  mikaTargets = result.targets || [];
  mikaDefaultWorkspace = result.defaultWorkspace || null;
  mikaWorkspaces = Array.isArray(result.workspaces) ? result.workspaces : [];
  if (result.workspaceId) mikaWorkspaceId = result.workspaceId;
  renderMikaWorkspaces();
  if (mikaSelectedId && !mikaTargets.some((item) => item.id === mikaSelectedId && !item.boundElsewhere)) {
    mikaSelectedId = null;
  }
  renderMikaTargets();
  // 不选 workspace 绑定时任务落在哪，必须写在界面上。mika 目标没有 AionUi 会话，
  // 用户看不到「会话工作目录」这个参照物，不写出来就会默认任务跑在别处。
  el.mikaWorkspace.hidden = !mikaDefaultWorkspace;
  el.mikaWorkspace.textContent = mikaDefaultWorkspace
    ? `任务工作目录：${mikaDefaultWorkspace}`
    : '';
  if (!mikaAvailable) {
    const why = result.reason === 'unpaired'
      ? '扩展还没有连接 Bridge，读不到 Mika 目标。'
      : result.reason === 'multica_not_configured'
        ? 'Bridge 没有配置 Multica，暂时不能用 Mika 目标。'
        : 'Bridge 暂时读不到 Multica 的 issue 列表，请稍后点「刷新」。';
    say(why, 'error');
    el.mikaSearch.disabled = true;
  } else {
    say('');
    el.mikaSearch.disabled = false;
  }
}

async function loadState() {
  state = await send({ type: UI_MESSAGE.STATE });
  renderConnection();
  // 绑定管理与当前标签在哪条对话无关，只与「有没有连上 Bridge」有关。断开时
  // 收起来，免得一个空列表被当成「没有任何绑定」。
  el.manage.hidden = !state.paired;
  if (!state.paired) {
    managedBindings = [];
    manageLoaded = false;
    mikaTargets = [];
    mikaLoaded = false;
    el.managed.replaceChildren();
    el.manageEmpty.hidden = true;
    el.manageNote.hidden = true;
    showScreen('disconnected');
    return;
  }
  if (el.manage.open) await loadManaged();
  if (state.binding) { renderBound(state.binding); showScreen('bound'); return; }
  showScreen('unbound');
  // 面板选择只在本次弹窗打开期间保留；每次打开都从 Aion 开始，老用户不会
  // 因为上次切过 Mika 而看到一块陌生的界面。
  showTargetPane('aion');
  await loadConversations(false);
}

async function loadConversations(refresh) {
  const result = await send({ type: UI_MESSAGE.CONVERSATIONS, refresh });
  listingAvailable = result.available === true;
  conversations = result.conversations || [];
  if (selectedId && !conversations.some((item) =>
    item.id === selectedId && item.dispatchable && !item.boundElsewhere)) {
    selectedId = null;
  }
  renderConversations();
  if (!listingAvailable) {
    // 读不到就只说读不到，原因用 AionUi 自己给的那个。不回退任何本地历史，
    // 也不说成「AionUi 没有会话」。
    say(result.reason === 'not_paired'
      ? 'AionUi 尚未与本机 Bridge 配对，扩展读不到会话列表。'
      : result.reason === 'aionui_session_stale'
        ? 'AionUi 的本机登录已失效，扩展读不到会话列表。请重新登录 AionUi 后点「刷新」。'
        : '读不到 AionUi 侧边栏，请确认 AionUi 正在运行后点「刷新」。', 'error');
    el.search.disabled = true;
  } else {
    say('');
    el.search.disabled = false;
  }
}

async function wrapped(operation) {
  try {
    say('');
    await operation();
  } catch (error) {
    say(errorText(error?.message), 'error');
  }
}

el.refresh.addEventListener('click', () => wrapped(() => loadConversations(true)));
el.search.addEventListener('input', renderConversations);
el.targetAion.addEventListener('click', () => { void wrapped(() => showTargetPane('aion')); });
el.targetMika.addEventListener('click', () => { void wrapped(() => showTargetPane('mika')); });
el.mikaRefresh.addEventListener('click', () => wrapped(() => loadMikaTargets(true)));
el.mikaSearch.addEventListener('input', renderMikaTargets);

/**
 * 从 Mika 面板发起绑定。`target_type: 'mika'` 是唯一的区别：`aionui_conversation_id`
 * 这一格装的是 issue ID——字段复用是有意的，Bridge 的绑定结构与派发侧靠它
 * 保持一致，不另立一个 `issue_id`。
 */
el.mikaBind.addEventListener('click', () => wrapped(async () => {
  if (!mikaSelectedId) return;
  el.mikaBind.disabled = true;
  el.mikaBind.textContent = '绑定中…';
  try {
    const result = await send({
      type: UI_MESSAGE.BIND,
      aionuiConversationId: mikaSelectedId,
      targetType: 'mika',
      multicaWorkspaceId: mikaWorkspaceId,
    });
    if (result.binding) { renderBound(result.binding); showScreen('bound'); }
    else await loadState();
    if (result.confirmed === false) say('绑定已提交，但 Bridge 没有回读确认。', 'warn');
  } finally {
    el.mikaBind.textContent = '绑定到 Mika';
  }
}));

el.mikaTitle.addEventListener('input', () => {
  el.mikaCreateSubmit.disabled = !el.mikaTitle.value.trim();
  // 标题一改就是另一次建单意图：换一个幂等键，避免上一份还没建成的请求
  // 在十分钟内把这次编辑吞掉。
  mikaIdempotencyKey = null;
});

el.mikaCreateSubmit.addEventListener('click', () => wrapped(async () => {
  const title = el.mikaTitle.value.trim();
  if (!title) return;
  if (!mikaIdempotencyKey) {
    mikaIdempotencyKey = `mika_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
  el.mikaCreateSubmit.disabled = true;
  el.mikaCreateSubmit.textContent = '新建中…';
  try {
    const result = await send({
      type: UI_MESSAGE.CREATE_MIKA_TARGET,
      title,
      description: el.mikaDescription.value,
      idempotencyKey: mikaIdempotencyKey,
      workspaceId: mikaWorkspaceId,
    });
    if (result.bound && result.binding) {
      mikaIdempotencyKey = null;
      el.mikaTitle.value = '';
      el.mikaDescription.value = '';
      renderBound(result.binding);
      showScreen('bound');
      return;
    }
    // 建出来了但没绑上：如实说出两件事，并把新目标留在列表里让用户再试。
    // 先刷新再写提示——`loadMikaTargets` 成功时会清掉提示条，顺序反过来这条
    // 说明会被它当场抹掉，用户只看到列表变了一下，不知道 issue 已经建出来。
    const created = result.target?.identifier || result.target?.id || '新 issue';
    const error = result.error;
    mikaIdempotencyKey = null;
    mikaSelectedId = result.target?.id || null;
    await loadMikaTargets(true);
    say(`已新建 ${created}，但绑定没有完成：${errorText(error)}`, 'error');
  } finally {
    el.mikaCreateSubmit.textContent = '新建并绑定';
    el.mikaCreateSubmit.disabled = !el.mikaTitle.value.trim();
  }
}));

el.bind.addEventListener('click', () => wrapped(async () => {
  if (!selectedId) return;
  el.bind.disabled = true;
  el.bind.textContent = '绑定中…';
  try {
    const result = await send({ type: UI_MESSAGE.BIND, aionuiConversationId: selectedId });
    if (result.binding) { renderBound(result.binding); showScreen('bound'); }
    else await loadState();
    // 绑定成功但回读没确认：如实标出来，别让用户以为已经稳了。
    if (result.confirmed === false) say('绑定已提交，但 Bridge 没有回读确认。', 'warn');
  } finally {
    el.bind.textContent = '绑定';
  }
}));

el.unbind.addEventListener('click', () => wrapped(async () => {
  el.unbind.disabled = true;
  try {
    const result = await send({ type: UI_MESSAGE.UNBIND });
    selectedId = null;
    await loadState();
    if (result.confirmed === false) say('已解除，但 Bridge 没有回读确认。', 'warn');
  } finally {
    el.unbind.disabled = false;
  }
}));

el.togglePause.addEventListener('click', () => wrapped(async () => {
  if (!state?.binding) return;
  const next = state.binding.status === 'paused' ? 'active' : 'paused';
  const result = await send({ type: UI_MESSAGE.PATCH_BINDING, patch: { status: next } });
  if (result.binding) { state.binding = result.binding; renderBound(result.binding); }
}));

el.connect.addEventListener('click', () => wrapped(async () => {
  el.connect.disabled = true;
  try {
    await send({ type: UI_MESSAGE.CONNECT });
    say('已打开本机确认页，允许连接后回到这里。');
  } finally {
    el.connect.disabled = false;
  }
}));

el.settings.addEventListener('click', () => chrome.runtime.openOptionsPage());

// ---- 绑定管理 ------------------------------------------------------------
//
// 折叠区，只列 Bridge 台账里当前有效的绑定。展开时才去读——它的用途是「看看
// 还有哪些对话绑在 AionUi 上」，不是每次打开弹窗都要付一次请求。
//
// 每条绑定都能在这两件事上直接操作：打开那条 ChatGPT 对话（没开就新建标签），
// 或者当场解除。解除必须再点一次确认；那条会话还有任务在跑时，确认文案里写明
// 影响（任务不会被取消，只是结果不再回传到那条对话）。

let managedBindings = [];
let manageLoaded = false;
let confirmingChatId = null;

function shortChat(chatId) {
  // ID 的真实含义只在末尾几位（ChatGPT 用 UUID）。前缀对用户没有区分度，
  // 显示出来只会让一行字更长。
  return `对话 …${String(chatId).slice(-8)}`;
}

function titleOf(item) {
  if (item.title) return item.title;
  // 标题只能来自扩展看到的页面。从没打开过、或扩展没上报过，就如实说没有，
  // 用对话 ID 帮助辨认，绝不编一个标题。
  return `未获取到标题（${shortChat(item.chatgptConversationId)}）`;
}

function autoLabel(item) {
  if (item.status === 'paused') return '已暂停（不自动回传）';
  return item.autoSubmit ? '自动发送开启' : '自动发送关闭（只填入，不发送）';
}

function renderManaged() {
  el.managed.replaceChildren();
  const hasBindings = managedBindings.length > 0;
  el.manageEmpty.hidden = hasBindings || !manageLoaded;
  // 空列表文案只有一处来源：读到了、但确实一条有效绑定都没有。
  el.manageEmpty.textContent = '当前没有有效绑定。';
  if (!hasBindings) return;

  for (const item of managedBindings) {
    const li = document.createElement('li');
    li.className = 'managed';

    const head = document.createElement('div');
    head.className = 'managed-head';
    const name = document.createElement('span');
    name.className = 'name';
    // 目标类型一眼可分：Aion 绑定显示会话名，mika 绑定显示 `Mika / CWH-12`。
    // 两者混在一起时，用户至少要能看出这条对话的工作归谁。
    name.textContent = isMikaBinding(item)
      ? targetLabel(item)
      : (item.conversationName || '（AionUi 未给出名称）');
    const agent = document.createElement('span');
    agent.className = 'agent';
    agent.textContent = item.agent === 'mika' ? 'Mika'
      : item.agent === 'claude' ? 'Claude' : item.agent === 'codex' ? 'Codex' : 'Agent 未确认';
    head.append(name, agent);

    const title = document.createElement('div');
    title.className = 'managed-title';
    title.textContent = titleOf(item);

    const stateLine = document.createElement('div');
    stateLine.className = 'managed-state';
    stateLine.textContent = autoLabel(item);
    if (item.runningTaskId) {
      const running = document.createElement('span');
      running.className = 'running';
      running.textContent = ' · 有任务正在执行';
      stateLine.append(running);
    }

    const actions = document.createElement('div');
    actions.className = 'managed-actions';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'link';
    open.textContent = '打开对话';
    open.addEventListener('click', () => wrapped(async () => {
      open.disabled = true;
      try { await send({ type: UI_MESSAGE.OPEN_CONVERSATION, chatId: item.chatgptConversationId }); }
      finally { open.disabled = false; }
    }));
    const unbindButton = document.createElement('button');
    unbindButton.type = 'button';
    unbindButton.className = 'link danger-link';
    unbindButton.textContent = '解除绑定';
    unbindButton.addEventListener('click', () => {
      confirmingChatId = item.chatgptConversationId;
      renderManaged();
    });
    actions.append(open, unbindButton);

    li.append(head, title, stateLine);

    if (confirmingChatId === item.chatgptConversationId) {
      // 确认就在原地：不弹系统对话框（扩展弹窗被关掉时确认会一起消失），
      // 也不让用户去原网页操作。
      const confirm = document.createElement('div');
      confirm.className = 'managed-confirm';
      const question = document.createElement('p');
      const running = Boolean(item.runningTaskId);
      // 去掉这个绑定对话会怎样，以及不会怎样，都写在确认里。任务从不被取消，
      // 原生会话也从不被删除——这两条是解绑的边界，不是客气话。
      // 去掉这个绑定对话会怎样，以及不会怎样，都写在确认里。任务从不被取消，
      // 原生会话也从不被删除——这两条是解绑的边界，不是客气话。mika 绑定
      // 解的是「这条对话 ↔ 这条 issue」，issue 本身和支持它的 agent run 都
      // 不受影响；说成「AionUi 会话」会让用户以为解绑动了 AionUi。
      const mika = isMikaBinding(item);
      const thing = mika ? `Mika issue「${targetLabel(item)}」` : '这条 AionUi 会话';
      question.textContent = mika
        ? (running
          ? `解除后，${thing}上正在执行的 run 会继续跑完，但结果不再回传到「${titleOf(item)}」。issue 本身不会删除。`
          : `解除后，「${titleOf(item)}」不再接收${thing}的回传。issue 本身不会删除。`)
        : (running
          ? `解除后，这条 AionUi 会话正在执行的任务会继续跑完，但结果不再回传到「${titleOf(item)}」。AionUi 里的会话本身不会删除。`
          : `解除后，「${titleOf(item)}」不再接收这条 AionUi 会话的回传。AionUi 里的会话本身不会删除。`);
      const impact = document.createElement('p');
      impact.className = 'impact';
      impact.textContent = '其它打开的标签页会立即看到这条绑定已解除。';
      const yes = document.createElement('button');
      yes.type = 'button';
      yes.className = 'danger';
      yes.textContent = '确认解除';
      yes.addEventListener('click', () => wrapped(async () => {
        yes.disabled = true;
        const result = await send({ type: UI_MESSAGE.UNBIND_ANY, chatId: item.chatgptConversationId });
        confirmingChatId = null;
        // 主界面和管理列表都按 Bridge 的权威状态重画；展开着的话 loadState 会
        // 连带刷新列表。这里不等 storage.onChanged——那条通道是否触发取决于
        // 本地缓存里原本有没有这个键。
        await loadState();
        if (result.confirmed === false) say('已解除，但 Bridge 没有回读确认。', 'warn');
      }));
      const no = document.createElement('button');
      no.type = 'button';
      no.className = 'link';
      no.textContent = '取消';
      no.addEventListener('click', () => { confirmingChatId = null; renderManaged(); });
      confirm.append(question, impact, yes, no);
      li.append(confirm);
    }

    li.append(actions);
    el.managed.append(li);
  }
}

async function loadManaged() {
  if (!state?.paired) {
    managedBindings = [];
    manageLoaded = false;
    el.manageNote.hidden = true;
    el.manageEmpty.hidden = true;
    el.managed.replaceChildren();
    return;
  }
  const result = await send({ type: UI_MESSAGE.BINDINGS });
  managedBindings = result.bindings || [];
  manageLoaded = true;
  if (result.available === false) {
    el.manageNote.hidden = false;
    // 「读不到」和「没有绑定」是两件事。读不到列表时不能说「当前没有有效绑定」。
    el.manageNote.textContent = result.reason === 'unpaired'
      ? '扩展还没有连接 Bridge，读不到绑定。'
      : '读不到 Bridge 上的绑定列表。';
    el.managed.replaceChildren();
    el.manageEmpty.hidden = true;
    return;
  }
  el.manageNote.hidden = true;
  // 确认中的那条如果已经不在列表里（别处解掉了），确认状态一并作废。
  if (confirmingChatId && !managedBindings.some((item) => item.chatgptConversationId === confirmingChatId)) {
    confirmingChatId = null;
  }
  renderManaged();
}

el.manage.addEventListener('toggle', () => {
  if (el.manage.open) void wrapped(loadManaged);
});

// ---------------------------------------------------------------------------
// 附件上传（attachment-transfer-r1）：用户在文件选择器里亲手选中文件——
// 「精确指定」由浏览器选择器保证，扩展不扫描磁盘、不猜路径。页面读完字节
// （含整文件 SHA-256）经后台转交 Bridge 上传台账；提交成功后 transfer_id
// 就是 submit_task input_files 用的文件引用。
el.attachment.addEventListener('click', () => el.attachmentInput.click());

el.attachmentInput.addEventListener('change', () => wrapped(async () => {
  const file = el.attachmentInput.files?.[0];
  el.attachmentInput.value = '';
  if (!file) return;
  if (!state?.binding?.chatgptConversationId) {
    say('当前对话没有有效绑定，无法传附件。', 'error');
    return;
  }
  el.attachment.disabled = true;
  el.attachmentProgress.hidden = false;
  el.attachmentProgress.textContent = `正在读取 ${file.name}（${file.size} 字节）…`;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    // MV3 service worker 拿不到页面的 File 对象，字节以 Base64 经 message 转交。
    let binary = '';
    const STEP = 0x8000;
    for (let i = 0; i < bytes.length; i += STEP) {
      binary += String.fromCharCode(...bytes.subarray(i, i + STEP));
    }
    const dataBase64 = btoa(binary);
    el.attachmentProgress.textContent = `正在上传 ${file.name}…`;
    const result = await send({
      type: UI_MESSAGE.UPLOAD_ATTACHMENT,
      chatgptConversationId: state.binding.chatgptConversationId,
      attachment: { filename: file.name, size: file.size, sha256, dataBase64 },
    });
    if (result.duplicate) {
      el.attachmentProgress.textContent = `${file.name} 与已提交内容一致，复用现有传输：${result.transferId}`;
    } else {
      el.attachmentProgress.textContent = `已提交 ${file.name}（${result.size} 字节，SHA-256 校验通过）。文件引用：${result.transferId}——submit_task 的 input_files 传这个 ID。`;
    }
    say('附件已交给 Bridge 上传台账。', 'ok');
  } catch (error) {
    el.attachmentProgress.hidden = true;
    throw error;
  } finally {
    el.attachment.disabled = false;
  }
}));

chrome.storage.onChanged.addListener((changes) => {
  if (!('bridgeDeviceToken' in changes) && !('bindings' in changes)) return;
  void wrapped(loadState);
});

async function main() {
  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = active || null;
  } catch { tab = null; }
  await wrapped(loadState);
  if (state?.connectPending && !state.paired) say('等待在本机确认页完成授权。');
}

void main();
