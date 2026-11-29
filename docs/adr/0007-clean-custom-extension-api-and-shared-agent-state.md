---
status: accepted
---

# Clean Custom Extension API with Shared Read-Only Agent State Service

`t3code-ext` defines its own clean, Shadow DOM–isolated Extension API (modeled conceptually on `plugin.json` manifests, explicit `permissions`, and `entries.web` / `entries.styles` / `entries.server`) rather than attempting binary compatibility with `ZiHao256/t3code-extensions`'s macOS `host.React` internals. The Extension Host provides a built-in read-only **Agent State Service** (`host.agent`, gated by the `"agent"` permission) that synthesizes active thread state, provider/model identity, context usage, and subagent states from local T3 Code SQLite storage and DOM signals, while provider-specific deep analytics (such as Antigravity transcript parsing, cost calculation, quota tracking, and unified timeline) remain encapsulated in individual extensions' `entries.server` backends.

## Considered Options
- **Custom ESM/Shadow DOM API + Host-owned Agent State Service (chosen)**: Zero reliance on T3 Code's minified React internals, clean CSS isolation per extension, lightweight frontend-only extensions like `t3ext-desk-pets` get live thread/subagent state without duplicating SQLite readers, and heavy extensions like `t3ext-agy-monitor` can still run Node.js `entries.server` backends over the CDP bridge.
- **Binary-compatible subset of `ZiHao256/t3code-extensions` (`host.React`, T3 atoms)**: Rejected because CDP injection cannot reliably mirror internal React fiber/atom hooks without brittle scraping, and the API surface is larger than needed.
- **Minimal Host with plugin-owned SQLite readers**: Rejected because every extension reacting to thread or subagent state would duplicate `~/.t3/userdata/` SQLite schema coupling and polling.

## Consequences
- Unmodified third-party extensions targeting `ZiHao256/t3code-extensions` are not directly runnable without adaptation.
- Extensions declare `permissions` (`"ui"`, `"agent"`, `"storage"`, `"server"`); the Extension Host gates API injection and `entries.server` loading accordingly and displays permission badges in the Extensions Manager.
- Hot enable/disable in the Extensions Manager invokes each extension's `dispose()` hook to cleanly unmount Shadow DOM roots and release backend listeners without restarting T3 Code.
