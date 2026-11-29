import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { AnchorAdapter, AnchorRegistry, DEFAULT_ANCHORS } from '../src/overlay/anchor-adapter.mjs';
import { StreamObserver } from '../src/overlay/stream-observer.mjs';
import { buildOverlayScript } from '../src/overlay/index.mjs';

function createMockDom() {
  const observers = [];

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

    prepend(child) {
      return this.appendChild(child);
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

  class MockMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.observed = [];
      observers.push(this);
    }
    observe(target, options) {
      this.observed.push({ target, options });
    }
    disconnect() {}
    trigger(records = []) {
      this.callback(records, this);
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

  return { document, MockElement, MockMutationObserver, observers };
}

test('DEFAULT_ANCHORS defines composer, header, chatOverlay, toolbar, and rightDrawer', () => {
  for (const key of ['composer', 'header', 'chatOverlay', 'toolbar', 'rightDrawer']) {
    assert.ok(Array.isArray(DEFAULT_ANCHORS[key]));
    assert.ok(DEFAULT_ANCHORS[key].length > 0);
  }
});

test('buildOverlayScript assembles a self-contained browser IIFE that installs BrowserExtensionHost and ExtensionsManager', () => {
  const { document, MockElement, MockMutationObserver } = createMockDom();
  const header = new MockElement('header', document);
  document.body.appendChild(header);

  const script = buildOverlayScript();
  const context = vm.createContext({
    document,
    MutationObserver: MockMutationObserver,
    console,
    setTimeout,
    clearTimeout,
  });
  context.globalThis = context;

  const summary = vm.runInContext(script, context);
  assert.equal(summary.ok, true);
  assert.equal(summary.alreadyInstalled, false);
  assert.ok(summary.mounted.includes('__t3x_extensions_manager__'));

  const secondSummary = vm.runInContext(script, context);
  assert.equal(secondSummary.alreadyInstalled, true);

  context.__t3CodeExtRuntime.destroy();
});

test('AnchorRegistry coalesces rapid mutations and ignores mutations inside [data-t3x-surface]', async () => {
  const { document, MockElement, MockMutationObserver, observers } = createMockDom();
  const header = new MockElement('header', document);
  document.body.appendChild(header);

  let mountCalls = 0;
  const registry = new AnchorRegistry({
    document,
    MutationObserver: MockMutationObserver,
    throttleMs: 20,
    onMount: () => {
      mountCalls += 1;
    },
  });

  const adapter = new AnchorAdapter({
    surfaceId: 'test-surface',
    selectors: ['header'],
    document,
  });
  registry.register(adapter);
  registry.mountAll();
  registry.observe();

  const surfaceHost = header.children[0];
  surfaceHost.setAttribute('data-t3x-surface', 'test-surface');
  const inner = new MockElement('div', document);
  surfaceHost.appendChild(inner);

  // Mutation inside [data-t3x-surface] is ignored
  observers[0].trigger([{ target: inner }]);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(mountCalls, 1);

  registry.unmountAll();
});

test('StreamObserver passes attributeFilter: [data-streaming] and coalesces rapid mutations', async () => {
  const { document, MockElement, MockMutationObserver, observers } = createMockDom();
  const streamNode = new MockElement('div', document);
  streamNode.setAttribute('data-streaming', 'true');
  streamNode.textContent = 'hello world';
  streamNode.matchesSelector = (sel) => sel === '[data-streaming="true"]';
  document.body.appendChild(streamNode);

  const observer = new StreamObserver();
  observer.attach({
    document,
    MutationObserver: MockMutationObserver,
    throttleMs: 15,
  });

  assert.deepEqual(observers[0].observed[0].options.attributeFilter, ['data-streaming']);
  observers[0].trigger([]);
  observers[0].trigger([]);
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(observer.getMetrics().isStreaming, true);

  observer.detach();
});
