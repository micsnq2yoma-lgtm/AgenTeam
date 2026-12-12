import { existsSync } from 'node:fs';
import { dirname, resolve as pathResolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const TS_EXTENSION_CANDIDATES = ['.ts', '.mts', '.cts'] as const;
const TS_INDEX_CANDIDATES = ['index.ts', 'index.mts', 'index.cts'] as const;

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
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;

  let parentDir: string;
  try {
    parentDir = dirname(fileURLToPath(parentUrl));
  } catch {
    return null;
  }

  const basePath = pathResolve(parentDir, specifier);
  const candidates: string[] = [];

  if (/\.[cm]?js$/i.test(basePath)) {
    const stem = basePath.replace(/\.[cm]?js$/i, '');
    for (const ext of TS_EXTENSION_CANDIDATES) {
      candidates.push(`${stem}${ext}`);
    }
  } else if (!/\.[cm]?ts$/i.test(basePath)) {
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
      return pathToFileURL(candidate).href;
    }
  }
  return null;
}

/**
 * Transpile a plugin `.ts`/`.mts` module using Node 24's built-in
 * `stripTypeScriptTypes` (zero external esbuild/tsx child process).
 */
export function transpilePluginTypeScript(source: string, url: string): string {
  return stripTypeScriptTypes(source, { mode: 'transform', sourceUrl: url });
}
