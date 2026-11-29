import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AgentStateService } from '../src/agent/agent-state-service.mjs';
import { ExtensionHost, bundleWebEntry } from '../src/extensions/host.mjs';
import { ExtensionStore } from '../src/extensions/store.mjs';
import { BrowserExtensionHost } from '../src/overlay/browser-host.mjs';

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

test('bundleWebEntry resolves nested relative ESM imports, handles cycles, and rejects root escapes', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 't3x-bundle-'));
  try {
    const extDir = path.join(tmp, 'multi-ext');
    await fs.mkdir(path.join(extDir, 'sub'), { recursive: true });
    await fs.writeFile(
      path.join(extDir, 'sub', 'leaf.mjs'),
      `export const LEAF_VAL = 'leaf';\nexport default function greet(name) { return 'hi:' + name; }`,
      'utf8',
    );
    await fs.writeFile(
      path.join(extDir, 'sub', 'mid.mjs'),
      `import greet, { LEAF_VAL as lv } from './leaf.mjs';\nexport { lv };\nexport function runMid() { return greet(lv); }`,
      'utf8',
    );
    await fs.writeFile(
      path.join(extDir, 'cycle-a.mjs'),
      `import { bVal } from './cycle-b.mjs';\nexport const aVal = 'A';\nexport function getCycle() { return aVal + bVal(); }`,
      'utf8',
    );
    await fs.writeFile(
      path.join(extDir, 'cycle-b.mjs'),
      `import './cycle-a.mjs';\nexport function bVal() { return 'B'; }`,
      'utf8',
    );
    await fs.writeFile(
      path.join(extDir, 'index.js'),
      `import {\n  lv,\n  runMid,\n} from './sub/mid.mjs';\nimport { getCycle } from './cycle-a.mjs';\nexport async function activate() {\n  globalThis.__bundledResult = runMid() + '|' + lv + '|' + getCycle();\n}\nexport default activate;\nexport { runMid };`,
      'utf8',
    );
    await fs.writeFile(
      path.join(extDir, 'plugin.json'),
      JSON.stringify({
        id: 'multi-ext',
        apiVersion: 1,
        name: 'Multi Ext',
        version: '0.1.0',
        permissions: ['ui'],
        entries: { web: 'index.js' },
      }),
      'utf8',
    );

    const store = new ExtensionStore({ baseDir: path.join(tmp, 'store') });
    await store.install(extDir);

    const host = new ExtensionHost({ store });
    const records = await host.loadAll();
    const rec = records.find((r) => r.id === 'multi-ext');
    assert.ok(rec.webSource);

    const browserHost = new BrowserExtensionHost({
      document: {
        documentElement: null,
        body: null,
        createElement: () => ({ style: {}, attributes: new Map(), setAttribute() {}, appendChild() {} }),
        querySelector: () => null,
        addEventListener() {},
        removeEventListener() {},
      },
      globalTarget: {},
    });
    browserHost.receiveMessage({ type: 'ext:sync', extensions: records, registry: [] });
    assert.equal(globalThis.__bundledResult, 'hi:leaf|leaf|AB');
    browserHost.destroy();

    // Path-escape check
    await fs.writeFile(
      path.join(extDir, 'escape.js'),
      `import { x } from '../outside.mjs';\nexport function activate() { return x; }`,
      'utf8',
    );
    await assert.rejects(
      () => bundleWebEntry('escape.js', extDir),
      /escapes extension root/i,
    );
  } finally {
    delete globalThis.__bundledResult;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('bundleWebEntry bundles first-party extensions without SyntaxError or ReferenceError when present', async () => {
  const siblingRoot = process.env.T3EXT_SIBLING_ROOT || path.resolve(process.cwd(), '..');
  const candidates = [
    { dir: path.join(siblingRoot, 't3ext-desk-pets'), entry: 'web/controller.js' },
    { dir: path.join(siblingRoot, 't3ext-agy-monitor'), entry: 'web/index.js' },
  ];

  for (const { dir, entry } of candidates) {
    let exists = false;
    try {
      await fs.access(path.join(dir, entry));
      exists = true;
    } catch {
      exists = false;
    }
    if (!exists) continue;

    const bundled = await bundleWebEntry(entry, dir);
    const fn = new Function('document', 'window', `${bundled}\nreturn activate;`);
    const activate = fn({}, {});
    assert.equal(typeof activate, 'function', `${dir} should bundle to a valid activate function`);
  }
});

test('ExtensionHost.getSyncPayload includes platformUpdate and extension update metadata', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 't3x-host-updates-'));
  try {
    const store = new ExtensionStore({ baseDir: path.join(tmp, 'store') });
    const extDir = await createTempExtension(tmp, {
      id: 'updatable-ext',
      permissions: ['ui'],
      webCode: 'export function activate() {}',
    });
    await store.install(extDir);

    const registryPath = path.join(tmp, 'registry.json');
    await fs.writeFile(
      registryPath,
      JSON.stringify({
        version: 1,
        extensions: [
          {
            id: 'updatable-ext',
            name: 'Updatable Ext',
            version: '0.2.0',
            repository: 'https://github.com/example/updatable-ext.git',
          },
        ],
      }),
      'utf8',
    );

    const platformUpdateStatus = {
      hasUpdate: true,
      currentVersion: '0.1.0',
      latestVersion: '0.3.0',
      updateCommand: 'npm update -g t3code-ext',
    };
    const host = new ExtensionHost({
      store,
      registryPath,
      platformUpdateStatus,
    });
    await host.loadAll();

    const payload = await host.getSyncPayload();
    assert.deepEqual(payload.platformUpdate, platformUpdateStatus);
    assert.deepEqual(payload.extensions[0].update, {
      hasUpdate: true,
      currentVersion: '0.1.0',
      latestVersion: '0.2.0',
      repository: 'https://github.com/example/updatable-ext.git',
    });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
