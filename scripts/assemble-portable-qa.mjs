#!/usr/bin/env node
/**
 * ISS-022 PR C — Portable QA Bundle Assembler (R-11).
 *
 * Reads `src-tauri/tauri.conf.json` `bundle.resources` mappings and assembles
 * the candidate `AgenTeam.exe` plus all root-level resources 1:1 into an
 * isolated portable QA directory, emitting `manifest.sha256.json`.
 *
 * Also supports `--verify` to validate the assembled portable directory
 * (and optionally reconcile against a candidate install tree).
 *
 * Safety invariant: NEVER writes to or reads from real `~/.agenteam` or
 * production install directories.
 */

import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(SCRIPT_DIR, '..');
const MANIFEST_FILENAME = 'manifest.sha256.json';

function normalizeForComparison(inputPath) {
  const normalized = normalize(resolve(inputPath)).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function pathsOverlap(pathA, pathB) {
  const a = normalizeForComparison(pathA);
  const b = normalizeForComparison(pathB);
  if (a === b) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);
}

function isUncPath(inputPath) {
  return /^\\\\|^\/\//.test(inputPath);
}

/**
 * Resolve the deepest existing ancestor via realpathSync so symlinks/junctions
 * in parent directories cannot bypass the forbidden-path overlap guard.
 */
function resolveWithExistingAncestor(targetPath) {
  const abs = resolve(targetPath);
  let probe = abs;
  const tailSegments = [];
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    tailSegments.unshift(probe.slice(parent.length).replace(/^[\\/]+/, ''));
    probe = parent;
  }
  const realBase = existsSync(probe) ? realpathSync(probe) : probe;
  return tailSegments.length > 0 ? join(realBase, ...tailSegments) : realBase;
}

function isMacAppPath(inputPath) {
  const posix = inputPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return (
    posix === '/Applications/AgenTeam.app' ||
    posix.startsWith('/Applications/AgenTeam.app/')
  );
}

/**
 * Fail-closed validation for portable QA target / verify / candidate directories.
 * Rejects empty, relative, UNC, symlinked targets (and symlinked ancestors),
 * and any path overlapping real `~/.agenteam` or production Windows/macOS
 * install directories.
 */
