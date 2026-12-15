import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquireLockedResource,
  extractNativeArchive,
  computeBuildFingerprint,
  documentRuntimeFromPreparedBundle,
  validatePreparedBundle,
} from './document-processing-resource-cache.mjs';
import { macSourceBuildPrerequisiteFailures } from './document-processing-build-tools.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const appVersion = JSON.parse(
  readFileSync(join(projectRoot, 'package.json'), 'utf8'),
).version;
const workerRoot = join(projectRoot, 'src-tauri', 'document-worker');
const lockPath = join(workerRoot, 'resource-lock.json');
const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
let target;
let force;
let checkPrerequisites;
let offline;
let targetLock;
const cacheRoot = join(
  projectRoot,
  'src-tauri',
  'resources',
  'document-processing-cache',
);
const legacyCacheRoot = join(
  projectRoot,
  'src-tauri',
  'target',
  'document-processing-cache',
);
const resourceRoot = join(
  projectRoot,
  'src-tauri',
  'resources',
  'document-processing',
);
const downloadHelperPath = join(projectRoot, 'scripts', 'build-resource-download.mjs');
const publishRoot = join(resourceRoot, 'v1');
const helperPath = join(
  projectRoot,
  'scripts',
  'document-processing-resource-cache.mjs',
);
const buildToolsHelperPath = join(
  projectRoot,
  'scripts',
  'document-processing-build-tools.mjs',
);
const preparePath = fileURLToPath(import.meta.url);
export const ORT_BASE_MANIFEST_FILENAME = 'ort-base-manifest.json';
const requiredLegalFiles = [
  'DOCUMENT_PROCESSING_NOTICES.md',
  'ANYDOC-LICENSE',
  'OFFICE-CRYPTO-LICENSE',
  'PADDLEOCR-LICENSE',
  'ONNXRUNTIME-LICENSE',
  'PDFIUM-LICENSE',
];
const cacheStats = { hits: 0, migrated: 0, downloaded: 0 };
let extractRoot;
let stageRoot;

