import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * 设置页的 L2 测试：真模块 + 最小假 DOM。
 *
 * 设置页是用户放宽授权的地方，也是「这条对话到底绑到哪」最容易看错的地方：
 * 一行里同时有项目名、Agent、ChatGPT 对话。mika 绑定混进来之后，那一行不能再
 * 说「Agent 未确认」，也不能给一个作用在 AionUi 会话上的权限档位下拉——它点了
 * 永远不会生效。
 */

class FakeNode {
  constructor(tagName, doc) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parent = null;
    this.listeners = new Map();
    this.classes = new Set();
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.value = '';
    this.checked = false;
  }

  get classList() {
    const classes = this.classes;
    return {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
    };
  }

  get className() { return [...this.classes].join(' '); }
  set className(value) { this.classes = new Set(String(value).split(/\s+/u).filter(Boolean)); }

  append(...nodes) {
    for (const node of nodes) {
      const child = typeof node === 'string' ? this.ownerDocument.createTextNode(node) : node;
      child.parent = this;
      this.children.push(child);
    }
  }

  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  get text() {
    return [this.textContent, ...this.children.map((child) => child.text || '')].join('').trim();
  }

  get all() { return this.children.flatMap((child) => [child, ...child.all]); }
}

class FakeDocument {
  constructor(ids) {
    this.byId = new Map(ids.map(([id, tag]) => [id, new FakeNode(tag, this)]));
  }

  createElement(tagName) { return new FakeNode(tagName, this); }
  createTextNode(text) {
    const node = new FakeNode('#text', this);
    node.textContent = text;
    return node;
  }

  getElementById(id) { return this.byId.get(id) || null; }
}

const IDS = [
  ['bridge-status', 'dd'], ['bridge-url', 'dd'], ['extension-id', 'dd'], ['bridge-hint', 'p'],
  ['connect', 'button'], ['revoke', 'button'], ['kill-on', 'button'], ['kill-off', 'button'],
  ['kill-state', 'p'], ['bindings', 'ul'], ['diagnostics', 'pre'], ['copy', 'button'],
  ['version', 'p'],
];

async function openSettings({ bindings }) {
  const document = new FakeDocument(IDS);
  globalThis.document = document;
  globalThis.chrome = {
    runtime: {
      id: 'a'.repeat(32),
      getManifest: () => ({ version: '0.9.0' }),
      async sendMessage(message) {
        if (message.type === 'overview') {
          return { ok: true, bridge: 'connected', paired: true, killSwitch: false, bridgeUrl: 'http://127.0.0.1:8766', bindings };
        }
        if (message.type === 'diagnostics') return { ok: true };
        return { ok: false, error: 'unexpected_message' };
      },
    },
    storage: { onChanged: { addListener() {} } },
  };
  // Node 自带的 navigator 只有 getter；剪贴板在设置页里只被「复制诊断」用到，
  // 不是这组用例的对象，不再覆盖它。

  await import(`../extensions/chatgpt-aion-return/settings/settings.js?test=${Math.random()}`);
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  return { document, el: (id) => document.getElementById(id) };
}

const CHAT = 'chatgpt_conversation_A1234567';

test('a mika binding is listed as Mika / CWH-12 with no permission preset', async () => {
  const settings = await openSettings({
    bindings: [
      {
        chatgptConversationId: CHAT,
        aionuiConversationId: '01a231a9-5c2c-7483-839f-3bb6018a24a0',
        targetType: 'mika', issueIdentifier: 'CWH-12', conversationName: 'CWH-12',
        projectName: 'ChatGPT Bridge', agent: 'mika', status: 'active',
        autoSubmit: true, permissionPreset: null, permissionStatus: null,
      },
    ],
  });

  const text = settings.el('bindings').text;
  assert.match(text, /Mika \/ CWH-12/u);
  assert.match(text, /ChatGPT Bridge/u);
  assert.doesNotMatch(text, /Agent 未确认/u);
  assert.doesNotMatch(text, /01a231a9/u, 'issue ID 不是会话号，不该出现在「目标」位置');
  // 权限档位作用在 AionUi 会话上；mika 没有那条会话，给一个永远不生效的下拉
  // 比不给更糟。
  const selects = settings.el('bindings').all.filter((node) => node.tagName === 'SELECT');
  assert.equal(selects.length, 0);
});

test('an AionUi binding keeps its conversation name, agent, and permission preset', async () => {
  const settings = await openSettings({
    bindings: [
      {
        chatgptConversationId: CHAT,
        aionuiConversationId: 'conv_a_1234',
        targetType: 'claude', issueIdentifier: null, conversationName: '研究会话',
        projectName: 'Alpha', agent: 'claude', status: 'active',
        autoSubmit: false, permissionPreset: 'read', permissionStatus: { status: 'applied' },
      },
    ],
  });

  const text = settings.el('bindings').text;
  assert.match(text, /研究会话/u);
  assert.match(text, /Claude/u);
  assert.doesNotMatch(text, /Mika/u);
  const selects = settings.el('bindings').all.filter((node) => node.tagName === 'SELECT');
  assert.equal(selects.length, 1, 'Aion 绑定仍然要有权限档位');
});

test('an unverified AionUi binding still says so instead of pretending', async () => {
  const settings = await openSettings({
    bindings: [
      {
        chatgptConversationId: CHAT, aionuiConversationId: 'conv_a_1234',
        targetType: null, conversationName: '会话', projectName: null, agent: null,
        status: 'active', autoSubmit: false, permissionPreset: null, permissionStatus: null,
      },
    ],
  });
  // 这一条不能因为 mika 的改动被一起「修好」：没核验过就是没核验过。
  assert.match(settings.el('bindings').text, /Agent 未确认/u);
});
