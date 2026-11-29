---
status: accepted
---

# Multi-Repo Extension Platform Topology

We evolve the existing `T3AgyMonitor` repository into **`t3code-ext`**, a standalone non-invasive Extension Host platform for T3 Code Desktop (reaffirming ADR-0001's attach-only CDP Sidecar over `app.asar` patching for cross-version resilience on Linux), and split first-party extensions into separate repositories: **`t3ext-agy-monitor`** (migrating all six existing monitor surfaces and Antigravity data engine) and **`t3ext-desk-pets`** (an original MIT-licensed interactive desktop pets extension). All repositories are pure Node.js (`>= 22.0.0`) ESM with zero runtime npm dependencies and MIT licensing.

## Considered Options
- **Three independent repos (`t3code-ext`, `t3ext-agy-monitor`, `t3ext-desk-pets`) + CDP Sidecar (chosen)**: Clean separation of platform vs. extension lifecycles, independent versioning and READMEs, dogfoods real Git URL and local-link extension installation, and avoids patching root-owned `/opt/t3code-bin/resources/app.asar`.
- **Monorepo (Host + built-in extensions in one repo)**: Rejected because it blurs platform/extension boundaries and makes third-party installation flows secondary.
- **Two repos (Host + Monitor bundled, Desk Pets separate)**: Rejected because Monitor should validate the exact same `entries.server` and `entries.web` extension contract as any external extension.
- **Patching `app.asar` (like `ZiHao256/t3code-extensions`)**: Rejected because T3 Code updates break minified bundle hashes and require copying/patching a ~270 MB `app.asar` on Linux.

## Consequences
- `t3code-ext` removes hardcoded monitor UI and analytics code once extracted to `t3ext-agy-monitor`, keeping only the Extension Host runtime, CLI, Registry (`registry/index.json`), and Extensions Manager.
- Extension installation, settings persistence, and update checking are centralized under `${XDG_CONFIG_HOME:-~/.config}/t3code-ext/`.
- Local development across the three repos uses `t3code-ext link <local-path>` to symlink sibling extension checkouts.
