import { BrowserExtensionHost } from './browser-host.mjs';
import { ExtensionsManager } from './extensions-manager.mjs';

/**
 * Create and start the BrowserExtensionHost + built-in ExtensionsManager panel.
 */
export function installExtensionHostRuntime(options = {}) {
  const browserHost = new BrowserExtensionHost(options);
  browserHost.start();
  const manager = new ExtensionsManager({
    browserHost,
    document: options.document ?? globalThis.document,
  });
  manager.mount();
  return {
    browserHost,
    manager,
    registry: browserHost.registry,
    destroy() {
      manager.destroy();
      browserHost.destroy();
    },
  };
}

export {
  AnchorAdapter,
  AnchorRegistry,
  DEFAULT_ANCHORS,
  DEFAULT_SURFACE_ANCHORS,
} from './anchor-adapter.mjs';
export { StreamObserver, DEFAULT_STREAM_SELECTORS } from './stream-observer.mjs';
export {
  BrowserExtensionHost,
  DEFAULT_BINDING_NAME,
  DEFAULT_STATE_RECEIVER,
} from './browser-host.mjs';
export { ExtensionsManager } from './extensions-manager.mjs';
export { buildOverlayScript } from './bundle.mjs';
