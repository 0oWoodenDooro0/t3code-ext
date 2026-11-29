import { AnchorAdapter, DEFAULT_ANCHORS } from './anchor-adapter.mjs';

const MANAGER_SURFACE_ID = '__t3x_extensions_manager__';

const MANAGER_CSS = `
  :host {
    display: inline-flex;
    align-items: center;
    position: relative;
    font-family: system-ui, -apple-system, sans-serif;
    font-size: 12px;
    color: #e4e4e7;
  }
  .t3x-trigger {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 6px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(24, 24, 27, 0.85);
    color: #f4f4f5;
    cursor: pointer;
    font-size: 12px;
  }
  .t3x-trigger:hover { background: rgba(39, 39, 42, 0.95); }
  .t3x-panel {
    position: fixed;
    top: 48px;
    right: 16px;
    width: 420px;
    max-width: calc(100vw - 32px);
    max-height: 75vh;
    overflow-y: auto;
    z-index: 2147483646;
    background: #18181b;
    border: 1px solid #3f3f46;
    border-radius: 10px;
    padding: 12px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
  }
  .t3x-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 10px;
  }
  .t3x-tabs { display: flex; gap: 6px; margin-bottom: 10px; }
  .t3x-tab, .t3x-btn {
    padding: 4px 8px;
    border-radius: 6px;
    border: 1px solid #3f3f46;
    background: #27272a;
    color: #f4f4f5;
    cursor: pointer;
    font-size: 11px;
  }
  .t3x-tab.active { background: #3b82f6; border-color: #3b82f6; }
  .t3x-install-row { display: flex; gap: 6px; margin-bottom: 10px; }
  .t3x-input, .t3x-textarea {
    flex: 1;
    background: #09090b;
    color: #f4f4f5;
    border: 1px solid #3f3f46;
    border-radius: 6px;
    padding: 5px 8px;
    font-size: 11px;
    font-family: inherit;
  }
  .t3x-textarea { width: 100%; min-height: 70px; font-family: monospace; box-sizing: border-box; }
  .t3x-card {
    border: 1px solid #27272a;
    border-radius: 8px;
    padding: 8px;
    margin-bottom: 8px;
    background: #111114;
  }
  .t3x-card-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .t3x-badges { display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0; }
  .t3x-badge {
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    background: #27272a;
    color: #a1a1aa;
  }
  .t3x-actions { display: flex; gap: 6px; margin-top: 6px; }
  .t3x-status { font-size: 11px; color: #a1a1aa; margin-bottom: 8px; }
`;

/**
 * Built-in Shadow DOM Extensions Manager panel mounted on the Host App header.
 */
export class ExtensionsManager {
  #browserHost;
  #document;
  #adapter = null;
  #shadowRoot = null;
  #isOpen = false;
  #activeTab = 'installed';
  #editingSettingsId = null;
  #statusMessage = '';
  #unsubscribeSync = null;

  constructor({ browserHost, document = globalThis.document } = {}) {
    if (!browserHost) {
      throw new Error('ExtensionsManager requires a BrowserExtensionHost instance');
    }
    this.#browserHost = browserHost;
    this.#document = document;
  }

