import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgentStateService } from '../src/agent/agent-state-service.mjs';
import { ExtensionHost } from '../src/extensions/host.mjs';
import { ExtensionStore } from '../src/extensions/store.mjs';

async function createTempExtension(rootDir, { id, permissions, webCode, serverCode, stylesCode }) {
  const extDir = path.join(rootDir, id);
  await fs.mkdir(extDir, { recursive: true });
  const entries = {};
  if (webCode !== undefined) {
    entries.web = 'web.mjs';
    await fs.writeFile(path.join(extDir, 'web.mjs'), webCode, 'utf8');
  }
  if (stylesCode !== undefined) {
    entries.styles = 'styles.css';
    await fs.writeFile(path.join(extDir, 'styles.css'), stylesCode, 'utf8');
  }
  if (serverCode !== undefined) {
    entries.server = 'server.mjs';
    await fs.writeFile(path.join(extDir, 'server.mjs'), serverCode, 'utf8');
  }
  await fs.writeFile(
    path.join(extDir, 'plugin.json'),
    JSON.stringify({
      id,
      apiVersion: 1,
      name: id,
      version: '0.1.0',
      permissions,
      entries,
    }),
    'utf8',
  );
  return extDir;
}

test('ExtensionHost gates entries.server on "server" permission and routes RPC calls', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 't3x-host-rpc-'));
  try {
    const store = new ExtensionStore({ baseDir: path.join(tmp, 'store') });
    const warnings = [];
    const logger = { warn: (entry) => warnings.push(entry) };

    const noServerDir = await createTempExtension(tmp, {
      id: 'no-server-ext',
      permissions: ['ui'],
      webCode: 'export function activate() {}',
      serverCode: 'globalThis.__shouldNotRun = true; export function activate() {}',
    });
    const withServerDir = await createTempExtension(tmp, {
      id: 'with-server-ext',
      permissions: ['ui', 'server', 'storage'],
      webCode: 'export function activate() {}',
      serverCode: `
        export function activate(t3x) {
          t3x.rpc.register('echo', async (params) => ({ echoed: params.msg, id: t3x.id }));
        }
      `,
    });

    await store.install(noServerDir);
    await store.install(withServerDir);

    const pushed = [];
    const host = new ExtensionHost({
      store,
      pushToBrowser: async (msg) => {
        pushed.push(msg);
        return true;
      },
      logger,
    });

    await host.loadAll();

    assert.equal(globalThis.__shouldNotRun, undefined);
    assert.ok(warnings.some((w) => w.status === 'DEGRADED' && w.extensionId === 'no-server-ext'));

    await host.handleCommand({
      type: 'ext:rpc',
      requestId: 'req-1',
      extensionId: 'with-server-ext',
      method: 'echo',
      params: { msg: 'hello' },
    });

    assert.deepEqual(pushed.at(-1), {
      type: 'ext:rpc:response',
      requestId: 'req-1',
      ok: true,
      result: { echoed: 'hello', id: 'with-server-ext' },
    });

    await host.handleCommand({
      type: 'ext:rpc',
      requestId: 'req-2',
      extensionId: 'no-server-ext',
      method: 'echo',
      params: {},
    });

    assert.equal(pushed.at(-1).ok, false);
    assert.match(pushed.at(-1).error, /permission/i);

    await host.disposeAll();
  } finally {
    delete globalThis.__shouldNotRun;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('ExtensionHost gates storage RPC on "storage" permission and broadcasts agent state only to "agent" extensions', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 't3x-host-perm-'));
  try {
    const store = new ExtensionStore({ baseDir: path.join(tmp, 'store') });
    const agentExtDir = await createTempExtension(tmp, {
      id: 'agent-ext',
      permissions: ['ui', 'agent', 'storage'],
      webCode: 'export function activate() {}',
    });
    const plainExtDir = await createTempExtension(tmp, {
      id: 'plain-ext',
      permissions: ['ui'],
      webCode: 'export function activate() {}',
    });
    await store.install(agentExtDir);
    await store.install(plainExtDir);

    const agentStateService = new AgentStateService({
      stateReader: {
        listActiveThreads: () => [{ thread_id: 't-1' }],
        getThreadSnapshot: async () => ({
          thread: { thread_id: 't-1' },
          session: { provider_name: 'codex', model: 'gpt-5' },
          runs: [{ status: 'running' }],
          subagents: [],
        }),
      },
    });

    const pushed = [];
    const host = new ExtensionHost({
      store,
      agentStateService,
      pushToBrowser: async (msg) => {
        pushed.push(msg);
        return true;
      },
    });

    await host.loadAll();

    // Storage allowed for agent-ext
    await host.handleCommand({
      type: 'ext:storage:set',
      requestId: 's-1',
      extensionId: 'agent-ext',
      key: 'theme',
      value: 'dark',
    });
    assert.equal(pushed.at(-1).ok, true);

    await host.handleCommand({
      type: 'ext:storage:get',
      requestId: 's-2',
      extensionId: 'agent-ext',
      key: 'theme',
    });
    assert.equal(pushed.at(-1).result, 'dark');

    // Storage denied for plain-ext
    await host.handleCommand({
      type: 'ext:storage:set',
      requestId: 's-3',
      extensionId: 'plain-ext',
      key: 'theme',
      value: 'light',
    });
    assert.equal(pushed.at(-1).ok, false);

    // Agent state broadcast only lists agent-ext
    await agentStateService.refresh();
    const broadcast = pushed.findLast((m) => m.type === 'ext:agent:state');
    assert.ok(broadcast);
    assert.equal(broadcast.state.provider, 'codex');
    assert.deepEqual(broadcast.allowedExtensionIds, ['agent-ext']);

    await host.disposeAll();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('ExtensionHost supports hot disable/enable from manager commands and invokes backend onDispose', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 't3x-host-hot-'));
  try {
    const store = new ExtensionStore({ baseDir: path.join(tmp, 'store') });
    const extDir = await createTempExtension(tmp, {
      id: 'hot-ext',
      permissions: ['ui', 'server'],
      webCode: 'export function activate() {}',
      serverCode: `
        export function activate(t3x) {
          globalThis.__hotExtActivations = (globalThis.__hotExtActivations || 0) + 1;
          t3x.onDispose(() => {
            globalThis.__hotExtDisposals = (globalThis.__hotExtDisposals || 0) + 1;
          });
        }
      `,
    });
    await store.install(extDir);

    const pushed = [];
    const host = new ExtensionHost({
      store,
      pushToBrowser: async (msg) => {
        pushed.push(msg);
        return true;
      },
    });

    await host.loadAll();
    assert.equal(globalThis.__hotExtActivations, 1);
    assert.equal(globalThis.__hotExtDisposals, undefined);

    await host.handleCommand({
      type: 'ext:manager:disable',
      requestId: 'm-1',
      extensionId: 'hot-ext',
    });
    assert.equal(globalThis.__hotExtDisposals, 1);
    const syncAfterDisable = pushed.findLast((m) => m.type === 'ext:sync');
    assert.equal(syncAfterDisable.extensions[0].enabled, false);

    await host.handleCommand({
      type: 'ext:manager:enable',
      requestId: 'm-2',
      extensionId: 'hot-ext',
    });
    assert.equal(globalThis.__hotExtActivations, 2);
    const syncAfterEnable = pushed.findLast((m) => m.type === 'ext:sync');
    assert.equal(syncAfterEnable.extensions[0].enabled, true);

    await host.disposeAll();
  } finally {
    delete globalThis.__hotExtActivations;
    delete globalThis.__hotExtDisposals;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
