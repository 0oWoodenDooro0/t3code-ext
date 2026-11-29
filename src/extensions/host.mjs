import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { compareSemver, parseSemver } from '../updater/update-checker.mjs';
import { isPlainObject } from './manifest.mjs';

const DEFAULT_REGISTRY_PATH = new URL('../../registry/index.json', import.meta.url);

function parseNamedBindings(specifierList, isExport) {
  const parts = specifierList
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.map((part) => {
    const asMatch = part.match(/^([A-Za-z0-9_$]+)\s+as\s+([A-Za-z0-9_$]+)$/);
    if (asMatch) {
      return isExport ? { local: asMatch[1], exported: asMatch[2] } : { imported: asMatch[1], local: asMatch[2] };
    }
    return isExport ? { local: part, exported: part } : { imported: part, local: part };
  });
}

function extractPatternIdentifiers(pattern) {
  const cleaned = pattern.replace(/[{}[\]]/g, ' ');
  const ids = [];
  for (const part of cleaned.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const withoutDefault = trimmed.split('=')[0].trim();
    const colonParts = withoutDefault.split(':');
    const id = colonParts[colonParts.length - 1].trim().replace(/^\.\.\./, '');
    if (/^[A-Za-z0-9_$]+$/.test(id)) {
      ids.push(id);
    }
  }
  return ids;
}

function transformImportClause(clause, depIdLiteral) {
  const trimmed = clause.trim();
  if (trimmed.startsWith('*')) {
    const nsMatch = trimmed.match(/^\*\s+as\s+([A-Za-z0-9_$]+)$/);
    if (nsMatch) {
      return `const ${nsMatch[1]} = __t3xRequire(${depIdLiteral});`;
    }
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const bindings = parseNamedBindings(trimmed.slice(1, -1), false);
    const props = bindings.map((b) => (b.imported === b.local ? b.local : `${b.imported}: ${b.local}`));
    return `const { ${props.join(', ')} } = __t3xRequire(${depIdLiteral});`;
  }
  const defAndNamed = trimmed.match(/^([A-Za-z0-9_$]+)\s*,\s*\{([\s\S]*)\}$/);
  if (defAndNamed) {
    const bindings = parseNamedBindings(defAndNamed[2], false);
    const props = [
      `default: ${defAndNamed[1]}`,
      ...bindings.map((b) => (b.imported === b.local ? b.local : `${b.imported}: ${b.local}`)),
    ];
    return `const { ${props.join(', ')} } = __t3xRequire(${depIdLiteral});`;
  }
  const defAndNs = trimmed.match(/^([A-Za-z0-9_$]+)\s*,\s*\*\s+as\s+([A-Za-z0-9_$]+)$/);
  if (defAndNs) {
    return `const ${defAndNs[2]} = __t3xRequire(${depIdLiteral}); const ${defAndNs[1]} = ${defAndNs[2]}.default;`;
  }
  if (/^[A-Za-z0-9_$]+$/.test(trimmed)) {
    return `const ${trimmed} = __t3xRequire(${depIdLiteral}).default;`;
  }
  throw new Error(`Unsupported import syntax: import ${trimmed}`);
}

/**
 * Bundle a browser extension web entry and its relative local ESM imports
 * into a self-contained script safe for evaluation via `new Function`.
 */
