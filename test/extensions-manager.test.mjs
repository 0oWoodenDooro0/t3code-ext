import assert from 'node:assert/strict';
import test from 'node:test';

import { BrowserExtensionHost } from '../src/overlay/browser-host.mjs';
import { ExtensionsManager } from '../src/overlay/extensions-manager.mjs';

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
      this.value = '';
      this.className = '';
      this.listeners = new Map();
    }

    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.body || cur === this.ownerDocument.documentElement) return true;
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

    click() {
      for (const fn of this.listeners.get('click') ?? []) {
        fn({ target: this, stopPropagation: () => {} });
      }
    }

    matchesSelector(selector) {
      const attrMatch = selector.match(/^([a-z0-9-]+)?\[([a-z0-9-]+)(?:="([^"]+)")?\]$/i);
      if (attrMatch) {
        const [, tag, attr, val] = attrMatch;
        if (tag && this.tagName !== tag.toUpperCase()) return false;
        const actual = this.getAttribute(attr);
        return val === undefined ? actual !== null : actual === val;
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

    querySelectorAll(selector) {
      const out = [];
      for (const child of this.children) {
        if (child.matchesSelector(selector)) out.push(child);
        out.push(...child.querySelectorAll(selector));
      }
      return out;
    }
  }

  const document = {
    documentElement: null,
    body: null,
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

  const header = new MockElement('header', document);
  document.body.appendChild(header);

  return { document, header };
}

test('ExtensionsManager renders installed extensions, permission badges, settings editor, and registry tab', async () => {
  const { document, header } = createMockDom();
  const sent = [];
  const globalTarget = {
    __t3AgyMonitorSend: (raw) => sent.push(JSON.parse(raw)),
  };

  const browserHost = new BrowserExtensionHost({ document, globalTarget });
  browserHost.start();

  const manager = new ExtensionsManager({ browserHost, document });
  manager.mount();

  globalTarget.__t3AgyMonitorReceive({
    type: 'ext:sync',
    extensions: [
      {
        id: 't3ext-desk-pets',
        enabled: true,
        linked: true,
        valid: true,
        permissions: ['ui', 'agent', 'storage'],
        settings: { petType: 'cat' },
        manifest: {
          id: 't3ext-desk-pets',
          name: 'Desk Pets',
          version: '0.1.0',
          description: 'Animated pets',
          permissions: ['ui', 'agent', 'storage'],
        },
      },
    ],
    registry: [
      {
        id: 't3ext-agy-monitor',
        name: 'Antigravity Session Monitor',
        version: '0.1.0',
        description: 'Monitor surfaces',
        repository: 'https://github.com/0oWoodenDooro0/t3ext-agy-monitor.git',
        permissions: ['ui', 'agent', 'storage', 'server'],
      },
      {
        id: 't3ext-desk-pets',
        name: 'Desk Pets',
        version: '0.1.0',
        description: 'Animated pets',
        repository: 'https://github.com/0oWoodenDooro0/t3ext-desk-pets.git',
        permissions: ['ui', 'agent', 'storage'],
      },
    ],
  });

  try {
    assert.equal(header.children.length, 1);
    const shadow = header.children[0].shadowRoot;
    const toggleBtn = shadow.querySelector('[data-t3x-toggle-manager]');
    assert.ok(toggleBtn);
    toggleBtn.click();

    const panel = shadow.querySelector('[data-t3x-manager-panel]');
    assert.ok(panel);

    // Permission badges present
    const badges = panel.querySelectorAll('[data-t3x-perm-badge]');
    assert.deepEqual(
      badges.map((b) => b.textContent),
      ['ui', 'agent', 'storage'],
    );

    // Toggle disable sends ext:manager:disable
    const disableBtn = shadow.querySelector('[data-t3x-action="toggle"]');
    assert.ok(disableBtn);
    disableBtn.click();
    assert.equal(sent.at(-1).type, 'ext:manager:disable');
    assert.equal(sent.at(-1).extensionId, 't3ext-desk-pets');

    // Install by URL/path sends ext:manager:install
    const installInput = shadow.querySelector('[data-t3x-install-input]');
    installInput.value = 'https://github.com/0oWoodenDooro0/t3ext-agy-monitor.git';
    const installBtn = shadow.querySelector('[data-t3x-install-btn]');
    installBtn.click();
    assert.equal(sent.at(-1).type, 'ext:manager:install');
    assert.equal(sent.at(-1).source, 'https://github.com/0oWoodenDooro0/t3ext-agy-monitor.git');

    // Open per-extension settings view and save
    const settingsBtn = shadow.querySelector('[data-t3x-action="settings"]');
    settingsBtn.click();
    const settingsInput = shadow.querySelector('[data-t3x-settings-input]');
    assert.ok(settingsInput);
    settingsInput.value = '{"petType":"fox"}';
    const saveSettingsBtn = shadow.querySelector('[data-t3x-save-settings]');
    saveSettingsBtn.click();
    assert.equal(sent.at(-1).type, 'ext:settings:set');
    assert.deepEqual(sent.at(-1).settings, { petType: 'fox' });

    // Switch to Registry tab and install t3ext-agy-monitor
    const registryTabBtn = shadow.querySelector('[data-t3x-tab="registry"]');
    registryTabBtn.click();
    const regInstallBtn = shadow.querySelector('[data-t3x-registry-install="t3ext-agy-monitor"]');
    assert.ok(regInstallBtn);
    regInstallBtn.click();
    assert.equal(sent.at(-1).type, 'ext:manager:install');
    assert.equal(sent.at(-1).source, 'https://github.com/0oWoodenDooro0/t3ext-agy-monitor.git');
  } finally {
    manager.destroy();
    browserHost.destroy();
  }
});

test('ExtensionsManager renders platform update banner and extension update badge when updates are available', () => {
  const { document, header } = createMockDom();
  const globalTarget = { __t3AgyMonitorSend: () => {} };
  const browserHost = new BrowserExtensionHost({ document, globalTarget });
  browserHost.start();

  const manager = new ExtensionsManager({ browserHost, document });
  manager.mount();

  globalTarget.__t3AgyMonitorReceive({
    type: 'ext:sync',
    platformUpdate: {
      hasUpdate: true,
      currentVersion: '0.1.0',
      latestVersion: '0.3.0',
      updateCommand: 'npm update -g t3code-ext',
    },
    extensions: [
      {
        id: 't3ext-desk-pets',
        enabled: true,
        linked: false,
        valid: true,
        permissions: ['ui'],
        settings: {},
        update: {
          hasUpdate: true,
          currentVersion: '0.1.0',
          latestVersion: '0.2.0',
        },
        manifest: {
          id: 't3ext-desk-pets',
          name: 'Desk Pets',
          version: '0.1.0',
          permissions: ['ui'],
        },
      },
    ],
    registry: [],
  });

  try {
    const shadow = header.children[0].shadowRoot;
    const toggleBtn = shadow.querySelector('[data-t3x-toggle-manager]');
    assert.equal(toggleBtn.getAttribute('data-t3x-has-updates'), 'true');
    toggleBtn.click();

    const panel = shadow.querySelector('[data-t3x-manager-panel]');
    const platformBanner = panel.querySelector('[data-t3x-platform-update]');
    assert.ok(platformBanner);
    assert.match(platformBanner.children[0].textContent, /0\.3\.0/);
    assert.match(platformBanner.children[1].textContent, /npm update -g t3code-ext/);

    const extUpdateBadge = panel.querySelector('[data-t3x-update-badge="t3ext-desk-pets"]');
    assert.ok(extUpdateBadge);
    assert.match(extUpdateBadge.textContent, /0\.2\.0/);
  } finally {
    manager.destroy();
    browserHost.destroy();
  }
});