function probeCommand(command, commandArgs) {
  try {
    return execFileSync(command, commandArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

function assertSourceBuildPrerequisites() {
  if (!targetLock.onnxRuntime.sourceBuild) return;
  const failures = macSourceBuildPrerequisiteFailures({
    gitVersion: probeCommand('git', ['--version']),
    pythonVersion: probeCommand('python3', ['--version']),
    cmakeVersion: probeCommand('cmake', ['--version']),
    appleClangPath: probeCommand('xcrun', ['--find', 'clang']),
    appleClangPlusPlusPath: probeCommand('xcrun', ['--find', 'clang++']),
  });
  if (failures.length === 0) {
    console.log(
      `Document-processing source build prerequisites ready for ${target}`,
    );
    return;
  }

  const details = failures.flatMap((failure) => [
    `- ${failure.name}: ${failure.reason}`,
    `  Install: ${failure.install}`,
    `  Verify: ${failure.verify}`,
  ]);
  throw new Error(
    [
      `Document-processing source build prerequisites are missing for ${target}.`,
      "AgenTeam builds ONNX Runtime from its locked source so both macOS architectures honor the App's macOS 13 deployment target.",
      ...details,
      'The source cache is preserved; install the missing tools and rerun the same command.',
    ].join('\n'),
  );
}

function digestFile(path, algorithm = 'sha256', encoding = 'hex') {
  return createHash(algorithm).update(readFileSync(path)).digest(encoding);
}

function globPatternToRegex(pattern) {
  const normalized = pattern.replaceAll('\\', '/');
  return new RegExp(
    `^${normalized
      .split('*')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`,
  );
}

function isSafeRelativeBasePath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return false;
  if (relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0')) {
    return false;
  }
  const parts = relPath.split('/');
  return parts.every(
    (part) => part.length > 0 && part !== '.' && part !== '..',
  );
}

function collectPhysicalRelativeFiles(rootDir, prefix = '') {
  if (!existsSync(rootDir)) return [];
  const rootStat = lstatSync(rootDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
  const results = [];
  for (const name of readdirSync(rootDir).sort()) {
    const abs = join(rootDir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) return null;
    if (st.isDirectory()) {
      const nested = collectPhysicalRelativeFiles(abs, rel);
      if (nested === null) return null;
      results.push(...nested);
    } else if (st.isFile()) {
      results.push(rel);
    } else {
      return null;
    }
  }
  return results;
}

export function probeMacOrtToolchain(probe = probeCommand) {
  return {
    xcodeVersion: probe('xcodebuild', ['-version']) || '',
    macosSdkVersion: probe('xcrun', ['--show-sdk-version']) || '',
    cmakeVersion: probe('cmake', ['--version']) || '',
    clangVersion: probe('clang', ['--version']) || '',
  };
}

/**
 * Computes a deterministic fingerprint for the unsigned macOS ONNX Runtime
 * base artifact layer (`ort-base/<fingerprint>/`).
 *
 * Deliberately excludes `appVersion` and `signingIdentity` so version bumps
 * reuse the verified unsigned `.dylib` and licenses across releases while
 * per-version bundle assembly still re-runs `codesign` and binds `appVersion`
 * + `signingIdentity` into the final prepared bundle fingerprint.
 */
export function computeMacOrtBaseFingerprint({
  projectRoot: root = projectRoot,
  target: targetTriple,
  ortEntry,
  toolchain,
  inputs = [preparePath, buildToolsHelperPath],
}) {
  if (!targetTriple) {
    throw new Error('target is required for macOS ORT base fingerprint');
  }
  if (!ortEntry?.sourceBuild?.commit) {
    throw new Error('ortEntry.sourceBuild.commit is required for macOS ORT base fingerprint');
  }
  return computeBuildFingerprint({
    projectRoot: root,
    metadata: {
      ortBaseSchemaVersion: 1,
      target: targetTriple,
      onnxRuntime: {
        version: ortEntry.version ?? '',
        license: ortEntry.license ?? '',
        upstreamRevision: ortEntry.upstreamRevision ?? '',
        libraryPattern: ortEntry.libraryPattern ?? '',
        sourceBuild: {
          repository: ortEntry.sourceBuild.repository ?? '',
          fetchRepository: ortEntry.sourceBuild.fetchRepository ?? '',
          commit: ortEntry.sourceBuild.commit,
          deploymentTarget: ortEntry.sourceBuild.deploymentTarget ?? '',
        },
      },
      toolchain: {
        xcodeVersion: toolchain?.xcodeVersion ?? '',
        macosSdkVersion: toolchain?.macosSdkVersion ?? '',
        cmakeVersion: toolchain?.cmakeVersion ?? '',
        clangVersion: toolchain?.clangVersion ?? '',
      },
    },
    inputs,
  });
}

export function validateMacOrtBaseCache(baseDir, expected) {
  if (!baseDir || !existsSync(baseDir)) return null;
  let rootStat;
  try {
    rootStat = lstatSync(baseDir);
  } catch {
    return null;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;

  const manifestPath = join(baseDir, ORT_BASE_MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) return null;
  let manifestStat;
  try {
    manifestStat = lstatSync(manifestPath);
  } catch {
    return null;
  }
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) return null;

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return null;
  }

  if (
    !manifest ||
    manifest.schemaVersion !== 1 ||
    manifest.signed !== false ||
    manifest.target !== expected.target ||
    manifest.ortBaseFingerprint !== expected.ortBaseFingerprint ||
    manifest.commit !== expected.commit ||
    manifest.deploymentTarget !== expected.deploymentTarget ||
    typeof manifest.libraryFilename !== 'string' ||
    manifest.libraryFilename.length === 0 ||
    !Array.isArray(manifest.files) ||
    manifest.files.length < 2
  ) {
    return null;
  }

  if (expected.libraryPattern) {
    const pattern = globPatternToRegex(expected.libraryPattern);
    if (!pattern.test(manifest.libraryFilename)) return null;
  }

  const expectedLibraryRel = `native/${manifest.libraryFilename}`;
  const listedPaths = new Set();
  for (const entry of manifest.files) {
    if (
      !entry ||
      !isSafeRelativeBasePath(entry.path) ||
      typeof entry.size !== 'number' ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      typeof entry.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(entry.sha256)
    ) {
      return null;
    }
    if (listedPaths.has(entry.path)) return null;
    listedPaths.add(entry.path);

    const absPath = join(baseDir, entry.path);
    let fileStat;
    try {
      fileStat = lstatSync(absPath);
    } catch {
      return null;
    }
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) return null;
    if (fileStat.size !== entry.size) return null;
    if (digestFile(absPath) !== entry.sha256) return null;
  }

  if (!listedPaths.has(expectedLibraryRel) || !listedPaths.has('legal/LICENSE')) {
    return null;
  }

  const actualFiles = collectPhysicalRelativeFiles(baseDir);
  if (actualFiles === null) return null;
  const expectedFiles = [ORT_BASE_MANIFEST_FILENAME, ...listedPaths].sort();
  if (
    actualFiles.length !== expectedFiles.length ||
    actualFiles.some((file, index) => file !== expectedFiles[index])
  ) {
    return null;
  }

  return manifest;
}

export function writeMacOrtBaseCache({
  baseDir,
  target: targetTriple,
  ortBaseFingerprint,
  ortEntry,
  librarySourcePath,
  licensePath,
  thirdPartyNoticesPath = null,
}) {
  const parentDir = dirname(baseDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = mkdtempSync(join(parentDir, '.ort-base-staging-'));
  try {
    const nativeDir = join(stageDir, 'native');
    const legalDir = join(stageDir, 'legal');
    mkdirSync(nativeDir, { recursive: true });
    mkdirSync(legalDir, { recursive: true });

    const libraryFilename = basename(librarySourcePath);
    const stagedLib = join(nativeDir, libraryFilename);
    copyFileSync(librarySourcePath, stagedLib);

    const stagedLicense = join(legalDir, 'LICENSE');
    copyFileSync(licensePath, stagedLicense);

    const fileEntries = [
      {
        path: `native/${libraryFilename}`,
        size: statSync(stagedLib).size,
        sha256: digestFile(stagedLib),
      },
      {
        path: 'legal/LICENSE',
        size: statSync(stagedLicense).size,
        sha256: digestFile(stagedLicense),
      },
    ];

    if (thirdPartyNoticesPath && existsSync(thirdPartyNoticesPath)) {
      const stagedThirdParty = join(legalDir, 'ThirdPartyNotices.txt');
      copyFileSync(thirdPartyNoticesPath, stagedThirdParty);
      fileEntries.push({
        path: 'legal/ThirdPartyNotices.txt',
        size: statSync(stagedThirdParty).size,
        sha256: digestFile(stagedThirdParty),
      });
    }

    const manifest = {
      schemaVersion: 1,
      target: targetTriple,
      ortBaseFingerprint,
      commit: ortEntry.sourceBuild.commit,
      deploymentTarget: ortEntry.sourceBuild.deploymentTarget ?? '',
      signed: false,
      libraryFilename,
      files: fileEntries,
    };
    writeFileSync(
      join(stageDir, ORT_BASE_MANIFEST_FILENAME),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { mode: 0o600 },
    );

    const expected = {
      target: targetTriple,
      ortBaseFingerprint,
      commit: ortEntry.sourceBuild.commit,
      deploymentTarget: ortEntry.sourceBuild.deploymentTarget ?? '',
      libraryPattern: ortEntry.libraryPattern,
    };
    if (!validateMacOrtBaseCache(stageDir, expected)) {
      throw new Error(
        `Newly written macOS ORT base cache failed verification: ${stageDir}`,
      );
    }

    if (existsSync(baseDir)) {
      rmSync(baseDir, { recursive: true, force: true });
    }
    renameSync(stageDir, baseDir);
    return manifest;
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
}

export function resolveMacOrtSourceArtifacts({
  cacheRoot: rootCacheDir = cacheRoot,
  target: targetTriple,
  ortEntry,
  ortBaseFingerprint,
  force: forceRebuild = false,
  buildFromSource,
  findLibrary = findLockedLibrary,
  findLegalFiles = (legalRoot) => ({
    licensePath: filesUnder(legalRoot).find(
      (path) => basename(path).toLowerCase() === 'license',
    ),
    thirdPartyNoticesPath:
      filesUnder(legalRoot).find(
        (path) => basename(path).toLowerCase() === 'thirdpartynotices.txt',
      ) ?? null,
  }),
}) {
  const baseDir = join(rootCacheDir, 'ort-base', ortBaseFingerprint);
  const expected = {
    target: targetTriple,
    ortBaseFingerprint,
    commit: ortEntry.sourceBuild.commit,
    deploymentTarget: ortEntry.sourceBuild.deploymentTarget ?? '',
    libraryPattern: ortEntry.libraryPattern,
  };

  if (!forceRebuild && existsSync(baseDir)) {
    const valid = validateMacOrtBaseCache(baseDir, expected);
    if (valid) {
      console.log(
        `  [ort-base ${targetTriple}] HIT: verified unsigned ORT base layer (${ortBaseFingerprint.slice(0, 12)}, ${valid.files.length} files SHA-256 matched)`,
      );
      return {
        artifactRoot: join(baseDir, 'native'),
        legalRoot: join(baseDir, 'legal'),
        fromBaseCache: true,
        baseDir,
      };
    }
    console.warn(
      `  [ort-base ${targetTriple}] INVALID/TAMPERED: base cache failed SHA-256 manifest verification (${ortBaseFingerprint.slice(0, 12)}); discarding and rebuilding from locked source`,
    );
    rmSync(baseDir, { recursive: true, force: true });
  }

  const built = buildFromSource();
  const librarySourcePath = findLibrary(
    built.artifactRoot,
    ortEntry.libraryPattern,
  );
  const { licensePath, thirdPartyNoticesPath } = findLegalFiles(built.legalRoot);
  if (!licensePath) {
    throw new Error('ONNXRUNTIME source build omitted LICENSE');
  }
  writeMacOrtBaseCache({
    baseDir,
    target: targetTriple,
    ortBaseFingerprint,
    ortEntry,
    librarySourcePath,
    licensePath,
    thirdPartyNoticesPath,
  });
  console.log(
    `  [ort-base ${targetTriple}] STORED: saved verified unsigned ORT base layer (${ortBaseFingerprint.slice(0, 12)})`,
  );
  return {
    artifactRoot: join(baseDir, 'native'),
    legalRoot: join(baseDir, 'legal'),
    fromBaseCache: false,
    baseDir,
  };
}

async function download(entry, cacheName) {
  return acquireLockedResource({
    cacheRoot,
    legacyCacheRoot,
    entry,
    cacheName,
    offline,
    stats: cacheStats,
  });
}

function filesUnder(root) {
  const result = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...filesUnder(path));
    else if (entry.isFile()) result.push(path);
  }
  return result;
}

function directoriesUnder(root) {
  const result = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name);
    result.push(path, ...directoriesUnder(path));
  }
  return result;
}

