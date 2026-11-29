import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  EXTENSION_ID_REGEX,
  SUPPORTED_API_VERSION,
  VALID_PERMISSIONS,
  readAndValidateManifest,
  validateManifest,
} from '../src/extensions/manifest.mjs';

test('validateManifest accepts a valid manifest and normalizes defaults', () => {
  assert.equal(SUPPORTED_API_VERSION, 1);
  assert.deepEqual(VALID_PERMISSIONS, ['ui', 'agent', 'storage', 'server']);
  assert.match('t3ext-desk-pets', EXTENSION_ID_REGEX);

  const manifest = validateManifest({
    id: 't3ext-desk-pets',
    apiVersion: 1,
    name: 'Desk Pets',
    version: '0.1.0',
    description: 'Interactive pets',
    author: 't3code-ext',
    license: 'MIT',
    permissions: ['ui', 'agent', 'storage'],
    entries: {
      web: 'web/index.mjs',
      styles: 'web/styles.css',
    },
    assets: ['assets/sprites.svg'],
  });

  assert.equal(manifest.id, 't3ext-desk-pets');
  assert.equal(manifest.apiVersion, 1);
  assert.deepEqual(manifest.permissions, ['ui', 'agent', 'storage']);
  assert.deepEqual(manifest.entries, {
    web: 'web/index.mjs',
    styles: 'web/styles.css',
  });
  assert.deepEqual(manifest.assets, ['assets/sprites.svg']);
});

test('validateManifest rejects invalid id including path traversal', () => {
  const base = {
    apiVersion: 1,
    name: 'Bad',
    version: '0.1.0',
    entries: { web: 'index.mjs' },
  };

  for (const badId of ['', '../evil', 'a/b', 'a\\b', 'BadCase', '-leading', 'has space', 'a'.repeat(65), null, 123]) {
    assert.throws(() => validateManifest({ ...base, id: badId }), /Invalid extension id/i);
  }
});

test('validateManifest rejects unsupported apiVersion and unknown permissions', () => {
  const base = {
    id: 'valid-ext',
    apiVersion: 1,
    name: 'Valid',
    version: '0.1.0',
    entries: { web: 'index.mjs' },
  };

  assert.throws(() => validateManifest({ ...base, apiVersion: 2 }), /Unsupported apiVersion/i);
  assert.throws(() => validateManifest({ ...base, apiVersion: '1' }), /Unsupported apiVersion/i);
  assert.throws(() => validateManifest({ ...base, permissions: ['ui', 'shell'] }), /Unknown permission/i);
  assert.throws(() => validateManifest({ ...base, permissions: 'ui' }), /permissions/i);
});

test('validateManifest rejects missing entries and path traversal in entries or assets', () => {
  const base = {
    id: 'valid-ext',
    apiVersion: 1,
    name: 'Valid',
    version: '0.1.0',
  };

  assert.throws(() => validateManifest(base), /entries/i);
  assert.throws(() => validateManifest({ ...base, entries: {} }), /entries/i);
  assert.throws(() => validateManifest({ ...base, entries: { unknown: 'a.mjs' } }), /Unknown entry/i);

  for (const badPath of ['', '/etc/passwd', '../secret.mjs', 'web/../../escape.mjs', 'a\0b.mjs']) {
    assert.throws(
      () => validateManifest({ ...base, entries: { web: badPath } }),
      /Invalid.*path|traversal|relative/i,
    );
    assert.throws(
      () => validateManifest({ ...base, entries: { web: 'ok.mjs' }, assets: [badPath] }),
      /Invalid.*path|traversal|relative/i,
    );
  }
});

test('readAndValidateManifest verifies entry files exist and rejects symlink escapes', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 't3code-ext-manifest-'));
  try {
    const extDir = path.join(tmpDir, 'my-ext');
    await fs.mkdir(path.join(extDir, 'web'), { recursive: true });
    await fs.writeFile(path.join(extDir, 'web', 'index.mjs'), 'export function activate() {}\n', 'utf8');
    await fs.writeFile(
      path.join(extDir, 'plugin.json'),
      JSON.stringify({
        id: 'my-ext',
        apiVersion: 1,
        name: 'My Ext',
        version: '0.1.0',
        permissions: ['ui'],
        entries: { web: 'web/index.mjs' },
      }),
      'utf8',
    );

    const manifest = await readAndValidateManifest(extDir);
    assert.equal(manifest.id, 'my-ext');

    // Missing entry file on disk
    await fs.writeFile(
      path.join(extDir, 'plugin.json'),
      JSON.stringify({
        id: 'my-ext',
        apiVersion: 1,
        name: 'My Ext',
        version: '0.1.0',
        entries: { web: 'web/missing.mjs' },
      }),
      'utf8',
    );
    await assert.rejects(() => readAndValidateManifest(extDir), /Missing entry .*file/i);

    // Symlink escaping extension root
    const outsideFile = path.join(tmpDir, 'outside.mjs');
    await fs.writeFile(outsideFile, 'export const evil = true;\n', 'utf8');
    await fs.symlink(outsideFile, path.join(extDir, 'web', 'escape.mjs'));
    await fs.writeFile(
      path.join(extDir, 'plugin.json'),
      JSON.stringify({
        id: 'my-ext',
        apiVersion: 1,
        name: 'My Ext',
        version: '0.1.0',
        entries: { web: 'web/escape.mjs' },
      }),
      'utf8',
    );
    await assert.rejects(() => readAndValidateManifest(extDir), /escapes extension root/i);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
