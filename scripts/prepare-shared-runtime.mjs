import { cpSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const sharedSourceRoot = join(repoRoot, 'src', 'shared');
export const sharedRuntimeRoot = join(repoRoot, 'src-tauri', 'resources', 'shared-runtime');

const EXCLUDED_DIRS = new Set(['fixtures', '__fixtures__', '__snapshots__', '__tests__']);
const EXCLUDED_FILE_RE = /\.[cm]?tsx?$/i;

function copyRuntimeFiles(srcDir, dstDir) {
  let fileCount = 0;
  let totalBytes = 0;
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name);
    const dstPath = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      const sub = copyRuntimeFiles(srcPath, dstPath);
      fileCount += sub.fileCount;
      totalBytes += sub.totalBytes;
    } else if (entry.isFile()) {
      if (EXCLUDED_FILE_RE.test(entry.name)) continue;
      cpSync(srcPath, dstPath);
      fileCount += 1;
      totalBytes += statSync(dstPath).size;
    }
  }
  return { fileCount, totalBytes };
}

/**
 * Stage only runtime non-TS/non-test data files from `src/shared` into
 * `src-tauri/resources/shared-runtime` so the packaged app drops ~270+
 * TypeScript source and test fixture files (~1.6 MiB raw).
 */
export function prepareSharedRuntime(targetRoot = sharedRuntimeRoot) {
  rmSync(targetRoot, { recursive: true, force: true });
  const stats = copyRuntimeFiles(sharedSourceRoot, targetRoot);
  return { root: targetRoot, ...stats };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { root, fileCount, totalBytes } = prepareSharedRuntime();
  console.log(
    `✓ Shared runtime → ${relative(repoRoot, root)} (${fileCount} files, ${(totalBytes / 1024).toFixed(1)} KiB)`,
  );
}
