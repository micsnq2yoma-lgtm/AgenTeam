import { existsSync, readFileSync } from 'node:fs';
import { dirname, parse as pathParse, resolve as pathResolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripTypeScriptTypes, type LoadFnOutput } from 'node:module';

const TS_EXTENSION_CANDIDATES = ['.ts', '.mts', '.cts'] as const;
const TS_INDEX_CANDIDATES = ['index.ts', 'index.mts', 'index.cts'] as const;
const TS_URL_RE = /\.[cm]?ts$/i;
const CTS_URL_RE = /\.cts$/i;
const MTS_URL_RE = /\.mts$/i;
const LEGACY_PLUGIN_NODE_MODULES_RE = /[/\\]openclaw-plugins[/\\][^/\\]+[/\\]node_modules[/\\]/;
const ESM_SYNTAX_RE = /(?:^|\n)\s*(?:import\s+[\s\S]*?\s+from\s|import\s+['"]|export\s+(?:default|const|let|var|function|async\s+function|class|type|interface|\{|\*))/;
const CJS_SYNTAX_RE = /\b(?:module\.exports\s*=|exports\.[\w$]+\s*=|require\s*\()/;

function normalizePathForPrefix(filePath: string): string {
  const normalized = pathResolve(filePath).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Return true when `url` belongs to an OpenClaw plugin directory that needs
 * native Node 24 TypeScript stripping / channel load hooks — covering both
 * standard `openclaw-plugins/<id>/node_modules/` installs and arbitrary local
 * `--plugin-dir` roots after retiring `tsx-runtime`.
 */
export function isPluginHookTargetUrl(url: string, pluginDir?: string): boolean {
  const cleanUrl = stripUrlSearchAndHash(url);
  if (LEGACY_PLUGIN_NODE_MODULES_RE.test(cleanUrl)) return true;
  if (!pluginDir || !cleanUrl.startsWith('file://')) return false;
  try {
    const targetPath = normalizePathForPrefix(fileURLToPath(cleanUrl));
    const rootPath = normalizePathForPrefix(pluginDir);
    return targetPath === rootPath || targetPath.startsWith(`${rootPath}/`);
  } catch {
    return false;
  }
}

/** Strip `?query` and `#hash` suffixes from a module URL or specifier. */
export function stripUrlSearchAndHash(urlOrSpecifier: string): string {
  const hashIdx = urlOrSpecifier.indexOf('#');
  const withoutHash = hashIdx >= 0 ? urlOrSpecifier.slice(0, hashIdx) : urlOrSpecifier;
  const queryIdx = withoutHash.indexOf('?');
  return queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
}

/** Return true when a file URL refers to a `.ts`, `.mts`, or `.cts` module. */
export function isTypeScriptModuleUrl(url: string): boolean {
  return TS_URL_RE.test(stripUrlSearchAndHash(url));
}

/**
 * Resolve extensionless or `.js`-mapped TypeScript relative imports inside
 * third-party OpenClaw plugins without needing `--import tsx` in production.
 */
export function resolvePluginTypeScriptSpecifier(
  specifier: string,
  parentUrl: string | undefined,
  exists: (filePath: string) => boolean = existsSync,
): string | null {
  if (!parentUrl || !parentUrl.startsWith('file://')) return null;
  const cleanSpecifier = stripUrlSearchAndHash(specifier);
  const suffix = specifier.slice(cleanSpecifier.length);
  if (!cleanSpecifier.startsWith('./') && !cleanSpecifier.startsWith('../')) return null;

  let parentDir: string;
  try {
    parentDir = dirname(fileURLToPath(stripUrlSearchAndHash(parentUrl)));
  } catch {
    return null;
  }

  const basePath = pathResolve(parentDir, cleanSpecifier);
  const candidates: string[] = [];

  if (/\.[cm]?js$/i.test(basePath)) {
    const stem = basePath.replace(/\.[cm]?js$/i, '');
    for (const ext of TS_EXTENSION_CANDIDATES) {
      candidates.push(`${stem}${ext}`);
    }
  } else if (!TS_URL_RE.test(basePath)) {
    for (const ext of TS_EXTENSION_CANDIDATES) {
      candidates.push(`${basePath}${ext}`);
    }
    for (const idx of TS_INDEX_CANDIDATES) {
      candidates.push(pathResolve(basePath, idx));
    }
  } else {
    candidates.push(basePath);
  }

  for (const candidate of candidates) {
    if (exists(candidate)) {
      return `${pathToFileURL(candidate).href}${suffix}`;
    }
  }
  return null;
}

/**
 * Transpile a plugin `.ts`/`.mts`/`.cts` module using Node 24's built-in
 * `stripTypeScriptTypes` (zero external esbuild/tsx child process).
 */
export function transpilePluginTypeScript(source: string, url: string): string {
  return stripTypeScriptTypes(source, { mode: 'transform', sourceUrl: url });
}

/**
 * Walk up from a `.ts` file path to the nearest `package.json` and read its
 * `"type"` field (`"module"` | `"commonjs"` | null).
 */
function readNearestPackageType(filePath: string): 'module' | 'commonjs' | null {
  let current = dirname(filePath);
  const { root } = pathParse(current);
  while (true) {
    const pkgPath = pathResolve(current, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { type?: unknown };
        if (parsed.type === 'module' || parsed.type === 'commonjs') {
          return parsed.type;
        }
        return null;
      } catch {
        return null;
      }
    }
    if (current === root) return null;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Infer Node's module format for a plugin `.ts`/`.mts`/`.cts` module.
 *
 * - `.cts` -> `'commonjs'`
 * - `.mts` -> `'module'`
 * - `.ts` -> `'module'` by default (standard OpenClaw TS plugin convention),
 *   unless the nearest `package.json` is not `"type": "module"` and the file
 *   uses CommonJS syntax without ESM `import`/`export` syntax.
 */
export function inferTypeScriptModuleFormat(
  cleanUrl: string,
  source: string,
): 'module' | 'commonjs' {
  if (CTS_URL_RE.test(cleanUrl)) return 'commonjs';
  if (MTS_URL_RE.test(cleanUrl)) return 'module';
  if (cleanUrl.startsWith('file://')) {
    try {
      const pkgType = readNearestPackageType(fileURLToPath(cleanUrl));
      if (pkgType !== 'module' && CJS_SYNTAX_RE.test(source) && !ESM_SYNTAX_RE.test(source)) {
        return 'commonjs';
      }
    } catch {
      // Fall back to 'module' when URL cannot be mapped to a local path.
    }
  }
  return 'module';
}

/**
 * Build a `module.registerHooks` `load` result for a plugin source file.
 *
 * CRITICAL (Node v24): Never delegate `.ts`/`.mts`/`.cts` files under
 * `node_modules` to `next(url, context)`. Node's built-in type stripping
 * unconditionally throws `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` before
 * our hook could override `source`. Always short-circuit TypeScript modules
 * directly via `stripTypeScriptTypes`.
 */
export function buildPluginLoadHookResult<TContext>(
  url: string,
  source: string,
  context: TContext,
  next: (url: string, context: TContext) => LoadFnOutput,
): LoadFnOutput {
  const cleanUrl = stripUrlSearchAndHash(url);
  if (TS_URL_RE.test(cleanUrl)) {
    return {
      format: inferTypeScriptModuleFormat(cleanUrl, source),
      source: transpilePluginTypeScript(source, cleanUrl),
      shortCircuit: true,
    };
  }
  const original = next(url, context);
  return {
    ...original,
    source,
    shortCircuit: true,
  };
}
