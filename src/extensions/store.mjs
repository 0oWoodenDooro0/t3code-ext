import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { EXTENSION_ID_REGEX, readAndValidateManifest } from './manifest.mjs';

const execFileAsync = promisify(execFile);

/**
 * Resolve the XDG config directory for `t3code-ext` (`${XDG_CONFIG_HOME:-~/.config}/t3code-ext`).
 */
export function resolveExtensionStoreDir(env = process.env, homeDir = os.homedir()) {
  const xdgConfigHome = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return path.join(xdgConfigHome, 't3code-ext');
}

/**
 * Determine whether an install source string looks like a Git URL rather than a local directory path.
 */
export function isGitSource(source) {
  if (typeof source !== 'string') {
    return false;
  }
  const trimmed = source.trim();
  return (
    /^(https?|ssh|git|file):\/\//i.test(trimmed) ||
    /^git@[^:]+:.+/i.test(trimmed) ||
    trimmed.endsWith('.git')
  );
}

async function defaultCloneGitRepo(url, destDir) {
  await execFileAsync('git', ['clone', '--depth', '1', url, destDir]);
}

function assertValidExtensionId(id) {
  if (typeof id !== 'string' || !EXTENSION_ID_REGEX.test(id)) {
    throw new Error(
      `Invalid extension id "${String(id)}": must match ${EXTENSION_ID_REGEX.source}`,
    );
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeStoreConfig(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const cdpPort =
    Number.isInteger(source.cdpPort) && source.cdpPort > 0 && source.cdpPort <= 65535
      ? source.cdpPort
      : 9222;
  const extensions = isPlainObject(source.extensions) ? { ...source.extensions } : {};
  return {
    ...source,
    cdpPort,
    extensions,
  };
}

/**
 * Manages installed/linked extensions, `config.json`, and per-extension JSON storage under `${XDG_CONFIG_HOME:-~/.config}/t3code-ext/`.
 */
export class ExtensionStore {
  #baseDir;
  #configPath;
  #pluginsDir;
  #storageDir;
  #logger;
  #cloneGitRepo;

  constructor({
    baseDir = resolveExtensionStoreDir(),
    logger = console,
    cloneGitRepo = defaultCloneGitRepo,
  } = {}) {
    this.#baseDir = path.resolve(baseDir);
    this.#configPath = path.join(this.#baseDir, 'config.json');
    this.#pluginsDir = path.join(this.#baseDir, 'plugins');
    this.#storageDir = path.join(this.#baseDir, 'storage');
    this.#logger = logger;
    this.#cloneGitRepo = cloneGitRepo;
  }

  getBaseDir() {
    return this.#baseDir;
  }

  getConfigPath() {
    return this.#configPath;
  }

  getPluginsDir() {
    return this.#pluginsDir;
  }

  getStorageDir() {
    return this.#storageDir;
  }

  async loadConfig() {
    try {
      const rawText = await fs.readFile(this.#configPath, 'utf8');
      return normalizeStoreConfig(JSON.parse(rawText));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.#logger.warn({
          status: 'DEGRADED',
          component: 'ExtensionStore',
          message: 'Failed to load extension store config; falling back to defaults',
          configPath: this.#configPath,
          error: error.message,
        });
      }
      return normalizeStoreConfig({});
    }
  }

  async saveConfig(nextConfig) {
    const normalized = normalizeStoreConfig(nextConfig);
    await fs.mkdir(this.#baseDir, { recursive: true });
    await fs.writeFile(this.#configPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
    return normalized;
  }

  async #registerExtension(manifest, sourceMeta, targetDir, linked) {
    const config = await this.loadConfig();
    const existing = config.extensions[manifest.id];
    const now = new Date().toISOString();
    config.extensions[manifest.id] = {
      enabled: existing?.enabled ?? true,
      source: sourceMeta,
      installedAt: existing?.installedAt ?? now,
      updatedAt: now,
      settings: isPlainObject(existing?.settings) ? existing.settings : {},
    };
    await this.saveConfig(config);

    return {
      id: manifest.id,
      manifest,
      enabled: config.extensions[manifest.id].enabled,
      linked,
      installPath: targetDir,
      source: sourceMeta,
    };
  }

  async install(source) {
    if (typeof source !== 'string' || source.trim().length === 0) {
      throw new Error('Install source must be a non-empty local path or git URL');
    }
    const trimmed = source.trim();

    if (isGitSource(trimmed)) {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 't3code-ext-clone-'));
      try {
        await this.#cloneGitRepo(trimmed, tmpDir);
        const manifest = await readAndValidateManifest(tmpDir);
        const targetDir = path.join(this.#pluginsDir, manifest.id);
        await fs.mkdir(this.#pluginsDir, { recursive: true });
        await fs.rm(targetDir, { recursive: true, force: true });
        await fs.cp(tmpDir, targetDir, { recursive: true });
        return await this.#registerExtension(
          manifest,
          { type: 'git', location: trimmed },
          targetDir,
          false,
        );
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    }

    const absSource = path.resolve(trimmed);
    const manifest = await readAndValidateManifest(absSource);
    const targetDir = path.join(this.#pluginsDir, manifest.id);
    await fs.mkdir(this.#pluginsDir, { recursive: true });
    await fs.rm(targetDir, { recursive: true, force: true });
    await fs.cp(absSource, targetDir, { recursive: true });

    return await this.#registerExtension(
      manifest,
      { type: 'local', location: absSource },
      targetDir,
      false,
    );
  }

  async link(localPath) {
    if (typeof localPath !== 'string' || localPath.trim().length === 0) {
      throw new Error('Link path must be a non-empty local directory path');
    }
    const absSource = path.resolve(localPath.trim());
    const manifest = await readAndValidateManifest(absSource);
    const targetDir = path.join(this.#pluginsDir, manifest.id);
    await fs.mkdir(this.#pluginsDir, { recursive: true });
    await fs.rm(targetDir, { recursive: true, force: true });
    await fs.symlink(absSource, targetDir, 'dir');

    return await this.#registerExtension(
      manifest,
      { type: 'link', location: absSource },
      targetDir,
      true,
    );
  }

  async uninstall(id) {
    assertValidExtensionId(id);
    const config = await this.loadConfig();
    const targetDir = path.join(this.#pluginsDir, id);
    const storagePath = path.join(this.#storageDir, `${id}.json`);

    let existsOnDisk = false;
    try {
      await fs.lstat(targetDir);
      existsOnDisk = true;
    } catch {
      existsOnDisk = false;
    }

    if (!config.extensions[id] && !existsOnDisk) {
      throw new Error(`Extension "${id}" is not installed`);
    }

    await fs.rm(targetDir, { recursive: true, force: true });
    await fs.rm(storagePath, { force: true });
    delete config.extensions[id];
    await this.saveConfig(config);
  }

  async #setEnabled(id, enabled) {
    assertValidExtensionId(id);
    const config = await this.loadConfig();
    if (!config.extensions[id]) {
      throw new Error(`Extension "${id}" is not installed`);
    }
    config.extensions[id] = {
      ...config.extensions[id],
      enabled,
      updatedAt: new Date().toISOString(),
    };
    await this.saveConfig(config);
    return { id, ...config.extensions[id] };
  }

  async enable(id) {
    return this.#setEnabled(id, true);
  }

  async disable(id) {
    return this.#setEnabled(id, false);
  }

  async list() {
    const config = await this.loadConfig();
    const entries = [];

    for (const [id, meta] of Object.entries(config.extensions)) {
      const installPath = path.join(this.#pluginsDir, id);
      let linked = false;
      try {
        const stat = await fs.lstat(installPath);
        linked = stat.isSymbolicLink();
      } catch {
        linked = meta?.source?.type === 'link';
      }

      try {
        const manifest = await readAndValidateManifest(installPath);
        entries.push({
          id,
          manifest,
          enabled: meta?.enabled !== false,
          linked,
          installPath,
          source: meta?.source ?? null,
          valid: true,
        });
      } catch (error) {
        this.#logger.warn({
          status: 'DEGRADED',
          component: 'ExtensionStore',
          message: `Failed to read manifest for installed extension "${id}"`,
          installPath,
          error: error.message,
        });
        entries.push({
          id,
          manifest: null,
          enabled: meta?.enabled !== false,
          linked,
          installPath,
          source: meta?.source ?? null,
          valid: false,
          error: error.message,
        });
      }
    }

    return entries;
  }

  async readExtensionStorage(id) {
    assertValidExtensionId(id);
    const storagePath = path.join(this.#storageDir, `${id}.json`);
    try {
      const rawText = await fs.readFile(storagePath, 'utf8');
      const parsed = JSON.parse(rawText);
      return isPlainObject(parsed) ? parsed : {};
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.#logger.warn({
          status: 'DEGRADED',
          component: 'ExtensionStore',
          message: `Failed to read storage for extension "${id}"; returning empty object`,
          storagePath,
          error: error.message,
        });
      }
      return {};
    }
  }

  async writeExtensionStorage(id, data) {
    assertValidExtensionId(id);
    if (!isPlainObject(data)) {
      throw new Error('Extension storage data must be a plain JSON object');
    }
    await fs.mkdir(this.#storageDir, { recursive: true });
    const storagePath = path.join(this.#storageDir, `${id}.json`);
    await fs.writeFile(storagePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    return data;
  }
}
