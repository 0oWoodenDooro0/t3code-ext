import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { createApp } from '../src/app.mjs';
import { AgentStateService } from '../src/agent/agent-state-service.mjs';
import { ExtensionHost } from '../src/extensions/host.mjs';
import { ExtensionStore } from '../src/extensions/store.mjs';
import { BrowserExtensionHost } from '../src/overlay/browser-host.mjs';

function createFakeCdpEnvironment(tmpDir) {
  const dbPath = path.join(tmpDir, 'statev2.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, status TEXT,
      default_provider TEXT, active_provider_thread_id TEXT, branch TEXT, worktree_path TEXT,
      payload_json TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, provider TEXT,
      status TEXT, model TEXT, payload_json TEXT, updated_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER,
      provider_thread_id TEXT, status TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_checkpoints (
      checkpoint_id TEXT PRIMARY KEY, thread_id TEXT, ordinal_within_scope INTEGER, captured_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, parent_node_id TEXT,
      provider TEXT, provider_thread_id TEXT, child_thread_id TEXT, origin TEXT,
      status TEXT, started_at TEXT, completed_at TEXT, updated_at TEXT,
      payload_json TEXT, driver TEXT, completion_delivery_state TEXT
    );
  `);
  db.prepare(`INSERT INTO orchestration_v2_projection_threads (thread_id, title, status, updated_at) VALUES (?, ?, ?, ?)`).run(
    'thread-e2e',
    'E2E Thread',
    'running',
    '2026-11-29T12:00:00Z',
  );
  db.prepare(
    `INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, provider, model, updated_at) VALUES (?, ?, ?, ?, ?)`,
  ).run('pt-1', 'thread-e2e', 'antigravity', 'gemini-2.5-pro', '2026-11-29T12:00:00Z');
  db.prepare(
    `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider_thread_id, status) VALUES (?, ?, ?, ?, ?)`,
  ).run('run-1', 'thread-e2e', 1, 'pt-1', 'running');
  db.close();

  const evaluated = [];

  class FakeWebSocket {
    static OPEN = 1;
    readyState = 1;
    #listeners = new Map();
    constructor() {
      queueMicrotask(() => this.#dispatch('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
      this.#listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.#listeners.get(type)?.delete(fn);
    }
    #dispatch(type, event) {
      for (const fn of this.#listeners.get(type) ?? []) {
        fn(event);
      }
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.method === 'Runtime.evaluate') {
        evaluated.push(msg.params.expression);
      }
      queueMicrotask(() => {
        this.#dispatch('message', {
          data: JSON.stringify({ id: msg.id, result: { result: { value: { ok: true } } } }),
        });
      });
    }
    close() {
      this.readyState = 3;
      this.#dispatch('close', { code: 1000, reason: 'closed' });
    }
  }

  const fetchImpl = async () => ({
    ok: true,
    json: async () => [
      { id: 'page-1', type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1' },
    ],
  });

  return { dbPath, evaluated, FakeWebSocket, fetchImpl };
}

test('End-to-end: createApp wires ExtensionStore, AgentStateService, ExtensionHost, and Sidecar RPC', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 't3code-ext-e2e-'));
  try {
    const { dbPath, evaluated, FakeWebSocket, fetchImpl } = createFakeCdpEnvironment(tmpDir);
    const storeDir = path.join(tmpDir, 'store');
    const extSrc = path.join(tmpDir, 'sample-ext');
    await fs.mkdir(extSrc, { recursive: true });
    await fs.writeFile(
      path.join(extSrc, 'plugin.json'),
      JSON.stringify({
        id: 'sample-ext',
        apiVersion: 1,
        name: 'Sample Ext',
        version: '0.1.0',
        permissions: ['ui', 'agent', 'server'],
        entries: { web: 'web.mjs', server: 'server.mjs' },
      }),
      'utf8',
    );
    await fs.writeFile(path.join(extSrc, 'web.mjs'), 'export function activate() {}', 'utf8');
    await fs.writeFile(
      path.join(extSrc, 'server.mjs'),
      'export function activate(t3x) { t3x.rpc.register("hello", async (p) => ({ hi: p.name })); }',
      'utf8',
    );

    const app = createApp({
      port: 9444,
      storeDir,
      dbPath,
      updateCheckMode: 'off',
      pollIntervalMs: 0,
      fetchImpl,
      WebSocketImpl: FakeWebSocket,
      logger: { warn: () => {}, log: () => {} },
    });

    try {
      await app.store.install(extSrc);
      await app.start();

      const snapshot = await app.refresh();
      assert.equal(snapshot.agentState.threadId, 'thread-e2e');
      assert.equal(snapshot.agentState.status, 'working');
      assert.equal(snapshot.agentState.provider, 'antigravity');
      assert.deepEqual(snapshot.activeExtensions, ['sample-ext']);

      await app.extensionHost.handleCommand({
        type: 'ext:rpc',
        requestId: 'e2e-1',
        extensionId: 'sample-ext',
        method: 'hello',
        params: { name: 't3code-ext' },
      });

      assert.ok(evaluated.some((expr) => expr.includes('"hi":"t3code-ext"')));
    } finally {
      await app.stop();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

function createMinimalDom() {
  class El {
    constructor(tag, doc) {
      this.tagName = String(tag).toUpperCase();
      this.ownerDocument = doc;
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.shadowRoot = null;
      this.style = {};
      this.textContent = '';
      this.innerHTML = '';
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.body || cur === this.ownerDocument.documentElement) return true;
        cur = cur.parentNode ?? cur.host ?? null;
      }
      return false;
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
    prepend(c) { c.parentNode = this; this.children.unshift(c); return c; }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    attachShadow() {
      const root = new El('#shadow-root', this.ownerDocument);
      root.host = this;
      this.shadowRoot = root;
      return root;
    }
    addEventListener() {}
    removeEventListener() {}
    querySelector(sel) {
      const match = sel.match(/^\[([^=\]]+)="([^"]+)"\]$/);
      const walk = (n) => {
        for (const c of n.children) {
          if (match && c.getAttribute(match[1]) === match[2]) return c;
          if (!match && c.tagName === sel.toUpperCase()) return c;
          const found = walk(c);
          if (found) return found;
        }
        return null;
      };
      return walk(this);
    }
    querySelectorAll() { return []; }
  }
  const doc = {
    createElement: (tag) => new El(tag, doc),
    querySelector: (sel) => doc.body.querySelector(sel),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = new El('html', doc);
  doc.body = new El('body', doc);
  const composer = new El('form', doc);
  composer.setAttribute('data-testid', 'composer-input-container');
  doc.body.appendChild(composer);
  doc.documentElement.appendChild(doc.body);
  return { document: doc, window: { document: doc, innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} } };
}

test('End-to-end: full-duplex ExtensionHost <-> BrowserExtensionHost with multi-file web bundle, RPC, storage, and agent state', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 't3code-ext-duplex-'));
  try {
    const store = new ExtensionStore({ baseDir: path.join(tmpDir, 'store') });
    const extSrc = path.join(tmpDir, 'duplex-ext');
    await fs.mkdir(path.join(extSrc, 'web'), { recursive: true });
    await fs.writeFile(
      path.join(extSrc, 'plugin.json'),
      JSON.stringify({
        id: 'duplex-ext',
        apiVersion: 1,
        name: 'Duplex Ext',
        version: '0.1.0',
        permissions: ['ui', 'agent', 'storage', 'server'],
        entries: { web: 'web/index.js', server: 'server.mjs' },
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(extSrc, 'web', 'helper.js'),
      'export function formatGreeting(name) { return `hello:${name}`; }\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(extSrc, 'web', 'index.js'),
      `
        import { formatGreeting } from './helper.js';
        export function activate(t3) {
          globalThis.__duplexResults = { states: [] };
          t3.register('composer', ({ root }) => {
            const el = document.createElement('div');
            el.textContent = formatGreeting('boot');
            root.appendChild(el);
            globalThis.__duplexResults.surfaceText = el.textContent;
          });
          t3.agent.subscribe((state) => {
            globalThis.__duplexResults.states.push(state.status);
          });
          globalThis.__duplexDone = (async () => {
            const rpcRes = await t3.server.call('ping', { who: 'browser' });
            await t3.storage.set('seen', rpcRes.reply);
            const stored = await t3.storage.get('seen');
            globalThis.__duplexResults.rpc = rpcRes;
            globalThis.__duplexResults.stored = stored;
          })();
        }
      `,
      'utf8',
    );
    await fs.writeFile(
      path.join(extSrc, 'server.mjs'),
      `
        export function activate(t3x) {
          t3x.rpc.register('ping', async (params) => ({ reply: 'pong:' + params.who }));
        }
      `,
      'utf8',
    );

    await store.install(extSrc);

    const { document: mockDoc, window: mockWin } = createMinimalDom();
    const agentStateService = new AgentStateService({
      stateReader: { getSnapshot: () => ({ activeThread: null, threads: [] }) },
    });

    let browserHost;
    const host = new ExtensionHost({
      store,
      agentStateService,
      pushToBrowser: async (payload) => {
        browserHost.receiveMessage(payload);
        return true;
      },
      logger: { warn: () => {}, log: () => {} },
    });

    mockWin.__t3AgyMonitorSend = (raw) => {
      void host.handleCommand(JSON.parse(raw));
    };

    browserHost = new BrowserExtensionHost({
      document: mockDoc,
      globalTarget: mockWin,
      logger: { warn: () => {}, log: () => {}, error: () => {} },
    });

    try {
      browserHost.start();
      await host.loadAll();
      await host.pushSync();
      await globalThis.__duplexDone;

      agentStateService.updateDomSignals({ isStreaming: true });
      await agentStateService.refresh();

      assert.equal(globalThis.__duplexResults.surfaceText, 'hello:boot');
      assert.deepEqual(globalThis.__duplexResults.rpc, { reply: 'pong:browser' });
      assert.equal(globalThis.__duplexResults.stored, 'pong:browser');
      assert.ok(globalThis.__duplexResults.states.includes('working'));
    } finally {
      delete globalThis.__duplexResults;
      delete globalThis.__duplexDone;
      browserHost.destroy();
      await host.disposeAll();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
