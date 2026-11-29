import { AgentStateService } from './agent/agent-state-service.mjs';
import { T3StateReader } from './data/index.mjs';
import { ExtensionHost } from './extensions/host.mjs';
import { ExtensionStore, resolveExtensionStoreDir } from './extensions/store.mjs';
import { buildOverlayScript } from './overlay/index.mjs';
import { Sidecar } from './sidecar/index.mjs';
import { UpdateChecker } from './updater/index.mjs';

/**
 * Sidecar composition root connecting ExtensionStore, T3StateReader,
 * AgentStateService, ExtensionHost, UpdateChecker, and Sidecar.
 */
export function createApp({
  port = 9222,
  host,
  threadId = null,
  storeDir = resolveExtensionStoreDir(),
  dbPath,
  providersDir,
  registryPath,
  currentVersion = '0.1.0',
  updateCheckMode = 'auto',
  pollIntervalMs = 2000,
  getOverlayScript = () => buildOverlayScript(),
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  SidecarClass = Sidecar,
  logger = console,
} = {}) {
  const store = new ExtensionStore({ baseDir: storeDir, logger });
  const stateReader = new T3StateReader({ dbPath, providersDir, logger });
  const agentStateService = new AgentStateService({ stateReader, threadId, logger });
  const updateChecker = new UpdateChecker({
    currentVersion,
    mode: updateCheckMode,
    fetchImpl,
    logger,
  });

  let sidecar = null;
  let pollTimer = null;

  const extensionHost = new ExtensionHost({
    store,
    agentStateService,
    updateChecker,
    registryPath,
    pushToBrowser: async (payload) => {
      if (!sidecar) {
        return false;
      }
      return sidecar.pushState(payload);
    },
    logger,
  });

  sidecar = new SidecarClass({
    host,
    port,
    getOverlayScript,
    onCommand: (command) => extensionHost.handleCommand(command),
    fetchImpl,
    WebSocketImpl,
    logger,
  });

  sidecar.on('connected', () => {
    void (async () => {
      await extensionHost.pushSync();
      await agentStateService.refresh();
    })();
  });

  async function refresh() {
    await agentStateService.refresh();
    return {
      agentState: agentStateService.getState(),
      activeExtensions: extensionHost.getActiveExtensionIds(),
    };
  }

  async function start() {
    await extensionHost.loadAll();
    void updateChecker.checkOnStartup().then((result) => {
      extensionHost.setPlatformUpdateStatus(result);
      void extensionHost.pushSync();
    });
    await sidecar.start();

    if (pollIntervalMs > 0 && pollTimer === null) {
      pollTimer = setInterval(() => {
        void agentStateService.refresh();
      }, pollIntervalMs);
    }
  }

  async function stop() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    await sidecar.stop();
    await extensionHost.disposeAll();
  }

  return {
    store,
    stateReader,
    agentStateService,
    extensionHost,
    updateChecker,
    sidecar,
    refresh,
    start,
    stop,
  };
}
