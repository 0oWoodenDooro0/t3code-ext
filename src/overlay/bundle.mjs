import crypto from 'node:crypto';
import fs from 'node:fs';

const MODULE_SPECS = [
  {
    file: './anchor-adapter.mjs',
    varName: '__mod_anchor_adapter',
    imports: [],
    exports: ['DEFAULT_ANCHORS', 'DEFAULT_SURFACE_ANCHORS', 'AnchorAdapter', 'AnchorRegistry'],
  },
  {
    file: './stream-observer.mjs',
    varName: '__mod_stream_observer',
    imports: [],
    exports: ['DEFAULT_STREAM_SELECTORS', 'StreamObserver'],
  },
  {
    file: './browser-host.mjs',
    varName: '__mod_browser_host',
    imports: [
      'const { AnchorAdapter, AnchorRegistry, DEFAULT_ANCHORS } = __mod_anchor_adapter;',
      'const { DEFAULT_STREAM_SELECTORS, StreamObserver } = __mod_stream_observer;',
    ],
    exports: ['DEFAULT_BINDING_NAME', 'DEFAULT_STATE_RECEIVER', 'BrowserExtensionHost'],
  },
  {
    file: './extensions-manager.mjs',
    varName: '__mod_extensions_manager',
    imports: [
      'const { AnchorAdapter, DEFAULT_ANCHORS } = __mod_anchor_adapter;',
    ],
    exports: ['ExtensionsManager'],
  },
  {
    file: './index.mjs',
    varName: '__mod_index',
    imports: [
      'const { BrowserExtensionHost } = __mod_browser_host;',
      'const { ExtensionsManager } = __mod_extensions_manager;',
    ],
    exports: ['installExtensionHostRuntime'],
  },
];

function stripModuleSyntax(source) {
  return source
    .replace(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*export\s+\{[\s\S]*?\}\s+from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*export\s+(?=(?:const|let|var|function|class|async\s+function)\b)/gm, '');
}

let cachedCoreBundle = null;

function getCoreBundleSource() {
  if (cachedCoreBundle !== null) {
    return cachedCoreBundle;
  }

  const chunks = [];
  for (const spec of MODULE_SPECS) {
    const raw = fs.readFileSync(new URL(spec.file, import.meta.url), 'utf8');
    const body = stripModuleSyntax(raw);
    const importLines = spec.imports.join('\n');
    const returnLine = `return { ${spec.exports.join(', ')} };`;
    chunks.push(
      `const ${spec.varName} = (() => {\n${importLines}\n${body}\n${returnLine}\n})();`,
    );
  }
  cachedCoreBundle = chunks.join('\n\n');
  return cachedCoreBundle;
}

/**
 * Assemble a zero-dependency, browser-executable IIFE that bootstraps
 * BrowserExtensionHost, ExtensionsManager, AnchorRegistry, and StreamObserver on globalThis.
 */
export function buildOverlayScript(options = {}) {
  const serializedOptions = JSON.stringify(options ?? {});
  const core = getCoreBundleSource();
  const bundleHash = crypto
    .createHash('sha1')
    .update(core)
    .update(serializedOptions)
    .digest('hex')
    .slice(0, 12);
  return [
    '(() => {',
    '  const summarize = (rt, alreadyInstalled) => ({',
    '    ok: true,',
    '    alreadyInstalled,',
    '    mounted: rt?.registry?.list',
    '      ? rt.registry.list().filter((a) => a.isMounted).map((a) => a.surfaceId)',
    '      : [],',
    '  });',
    `  const nextHash = ${JSON.stringify(bundleHash)};`,
    '  if (globalThis.__t3CodeExtRuntime && globalThis.__t3CodeExtBundleHash === nextHash) {',
    '    return summarize(globalThis.__t3CodeExtRuntime, true);',
    '  }',
    '  if (globalThis.__t3CodeExtRuntime) {',
    '    try { globalThis.__t3CodeExtRuntime.destroy?.(); } catch {}',
    '    delete globalThis.__t3CodeExtRuntime;',
    '  }',
    core,
    `  const runtime = __mod_index.installExtensionHostRuntime(${serializedOptions});`,
    '  globalThis.__t3CodeExtRuntime = runtime;',
    '  globalThis.__t3CodeExtBundleHash = nextHash;',
    '  return summarize(runtime, false);',
    '})();',
  ].join('\n');
}