function findLockedLibrary(root, pattern) {
  const regex = globPatternToRegex(pattern);
  const matches = filesUnder(root).filter((path) => {
    const rel = relative(root, path).replaceAll('\\', '/');
    return (
      !rel.includes('.dSYM/') && (regex.test(rel) || regex.test(basename(path)))
    );
  });
  if (matches.length === 1) return matches[0];
  // macOS archives contain both an unversioned loader name and the pinned
  // versioned payload. Package the versioned payload under AgenTeam's stable
  // resource name; excluding dSYM contents prevents debug symbols from ever
  // being mistaken for the runtime library.
  const versioned = matches.filter((path) =>
    /(?:^|\.)1\.28\.0\.(?:dylib|so)$/.test(basename(path)),
  );
  if (versioned.length === 1) return versioned[0];
  if (matches.length !== 1) {
    throw new Error(
      `Expected one ${pattern} under ${root}, found ${matches.length}: ${matches.join(', ')}`,
    );
  }
  return matches[0];
}

async function extractArchive(entry, name) {
  const archive = await download(
    entry,
    `${target}-${name}-${basename(new URL(entry.url).pathname)}`,
  );
  const destination = join(extractRoot, name);
  mkdirSync(destination, { recursive: true });
  extractNativeArchive(archive, destination, entry.archiveMembers);
  return destination;
}

