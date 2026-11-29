import { AnchorAdapter, AnchorRegistry, DEFAULT_ANCHORS } from './anchor-adapter.mjs';
import { DEFAULT_STREAM_SELECTORS, StreamObserver } from './stream-observer.mjs';

export const DEFAULT_BINDING_NAME = '__t3AgyMonitorSend';
export const DEFAULT_STATE_RECEIVER = '__t3AgyMonitorReceive';

function cloneSafe(value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function evaluateExtensionWebModule(source, documentRef, globalTarget) {
  const transformed = String(source)
    .replace(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*export\s+default\s+function\s+([A-Za-z0-9_$]+)/gm, 'const __t3xDefault = function $1')
    .replace(/^\s*export\s+default\s+/gm, 'const __t3xDefault = ')
    .replace(/^\s*export\s+(?=(?:const|let|var|function|class|async\s+function)\b)/gm, '');

  const factory = new Function(
    'document',
    'window',
    `${transformed}\nreturn typeof activate === 'function' ? activate : (typeof __t3xDefault === 'function' ? __t3xDefault : __t3xDefault?.activate);`,
  );
  return factory(documentRef, globalTarget);
}

/**
 * Browser-side Extension Host runtime injected over CDP.
 * Manages per-extension Shadow DOM roots via shared AnchorRegistry,
 * gates host APIs on declared permissions, routes RPC/storage/settings
 * over the CDP binding, and supports hot enable/disable/uninstall.
 */
export class BrowserExtensionHost {
  #document;
  #MutationObserver;
  #globalTarget;
  #bindingName;
  #stateReceiver;
  #logger;
  #registry;
  #streamObserver;
  #streamSelectors;
  #mountedExtensions = new Map();
  #extensionRecords = [];
  #registryEntries = [];
  #platformUpdate = null;
  #agentState = {
    status: 'idle',
    provider: null,
    model: null,
    threadId: null,
    contextUsageRatio: 0,
    compacting: false,
    subagents: [],
  };
  #pendingRequests = new Map();
  #syncListeners = new Set();
  #requestSeq = 0;
  #surfaceSeq = 0;
  #lastStreamingState = null;

  constructor({
    document = globalThis.document,
    MutationObserver = globalThis.MutationObserver,
    globalTarget = globalThis,
    bindingName = DEFAULT_BINDING_NAME,
    stateReceiver = DEFAULT_STATE_RECEIVER,
    logger = console,
    streamObserver = new StreamObserver(),
    streamSelectors = DEFAULT_STREAM_SELECTORS,
  } = {}) {
    this.#document = document;
    this.#MutationObserver = MutationObserver;
    this.#globalTarget = globalTarget;
    this.#bindingName = bindingName;
    this.#stateReceiver = stateReceiver;
    this.#logger = logger;
    this.#streamObserver = streamObserver;
    this.#streamSelectors = streamSelectors;

    this.#registry = new AnchorRegistry({
      document: this.#document,
      MutationObserver: this.#MutationObserver,
      onMount: (surfaceId, mounted) => {
        for (const ext of this.#mountedExtensions.values()) {
          const surface = ext.surfaces.get(surfaceId);
          if (surface && mounted?.shadowRoot) {
            surface.mountShadow(mounted);
          }
        }
      },
    });
  }

  get registry() {
    return this.#registry;
  }

  get streamObserver() {
    return this.#streamObserver;
  }

  getExtensions() {
    return cloneSafe(this.#extensionRecords);
  }

  getRegistryEntries() {
    return cloneSafe(this.#registryEntries);
  }

  getPlatformUpdate() {
    return cloneSafe(this.#platformUpdate);
  }

  onSync(listener) {
    if (typeof listener !== 'function') {
      throw new Error('BrowserExtensionHost.onSync requires a listener function');
    }
    this.#syncListeners.add(listener);
    return () => {
      this.#syncListeners.delete(listener);
    };
  }

  start() {
    if (this.#globalTarget && this.#stateReceiver) {
      this.#globalTarget[this.#stateReceiver] = (message) => {
        this.receiveMessage(message);
      };
    }

    this.#registry.mountAll();
    this.#registry.observe();
    this.#streamObserver.attach({
      document: this.#document,
      MutationObserver: this.#MutationObserver,
      selectors: this.#streamSelectors,
      onUpdate: (metrics) => {
        if (metrics?.isStreaming !== this.#lastStreamingState) {
          this.#lastStreamingState = Boolean(metrics?.isStreaming);
          this.sendBinding({
            type: 'ext:dom:signals',
            signals: { isStreaming: this.#lastStreamingState },
          });
        }
      },
    });
  }

  destroy() {
    for (const id of [...this.#mountedExtensions.keys()]) {
      this.#unmountExtension(id);
    }
    for (const [, pending] of this.#pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('BrowserExtensionHost destroyed'));
    }
    this.#pendingRequests.clear();
    this.#syncListeners.clear();
    this.#streamObserver.detach?.();
    this.#registry.unmountAll();
    if (this.#globalTarget && this.#stateReceiver) {
      delete this.#globalTarget[this.#stateReceiver];
    }
  }

  sendBinding(payload) {
    const sender = this.#globalTarget?.[this.#bindingName];
    if (typeof sender !== 'function') {
      return false;
    }
    try {
      sender(JSON.stringify(payload));
      return true;
    } catch (error) {
      this.#logger?.warn?.({
        status: 'DEGRADED',
        component: 'BrowserExtensionHost',
        message: 'Failed sending CDP binding command',
        error: error.message,
      });
      return false;
    }
  }

  callBinding(type, payload = {}, timeoutMs = 10000) {
    const requestId = `t3x-${++this.#requestSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingRequests.delete(requestId);
        reject(new Error(`Timed out waiting for ${type} response`));
      }, timeoutMs);

      this.#pendingRequests.set(requestId, { resolve, reject, timer });
      const sent = this.sendBinding({ type, requestId, ...payload });
      if (!sent) {
        clearTimeout(timer);
        this.#pendingRequests.delete(requestId);
        reject(new Error('CDP binding is not available'));
      }
    });
  }

  receiveMessage(message) {
    if (!message || typeof message !== 'object') {
      return;
    }

    if (message.type === 'ext:rpc:response') {
      const pending = this.#pendingRequests.get(message.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.#pendingRequests.delete(message.requestId);
        if (message.ok) {
          pending.resolve(message.result);
        } else {
          pending.reject(new Error(message.error || 'Extension RPC failed'));
        }
      }
      return;
    }

    if (message.type === 'ext:agent:state') {
      if (message.state) {
        this.#agentState = cloneSafe(message.state);
      }
      const allowed = new Set(Array.isArray(message.allowedExtensionIds) ? message.allowedExtensionIds : []);
      for (const [id, ext] of this.#mountedExtensions.entries()) {
        if (!allowed.has(id) || !ext.permissions.has('agent')) {
          continue;
        }
        for (const listener of ext.agentListeners) {
          try {
            listener(cloneSafe(this.#agentState));
          } catch (error) {
            this.#logger?.warn?.({
              status: 'DEGRADED',
              component: 'BrowserExtensionHost',
              extensionId: id,
              message: 'Extension agent listener threw',
              error: error.message,
            });
          }
        }
      }
      return;
    }

    if (message.type === 'ext:sync') {
      this.#handleSync(message);
    }
  }

  #handleSync(message) {
    const nextRecords = Array.isArray(message.extensions) ? message.extensions : [];
    this.#extensionRecords = nextRecords;
    if (Array.isArray(message.registry)) {
      this.#registryEntries = message.registry;
    }
    if ('platformUpdate' in message) {
      this.#platformUpdate = message.platformUpdate ? cloneSafe(message.platformUpdate) : null;
    }
    if (message.agentState) {
      this.#agentState = cloneSafe(message.agentState);
    }

    const nextMap = new Map(nextRecords.map((rec) => [rec.id, rec]));

    for (const [id, mounted] of [...this.#mountedExtensions.entries()]) {
      const next = nextMap.get(id);
      const sourceChanged =
        !next ||
        !next.enabled ||
        !next.valid ||
        next.webSource !== mounted.webSource ||
        next.stylesSource !== mounted.stylesSource;

      if (sourceChanged) {
        this.#unmountExtension(id);
      } else {
        mounted.settings = cloneSafe(next.settings ?? {});
        for (const cb of mounted.settingsListeners) {
          try {
            cb(cloneSafe(mounted.settings));
          } catch {
            // ignore
          }
        }
      }
    }

    for (const rec of nextRecords) {
      if (!rec.enabled || !rec.valid || !rec.webSource) {
        continue;
      }
      if (!this.#mountedExtensions.has(rec.id)) {
        this.#mountExtension(rec);
      }
    }

    for (const listener of this.#syncListeners) {
      try {
        listener({
          extensions: this.getExtensions(),
          registry: this.getRegistryEntries(),
        });
      } catch {
        // ignore
      }
    }
  }

  #mountExtension(rec) {
    const permissions = new Set(Array.isArray(rec.permissions) ? rec.permissions : []);
    const state = {
      id: rec.id,
      manifest: rec.manifest,
      permissions,
      webSource: rec.webSource,
      stylesSource: rec.stylesSource ?? '',
      settings: cloneSafe(rec.settings ?? {}),
      surfaces: new Map(),
      disposers: [],
      agentListeners: new Set(),
      settingsListeners: new Set(),
    };

    const hostApi = this.#createExtensionHostApi(state);
    this.#mountedExtensions.set(rec.id, state);

    try {
      const activate = evaluateExtensionWebModule(rec.webSource, this.#document, this.#globalTarget);
      if (typeof activate === 'function') {
        const maybeDispose = activate(hostApi);
        if (typeof maybeDispose === 'function') {
          state.disposers.push(maybeDispose);
        }
      }
    } catch (error) {
      this.#logger?.warn?.({
        status: 'DEGRADED',
        component: 'BrowserExtensionHost',
        extensionId: rec.id,
        message: 'Failed activating extension web entry',
        error: error.message,
      });
    }
  }

  #unmountExtension(id) {
    const state = this.#mountedExtensions.get(id);
    if (!state) {
      return;
    }
    this.#mountedExtensions.delete(id);

    for (const fn of state.disposers) {
      try {
        fn();
      } catch (error) {
        this.#logger?.warn?.({
          status: 'DEGRADED',
          component: 'BrowserExtensionHost',
          extensionId: id,
          message: 'Error during extension dispose',
          error: error.message,
        });
      }
    }

    for (const surfaceId of state.surfaces.keys()) {
      this.#registry.unregister(surfaceId);
    }
    state.surfaces.clear();
    state.agentListeners.clear();
    state.settingsListeners.clear();
  }

  #createExtensionHostApi(state) {
    const { id, manifest, permissions } = state;

    const register = (anchorName, renderFn) => {
      if (!permissions.has('ui')) {
        throw new Error(`Extension "${id}" lacks "ui" permission`);
      }
      if (typeof renderFn !== 'function') {
        throw new Error('host.register(anchor, renderFn) requires a render function');
      }
      const selectors = Array.isArray(anchorName)
        ? anchorName
        : (DEFAULT_ANCHORS[anchorName] ?? []);
      if (selectors.length === 0) {
        throw new Error(`Unknown mount anchor "${String(anchorName)}"`);
      }

      const surfaceId = `${id}::${String(anchorName)}::${++this.#surfaceSeq}`;
      const adapter = new AnchorAdapter({
        surfaceId,
        selectors,
        hostTag: 't3x-ext-surface',
        document: this.#document,
        logger: this.#logger,
      });

      let rendered = false;
      const mountShadow = (mounted) => {
        if (!mounted?.shadowRoot || !mounted?.host) {
          return;
        }
        mounted.host.setAttribute('data-t3x-ext', id);
        mounted.host.setAttribute('data-t3x-anchor', String(anchorName));
        mounted.host.setAttribute('data-t3x-surface', surfaceId);
        if (rendered && mounted.shadowRoot.children?.length > 0) {
          return;
        }
        rendered = true;
        if (state.stylesSource) {
          const styleEl = this.#document.createElement('style');
          styleEl.textContent = state.stylesSource;
          mounted.shadowRoot.appendChild(styleEl);
        }
        const root = this.#document.createElement('div');
        root.setAttribute('data-t3x-root', id);
        mounted.shadowRoot.appendChild(root);

        const maybeCleanup = renderFn({
          shadowRoot: mounted.shadowRoot,
          root,
          anchor: mounted.anchor,
          host: api,
        });
        if (typeof maybeCleanup === 'function') {
          state.disposers.push(maybeCleanup);
        }
      };

      state.surfaces.set(surfaceId, { adapter, mountShadow });
      this.#registry.register(adapter);
      const mounted = adapter.mount();
      if (mounted) {
        mountShadow(mounted);
      }

      return {
        dispose: () => {
          state.surfaces.delete(surfaceId);
          this.#registry.unregister(surfaceId);
        },
      };
    };

    const storage = permissions.has('storage')
      ? {
          get: (key, defaultValue = undefined) =>
            this.callBinding('ext:storage:get', { extensionId: id, key, defaultValue }),
          set: (key, value) =>
            this.callBinding('ext:storage:set', { extensionId: id, key, value }),
          delete: (key) =>
            this.callBinding('ext:storage:delete', { extensionId: id, key }),
        }
      : null;

    const settings = {
      get: (key, defaultValue = undefined) =>
        Object.hasOwn(state.settings, key) ? cloneSafe(state.settings[key]) : defaultValue,
      getAll: () => cloneSafe(state.settings),
      set: async (keyOrObj, value) => {
        const next = typeof keyOrObj === 'string'
          ? { ...state.settings, [keyOrObj]: value }
          : (keyOrObj && typeof keyOrObj === 'object' ? { ...keyOrObj } : {});
        state.settings = cloneSafe(next);
        return this.callBinding('ext:settings:set', { extensionId: id, settings: next });
      },
      onChange: (cb) => {
        if (typeof cb !== 'function') {
          throw new Error('host.settings.onChange requires a function');
        }
        state.settingsListeners.add(cb);
        return () => state.settingsListeners.delete(cb);
      },
    };

    const contextMenu = permissions.has('ui')
      ? {
          show: ({ x = 0, y = 0, items = [] } = {}) => this.#showContextMenu({ x, y, items }),
        }
      : null;

    const agent = permissions.has('agent')
      ? {
          getState: () => cloneSafe(this.#agentState),
          subscribe: (cb) => {
            if (typeof cb !== 'function') {
              throw new Error('host.agent.subscribe requires a function');
            }
            state.agentListeners.add(cb);
            return () => state.agentListeners.delete(cb);
          },
        }
      : null;

    const server = permissions.has('server')
      ? {
          call: (method, params = {}) =>
            this.callBinding('ext:rpc', { extensionId: id, method, params }),
        }
      : null;

    const api = {
      id,
      manifest: cloneSafe(manifest),
      permissions: [...permissions],
      register,
      storage,
      settings,
      contextMenu,
      agent,
      server,
      onDispose: (fn) => {
        if (typeof fn === 'function') {
          state.disposers.push(fn);
        }
      },
    };

    return api;
  }

  #showContextMenu({ x, y, items }) {
    if (!this.#document?.body) {
      return () => {};
    }
    const existing = this.#document.querySelector?.('[data-t3x-context-menu]');
    if (existing) {
      existing.remove();
    }

    const host = this.#document.createElement('t3x-context-menu');
    host.setAttribute('data-t3x-context-menu', 'true');
    host.setAttribute('data-t3x-surface', 'context-menu');
    const shadow = host.attachShadow({ mode: 'open' });

    const style = this.#document.createElement('style');
    style.textContent = `
      .menu {
        position: fixed;
        left: ${Math.max(0, Number(x) || 0)}px;
        top: ${Math.max(0, Number(y) || 0)}px;
        z-index: 2147483647;
        min-width: 160px;
        background: #18181b;
        color: #f4f4f5;
        border: 1px solid #3f3f46;
        border-radius: 8px;
        padding: 4px;
        box-shadow: 0 8px 24px rgba(0,0,0,0.45);
        font-family: system-ui, sans-serif;
        font-size: 12px;
      }
      .item {
        display: block;
        width: 100%;
        text-align: left;
        background: transparent;
        color: inherit;
        border: none;
        border-radius: 6px;
        padding: 6px 10px;
        cursor: pointer;
      }
      .item:hover { background: #27272a; }
    `;
    shadow.appendChild(style);

    const menu = this.#document.createElement('div');
    menu.className = 'menu';

    const close = () => {
      host.remove();
      this.#document.removeEventListener?.('click', onDocClick);
      this.#document.removeEventListener?.('keydown', onKeyDown);
    };

    const onDocClick = () => close();
    const onKeyDown = (event) => {
      if (event?.key === 'Escape') close();
    };

    for (const item of Array.isArray(items) ? items : []) {
      const btn = this.#document.createElement('button');
      btn.className = 'item';
      btn.textContent = String(item?.label ?? '');
      btn.addEventListener('click', (event) => {
        event?.stopPropagation?.();
        close();
        if (typeof item?.onSelect === 'function') {
          item.onSelect();
        }
      });
      menu.appendChild(btn);
    }

    shadow.appendChild(menu);
    this.#document.body.appendChild(host);
    this.#document.addEventListener?.('click', onDocClick);
    this.#document.addEventListener?.('keydown', onKeyDown);
    return close;
  }
}
