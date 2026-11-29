import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  ExtensionStore,
  resolveExtensionStoreDir,
} from '../src/extensions/store.mjs';

async function createSampleExtension(dir, id = 'sample-ext', version = '0.1.0') {
  await fs.mkdir(path.join(dir, 'web'), { recursive: true });
  await fs.writeFile(path.join(dir, 'web', 'index.mjs'), 'export function activate() {}\n', 'utf8');
  await fs.writeFile(
    path.join(dir, 'plugin.json'),
    JSON.stringify({
      id,
      apiVersion: 1,
      name: `Sample ${id}`,
      version,
      permissions: ['ui', 'storage'],
      entries: { web: 'web/index.mjs' },
    }),
    'utf8',
  );
}

test('resolveExtensionStoreDir respects XDG_CONFIG_HOME and falls back to ~/.config', () => {
  assert.equal(
    resolveExtensionStoreDir({ XDG_CONFIG_HOME: '/tmp/xdg' }, '/tmp/mock-home'),
    '/tmp/xdg/t3code-ext',
  );
  assert.equal(
    resolveExtensionStoreDir({}, '/tmp/mock-home'),
    '/tmp/mock-home/.config/t3code-ext',
  );
});

test('ExtensionStore installs from local path, lists, disables, enables, and uninstalls', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 't3code-ext-store-'));
  try {
    const baseDir = path.join(tmpDir, 'store');
    const srcExt = path.join(tmpDir, 'src-ext');
    await createSampleExtension(srcExt, 'sample-ext', '1.0.0');

    const store = new ExtensionStore({ baseDir });
    const installed = await store.install(srcExt);
    assert.equal(installed.id, 'sample-ext');
    assert.equal(installed.enabled, true);
    assert.equal(installed.linked, false);
    assert.equal(installed.source.type, 'local');

    let items = await store.list();
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 'sample-ext');
    assert.equal(items[0].valid, true);
    assert.equal(items[0].enabled, true);

    await store.disable('sample-ext');
    items = await store.list();
    assert.equal(items[0].enabled, false);

    await store.enable('sample-ext');
    items = await store.list();
    assert.equal(items[0].enabled, true);

    await store.uninstall('sample-ext');
    items = await store.list();
    assert.equal(items.length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ExtensionStore installs from git URL using cloneGitRepo and cleans up temp dir', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 't3code-ext-git-'));
  try {
    const baseDir = path.join(tmpDir, 'store');
    const clonedCalls = [];
    const store = new ExtensionStore({
      baseDir,
      cloneGitRepo: async (url, destDir) => {
        clonedCalls.push({ url, destDir });
        await createSampleExtension(destDir, 'git-ext', '0.2.0');
      },
    });

    const installed = await store.install('https://github.com/example/git-ext.git');
    assert.equal(clonedCalls.length, 1);
    assert.equal(clonedCalls[0].url, 'https://github.com/example/git-ext.git');
    assert.equal(installed.id, 'git-ext');
    assert.equal(installed.source.type, 'git');

    const items = await store.list();
    assert.equal(items.length, 1);
    assert.equal(items[0].manifest.version, '0.2.0');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ExtensionStore links local checkout via symlink', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 't3code-ext-link-'));
  try {
    const baseDir = path.join(tmpDir, 'store');
    const devExt = path.join(tmpDir, 'dev-ext');
    await createSampleExtension(devExt, 'dev-ext', '0.3.0');

    const store = new ExtensionStore({ baseDir });
    const linked = await store.link(devExt);
    assert.equal(linked.id, 'dev-ext');
    assert.equal(linked.linked, true);
    assert.equal(linked.source.type, 'link');

    const stat = await fs.lstat(linked.installPath);
    assert.equal(stat.isSymbolicLink(), true);

    const items = await store.list();
    assert.equal(items[0].linked, true);
    assert.equal(items[0].valid, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ExtensionStore manages per-extension JSON storage and degrades cleanly on corrupt JSON', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 't3code-ext-storage-'));
  try {
    const baseDir = path.join(tmpDir, 'store');
    const warnings = [];
    const store = new ExtensionStore({
      baseDir,
      logger: { warn: (entry) => warnings.push(entry) },
    });

    assert.deepEqual(await store.readExtensionStorage('sample-ext'), {});

    await store.writeExtensionStorage('sample-ext', { count: 42, theme: 'dark' });
    assert.deepEqual(await store.readExtensionStorage('sample-ext'), { count: 42, theme: 'dark' });

    // Corrupt storage file
    await fs.writeFile(path.join(baseDir, 'storage', 'sample-ext.json'), '{bad json', 'utf8');
    assert.deepEqual(await store.readExtensionStorage('sample-ext'), {});
    assert.ok(warnings.some((w) => w.status === 'DEGRADED' && w.component === 'ExtensionStore'));

    // Path traversal id rejection
    await assert.rejects(() => store.readExtensionStorage('../evil'), /Invalid extension id/i);
    await assert.rejects(() => store.writeExtensionStorage('../evil', {}), /Invalid extension id/i);
    await assert.rejects(() => store.uninstall('../evil'), /Invalid extension id/i);
    await assert.rejects(() => store.enable('missing-ext'), /not installed/i);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
