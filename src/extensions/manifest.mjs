import fs from 'node:fs/promises';
import path from 'node:path';

export const EXTENSION_ID_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const SUPPORTED_API_VERSION = 1;
export const VALID_PERMISSIONS = Object.freeze(['ui', 'agent', 'storage', 'server']);
export const VALID_ENTRY_KEYS = Object.freeze(['web', 'styles', 'server']);

const PERMISSION_SET = new Set(VALID_PERMISSIONS);
const ENTRY_KEY_SET = new Set(VALID_ENTRY_KEYS);

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate that a manifest path is a relative path that cannot escape the extension root.
 */
export function assertSafeRelativePath(rawPath, label = 'entry') {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new Error(`Invalid ${label} path: expected a non-empty relative path`);
  }
  if (rawPath.includes('\0')) {
    throw new Error(`Invalid ${label} path: null bytes are not allowed`);
  }
  if (path.isAbsolute(rawPath) || rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    throw new Error(`Invalid ${label} path "${rawPath}": absolute paths are not allowed`);
  }

  const normalized = path.posix.normalize(rawPath.replaceAll('\\', '/'));
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    throw new Error(`Invalid ${label} path "${rawPath}": path traversal is not allowed`);
  }

  return normalized;
}

/**
 * Validate a parsed `plugin.json` manifest object and return a normalized copy.
 */
export function validateManifest(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid plugin.json: expected a JSON object');
  }

  if (typeof raw.id !== 'string' || !EXTENSION_ID_REGEX.test(raw.id)) {
    throw new Error(
      `Invalid extension id "${String(raw.id)}": must match ${EXTENSION_ID_REGEX.source}`,
    );
  }

  if (raw.apiVersion !== SUPPORTED_API_VERSION) {
    throw new Error(
      `Unsupported apiVersion "${String(raw.apiVersion)}": expected ${SUPPORTED_API_VERSION}`,
    );
  }

  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
    throw new Error('Invalid manifest name: expected a non-empty string');
  }

  if (typeof raw.version !== 'string' || raw.version.trim().length === 0) {
    throw new Error('Invalid manifest version: expected a non-empty string');
  }

  for (const optionalField of ['description', 'author', 'license']) {
    if (raw[optionalField] !== undefined && typeof raw[optionalField] !== 'string') {
      throw new Error(`Invalid manifest ${optionalField}: expected a string`);
    }
  }

  let permissions = [];
  if (raw.permissions !== undefined) {
    if (!Array.isArray(raw.permissions)) {
      throw new Error('Invalid manifest permissions: expected an array');
    }
    const seen = new Set();
    for (const perm of raw.permissions) {
      if (typeof perm !== 'string' || !PERMISSION_SET.has(perm)) {
        throw new Error(`Unknown permission "${String(perm)}"`);
      }
      if (!seen.has(perm)) {
        seen.add(perm);
        permissions.push(perm);
      }
    }
  }

  if (!isPlainObject(raw.entries)) {
    throw new Error('Invalid manifest entries: expected an object with at least one entry');
  }

  const entries = {};
  for (const [key, value] of Object.entries(raw.entries)) {
    if (!ENTRY_KEY_SET.has(key)) {
      throw new Error(`Unknown entry key "${key}"`);
    }
    if (value !== undefined) {
      entries[key] = assertSafeRelativePath(value, `entries.${key}`);
    }
  }

  if (Object.keys(entries).length === 0) {
    throw new Error('Invalid manifest entries: at least one of web, styles, or server is required');
  }

  let assets = [];
  if (raw.assets !== undefined) {
    if (!Array.isArray(raw.assets)) {
      throw new Error('Invalid manifest assets: expected an array');
    }
    assets = raw.assets.map((asset, index) => assertSafeRelativePath(asset, `assets[${index}]`));
  }

  return {
    id: raw.id,
    apiVersion: raw.apiVersion,
    name: raw.name.trim(),
    version: raw.version.trim(),
    description: raw.description ?? '',
    author: raw.author ?? '',
    license: raw.license ?? '',
    permissions,
    entries,
    assets,
  };
}

function isInsideRoot(rootRealPath, targetRealPath) {
  const rel = path.relative(rootRealPath, targetRealPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function verifyDeclaredPathOnDisk(rootRealPath, relativePath, label) {
  const candidate = path.resolve(rootRealPath, relativePath);
  let targetRealPath;
  try {
    targetRealPath = await fs.realpath(candidate);
  } catch {
    throw new Error(`Missing ${label} file: ${relativePath}`);
  }

  if (!isInsideRoot(rootRealPath, targetRealPath)) {
    throw new Error(`Path "${relativePath}" escapes extension root`);
  }

  const stat = await fs.stat(targetRealPath);
  if (label.startsWith('entry') && !stat.isFile()) {
    throw new Error(`Entry "${relativePath}" must be a regular file`);
  }
}

/**
 * Read, parse, validate `plugin.json` in `extensionDir`, and verify all declared entry/asset files exist inside `extensionDir`.
 */
export async function readAndValidateManifest(extensionDir) {
  const rootRealPath = await fs.realpath(extensionDir);
  const manifestPath = path.join(rootRealPath, 'plugin.json');
  const rawText = await fs.readFile(manifestPath, 'utf8');
  const parsed = JSON.parse(rawText);
  const manifest = validateManifest(parsed);

  for (const [key, relPath] of Object.entries(manifest.entries)) {
    await verifyDeclaredPathOnDisk(rootRealPath, relPath, `entry (${key})`);
  }
  for (const assetPath of manifest.assets) {
    await verifyDeclaredPathOnDisk(rootRealPath, assetPath, 'asset');
  }

  return manifest;
}
