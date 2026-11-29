# AGENTS.md

`t3code-ext` is a non-invasive Extension Host platform for **T3 Code Desktop** (Electron + React) over Chrome DevTools Protocol (CDP). See [README.md](README.md) and [GLOSSARY.md](GLOSSARY.md) for platform terminology and scope, [docs/adr/](docs/adr/) for architectural decisions, and [registry/index.json](registry/index.json) for first-party extension metadata.

## Verification

- Run `npm run check` before committing (validates `install.sh`, JS syntax, path guardrails, and `node --test`); use `node src/cli.mjs validate <dir>` to verify extension packages.

## Architectural Constraints

- Prefer non-invasive integration (local CDP injection + read-only access to local SQLite/JSONL/transcript data under `~/.t3/userdata/`) rather than patching T3 Code's `app.asar`.
- Keep dependencies minimal: pure Node.js (`>= 22.0.0`) ESM with zero runtime npm dependencies, using built-in `node:sqlite` and `node:test`.
- Store extension configuration, installed/linked extensions, and per-extension JSON storage under `${XDG_CONFIG_HOME:-~/.config}/t3code-ext/`.
- Gate Extension Host capabilities (`ui`, `agent`, `storage`, `server`) strictly on declared `plugin.json` permissions.