  mount() {
    if (!this.#adapter) {
      this.#adapter = new AnchorAdapter({
        surfaceId: MANAGER_SURFACE_ID,
        selectors: DEFAULT_ANCHORS.header,
        hostTag: 't3x-extensions-manager',
        document: this.#document,
      });
      this.#browserHost.registry.register(this.#adapter);
    }

    const mounted = this.#adapter.mount();
    if (mounted?.host) {
      mounted.host.setAttribute('data-t3x-surface', MANAGER_SURFACE_ID);
      this.#shadowRoot = mounted.shadowRoot;
      this.render();
    }

    if (!this.#unsubscribeSync) {
      this.#unsubscribeSync = this.#browserHost.onSync(() => {
        if (this.#adapter?.isMounted) {
          this.#shadowRoot = this.#adapter.shadowRoot;
          this.render();
        }
      });
    }
  }

  destroy() {
    if (this.#unsubscribeSync) {
      this.#unsubscribeSync();
      this.#unsubscribeSync = null;
    }
    if (this.#adapter) {
      this.#browserHost.registry.unregister(MANAGER_SURFACE_ID);
      this.#adapter = null;
    }
    this.#shadowRoot = null;
  }

  #el(tag, attrs = {}, text = null) {
    const node = this.#document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'className') {
        node.className = v;
      } else if (v !== undefined && v !== null) {
        node.setAttribute(k, String(v));
      }
    }
    if (text !== null) {
      node.textContent = String(text);
    }
    return node;
  }

  #clearShadowRoot() {
    if (!this.#shadowRoot) return;
    while (this.#shadowRoot.children?.length > 0) {
      this.#shadowRoot.children[0].remove();
    }
  }

  async #runAction(fn) {
    try {
      this.#statusMessage = '';
      await fn();
    } catch (error) {
      this.#statusMessage = error?.message ?? String(error);
      this.render();
    }
  }

  render() {
    if (!this.#shadowRoot) {
      return;
    }
    this.#clearShadowRoot();

    const style = this.#el('style', {}, MANAGER_CSS);
    this.#shadowRoot.appendChild(style);

    const extensions = this.#browserHost.getExtensions();
    const platformUpdate = this.#browserHost.getPlatformUpdate?.() ?? null;
    const hasUpdates =
      Boolean(platformUpdate?.hasUpdate) || extensions.some((e) => Boolean(e.update?.hasUpdate));
    const enabledCount = extensions.filter((e) => e.enabled).length;

    const trigger = this.#el(
      'button',
      {
        className: 't3x-trigger',
        'data-t3x-toggle-manager': 'true',
        ...(hasUpdates ? { 'data-t3x-has-updates': 'true' } : {}),
      },
      `Extensions (${enabledCount}/${extensions.length})${hasUpdates ? ' • Update' : ''}`,
    );
    trigger.addEventListener('click', () => {
      this.#isOpen = !this.#isOpen;
      this.render();
    });
    this.#shadowRoot.appendChild(trigger);

    if (!this.#isOpen) {
      return;
    }

    const panel = this.#el('div', { className: 't3x-panel', 'data-t3x-manager-panel': 'true' });

    const header = this.#el('div', { className: 't3x-header' });
    header.appendChild(this.#el('strong', {}, 't3code-ext Extensions Manager'));
    const closeBtn = this.#el('button', { className: 't3x-btn' }, 'Close');
    closeBtn.addEventListener('click', () => {
      this.#isOpen = false;
      this.render();
    });
    header.appendChild(closeBtn);
    panel.appendChild(header);

    const tabs = this.#el('div', { className: 't3x-tabs' });
    const installedTab = this.#el(
      'button',
      {
        className: `t3x-tab ${this.#activeTab === 'installed' ? 'active' : ''}`,
        'data-t3x-tab': 'installed',
      },
      `Installed (${extensions.length})`,
    );
    installedTab.addEventListener('click', () => {
      this.#activeTab = 'installed';
      this.render();
    });

    const registry = this.#browserHost.getRegistryEntries();
    const registryTab = this.#el(
      'button',
      {
        className: `t3x-tab ${this.#activeTab === 'registry' ? 'active' : ''}`,
        'data-t3x-tab': 'registry',
      },
      `Registry (${registry.length})`,
    );
    registryTab.addEventListener('click', () => {
      this.#activeTab = 'registry';
      this.render();
    });
    tabs.appendChild(installedTab);
    tabs.appendChild(registryTab);
    panel.appendChild(tabs);

    const installRow = this.#el('div', { className: 't3x-install-row' });
    const installInput = this.#el('input', {
      className: 't3x-input',
      placeholder: 'GitHub URL or local path...',
      'data-t3x-install-input': 'true',
    });
    const installBtn = this.#el(
      'button',
      { className: 't3x-btn', 'data-t3x-install-btn': 'true' },
      'Install',
    );
    installBtn.addEventListener('click', () => {
      const source = String(installInput.value ?? '').trim();
      if (!source) return;
      void this.#runAction(() =>
        this.#browserHost.callBinding('ext:manager:install', { source }),
      );
    });
    installRow.appendChild(installInput);
    installRow.appendChild(installBtn);
    panel.appendChild(installRow);

    if (platformUpdate?.hasUpdate) {
      const updateCard = this.#el('div', {
        className: 't3x-card',
        'data-t3x-platform-update': 'true',
      });
      updateCard.appendChild(
        this.#el('strong', {}, `Platform Update Available: v${platformUpdate.latestVersion}`),
      );
      const details = [
        platformUpdate.currentVersion ? `Current: v${platformUpdate.currentVersion}` : null,
        platformUpdate.updateCommand ? `Run: ${platformUpdate.updateCommand}` : null,
      ]
        .filter(Boolean)
        .join(' · ');
      if (details) {
        updateCard.appendChild(this.#el('div', { className: 't3x-status' }, details));
      }
      panel.appendChild(updateCard);
    }

    if (this.#statusMessage) {
      panel.appendChild(this.#el('div', { className: 't3x-status' }, this.#statusMessage));
    }

    if (this.#activeTab === 'installed') {
      this.#renderInstalledList(panel, extensions);
    } else {
      this.#renderRegistryList(panel, registry, extensions);
    }

    this.#shadowRoot.appendChild(panel);
  }

  #renderInstalledList(panel, extensions) {
    if (extensions.length === 0) {
      panel.appendChild(this.#el('div', { className: 't3x-status' }, 'No extensions installed.'));
      return;
    }

    for (const ext of extensions) {
      const card = this.#el('div', { className: 't3x-card', 'data-t3x-ext-card': ext.id });
      const top = this.#el('div', { className: 't3x-card-top' });
      const title = ext.manifest?.name ? `${ext.manifest.name} (${ext.manifest.version})` : ext.id;
      top.appendChild(this.#el('strong', {}, title));

      const toggleBtn = this.#el(
        'button',
        { className: 't3x-btn', 'data-t3x-action': 'toggle' },
        ext.enabled ? 'Disable' : 'Enable',
      );
      toggleBtn.addEventListener('click', () => {
        const type = ext.enabled ? 'ext:manager:disable' : 'ext:manager:enable';
        void this.#runAction(() =>
          this.#browserHost.callBinding(type, { extensionId: ext.id }),
        );
      });
      top.appendChild(toggleBtn);
      card.appendChild(top);

      if (ext.manifest?.description) {
        card.appendChild(this.#el('div', { className: 't3x-status' }, ext.manifest.description));
      }

      const badges = this.#el('div', { className: 't3x-badges' });
      for (const perm of ext.permissions ?? []) {
        badges.appendChild(this.#el('span', { className: 't3x-badge', 'data-t3x-perm-badge': perm }, perm));
      }
      if (ext.linked) {
        badges.appendChild(this.#el('span', { className: 't3x-badge' }, 'linked'));
      }
      if (ext.update?.hasUpdate) {
        badges.appendChild(
          this.#el(
            'span',
            { className: 't3x-badge', 'data-t3x-update-badge': ext.id },
            `update: v${ext.update.latestVersion}`,
          ),
        );
      }
      card.appendChild(badges);

      const actions = this.#el('div', { className: 't3x-actions' });
      const settingsBtn = this.#el(
        'button',
        { className: 't3x-btn', 'data-t3x-action': 'settings' },
        this.#editingSettingsId === ext.id ? 'Hide Settings' : 'Settings',
      );
      settingsBtn.addEventListener('click', () => {
        this.#editingSettingsId = this.#editingSettingsId === ext.id ? null : ext.id;
        this.render();
      });
      actions.appendChild(settingsBtn);

      const uninstallBtn = this.#el(
        'button',
        { className: 't3x-btn', 'data-t3x-action': 'uninstall' },
        'Uninstall',
      );
      uninstallBtn.addEventListener('click', () => {
        void this.#runAction(() =>
          this.#browserHost.callBinding('ext:manager:uninstall', { extensionId: ext.id }),
        );
      });
      actions.appendChild(uninstallBtn);
      card.appendChild(actions);

      if (this.#editingSettingsId === ext.id) {
        const settingsWrap = this.#el('div', { style: 'margin-top:8px;' });
        const textarea = this.#el('textarea', {
          className: 't3x-textarea',
          'data-t3x-settings-input': ext.id,
        });
        textarea.value = JSON.stringify(ext.settings ?? {}, null, 2);
        settingsWrap.appendChild(textarea);

        const saveBtn = this.#el(
          'button',
          { className: 't3x-btn', 'data-t3x-save-settings': ext.id },
          'Save Settings',
        );
        saveBtn.addEventListener('click', () => {
          void this.#runAction(async () => {
            const parsed = JSON.parse(String(textarea.value || '{}'));
            await this.#browserHost.callBinding('ext:settings:set', {
              extensionId: ext.id,
              settings: parsed,
            });
            this.#editingSettingsId = null;
          });
        });
        settingsWrap.appendChild(saveBtn);
        card.appendChild(settingsWrap);
      }

      panel.appendChild(card);
    }
  }

  #renderRegistryList(panel, registry, installed) {
    const installedIds = new Set(installed.map((e) => e.id));
    if (registry.length === 0) {
      panel.appendChild(this.#el('div', { className: 't3x-status' }, 'Registry is empty.'));
      return;
    }

    for (const entry of registry) {
      const card = this.#el('div', { className: 't3x-card' });
      const top = this.#el('div', { className: 't3x-card-top' });
      top.appendChild(this.#el('strong', {}, `${entry.name} (${entry.version})`));

      const isInstalled = installedIds.has(entry.id);
      const btn = this.#el(
        'button',
        {
          className: 't3x-btn',
          'data-t3x-registry-install': entry.id,
        },
        isInstalled ? 'Reinstall' : 'Install',
      );
      btn.addEventListener('click', () => {
        void this.#runAction(() =>
          this.#browserHost.callBinding('ext:manager:install', { source: entry.repository }),
        );
      });
      top.appendChild(btn);
      card.appendChild(top);

      if (entry.description) {
        card.appendChild(this.#el('div', { className: 't3x-status' }, entry.description));
      }

      const badges = this.#el('div', { className: 't3x-badges' });
      for (const perm of entry.permissions ?? []) {
        badges.appendChild(this.#el('span', { className: 't3x-badge' }, perm));
      }
      card.appendChild(badges);
      panel.appendChild(card);
    }
  }
}
