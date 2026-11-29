#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CDP_PORT,
  Sidecar,
  validatePort,
} from './sidecar/index.mjs';
import { createApp } from './app.mjs';
import { bundleWebEntry } from './extensions/host.mjs';
import { readAndValidateManifest } from './extensions/manifest.mjs';
import { ExtensionStore, resolveExtensionStoreDir } from './extensions/store.mjs';

const TARGET_COMMANDS = new Set(['install', 'link', 'uninstall', 'enable', 'disable', 'validate']);

/**
 * Parse CLI flags (`--port <n>`, `--port=<n>`, `-h`/`--help`) and `T3_CDP_PORT`.
 */
export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  let rawPort = env.T3_CDP_PORT !== undefined ? env.T3_CDP_PORT : DEFAULT_CDP_PORT;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--port') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --port');
      }
      rawPort = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith('--port=')) {
      rawPort = arg.slice('--port='.length);
      continue;
    }
    throw new Error(`Unknown CLI argument: ${arg}`);
  }

  return {
    port: validatePort(rawPort),
    help,
  };
}

/**
 * Parse `t3code-ext` CLI subcommands (`start`, `install`, `link`, `uninstall`, `enable`, `disable`, `list`, `validate`).
 */
export function parseCliCommand(argv = process.argv.slice(2), env = process.env) {
  if (argv.length === 0 || argv[0].startsWith('-')) {
    return { command: 'start', ...parseCliArgs(argv, env) };
  }

  const [subcommand, ...rest] = argv;
  if (subcommand === 'start') {
    return { command: 'start', ...parseCliArgs(rest, env) };
  }

  if (subcommand === 'list') {
    if (rest.includes('-h') || rest.includes('--help')) {
      return { command: 'list', help: true };
    }
    if (rest.length > 0) {
      throw new Error(`Unexpected CLI argument for list: ${rest[0]}`);
    }
    return { command: 'list', help: false };
  }

  if (TARGET_COMMANDS.has(subcommand)) {
    if (rest.includes('-h') || rest.includes('--help')) {
      return { command: subcommand, help: true };
    }
    if (rest.length === 0 || rest[0].startsWith('-')) {
      throw new Error(`Missing target argument for ${subcommand}`);
    }
    if (rest.length > 1) {
      throw new Error(`Unexpected extra argument for ${subcommand}: ${rest[1]}`);
    }
    return { command: subcommand, target: rest[0], help: false };
  }

  throw new Error(`Unknown CLI command: ${subcommand}`);
}

function formatUsage() {
  return (
    `Usage: t3code-ext [command] [options]\n\n` +
    `Commands:\n` +
    `  start [--port <1-65535>]   Start the CDP Sidecar (default)\n` +
    `  install <path|git-url>     Install an extension from a local path or git URL\n` +
    `  link <local-path>          Symlink a local extension checkout for development\n` +
    `  uninstall <id>             Uninstall an extension and remove its storage\n` +
    `  enable <id>                Enable an installed extension\n` +
    `  disable <id>               Disable an installed extension\n` +
    `  list                       List installed extensions\n` +
    `  validate <local-path>      Validate an extension manifest and web bundle\n\n` +
    `Options:\n` +
    `  --port <n>                 CDP debugging port (env: T3_CDP_PORT, default: ${DEFAULT_CDP_PORT})\n` +
    `  -h, --help                 Show this help message\n`
  );
}

/**
 * Run the `t3code-ext` CLI and return an exit code.
 */
export async function runCli(
  argv = process.argv.slice(2),
  env = process.env,
  {
    stdout = process.stdout,
    stderr = process.stderr,
    SidecarClass = Sidecar,
    AppFactory = createApp,
    StoreFactory = ({ env: storeEnv, logger: storeLogger }) =>
      new ExtensionStore({ baseDir: resolveExtensionStoreDir(storeEnv), logger: storeLogger }),
    logger = console,
    registerSignals = true,
  } = {},
) {
  let parsed;
  try {
    parsed = parseCliCommand(argv, env);
  } catch (error) {
    stderr.write(`Error: ${error.message}\n`);
    return 1;
  }

  if (parsed.help) {
    stdout.write(formatUsage());
    return 0;
  }

  if (parsed.command === 'start') {
    const app = AppFactory({ port: parsed.port, SidecarClass, logger });
    if (registerSignals) {
      const shutdown = () => {
        void app.stop().then(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    }

    stdout.write(`[t3code-ext] Watching CDP port ${parsed.port} (Ctrl+C to stop)...\n`);
    await app.start();
    return 0;
  }

  if (parsed.command === 'validate') {
    try {
      const targetDir = path.resolve(parsed.target);
      const manifest = await readAndValidateManifest(targetDir);
      if (manifest.entries?.web) {
        const bundled = await bundleWebEntry(manifest.entries.web, targetDir);
        const factory = new Function(
          'document',
          'window',
          `${bundled}\nreturn typeof activate === 'function' ? activate : undefined;`,
        );
        const activate = factory({}, {});
        if (typeof activate !== 'function') {
          throw new Error(`Web entry "${manifest.entries.web}" must export an activate() function`);
        }
      }
      const perms = manifest.permissions.join(',') || 'none';
      stdout.write(`Valid ${manifest.id}@${manifest.version} (permissions: ${perms})\n`);
      return 0;
    } catch (error) {
      stderr.write(`Error: ${error.message}\n`);
      return 1;
    }
  }

  const store = StoreFactory({ env, logger });
  try {
    switch (parsed.command) {
      case 'install': {
        const result = await store.install(parsed.target);
        stdout.write(`Installed ${result.id}@${result.manifest.version} (${result.source.type})\n`);
        return 0;
      }
      case 'link': {
        const result = await store.link(parsed.target);
        stdout.write(`Linked ${result.id}@${result.manifest.version} -> ${result.source.location}\n`);
        return 0;
      }
      case 'uninstall': {
        await store.uninstall(parsed.target);
        stdout.write(`Uninstalled ${parsed.target}\n`);
        return 0;
      }
      case 'enable': {
        await store.enable(parsed.target);
        stdout.write(`Enabled ${parsed.target}\n`);
        return 0;
      }
      case 'disable': {
        await store.disable(parsed.target);
        stdout.write(`Disabled ${parsed.target}\n`);
        return 0;
      }
      case 'list': {
        const items = await store.list();
        if (items.length === 0) {
          stdout.write('No extensions installed.\n');
          return 0;
        }
        for (const item of items) {
          const status = item.enabled ? 'enabled' : 'disabled';
          const mode = item.linked ? 'linked' : (item.source?.type ?? 'local');
          const version = item.manifest?.version ?? 'unknown';
          const perms = item.manifest?.permissions?.join(',') || 'none';
          const validity = item.valid ? '' : ` [INVALID: ${item.error}]`;
          stdout.write(`${item.id}@${version} [${status}, ${mode}] (permissions: ${perms})${validity}\n`);
        }
        return 0;
      }
      default:
        stderr.write(`Error: Unknown CLI command: ${parsed.command}\n`);
        return 1;
    }
  } catch (error) {
    stderr.write(`Error: ${error.message}\n`);
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const exitCode = await runCli();
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}
