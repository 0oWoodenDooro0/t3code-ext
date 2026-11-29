# t3code-ext

**Non-invasive Extension Host platform for T3 Code Desktop** over Chrome DevTools Protocol (CDP).

`t3code-ext` attaches to a running T3 Code Desktop instance via CDP (`--remote-debugging-port=9222`), injects an isolated Shadow DOM `BrowserExtensionHost` + `ExtensionsManager` panel, runs permission-gated Node.js Extension Backends (`entries.server`), and exposes a shared read-only `AgentStateService` (`host.agent`)—without modifying `/opt/t3code-bin/resources/app.asar`.

- **Zero runtime dependencies**: Pure Node.js (`>= 22.0.0`) ESM using built-in `node:sqlite` and `node:test`.
- **Permission-gated**: Extension capabilities (`ui`, `agent`, `storage`, `server`) are strictly gated on `plugin.json` declarations.
- **Hot toggle**: Enable, disable, or install extensions from the in-app **Extensions Manager** without restarting T3 Code Desktop.

---

## Quick Start

### One-Line Install (Linux)

Install `t3code-ext` CLI (`~/.local/bin/t3code-ext`) and both first-party extensions (`t3ext-agy-monitor` and `t3ext-desk-pets`):

```bash
curl -fsSL https://raw.githubusercontent.com/0oWoodenDooro0/t3code-ext/main/install.sh | bash
```

Optional flags (when running locally via `./install.sh`):
- `./install.sh --systemd` — also install and enable `t3code-ext.service` (`systemd --user`)
- `./install.sh --local .` — install from the current local checkout
- `./install.sh --no-extensions` — install only the `t3code-ext` host

### Manual Run

1. Launch T3 Code Desktop with CDP enabled:

```bash
t3code --remote-debugging-port=9222
```

2. Install or run `t3code-ext`:

```bash
# Install an extension from the Registry or a Git URL / local path
node ./src/cli.mjs install https://github.com/0oWoodenDooro0/t3ext-desk-pets.git

# Start the CDP Sidecar
node ./src/cli.mjs start --port 9222
```

Or install globally (`npm install -g .`) and run `t3code-ext start`.

---

## CLI Commands

```text
t3code-ext [command] [options]

Commands:
  start [--port <1-65535>]   Start the CDP Sidecar (default)
  install <path|git-url>     Install an extension from a local path or git URL
  link <local-path>          Symlink a local extension checkout for development
  uninstall <id>             Uninstall an extension and remove its storage
  enable <id>                Enable an installed extension
  disable <id>               Disable an installed extension
  list                       List installed extensions

Options:
  --port <n>                 CDP debugging port (env: T3_CDP_PORT, default: 9222)
  -h, --help                 Show this help message
```

Extension config, installed/linked packages, and per-extension JSON storage live under `${XDG_CONFIG_HOME:-~/.config}/t3code-ext/`:

- `config.json` — enabled state & per-extension settings
- `plugins/<id>/` — installed or symlinked extension packages
- `storage/<id>.json` — persistent per-extension JSON storage

---

## Extensions Manager

Once attached, `t3code-ext` mounts an **Extensions** button in the T3 Code header. Opening the Shadow DOM **Extensions Manager** panel lets you:

- Toggle installed extensions on/off with hot `dispose()` and Shadow DOM unmounting (no T3 Code restart).
- Inspect declared **Permission** badges (`ui`, `agent`, `storage`, `server`).
- Edit per-extension **Settings** JSON in-place.
- Install extensions by GitHub URL or local path, or browse the built-in [`registry/index.json`](registry/index.json) catalog.

---

## Writing Extensions (`plugin.json` & Host API)

Every extension is a directory containing a `plugin.json` manifest:

```json
{
  "id": "my-extension",
  "apiVersion": 1,
  "name": "My Extension",
  "version": "0.1.0",
  "description": "Example t3code-ext extension",
  "author": "Your Name",
  "license": "MIT",
  "permissions": ["ui", "agent", "storage", "server"],
  "entries": {
    "web": "web.mjs",
    "styles": "styles.css",
    "server": "server.mjs"
  },
  "assets": []
}
```

### Manifest Rules

- `id`: slug matching `^[a-z0-9][a-z0-9-]{0,63}$`
- `apiVersion`: `1`
- `permissions`: subset of `["ui", "agent", "storage", "server"]`
- `entries`: at least one of `web`, `styles`, `server` (relative paths inside the extension root; path traversal and symlink escapes are rejected)

### Frontend Entry (`entries.web`)

Export an `activate(host)` function:

```js
export function activate(host) {
  // Requires "ui" permission
  const surface = host.register('composer', ({ root, shadowRoot, anchor }) => {
    const el = document.createElement('div');
    el.textContent = 'Hello from my extension!';
    root.appendChild(el);
  });

  // Requires "agent" permission
  const unsubscribe = host.agent?.subscribe((state) => {
    // state: { status, provider, model, threadId, contextUsageRatio, compacting, subagents }
    console.log(state.status, state.provider, state.model);
  });

  host.onDispose(() => {
    unsubscribe?.();
    surface.dispose();
  });
}
```

#### Available Mount Anchors (`host.register(anchor, renderFn)`)

- `composer` — composer input container
- `header` — thread/app header bar
- `chatOverlay` — message list / active turn overlay
- `toolbar` — composer toolbar
- `rightDrawer` — right-side drawer / workspace container

#### `host` APIs

- `host.register(anchor, renderFn)` *(requires `"ui"`)* — mounts an isolated Shadow DOM root on the anchor.
- `host.contextMenu.show({ x, y, items })` *(requires `"ui"`)* — renders a Shadow DOM context menu.
- `host.agent.getState()` / `host.agent.subscribe(cb)` *(requires `"agent"`)* — receives `AgentStateService` snapshots.
- `host.storage.get(key, defaultValue)` / `set(key, value)` / `delete(key)` *(requires `"storage"`)* — persists JSON data in `storage/<id>.json`.
- `host.settings.get(key, defaultValue)` / `getAll()` / `set(settings)` / `onChange(cb)` — reads/writes per-extension settings in `config.json`.
- `host.server.call(method, params)` *(requires `"server"`)* — invokes an RPC method on `entries.server` over the CDP bridge.
- `host.onDispose(fn)` — registers cleanup called on hot disable/uninstall.

### Backend Entry (`entries.server`, requires `"server"`)

Export an `activate(t3x)` function running in the Node.js Sidecar:

```js
export function activate(t3x) {
  t3x.rpc.register('ping', async (params) => {
    return { pong: true, params };
  });

  t3x.onDispose(() => {
    // Clean up watchers or timers
  });
}
```

---

## Running as a `systemd` User Service (Linux)

Create `~/.config/systemd/user/t3code-ext.service`:

```ini
[Unit]
Description=t3code-ext CDP Extension Host Sidecar
After=graphical-session.target

[Service]
ExecStart=/usr/bin/env t3code-ext start --port 9222
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
```

Enable and start it:

```bash
systemctl --user daemon-reload
systemctl --user enable --now t3code-ext.service
```

---

## License

[MIT](LICENSE)
