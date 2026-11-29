import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { parseCliCommand, runCli } from '../src/cli.mjs';
import { ExtensionStore } from '../src/extensions/store.mjs';

async function createSampleExtension(dir, id = 'cli-ext') {
  await fs.mkdir(path.join(dir, 'web'), { recursive: true });
  await fs.writeFile(path.join(dir, 'web', 'index.mjs'), 'export function activate() {}\n', 'utf8');
  await fs.writeFile(
    path.join(dir, 'plugin.json'),
    JSON.stringify({
      id,
      apiVersion: 1,
      name: `CLI ${id}`,
      version: '0.1.0',
      permissions: ['ui'],
      entries: { web: 'web/index.mjs' },
    }),
    'utf8',
  );
}

test('parseCliCommand handles start (default and explicit) and extension subcommands', () => {
  assert.deepEqual(parseCliCommand([], {}), { command: 'start', port: 9222, help: false });
  assert.deepEqual(parseCliCommand(['start', '--port', '9333'], {}), {
    command: 'start',
    port: 9333,
    help: false,
  });
  assert.deepEqual(parseCliCommand(['install', '/tmp/ext'], {}), {
    command: 'install',
    target: '/tmp/ext',
    help: false,
  });
  assert.deepEqual(parseCliCommand(['link', '/tmp/ext'], {}), {
    command: 'link',
    target: '/tmp/ext',
    help: false,
  });
  assert.deepEqual(parseCliCommand(['uninstall', 'my-ext'], {}), {
    command: 'uninstall',
    target: 'my-ext',
    help: false,
  });
  assert.deepEqual(parseCliCommand(['enable', 'my-ext'], {}), {
    command: 'enable',
    target: 'my-ext',
    help: false,
  });
  assert.deepEqual(parseCliCommand(['disable', 'my-ext'], {}), {
    command: 'disable',
    target: 'my-ext',
    help: false,
  });
  assert.deepEqual(parseCliCommand(['list'], {}), {
    command: 'list',
    help: false,
  });
  assert.deepEqual(parseCliCommand(['validate', '/tmp/ext'], {}), {
    command: 'validate',
    target: '/tmp/ext',
    help: false,
  });

  assert.throws(() => parseCliCommand(['install'], {}), /Missing.*argument/i);
  assert.throws(() => parseCliCommand(['validate'], {}), /Missing.*argument/i);
  assert.throws(() => parseCliCommand(['unknown-cmd'], {}), /Unknown CLI/i);
});

test('runCli executes install, list, disable, enable, link, and uninstall subcommands', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 't3code-ext-cli-'));
  try {
    const storeDir = path.join(tmpDir, 'xdg', 't3code-ext');
    const extDir = path.join(tmpDir, 'src-ext');
    await createSampleExtension(extDir, 'cli-ext');

    const env = { XDG_CONFIG_HOME: path.join(tmpDir, 'xdg') };
    const run = async (argv) => {
      const out = [];
      const err = [];
      const code = await runCli(argv, env, {
        stdout: { write: (s) => out.push(s) },
        stderr: { write: (s) => err.push(s) },
        StoreFactory: ({ logger }) => new ExtensionStore({ baseDir: storeDir, logger }),
      });
      return { code, stdout: out.join(''), stderr: err.join('') };
    };

    let res = await run(['list']);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /No extensions installed/i);

    res = await run(['install', extDir]);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /Installed cli-ext/i);

    res = await run(['disable', 'cli-ext']);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /Disabled cli-ext/i);

    res = await run(['list']);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /cli-ext.*disabled/i);

    res = await run(['enable', 'cli-ext']);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /Enabled cli-ext/i);

    res = await run(['uninstall', 'cli-ext']);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /Uninstalled cli-ext/i);

    res = await run(['link', extDir]);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /Linked cli-ext/i);

    res = await run(['list']);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /cli-ext.*enabled.*linked/i);

    res = await run(['--help']);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /t3code-ext/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('runCli validate verifies manifest and multi-file web bundle and fails on broken imports or missing activate', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 't3code-ext-validate-'));
  try {
    const run = async (argv) => {
      const out = [];
      const err = [];
      const code = await runCli(argv, {}, {
        stdout: { write: (s) => out.push(s) },
        stderr: { write: (s) => err.push(s) },
      });
      return { code, stdout: out.join(''), stderr: err.join('') };
    };

    const validDir = path.join(tmpDir, 'valid-ext');
    await fs.mkdir(path.join(validDir, 'web'), { recursive: true });
    await fs.writeFile(path.join(validDir, 'web', 'helper.mjs'), 'export const VALUE = 42;\n', 'utf8');
    await fs.writeFile(
      path.join(validDir, 'web', 'index.mjs'),
      "import { VALUE } from './helper.mjs';\nexport function activate() { return VALUE; }\n",
      'utf8',
    );
    await fs.writeFile(
      path.join(validDir, 'plugin.json'),
      JSON.stringify({
        id: 'valid-ext',
        apiVersion: 1,
        name: 'Valid Ext',
        version: '0.2.0',
        permissions: ['ui'],
        entries: { web: 'web/index.mjs' },
      }),
      'utf8',
    );

    const ok = await run(['validate', validDir]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /Valid valid-ext@0\.2\.0/);

    const missingActivateDir = path.join(tmpDir, 'no-activate-ext');
    await fs.mkdir(path.join(missingActivateDir, 'web'), { recursive: true });
    await fs.writeFile(path.join(missingActivateDir, 'web', 'index.mjs'), 'export const x = 1;\n', 'utf8');
    await fs.writeFile(
      path.join(missingActivateDir, 'plugin.json'),
      JSON.stringify({
        id: 'no-activate-ext',
        apiVersion: 1,
        name: 'No Activate',
        version: '0.1.0',
        permissions: ['ui'],
        entries: { web: 'web/index.mjs' },
      }),
      'utf8',
    );

    const badActivate = await run(['validate', missingActivateDir]);
    assert.equal(badActivate.code, 1);
    assert.match(badActivate.stderr, /activate/i);

    const badImportDir = path.join(tmpDir, 'bad-import-ext');
    await fs.mkdir(path.join(badImportDir, 'web'), { recursive: true });
    await fs.writeFile(
      path.join(badImportDir, 'web', 'index.mjs'),
      "import { nope } from './missing.mjs';\nexport function activate() { return nope; }\n",
      'utf8',
    );
    await fs.writeFile(
      path.join(badImportDir, 'plugin.json'),
      JSON.stringify({
        id: 'bad-import-ext',
        apiVersion: 1,
        name: 'Bad Import',
        version: '0.1.0',
        permissions: ['ui'],
        entries: { web: 'web/index.mjs' },
      }),
      'utf8',
    );

    const badImport = await run(['validate', badImportDir]);
    assert.equal(badImport.code, 1);
    assert.match(badImport.stderr, /Error:/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