export function assertSafePortableOutputDir(targetDir, options = {}) {
  const home = options.homeDir ?? homedir();
  if (typeof targetDir !== 'string' || targetDir.trim().length === 0) {
    throw new Error('Portable QA directory must be a non-empty string.');
  }
  const trimmed = targetDir.trim();
  if (isUncPath(trimmed)) {
    throw new Error(`Portable QA directory must not be a UNC path: ${trimmed}`);
  }
  if (isMacAppPath(trimmed)) {
    throw new Error(`Portable QA directory overlaps forbidden macOS install path: ${trimmed}`);
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`Portable QA directory must be an absolute path: ${trimmed}`);
  }
  if (existsSync(trimmed)) {
    const lstat = lstatSync(trimmed);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Portable QA directory must not be a symbolic link: ${trimmed}`);
    }
  }

  const resolvedTarget = resolveWithExistingAncestor(trimmed);
  if (isMacAppPath(resolvedTarget)) {
    throw new Error(`Portable QA directory overlaps forbidden macOS install path: ${resolvedTarget}`);
  }

  const forbiddenRoots = [
    join(home, '.agenteam'),
    join(home, 'Applications', 'AgenTeam.app'),
    '/Applications/AgenTeam.app',
  ];
  if (process.platform === 'win32') {
    const localAppData = options.localAppData ?? process.env.LOCALAPPDATA;
    const programFiles = options.programFiles ?? process.env.ProgramFiles;
    if (localAppData) forbiddenRoots.push(join(localAppData, 'AgenTeam'));
    if (programFiles) forbiddenRoots.push(join(programFiles, 'AgenTeam'));
  }

  for (const forbidden of forbiddenRoots) {
    const resolvedForbidden = resolveWithExistingAncestor(forbidden);
    if (pathsOverlap(resolvedTarget, resolvedForbidden)) {
      throw new Error(
        `Portable QA directory overlaps forbidden path (${resolvedForbidden}): ${resolvedTarget}`,
      );
    }
  }

  return resolvedTarget;
}

/**
 * Compute SHA-256 hex digest and byte size of a file.
 */
export function hashFileSha256(filePath) {
  const buf = readFileSync(filePath);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return { sha256, sizeBytes: buf.length };
}

function toPosixRel(rootDir, fullPath) {
  return relative(rootDir, fullPath).split('\\').join('/');
}

function walkFilesSorted(rootDir) {
  const out = [];
  function visit(currentDir) {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
      } else if (entry.isFile()) {
        out.push(fullPath);
      }
    }
  }
  if (existsSync(rootDir)) {
    visit(rootDir);
  }
  return out;
}

/**
 * Parse `bundle.resources` from `src-tauri/tauri.conf.json`.
 * Returns normalized list of `{ sourceKey, sourcePath, targetRel }`.
 */
export function parseBundleResources(tauriConfPath) {
  const absConfPath = resolve(tauriConfPath);
  const confDir = dirname(absConfPath);
  const raw = JSON.parse(readFileSync(absConfPath, 'utf8'));
  const resources = raw?.bundle?.resources;
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) {
    throw new Error(`Invalid or missing bundle.resources map in ${absConfPath}`);
  }
  return Object.entries(resources)
    .map(([sourceKey, targetRel]) => {
      if (typeof targetRel !== 'string' || targetRel.trim().length === 0) {
        throw new Error(`Invalid target path for resource "${sourceKey}" in ${absConfPath}`);
      }
      const cleanTarget = targetRel.replace(/^[/\\]+/, '');
      if (cleanTarget.includes('..')) {
        throw new Error(`Unsafe parent traversal in resource target "${targetRel}"`);
      }
      return {
        sourceKey,
        sourcePath: resolve(confDir, sourceKey),
        targetRel: cleanTarget.split('\\').join('/'),
      };
    })
    .sort((a, b) => a.targetRel.localeCompare(b.targetRel));
}

/**
 * Assemble candidate binary + all `bundle.resources` 1:1 into `outputDir`,
 * and write `manifest.sha256.json`.
 */
export function assemblePortableQa(options) {
  const {
    repoRoot = DEFAULT_REPO_ROOT,
    tauriConfPath = join(repoRoot, 'src-tauri', 'tauri.conf.json'),
    binaryPath,
    binaryName = process.platform === 'win32' ? 'AgenTeam.exe' : 'AgenTeam',
    outputDir,
    allowMissingResources = false,
    homeDir,
  } = options;

  const safeOutputDir = assertSafePortableOutputDir(outputDir, { homeDir });
  const resolvedBinary = resolve(
    binaryPath ?? join(repoRoot, 'src-tauri', 'target', 'release', binaryName),
  );
  if (!existsSync(resolvedBinary) || !statSync(resolvedBinary).isFile()) {
    throw new Error(`Candidate binary not found: ${resolvedBinary}`);
  }

  const mappings = parseBundleResources(tauriConfPath);
  mkdirSync(safeOutputDir, { recursive: true });

  // 1. Copy candidate binary to portable root
  const targetBinaryPath = join(safeOutputDir, binaryName);
  cpSync(resolvedBinary, targetBinaryPath, { force: true });
  const binaryHash = hashFileSha256(targetBinaryPath);

  // 2. Copy all bundle.resources 1:1
  const resourceEntries = [];
  const missingResources = [];
  const fileIndex = new Map();
  fileIndex.set(binaryName, binaryHash);

  for (const mapping of mappings) {
    if (!existsSync(mapping.sourcePath)) {
      if (allowMissingResources) {
        missingResources.push(mapping.sourceKey);
        continue;
      }
      throw new Error(
        `Missing bundle resource "${mapping.sourceKey}" (resolved: ${mapping.sourcePath}). ` +
          'Run build:assets / resource staging first or pass --allow-missing.',
      );
    }

    const srcStat = statSync(mapping.sourcePath);
    const destPath = join(safeOutputDir, mapping.targetRel);
    mkdirSync(dirname(destPath), { recursive: true });

    if (srcStat.isDirectory()) {
      cpSync(mapping.sourcePath, destPath, { recursive: true, force: true });
      const copiedFiles = walkFilesSorted(destPath).map((filePath) => {
        const relPath = toPosixRel(safeOutputDir, filePath);
        const digest = hashFileSha256(filePath);
        fileIndex.set(relPath, digest);
        return { path: relPath, ...digest };
      });
      resourceEntries.push({
        source: mapping.sourceKey,
        target: mapping.targetRel,
        type: 'directory',
        fileCount: copiedFiles.length,
        files: copiedFiles,
      });
    } else {
      cpSync(mapping.sourcePath, destPath, { force: true });
      const relPath = toPosixRel(safeOutputDir, destPath);
      const digest = hashFileSha256(destPath);
      fileIndex.set(relPath, digest);
      resourceEntries.push({
        source: mapping.sourceKey,
        target: mapping.targetRel,
        type: 'file',
        fileCount: 1,
        files: [{ path: relPath, ...digest }],
      });
    }
  }

  const sortedFiles = [...fileIndex.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, info]) => ({ path, sha256: info.sha256, sizeBytes: info.sizeBytes }));

  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    tauriConfig: toPosixRel(repoRoot, resolve(tauriConfPath)),
    binary: {
      path: binaryName,
      sha256: binaryHash.sha256,
      sizeBytes: binaryHash.sizeBytes,
    },
    missingResources,
    resourceCount: resourceEntries.length,
    totalFiles: sortedFiles.length,
    resources: resourceEntries,
    files: sortedFiles,
  };

  const manifestPath = join(safeOutputDir, MANIFEST_FILENAME);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return {
    outputDir: safeOutputDir,
    manifestPath,
    manifest,
  };
}

/**
 * Verify a target directory against `manifest.sha256.json`.
 * Optionally reconciles against a candidate install tree (`candidateDir`).
 */
export function verifyPortableQaManifest(options) {
  const {
    targetDir,
    manifestPath,
    candidateDir,
    homeDir,
  } = options;

  const absTargetDir = assertSafePortableOutputDir(targetDir, { homeDir });
  const absManifestPath = resolve(manifestPath ?? join(absTargetDir, MANIFEST_FILENAME));
  assertSafePortableOutputDir(dirname(absManifestPath), { homeDir });
  const absCandidateDir = candidateDir
    ? assertSafePortableOutputDir(candidateDir, { homeDir })
    : null;

  if (!existsSync(absManifestPath)) {
    throw new Error(`Manifest file not found: ${absManifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(absManifestPath, 'utf8'));
  if (!manifest || !Array.isArray(manifest.files)) {
    throw new Error(`Invalid manifest schema in ${absManifestPath}`);
  }

  function checkTree(rootDir) {
    const missing = [];
    const mismatched = [];
    const expectedPaths = new Set();

    for (const entry of manifest.files) {
      expectedPaths.add(entry.path);
      const filePath = join(rootDir, entry.path);
      if (!existsSync(filePath) || !statSync(filePath).isFile()) {
        missing.push(entry.path);
        continue;
      }
      const actual = hashFileSha256(filePath);
      if (actual.sha256 !== entry.sha256 || actual.sizeBytes !== entry.sizeBytes) {
        mismatched.push({
          path: entry.path,
          expectedSha256: entry.sha256,
          actualSha256: actual.sha256,
          expectedSizeBytes: entry.sizeBytes,
          actualSizeBytes: actual.sizeBytes,
        });
      }
    }

    const extra = walkFilesSorted(rootDir)
      .map((filePath) => toPosixRel(rootDir, filePath))
      .filter((relPath) => relPath !== MANIFEST_FILENAME && !expectedPaths.has(relPath));

    return {
      ok: missing.length === 0 && mismatched.length === 0,
      checkedFiles: manifest.files.length,
      missing,
      mismatched,
      extra,
    };
  }

  const targetResult = checkTree(absTargetDir);
  const candidateResult = absCandidateDir ? checkTree(absCandidateDir) : null;

  return {
    ok: targetResult.ok && (candidateResult ? candidateResult.ok : true),
    manifestPath: absManifestPath,
    binarySha256: manifest.binary?.sha256 ?? null,
    target: targetResult,
    candidate: candidateResult,
  };
}

