import assert from 'node:assert/strict';
import test from 'node:test';

import { BrowserExtensionHost } from '../src/overlay/browser-host.mjs';

function createMockDom() {
  class MockElement {
    constructor(tagName, ownerDocument) {
      this.tagName = String(tagName).toUpperCase();
      this.ownerDocument = ownerDocument;
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.shadowRoot = null;
      this.style = {};
      this.textContent = '';
      this.innerHTML = '';
      this.listeners = new Map();
    }

    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.body || cur === this.ownerDocument.documentElement) {
          return true;
        }
        cur = cur.parentNode ?? cur.host ?? null;
      }
      return false;
    }

    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }

    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    appendChild(child) {
      if (child.parentNode) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }

    prepend(child) {
      if (child.parentNode) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.unshift(child);
      return child;
    }

    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
    }

    attachShadow({ mode }) {
      const root = new MockElement('#shadow-root', this.ownerDocument);
      root.mode = mode;
      root.host = this;
      this.shadowRoot = root;
      return root;
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }

    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }

    matchesSelector(selector) {
      const attrMatch = selector.match(/^([a-z0-9-]+)?\[([a-z0-9-]+)="([^"]+)"\]$/i);
      if (attrMatch) {
        const [, tag, attr, val] = attrMatch;
        if (tag && this.tagName !== tag.toUpperCase()) return false;
        return this.getAttribute(attr) === val;
      }
      return this.tagName === selector.toUpperCase();
    }

    querySelector(selector) {
      for (const child of this.children) {
        if (child.matchesSelector(selector)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
      return null;
    }
  }

  const document = {
    documentElement: null,
    body: null,
    anchors: new Map(),
    createElement(tag) {
      return new MockElement(tag, document);
    },
    querySelector(selector) {
      return document.body?.querySelector(selector) ?? null;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  document.documentElement = new MockElement('html', document);
  document.body = new MockElement('body', document);
  document.documentElement.appendChild(document.body);

  const composer = new MockElement('form', document);
  composer.setAttribute('data-testid', 'composer-input-container');
  document.body.appendChild(composer);

  const header = new MockElement('header', document);
  header.setAttribute('data-testid', 'composer-toolbar');
  document.body.appendChild(header);

  return { document, composer, header };
}

test('BrowserExtensionHost mounts Shadow DOM surface, injects styles, and hot-disposes on disable', () => {
  const { document, composer } = createMockDom();
  const sent = [];
  const globalTarget = {
    __t3AgyMonitorSend: (raw) => sent.push(JSON.parse(raw)),
  };

  const host = new BrowserExtensionHost({
    document,
    globalTarget,
  });
  host.start();

  const webSource = `
    export function activate(t3) {
      globalThis.__extActivated = (globalThis.__extActivated || 0) + 1;
      t3.register('composer', ({ root, host: api }) => {
        const el = document.createElement('div');
        el.textContent = 'Pet:' + api.settings.get('petType', 'cat');
        root.appendChild(el);
      });
      t3.onDispose(() => {
        globalThis.__extDisposed = (globalThis.__extDisposed || 0) + 1;
      });
    }
  `;

  try {
    globalTarget.__t3AgyMonitorReceive({
      type: 'ext:sync',
      extensions: [
        {
          id: 'desk-pets',
          enabled: true,
          valid: true,
          permissions: ['ui'],
          settings: { petType: 'fox' },
          manifest: { id: 'desk-pets', name: 'Desk Pets', version: '0.1.0', permissions: ['ui'] },
          webSource,
          stylesSource: '.pet { color: red; }',
        },
      ],
      registry: [],
    });

    assert.equal(globalThis.__extActivated, 1);
    assert.equal(composer.children.length, 1);
    const shadowHost = composer.children[0];
    assert.equal(shadowHost.getAttribute('data-t3x-ext'), 'desk-pets');
    assert.equal(shadowHost.shadowRoot.children[0].tagName, 'STYLE');
    assert.match(shadowHost.shadowRoot.children[0].textContent, /\.pet \{ color: red; \}/);
    assert.equal(shadowHost.shadowRoot.children[1].children[0].textContent, 'Pet:fox');

    // Hot disable
    globalTarget.__t3AgyMonitorReceive({
      type: 'ext:sync',
      extensions: [
        {
          id: 'desk-pets',
          enabled: false,
          valid: true,
          permissions: ['ui'],
          settings: { petType: 'fox' },
          manifest: { id: 'desk-pets', name: 'Desk Pets', version: '0.1.0', permissions: ['ui'] },
          webSource,
          stylesSource: '.pet { color: red; }',
        },
      ],
      registry: [],
    });

    assert.equal(globalThis.__extDisposed, 1);
    assert.equal(composer.children.length, 0);
  } finally {
    delete globalThis.__extActivated;
    delete globalThis.__extDisposed;
    host.destroy();
  }
});

test('BrowserExtensionHost gates permissions and routes server RPC and agent state', async () => {
  const { document } = createMockDom();
  const sent = [];
  const globalTarget = {
    __t3AgyMonitorSend: (raw) => sent.push(JSON.parse(raw)),
  };

  const host = new BrowserExtensionHost({
    document,
    globalTarget,
  });
  host.start();

  const capturedApis = {};
  const agentEvents = [];
  globalThis.__capturedApis = capturedApis;
  globalThis.__agentEvents = agentEvents;

  try {
    globalTarget.__t3AgyMonitorReceive({
      type: 'ext:sync',
      extensions: [
        {
          id: 'ui-only',
          enabled: true,
          valid: true,
          permissions: ['ui'],
          settings: {},
          manifest: { id: 'ui-only', name: 'UI Only', version: '0.1.0', permissions: ['ui'] },
          webSource: `
            export function activate(t3) {
              globalThis.__capturedApis['ui-only'] = t3;
            }
          `,
        },
        {
          id: 'full-ext',
          enabled: true,
          valid: true,
          permissions: ['ui', 'agent', 'storage', 'server'],
          settings: {},
          manifest: {
            id: 'full-ext',
            name: 'Full Ext',
            version: '0.1.0',
            permissions: ['ui', 'agent', 'storage', 'server'],
          },
          webSource: `
            export function activate(t3) {
              globalThis.__capturedApis['full-ext'] = t3;
              t3.agent.subscribe((s) => globalThis.__agentEvents.push(s));
            }
          `,
        },
      ],
      registry: [],
    });

    assert.equal(capturedApis['ui-only'].agent, null);
    assert.equal(capturedApis['ui-only'].storage, null);
    assert.equal(capturedApis['ui-only'].server, null);

    assert.ok(capturedApis['full-ext'].agent);
    assert.ok(capturedApis['full-ext'].storage);
    assert.ok(capturedApis['full-ext'].server);

    // Server RPC round-trip
    const rpcPromise = capturedApis['full-ext'].server.call('ping', { n: 42 });
    const rpcMsg = sent.at(-1);
    assert.equal(rpcMsg.type, 'ext:rpc');
    assert.equal(rpcMsg.extensionId, 'full-ext');
    assert.equal(rpcMsg.method, 'ping');

    globalTarget.__t3AgyMonitorReceive({
      type: 'ext:rpc:response',
      requestId: rpcMsg.requestId,
      ok: true,
      result: { pong: 42 },
    });
    assert.deepEqual(await rpcPromise, { pong: 42 });

    // Agent state broadcast
    globalTarget.__t3AgyMonitorReceive({
      type: 'ext:agent:state',
      state: { status: 'working', provider: 'antigravity', model: 'gemini-2.5-pro', subagents: [] },
      allowedExtensionIds: ['full-ext'],
    });
    assert.equal(agentEvents.length, 1);
    assert.equal(agentEvents[0].status, 'working');
  } finally {
    delete globalThis.__capturedApis;
    delete globalThis.__agentEvents;
    host.destroy();
  }
});
