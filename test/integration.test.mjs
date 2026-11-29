import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { createApp } from '../src/app.mjs';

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