function parseCliArgs(argv) {
  const args = {
    outputDir: null,
    binaryPath: null,
    binaryName: undefined,
    tauriConfPath: undefined,
    verify: false,
    manifestPath: undefined,
    candidateDir: undefined,
    allowMissingResources: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    switch (token) {
      case '--output':
      case '-o':
        args.outputDir = argv[++i];
        break;
      case '--binary':
      case '-b':
        args.binaryPath = argv[++i];
        break;
      case '--binary-name':
        args.binaryName = argv[++i];
        break;
      case '--config':
        args.tauriConfPath = argv[++i];
        break;
      case '--verify':
        args.verify = true;
        break;
      case '--manifest':
        args.manifestPath = argv[++i];
        break;
      case '--candidate-dir':
        args.candidateDir = argv[++i];
        break;
      case '--allow-missing':
        args.allowMissingResources = true;
        break;
      case '--json':
        args.json = true;
        break;
      case '--help':
      case '-h':
        console.log(
          [
            'Usage:',
            '  node scripts/assemble-portable-qa.mjs --output <dir> [--binary <exe>] [--config <tauri.conf.json>] [--allow-missing] [--json]',
            '  node scripts/assemble-portable-qa.mjs --verify --output <dir> [--manifest <file>] [--candidate-dir <dir>] [--json]',
          ].join('\n'),
        );
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${token}`);
    }
  }
  return args;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (!cli.outputDir) {
      throw new Error('--output <dir> is required.');
    }
    if (cli.verify) {
      const result = verifyPortableQaManifest({
        targetDir: cli.outputDir,
        manifestPath: cli.manifestPath,
        candidateDir: cli.candidateDir,
      });
      if (cli.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `[assemble-portable-qa] verify ${result.ok ? 'PASS' : 'FAIL'} (${result.target.checkedFiles} files, missing=${result.target.missing.length}, mismatched=${result.target.mismatched.length})`,
        );
      }
      process.exit(result.ok ? 0 : 1);
    } else {
      const result = assemblePortableQa({
        outputDir: cli.outputDir,
        binaryPath: cli.binaryPath ?? undefined,
        binaryName: cli.binaryName,
        tauriConfPath: cli.tauriConfPath,
        allowMissingResources: cli.allowMissingResources,
      });
      if (cli.json) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              outputDir: result.outputDir,
              manifestPath: result.manifestPath,
              binarySha256: result.manifest.binary.sha256,
              totalFiles: result.manifest.totalFiles,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(
          `[assemble-portable-qa] assembled ${result.manifest.totalFiles} files into ${result.outputDir} (binary sha256=${result.manifest.binary.sha256})`,
        );
      }
    }
  } catch (error) {
    console.error(`[assemble-portable-qa] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