function readGitOutput(source, args) {
  try {
    return execFileSync('git', args, {
      cwd: source,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

function readGitHead(source) {
  return readGitOutput(source, ['rev-parse', '--verify', 'HEAD']);
}

export function ensureLockedGitCheckout(source, repository, commit) {
  mkdirSync(source, { recursive: true });
  if (!existsSync(join(source, '.git'))) {
    execFileSync('git', ['init'], { cwd: source, stdio: 'inherit' });
  }

  const origin = readGitOutput(source, ['remote', 'get-url', 'origin']);
  if (origin === null) {
    execFileSync('git', ['remote', 'add', 'origin', repository], {
      cwd: source,
      stdio: 'inherit',
    });
  } else if (origin !== repository) {
    execFileSync('git', ['remote', 'set-url', 'origin', repository], {
      cwd: source,
      stdio: 'inherit',
    });
  }

  let actualCommit = readGitHead(source);
  if (actualCommit !== commit) {
    // The fetch location is only where bytes come from; the locked commit id
    // is the trust anchor. fsckObjects makes Git re-hash and validate every
    // received object, so a source that cannot produce the exact locked tree
    // fails here instead of being built.
    execFileSync(
      'git',
      ['-c', 'transfer.fsckObjects=true', 'fetch', '--depth', '1', 'origin', commit],
      { cwd: source, stdio: 'inherit' },
    );
    execFileSync('git', ['checkout', '--detach', '--force', commit], {
      cwd: source,
      stdio: 'inherit',
    });
    actualCommit = readGitHead(source);
  } else {
    console.log(`  [cache] reused locked ONNX Runtime source ${actualCommit}`);
  }
  if (actualCommit !== commit)
    throw new Error(`ONNX Runtime source mismatch: ${actualCommit}`);
  return actualCommit;
}

// Submodule URLs come from the locked commit's own .gitmodules (their
// original upstream addresses) and each checkout must equal the gitlink
// recorded in that commit. `git submodule status` prefixes "-" (missing),
// "+" (different commit) or "U" (conflict); any of those rejects the tree.
export function assertLockedSubmodules(source) {
  // Read raw output: the status prefix is a leading space, so it must not be
  // trimmed like other Git reads.
  const status = execFileSync('git', ['submodule', 'status', '--recursive'], {
    cwd: source,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const mismatched = status
    .split('\n')
    .filter((line) => line.length > 0 && line[0] !== ' ');
  if (mismatched.length > 0)
    throw new Error(
      `ONNX Runtime submodules do not match the locked commit:\n${mismatched.join('\n')}`,
    );
}

function prepareMacOrtSourceBuild(entry) {
  const source = join(
    cacheRoot,
    'source',
    `onnxruntime-${entry.sourceBuild.commit}`,
  );
  const legacySource = join(legacyCacheRoot, 'onnxruntime-1.28.0-source');
  mkdirSync(dirname(source), { recursive: true });
  if (!existsSync(source) && existsSync(join(legacySource, '.git'))) {
    renameSync(legacySource, source);
    console.log(
      '  [cache] migrated ONNX Runtime source/build cache from legacy Cargo target cache',
    );
  }
  ensureLockedGitCheckout(
    source,
    entry.sourceBuild.fetchRepository ?? entry.sourceBuild.repository,
    entry.sourceBuild.commit,
  );
  execFileSync('git', ['submodule', 'sync', '--recursive'], {
    cwd: source,
    stdio: 'inherit',
  });
  execFileSync(
    'git',
    [
      '-c',
      'transfer.fsckObjects=true',
      'submodule',
      'update',
      '--init',
      '--recursive',
      '--force',
      '--depth',
      '1',
    ],
    { cwd: source, stdio: 'inherit' },
  );
  assertLockedSubmodules(source);
  execFileSync(
    './build.sh',
    [
      '--config',
      'Release',
      '--build_shared_lib',
      '--build_dir',
      join(
        cacheRoot,
        'source-build',
        `onnxruntime-${entry.sourceBuild.commit}`,
        target,
      ),
      '--parallel',
      '--skip_tests',
      '--cmake_extra_defines',
      `CMAKE_OSX_ARCHITECTURES=${target.startsWith('aarch64-') ? 'arm64' : 'x86_64'}`,
      `CMAKE_OSX_DEPLOYMENT_TARGET=${entry.sourceBuild.deploymentTarget}`,
      'onnxruntime_BUILD_UNIT_TESTS=OFF',
    ],
    { cwd: source, stdio: 'inherit' },
  );
  return {
    artifactRoot: join(
      cacheRoot,
      'source-build',
      `onnxruntime-${entry.sourceBuild.commit}`,
      target,
      'Release',
    ),
    legalRoot: source,
  };
}

const appleSigningIdentity = process.env.APPLE_SIGNING_IDENTITY?.trim();
const windowsSignTool = process.env.WINDOWS_SIGNTOOL_PATH?.trim();
const windowsCertificateSha1 = process.env.WINDOWS_CERTIFICATE_SHA1?.trim();
let cachedRustcIdentity = null;
function getRustcIdentity() {
  if (cachedRustcIdentity === null) {
    cachedRustcIdentity = execFileSync('rustc', ['-Vv'], {
      encoding: 'utf8',
    }).trim();
  }
  return cachedRustcIdentity;
}
let signingIdentity;
let buildFingerprint;
let expectedBundle;
let preparedRoot;
let macOrtBaseFingerprint = null;

export function computePreparedBundleFingerprint({
  projectRoot: root = projectRoot,
  appVersion: version = appVersion,
  target: targetTriple,
  pipelineVersion = lock.pipelineVersion,
  targetLock: targetLockValue,
  sharedLock = lock.shared,
  rustcIdentity: rustcId,
  signingIdentity: signingId,
  windowsSignTool: winSignTool = windowsSignTool || '',
  windowsTimestampUrl = process.env.WINDOWS_TIMESTAMP_URL?.trim() || '',
  inputs = [
    preparePath,
    helperPath,
    downloadHelperPath,
    join(root, 'rust-toolchain.toml'),
    join(workerRoot, 'Cargo.toml'),
    join(workerRoot, 'Cargo.lock'),
    join(workerRoot, 'DOCUMENT_PROCESSING_NOTICES.md'),
    join(workerRoot, 'src'),
    join(root, 'src-tauri', 'vendor', 'anydoc', 'Cargo.toml'),
    join(root, 'src-tauri', 'vendor', 'anydoc', 'LICENSE'),
    join(root, 'src-tauri', 'vendor', 'anydoc', 'src'),
    join(root, 'src-tauri', 'vendor', 'office-crypto', 'Cargo.toml'),
    join(root, 'src-tauri', 'vendor', 'office-crypto', 'LICENSE'),
    join(root, 'src-tauri', 'vendor', 'office-crypto', 'src'),
  ],
}) {
  return computeBuildFingerprint({
    projectRoot: root,
    metadata: {
      prepareSchemaVersion: 3,
      appVersion: version,
      target: targetTriple,
      pipelineVersion,
      targetLock: targetLockValue,
      sharedLock,
      rustcIdentity: rustcId,
      signingIdentity: signingId,
      windowsSignTool: winSignTool,
      windowsTimestampUrl,
    },
    inputs,
  });
}

function configurePreparation(options) {
  target = options.target;
  force = options.force;
  checkPrerequisites = options.checkPrerequisites;
  offline = options.documentOffline;
  targetLock = lock.targets[target];
  if (!targetLock) {
    throw new Error(`Unsupported document-processing target: ${target}`);
  }
  if (
    targetLock.platform === 'windows' &&
    Boolean(windowsSignTool) !== Boolean(windowsCertificateSha1)
  ) {
    throw new Error(
      'WINDOWS_SIGNTOOL_PATH and WINDOWS_CERTIFICATE_SHA1 must be set together',
    );
  }
  signingIdentity =
    targetLock.platform === 'macos'
      ? appleSigningIdentity || 'development-build'
      : targetLock.platform === 'windows'
        ? windowsCertificateSha1?.toLowerCase() || 'development-build'
        : 'AgenTeam-resource-manifest-v1';
  buildFingerprint = computePreparedBundleFingerprint({
    target,
    targetLock,
    rustcIdentity: getRustcIdentity(),
    signingIdentity,
  });
  macOrtBaseFingerprint = targetLock.onnxRuntime.sourceBuild
    ? computeMacOrtBaseFingerprint({
        projectRoot,
        target,
        ortEntry: targetLock.onnxRuntime,
        toolchain: probeMacOrtToolchain(),
      })
    : null;
  expectedBundle = {
    target,
    pipelineVersion: lock.pipelineVersion,
    platform: targetLock.platform,
    architecture: targetLock.architecture,
    buildFingerprint,
    requiredLegalFiles,
  };
  preparedRoot = join(cacheRoot, 'prepared', target, buildFingerprint);
}

function readyResult() {
  const runtime = documentRuntimeFromPreparedBundle(
    preparedRoot,
    expectedBundle,
  );
  if (!runtime) return null;
  return Object.freeze({
    target,
    needsBuild: false,
    runtime,
  });
}

function recoverProjection() {
  mkdirSync(resourceRoot, { recursive: true });
  const entries = readdirSync(resourceRoot, { withFileTypes: true });
  const backups = entries
    .filter(
      (entry) => entry.isDirectory() && entry.name.startsWith('.v1-backup-'),
    )
    .map((entry) => join(resourceRoot, entry.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);

  if (!existsSync(publishRoot) && backups.length > 0) {
    renameSync(backups.shift(), publishRoot);
    console.log(
      '  [recover] restored the previous document resource projection',
    );
  }
  for (const backup of backups)
    rmSync(backup, { recursive: true, force: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.v1-staging-')) {
      rmSync(join(resourceRoot, entry.name), { recursive: true, force: true });
    }
  }
}

function publishPreparedBundle(source) {
  if (validatePreparedBundle(publishRoot, expectedBundle)) return false;

  const token = `${process.pid}-${randomUUID()}`;
  const projectionStage = join(resourceRoot, `.v1-staging-${token}`);
  const projectionBackup = join(resourceRoot, `.v1-backup-${token}`);
  cpSync(source, projectionStage, {
    recursive: true,
    errorOnExist: true,
    preserveTimestamps: true,
  });
  if (!validatePreparedBundle(projectionStage, expectedBundle)) {
    rmSync(projectionStage, { recursive: true, force: true });
    throw new Error(
      `Prepared document resource projection failed validation: ${source}`,
    );
  }

  let movedPrevious = false;
  try {
    if (existsSync(publishRoot)) {
      renameSync(publishRoot, projectionBackup);
      movedPrevious = true;
    }
    renameSync(projectionStage, publishRoot);
  } catch (error) {
    rmSync(projectionStage, { recursive: true, force: true });
    if (
      movedPrevious &&
      !existsSync(publishRoot) &&
      existsSync(projectionBackup)
    ) {
      renameSync(projectionBackup, publishRoot);
    }
    throw error;
  }
  if (movedPrevious) {
    try {
      rmSync(projectionBackup, { recursive: true, force: true });
    } catch (error) {
      console.warn(
        `  [cleanup] published resources are valid, but the old projection could not be removed: ${error.message}`,
      );
    }
  }
  return true;
}

export async function prepareDocumentProcessing(options) {
  mkdirSync(cacheRoot, { recursive: true });
  configurePreparation(options);
  const hasValidMacOrtBase = () =>
    Boolean(
      !force &&
        macOrtBaseFingerprint &&
        targetLock.onnxRuntime.sourceBuild &&
        validateMacOrtBaseCache(
          join(cacheRoot, 'ort-base', macOrtBaseFingerprint),
          {
            target,
            ortBaseFingerprint: macOrtBaseFingerprint,
            commit: targetLock.onnxRuntime.sourceBuild.commit,
            deploymentTarget:
              targetLock.onnxRuntime.sourceBuild.deploymentTarget ?? '',
            libraryPattern: targetLock.onnxRuntime.libraryPattern,
          },
        ),
    );
  if (checkPrerequisites) {
    const cached = readyResult();
    if (cached) {
      console.log(
        `Document-processing build prerequisites not needed for ${target} (prepared cache hit)`,
      );
      return cached;
    }
    if (hasValidMacOrtBase()) {
      console.log(
        `Document-processing source build prerequisites not needed for ${target} (verified unsigned ORT base layer hit)`,
      );
      return Object.freeze({ target, needsBuild: true, runtime: null });
    }
    assertSourceBuildPrerequisites();
    return Object.freeze({ target, needsBuild: true, runtime: null });
  }
  recoverProjection();
  const cached = force ? null : readyResult();
  if (cached) {
    publishPreparedBundle(preparedRoot);
    console.log(
      `[resource:document ${target}] HIT/STAGED: Restored cached document-processing resources for ${target} (fingerprint ${buildFingerprint.slice(0, 12)})`,
    );
    return cached;
  }
  if (offline) {
    throw new Error(
      `Offline prepared document bundle cache miss for ${target} (${preparedRoot}); run the prepare command online once`,
    );
  }

  console.log(`[resource:document ${target}] MISS: target/version/source/signing fingerprint unavailable or invalid; preparing resources`);

  // This is deliberately after prepared-cache and ORT-base-cache validation
  // but before any download/source mutation: a warm cache remains fully
  // reusable without local source-build tools, while a cold build fails
  // before large fetches.
  if (!hasValidMacOrtBase()) {
    assertSourceBuildPrerequisites();
  }

  if (existsSync(preparedRoot))
    rmSync(preparedRoot, { recursive: true, force: true });
  const workParent = join(cacheRoot, 'work');
  mkdirSync(workParent, { recursive: true });
  const workRoot = mkdtempSync(join(workParent, `${target}-`));
  extractRoot = join(workRoot, 'extract');
  stageRoot = join(workRoot, 'v1');
  mkdirSync(extractRoot, { recursive: true });
  mkdirSync(join(stageRoot, 'native'), { recursive: true });
  mkdirSync(join(stageRoot, 'models'), { recursive: true });
  mkdirSync(join(stageRoot, 'legal'), { recursive: true });

  try {
    let ortExtract;
    let ortLegalRoot;
    if (targetLock.onnxRuntime.sourceBuild) {
      const prepared = resolveMacOrtSourceArtifacts({
        cacheRoot,
        target,
        ortEntry: targetLock.onnxRuntime,
        ortBaseFingerprint: macOrtBaseFingerprint,
        force,
        buildFromSource: () => prepareMacOrtSourceBuild(targetLock.onnxRuntime),
      });
      ortExtract = prepared.artifactRoot;
      ortLegalRoot = prepared.legalRoot;
    } else {
      ortExtract = await extractArchive(targetLock.onnxRuntime, 'onnxruntime');
      ortLegalRoot = ortExtract;
    }
    const pdfiumExtract = await extractArchive(targetLock.pdfium, 'pdfium');
    const extension =
      targetLock.platform === 'windows'
        ? '.dll'
        : targetLock.platform === 'macos'
          ? '.dylib'
          : '.so';
    const ortDestination = join(stageRoot, 'native', `onnxruntime${extension}`);
    const pdfiumDestination = join(stageRoot, 'native', `pdfium${extension}`);
    copyFileSync(
      findLockedLibrary(ortExtract, targetLock.onnxRuntime.libraryPattern),
      ortDestination,
    );
    copyFileSync(
      findLockedLibrary(pdfiumExtract, targetLock.pdfium.libraryPattern),
      pdfiumDestination,
    );

    const sharedEntries = [
      ['detectorModel', 'ppocrv6-small-det.onnx'],
      ['recognizerModel', 'ppocrv6-small-rec.onnx'],
      ['dictionary', 'ppocrv6-dict.txt'],
    ];
    const sharedPaths = {};
    for (const [key, filename] of sharedEntries) {
      const cached = await download(lock.shared[key], filename);
      const destination = join(stageRoot, 'models', filename);
      copyFileSync(cached, destination);
      sharedPaths[key] = destination;
    }

    execFileSync(
      'cargo',
      [
        'build',
        '--locked',
        '--release',
        '--target',
        target,
        '--manifest-path',
        join(workerRoot, 'Cargo.toml'),
      ],
      { cwd: projectRoot, stdio: 'inherit' },
    );
    const workerName = target.includes('windows')
      ? 'agenteam-document-worker.exe'
      : 'agenteam-document-worker';
    const workerSource = join(
      workerRoot,
      'target',
      target,
      'release',
      workerName,
    );
    if (!existsSync(workerSource))
      throw new Error(`Worker build did not produce ${workerSource}`);
    copyFileSync(workerSource, join(stageRoot, workerName));
    if (!target.includes('windows')) {
      const mode = statSync(join(stageRoot, workerName)).mode | 0o111;
      chmodSync(join(stageRoot, workerName), mode);
    }

    let nativeSigning = { kind: 'unsigned', identity: 'development-build' };
    if (targetLock.platform === 'macos' && appleSigningIdentity) {
      for (const path of [
        ortDestination,
        pdfiumDestination,
        join(stageRoot, workerName),
      ]) {
        execFileSync(
          'codesign',
          [
            '--force',
            '--options',
            'runtime',
            '--timestamp',
            '--sign',
            appleSigningIdentity,
            path,
          ],
          { stdio: 'inherit' },
        );
        execFileSync(
          'codesign',
          ['--verify', '--strict', '--verbose=2', path],
          { stdio: 'inherit' },
        );
      }
      nativeSigning = {
        kind: 'codesign',
        identity: appleSigningIdentity,
      };
    }

    if (targetLock.platform === 'windows') {
      if (windowsSignTool && windowsCertificateSha1) {
        const timestampUrl =
          process.env.WINDOWS_TIMESTAMP_URL?.trim() ||
          'http://timestamp.digicert.com';
        for (const path of [
          ortDestination,
          pdfiumDestination,
          join(stageRoot, workerName),
        ]) {
          execFileSync(
            windowsSignTool,
            [
              'sign',
              '/fd',
              'SHA256',
              '/sha1',
              windowsCertificateSha1,
              '/tr',
              timestampUrl,
              '/td',
              'SHA256',
              path,
            ],
            { stdio: 'inherit' },
          );
          execFileSync(windowsSignTool, ['verify', '/pa', '/all', path], {
            stdio: 'inherit',
          });
        }
        nativeSigning = {
          kind: 'authenticode',
          identity: windowsCertificateSha1.toLowerCase(),
        };
      }
    }

    if (targetLock.platform === 'linux') {
      nativeSigning = {
        kind: 'sha256-manifest',
        identity: 'AgenTeam-resource-manifest-v1',
      };
    }

    const noticeSource = join(workerRoot, 'DOCUMENT_PROCESSING_NOTICES.md');
    copyFileSync(
      noticeSource,
      join(stageRoot, 'legal', 'DOCUMENT_PROCESSING_NOTICES.md'),
    );
    copyFileSync(
      join(projectRoot, 'src-tauri', 'vendor', 'anydoc', 'LICENSE'),
      join(stageRoot, 'legal', 'ANYDOC-LICENSE'),
    );
    copyFileSync(
      join(projectRoot, 'src-tauri', 'vendor', 'office-crypto', 'LICENSE'),
      join(stageRoot, 'legal', 'OFFICE-CRYPTO-LICENSE'),
    );
    const paddleLicense = await download(
      lock.shared.paddleLicense,
      'paddleocr-license.txt',
    );
    copyFileSync(paddleLicense, join(stageRoot, 'legal', 'PADDLEOCR-LICENSE'));
    for (const [name, root] of [
      ['ONNXRUNTIME', ortLegalRoot],
      ['PDFIUM', pdfiumExtract],
    ]) {
      const license = filesUnder(root).find(
        (path) => basename(path).toLowerCase() === 'license',
      );
      if (!license) throw new Error(`${name} archive/source omitted LICENSE`);
      copyFileSync(license, join(stageRoot, 'legal', `${name}-LICENSE`));
      const thirdParty = filesUnder(root).find(
        (path) => basename(path).toLowerCase() === 'thirdpartynotices.txt',
      );
      if (thirdParty)
        copyFileSync(
          thirdParty,
          join(stageRoot, 'legal', `${name}-ThirdPartyNotices.txt`),
        );
    }
    const pdfiumLicenses = directoriesUnder(pdfiumExtract).find(
      (path) => basename(path) === 'licenses',
    );
    if (!pdfiumLicenses)
      throw new Error('PDFium archive omitted third-party licenses directory');
    cpSync(
      pdfiumLicenses,
      join(stageRoot, 'legal', 'PDFIUM-third-party-licenses'),
      { recursive: true },
    );

    function resourceFile(
      path,
      license,
      upstreamRevision,
      artifactSource,
      signing,
    ) {
      return {
        path: relative(stageRoot, path).replaceAll('\\', '/'),
        sha256: digestFile(path),
        size: statSync(path).size,
        license,
        upstreamRevision,
        artifactSource,
        signing,
      };
    }

    const manifestSigning = {
      kind: 'sha256-manifest',
      identity: 'AgenTeam-resource-manifest-v1',
    };

    function integrityFile(path) {
      return {
        path: relative(stageRoot, path).replaceAll('\\', '/'),
        sha256: digestFile(path),
        size: statSync(path).size,
      };
    }

    const manifest = {
      schemaVersion: 1,
      pipelineVersion: lock.pipelineVersion,
      platform: targetLock.platform,
      architecture: targetLock.architecture,
      buildFingerprint,
      worker: resourceFile(
        join(stageRoot, workerName),
        'AGPL-3.0-only',
        `AgenTeam/${appVersion}`,
        'current AgenTeam source tree',
        nativeSigning,
      ),
      files: {
        onnxRuntime: resourceFile(
          ortDestination,
          targetLock.onnxRuntime.license,
          targetLock.onnxRuntime.upstreamRevision,
          targetLock.onnxRuntime.sourceBuild?.repository ??
            targetLock.onnxRuntime.url,
          nativeSigning,
        ),
        pdfium: resourceFile(
          pdfiumDestination,
          targetLock.pdfium.license,
          targetLock.pdfium.upstreamRevision,
          targetLock.pdfium.url,
          nativeSigning,
        ),
        detectorModel: resourceFile(
          sharedPaths.detectorModel,
          lock.shared.detectorModel.license,
          lock.shared.detectorModel.upstreamRevision,
          lock.shared.detectorModel.url,
          manifestSigning,
        ),
        recognizerModel: resourceFile(
          sharedPaths.recognizerModel,
          lock.shared.recognizerModel.license,
          lock.shared.recognizerModel.upstreamRevision,
          lock.shared.recognizerModel.url,
          manifestSigning,
        ),
        dictionary: resourceFile(
          sharedPaths.dictionary,
          lock.shared.dictionary.license,
          lock.shared.dictionary.upstreamRevision,
          lock.shared.dictionary.url,
          manifestSigning,
        ),
      },
      legalFiles: filesUnder(join(stageRoot, 'legal'))
        .sort()
        .map(integrityFile),
    };
    writeFileSync(
      join(stageRoot, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { mode: 0o600 },
    );

    if (!validatePreparedBundle(stageRoot, expectedBundle)) {
      throw new Error(
        `Newly prepared document-processing resources failed validation for ${target}`,
      );
    }
    mkdirSync(dirname(preparedRoot), { recursive: true });
    renameSync(stageRoot, preparedRoot);
    publishPreparedBundle(preparedRoot);
    console.log(
      `Prepared locked document-processing resources for ${target} ` +
        `(fingerprint ${buildFingerprint.slice(0, 12)}; cache hits ${cacheStats.hits}, ` +
        `migrated ${cacheStats.migrated}, downloaded ${cacheStats.downloaded})`,
    );
    return readyResult();
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}