export async function bundleWebEntry(entryRelPath, extensionRoot) {
  const rootReal = await fs.realpath(extensionRoot);
  const modules = new Map();
  const visiting = new Set();

  async function resolveRelativeModule(fromFileReal, specifier) {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
      throw new Error(`Unsupported non-relative import "${specifier}" in extension web entry`);
    }
    const candidate = path.resolve(path.dirname(fromFileReal), specifier);
    if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) {
      throw new Error(`Relative import "${specifier}" escapes extension root`);
    }
    const targetReal = await fs.realpath(candidate);
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
      throw new Error(`Relative import "${specifier}" escapes extension root`);
    }
    const moduleId = path.relative(rootReal, targetReal).replaceAll(path.sep, '/');
    return { realPath: targetReal, moduleId };
  }

  async function visitModule(fileRealPath, moduleId) {
    if (modules.has(moduleId) || visiting.has(moduleId)) {
      return;
    }
    visiting.add(moduleId);

    const rawSource = await fs.readFile(fileRealPath, 'utf8');
    const deps = new Map();
    const depSpecs = [];

    const collectDep = (specifier) => {
      if (!deps.has(specifier)) {
        depSpecs.push(specifier);
      }
    };

    const sideEffectImportRe = /^[ \t]*import\s+['"]([^'"]+)['"];?[ \t]*$/gm;
    const clauseImportRe = /^[ \t]*import\s+([^;]*?)\s+from\s+['"]([^'"]+)['"];?[ \t]*$/gm;
    const reExportAllRe = /^[ \t]*export\s+\*\s+from\s+['"]([^'"]+)['"];?[ \t]*$/gm;
    const reExportNsRe = /^[ \t]*export\s+\*\s+as\s+([A-Za-z0-9_$]+)\s+from\s+['"]([^'"]+)['"];?[ \t]*$/gm;
    const reExportNamedRe = /^[ \t]*export\s+\{([^}]*)\}\s+from\s+['"]([^'"]+)['"];?[ \t]*$/gm;

    for (const match of rawSource.matchAll(sideEffectImportRe)) collectDep(match[1]);
    for (const match of rawSource.matchAll(clauseImportRe)) collectDep(match[2]);
    for (const match of rawSource.matchAll(reExportAllRe)) collectDep(match[1]);
    for (const match of rawSource.matchAll(reExportNsRe)) collectDep(match[2]);
    for (const match of rawSource.matchAll(reExportNamedRe)) collectDep(match[2]);

    for (const spec of depSpecs) {
      const resolved = await resolveRelativeModule(fileRealPath, spec);
      deps.set(spec, resolved.moduleId);
      await visitModule(resolved.realPath, resolved.moduleId);
    }

    const exportedBindings = [];
    let defaultExportBinding = null;

    let transformed = rawSource
      .replace(sideEffectImportRe, (_, spec) => `__t3xRequire(${JSON.stringify(deps.get(spec))});`)
      .replace(clauseImportRe, (_, clause, spec) =>
        transformImportClause(clause, JSON.stringify(deps.get(spec))),
      )
      .replace(reExportAllRe, (_, spec) =>
        `Object.assign(__t3xExports, __t3xRequire(${JSON.stringify(deps.get(spec))}));`,
      )
      .replace(reExportNsRe, (_, ns, spec) =>
        `__t3xExports.${ns} = __t3xRequire(${JSON.stringify(deps.get(spec))});`,
      )
      .replace(reExportNamedRe, (_, list, spec) => {
        const depIdLit = JSON.stringify(deps.get(spec));
        const bindings = parseNamedBindings(list, true);
        const assigns = bindings.map((b) => `__t3xExports.${b.exported} = __t3xRe.${b.local};`);
        return `{ const __t3xRe = __t3xRequire(${depIdLit}); ${assigns.join(' ')} }`;
      })
      .replace(/^[ \t]*export\s+\{([^}]*)\};?[ \t]*$/gm, (_, list) => {
        const bindings = parseNamedBindings(list, true);
        return bindings.map((b) => `__t3xExports.${b.exported} = ${b.local};`).join(' ');
      })
      .replace(
        /^[ \t]*export\s+default\s+((?:async\s+)?function\s+([A-Za-z0-9_$]+)\b)/gm,
        (_, decl, name) => {
          defaultExportBinding = name;
          return decl;
        },
      )
      .replace(/^[ \t]*export\s+default\s+(class\s+([A-Za-z0-9_$]+)\b)/gm, (_, decl, name) => {
        defaultExportBinding = name;
        return decl;
      })
      .replace(/^[ \t]*export\s+default\s+/gm, '__t3xExports.default = ')
      .replace(
        /^[ \t]*export\s+((?:async\s+)?function\*?\s+|class\s+)([A-Za-z0-9_$]+)/gm,
        (_, kind, name) => {
          exportedBindings.push(name);
          return `${kind}${name}`;
        },
      )
      .replace(
        /^[ \t]*export\s+(const|let|var)\s+([A-Za-z0-9_$]+)/gm,
        (_, kw, name) => {
          exportedBindings.push(name);
          return `${kw} ${name}`;
        },
      )
      .replace(
        /^[ \t]*export\s+(const|let|var)\s+(\{[^}]+\}|\[[^\]]+\])/gm,
        (_, kw, pattern) => {
          exportedBindings.push(...extractPatternIdentifiers(pattern));
          return `${kw} ${pattern}`;
        },
      );

    const trailingExports = exportedBindings.map((name) => `__t3xExports.${name} = ${name};`);
    if (defaultExportBinding) {
      trailingExports.push(`__t3xExports.default = ${defaultExportBinding};`);
    }
    if (trailingExports.length > 0) {
      transformed = `${transformed}\n${trailingExports.join('\n')}`;
    }

    modules.set(moduleId, transformed);
    visiting.delete(moduleId);
  }

  const entryCandidate = path.resolve(rootReal, entryRelPath);
  if (entryCandidate !== rootReal && !entryCandidate.startsWith(rootReal + path.sep)) {
    throw new Error(`Web entry "${entryRelPath}" escapes extension root`);
  }
  const entryReal = await fs.realpath(entryCandidate);
  if (entryReal !== rootReal && !entryReal.startsWith(rootReal + path.sep)) {
    throw new Error(`Web entry "${entryRelPath}" escapes extension root`);
  }
  const entryId = path.relative(rootReal, entryReal).replaceAll(path.sep, '/');
  await visitModule(entryReal, entryId);

  const moduleEntries = [];
  for (const [id, code] of modules.entries()) {
    moduleEntries.push(`  __t3xModules[${JSON.stringify(id)}] = function(__t3xExports) {\n${code}\n  };`);
  }

  return `const activate = (() => {
  const __t3xModules = Object.create(null);
  const __t3xCache = Object.create(null);
  function __t3xRequire(id) {
    if (Object.hasOwn(__t3xCache, id)) {
      return __t3xCache[id];
    }
    const modFn = __t3xModules[id];
    if (typeof modFn !== 'function') {
      throw new Error('Missing bundled module: ' + id);
    }
    const exports = {};
    __t3xCache[id] = exports;
    modFn(exports);
    return exports;
  }
${moduleEntries.join('\n')}
  const __t3xEntry = __t3xRequire(${JSON.stringify(entryId)});
  return typeof __t3xEntry.activate === 'function'
    ? __t3xEntry.activate
    : (typeof __t3xEntry.default === 'function' ? __t3xEntry.default : __t3xEntry.default?.activate);
})();`;
}

