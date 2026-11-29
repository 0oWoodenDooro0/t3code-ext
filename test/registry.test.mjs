import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { EXTENSION_ID_REGEX, VALID_PERMISSIONS } from '../src/extensions/manifest.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('registry/index.json lists t3ext-agy-monitor and t3ext-desk-pets with valid metadata', async () => {
  const raw = await fs.readFile(path.join(REPO_ROOT, 'registry', 'index.json'), 'utf8');
  const registry = JSON.parse(raw);

  assert.equal(registry.version, 1);
  assert.ok(Array.isArray(registry.extensions));

  const byId = new Map(registry.extensions.map((ext) => [ext.id, ext]));
  assert.ok(byId.has('t3ext-agy-monitor'));
  assert.ok(byId.has('t3ext-desk-pets'));

  const permissionSet = new Set(VALID_PERMISSIONS);
  for (const ext of registry.extensions) {
    assert.match(ext.id, EXTENSION_ID_REGEX);
    assert.equal(typeof ext.name, 'string');
    assert.ok(ext.name.length > 0);
    assert.equal(typeof ext.description, 'string');
    assert.equal(typeof ext.version, 'string');
    assert.equal(ext.license, 'MIT');
    assert.equal(typeof ext.repository, 'string');
    assert.ok(Array.isArray(ext.permissions));
    for (const perm of ext.permissions) {
      assert.ok(permissionSet.has(perm), `Unexpected permission ${perm} in ${ext.id}`);
    }
  }
});
