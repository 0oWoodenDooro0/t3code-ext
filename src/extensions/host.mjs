import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_REGISTRY_PATH = new URL('../../registry/index.json', import.meta.url);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
    pushToBrowser = async () => false,
    registryPath = DEFAULT_REGISTRY_PATH,
    logger = console,
  } = {}) {
    if (!store) {
      throw new Error('ExtensionHost requires an ExtensionStore instance');
    }
    this.#store = store;
    this.#agentStateService = agentStateService;
    this.#pushToBrowser = pushToBrowser;
    this.#registryPath = registryPath;
    this.#logger = logger;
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
            webSource = await fs.readFile(
              path.join(item.installPath, item.manifest.entries.web),
              'utf8',
            );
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
    return {
      type: 'ext:sync',
      extensions: this.#extensionRecords,
      registry,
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