/**
 * Sidecar-side Extension Host runtime.
 * Loads enabled extensions from ExtensionStore, gates `entries.server` on `"server"`,
 * routes RPC & storage calls over CDP binding, broadcasts AgentStateService snapshots
 * only to `"agent"`-permitted extensions, and supports hot enable/disable/install.
 */
export class ExtensionHost {
  #store;
  #agentStateService;
  #updateChecker;
  #platformUpdateStatus = null;
  #pushToBrowser;
  #registryPath;
  #logger;
  #activeExtensions = new Map();
  #extensionRecords = [];
  #agentUnsubscribe = null;
  #loadSeq = 0;

  constructor({
    store,
    agentStateService = null,
    updateChecker = null,
    platformUpdateStatus = null,
    pushToBrowser = async () => false,
    registryPath = DEFAULT_REGISTRY_PATH,
    logger = console,
  } = {}) {
    if (!store) {
      throw new Error('ExtensionHost requires an ExtensionStore instance');
    }
    this.#store = store;
    this.#agentStateService = agentStateService;
    this.#updateChecker = updateChecker;
    this.#platformUpdateStatus = platformUpdateStatus;
    this.#pushToBrowser = pushToBrowser;
    this.#registryPath = registryPath;
    this.#logger = logger;
  }

  setPlatformUpdateStatus(status) {
    this.#platformUpdateStatus = status ?? null;
  }

  getActiveExtensionIds() {
    return Array.from(this.#activeExtensions.keys());
  }

  getAgentAllowedExtensionIds() {
    const allowed = [];
    for (const [id, entry] of this.#activeExtensions.entries()) {
      if (entry.permissions.has('agent')) {
        allowed.push(id);
      }
    }
    return allowed;
  }

  async readRegistry() {
    try {
      const raw = await fs.readFile(this.#registryPath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed?.extensions) ? parsed.extensions : [];
    } catch (error) {
      this.#logger?.warn?.({
        status: 'DEGRADED',
        component: 'ExtensionHost',
        message: 'Failed to read registry/index.json',
        error: error.message,
      });
      return [];
    }
  }

  async loadAll() {
    await this.disposeAll();
    const [listed, config] = await Promise.all([this.#store.list(), this.#store.loadConfig()]);
    const records = [];

    for (const item of listed) {
      const settings = isPlainObject(config.extensions?.[item.id]?.settings)
        ? { ...config.extensions[item.id].settings }
        : {};

      if (!item.valid || !item.manifest) {
        records.push({
          id: item.id,
          manifest: null,
          enabled: item.enabled,
          linked: item.linked,
          permissions: [],
          settings,
          valid: false,
          error: item.error ?? 'Invalid manifest',
          webSource: null,
          stylesSource: null,
        });
        continue;
      }

      const permissions = new Set(item.manifest.permissions ?? []);
      let webSource = null;
      let stylesSource = null;

      if (item.enabled) {
        if (item.manifest.entries.web) {
          try {
            webSource = await bundleWebEntry(item.manifest.entries.web, item.installPath);
          } catch (error) {
            this.#logger?.warn?.({
              status: 'DEGRADED',
              component: 'ExtensionHost',
              extensionId: item.id,
              message: 'Failed reading extension web entry',
              error: error.message,
            });
          }
        }

        if (item.manifest.entries.styles) {
          try {
            stylesSource = await fs.readFile(
              path.join(item.installPath, item.manifest.entries.styles),
              'utf8',
            );
          } catch (error) {
            this.#logger?.warn?.({
              status: 'DEGRADED',
              component: 'ExtensionHost',
              extensionId: item.id,
              message: 'Failed reading extension styles entry',
              error: error.message,
            });
          }
        }

        const serverState = await this.#activateServerEntry(item, permissions);
        this.#activeExtensions.set(item.id, {
          item,
          permissions,
          ...serverState,
        });
      }

      records.push({
        id: item.id,
        manifest: item.manifest,
        enabled: item.enabled,
        linked: item.linked,
        permissions: item.manifest.permissions,
        settings,
        valid: true,
        webSource,
        stylesSource,
      });
    }

    this.#extensionRecords = records;
    this.#ensureAgentSubscription();
    return records;
  }

  async #activateServerEntry(item, permissions) {
    const rpcHandlers = new Map();
    const disposers = [];

    if (!item.manifest.entries.server) {
      return { rpcHandlers, disposers };
    }

    if (!permissions.has('server')) {
      this.#logger?.warn?.({
        status: 'DEGRADED',
        component: 'ExtensionHost',
        extensionId: item.id,
        message: 'Skipping entries.server because "server" permission is not declared',
      });
      return { rpcHandlers, disposers };
    }

    const serverPath = path.join(item.installPath, item.manifest.entries.server);
    const moduleUrl = `${pathToFileURL(serverPath).href}?v=${++this.#loadSeq}`;

    try {
      const mod = await import(moduleUrl);
      const activate = typeof mod.activate === 'function'
        ? mod.activate
        : (typeof mod.default === 'function' ? mod.default : mod.default?.activate);

      if (typeof activate !== 'function') {
        throw new Error('entries.server must export an activate(t3x) function');
      }

      const t3x = {
        id: item.id,
        manifest: item.manifest,
        permissions: [...permissions],
        storage: permissions.has('storage') ? this.#createStorageApi(item.id) : null,
        agent: permissions.has('agent') && this.#agentStateService
          ? {
              getState: () => this.#agentStateService.getState(),
              subscribe: (listener) => {
                const unsub = this.#agentStateService.subscribe(listener);
                disposers.push(unsub);
                return unsub;
              },
            }
          : null,
        rpc: {
          register: (method, handler) => {
            if (typeof method !== 'string' || !method.trim() || typeof handler !== 'function') {
              throw new Error('rpc.register(method, handler) requires a method name and function');
            }
            rpcHandlers.set(method, handler);
          },
        },
        onDispose: (fn) => {
          if (typeof fn === 'function') {
            disposers.push(fn);
          }
        },
        logger: this.#logger,
      };

      const maybeDisposer = await activate(t3x);
      if (typeof maybeDisposer === 'function') {
        disposers.push(maybeDisposer);
      }
    } catch (error) {
      this.#logger?.warn?.({
        status: 'DEGRADED',
        component: 'ExtensionHost',
        extensionId: item.id,
        message: 'Failed activating extension server backend',
        error: error.message,
      });
    }

    return { rpcHandlers, disposers };
  }

  #createStorageApi(extensionId) {
    return {
      getAll: () => this.#store.readExtensionStorage(extensionId),
      get: async (key, defaultValue = undefined) => {
        const data = await this.#store.readExtensionStorage(extensionId);
        return Object.hasOwn(data, key) ? data[key] : defaultValue;
      },
      set: async (key, value) => {
        const data = await this.#store.readExtensionStorage(extensionId);
        data[key] = value;
        await this.#store.writeExtensionStorage(extensionId, data);
        return value;
      },
      delete: async (key) => {
        const data = await this.#store.readExtensionStorage(extensionId);
        delete data[key];
        await this.#store.writeExtensionStorage(extensionId, data);
      },
    };
  }

  #ensureAgentSubscription() {
    if (this.#agentUnsubscribe) {
      this.#agentUnsubscribe();
      this.#agentUnsubscribe = null;
    }
    if (!this.#agentStateService) {
      return;
    }
    this.#agentUnsubscribe = this.#agentStateService.subscribe((state) => {
      void this.#pushToBrowser({
        type: 'ext:agent:state',
        state,
        allowedExtensionIds: this.getAgentAllowedExtensionIds(),
      });
    });
  }

  async disposeExtension(id) {
    const active = this.#activeExtensions.get(id);
    if (!active) {
      return;
    }
    this.#activeExtensions.delete(id);
    for (const fn of active.disposers) {
      try {
        await fn();
      } catch (error) {
        this.#logger?.warn?.({
          status: 'DEGRADED',
          component: 'ExtensionHost',
          extensionId: id,
          message: 'Error during extension server dispose',
          error: error.message,
        });
      }
    }
  }

  async disposeAll() {
    if (this.#agentUnsubscribe) {
      this.#agentUnsubscribe();
      this.#agentUnsubscribe = null;
    }
    for (const id of [...this.#activeExtensions.keys()]) {
      await this.disposeExtension(id);
    }
  }

  async getSyncPayload() {
    const registry = await this.readRegistry();
    const registryById = new Map(registry.map((entry) => [entry.id, entry]));
    const extensions = this.#extensionRecords.map((rec) => {
      if (!rec.valid || !rec.manifest) {
        return { ...rec, update: null };
      }
      const regEntry = registryById.get(rec.id);
      let update = rec.update ?? null;
      if (!update && regEntry?.version && rec.manifest.version) {
        const currentParsed = parseSemver(rec.manifest.version);
        const latestParsed = parseSemver(regEntry.version);
        if (currentParsed && latestParsed && compareSemver(latestParsed, currentParsed) > 0) {
          update = {
            hasUpdate: true,
            currentVersion: rec.manifest.version,
            latestVersion: regEntry.version,
            repository: regEntry.repository ?? null,
          };
        }
      }
      return { ...rec, update };
    });
    const platformUpdate =
      this.#platformUpdateStatus ?? this.#updateChecker?.getLastResult?.() ?? null;

    return {
      type: 'ext:sync',
      extensions,
      registry,
      platformUpdate,
      agentState: this.#agentStateService ? this.#agentStateService.getState() : null,
      agentAllowedExtensionIds: this.getAgentAllowedExtensionIds(),
    };
  }

  async pushSync() {
    const payload = await this.getSyncPayload();
    return this.#pushToBrowser(payload);
  }

  async #sendRpcResponse(requestId, ok, payload) {
    if (!requestId) {
      return;
    }
    await this.#pushToBrowser(
      ok
        ? { type: 'ext:rpc:response', requestId, ok: true, result: payload }
        : { type: 'ext:rpc:response', requestId, ok: false, error: String(payload) },
    );
  }

  async handleCommand(command) {
    if (!command || typeof command !== 'object') {
      return;
    }

    if (command.type === 'ext:dom:signals') {
      this.#agentStateService?.updateDomSignals(command.signals ?? {});
      return;
    }

    const { requestId } = command;

    try {
      switch (command.type) {
        case 'ext:rpc': {
          const entry = this.#activeExtensions.get(command.extensionId);
          if (!entry) {
            throw new Error(`Extension "${command.extensionId}" is not active`);
          }
          if (!entry.permissions.has('server')) {
            throw new Error(`Extension "${command.extensionId}" lacks "server" permission`);
          }
          const handler = entry.rpcHandlers.get(command.method);
          if (typeof handler !== 'function') {
            throw new Error(`Unknown RPC method "${command.method}" on "${command.extensionId}"`);
          }
          const result = await handler(command.params ?? {});
          await this.#sendRpcResponse(requestId, true, result);
          return;
        }

        case 'ext:storage:get':
        case 'ext:storage:set':
        case 'ext:storage:delete': {
          const entry = this.#activeExtensions.get(command.extensionId);
          if (!entry) {
            throw new Error(`Extension "${command.extensionId}" is not active`);
          }
          if (!entry.permissions.has('storage')) {
            throw new Error(`Extension "${command.extensionId}" lacks "storage" permission`);
          }
          const api = this.#createStorageApi(command.extensionId);
          let result = null;
          if (command.type === 'ext:storage:get') {
            result = await api.get(command.key, command.defaultValue);
          } else if (command.type === 'ext:storage:set') {
            result = await api.set(command.key, command.value);
          } else {
            await api.delete(command.key);
            result = true;
          }
          await this.#sendRpcResponse(requestId, true, result);
          return;
        }

        case 'ext:settings:set': {
          const config = await this.#store.loadConfig();
          if (!config.extensions[command.extensionId]) {
            throw new Error(`Extension "${command.extensionId}" is not installed`);
          }
          const nextSettings = isPlainObject(command.settings) ? command.settings : {};
          config.extensions[command.extensionId] = {
            ...config.extensions[command.extensionId],
            settings: nextSettings,
            updatedAt: new Date().toISOString(),
          };
          await this.#store.saveConfig(config);
          await this.loadAll();
          await this.pushSync();
          await this.#sendRpcResponse(requestId, true, nextSettings);
          return;
        }

        case 'ext:manager:enable': {
          await this.#store.enable(command.extensionId);
          await this.loadAll();
          await this.pushSync();
          await this.#sendRpcResponse(requestId, true, { enabled: true });
          return;
        }

        case 'ext:manager:disable': {
          await this.#store.disable(command.extensionId);
          await this.loadAll();
          await this.pushSync();
          await this.#sendRpcResponse(requestId, true, { enabled: false });
          return;
        }

        case 'ext:manager:install': {
          const installed = await this.#store.install(command.source);
          await this.loadAll();
          await this.pushSync();
          await this.#sendRpcResponse(requestId, true, { id: installed.id });
          return;
        }

        case 'ext:manager:uninstall': {
          await this.#store.uninstall(command.extensionId);
          await this.loadAll();
          await this.pushSync();
          await this.#sendRpcResponse(requestId, true, { uninstalled: true });
          return;
        }

        case 'ext:manager:sync': {
          const syncPayload = await this.getSyncPayload();
          await this.pushSync();
          await this.#sendRpcResponse(requestId, true, syncPayload);
          return;
        }

        default:
          throw new Error(`Unsupported extension host command: ${command.type}`);
      }
    } catch (error) {
      await this.#sendRpcResponse(requestId, false, error.message);
    }
  }
}
