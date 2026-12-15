import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  acquireLockedResource,
  computeBuildFingerprint,
  contentAddressedDownloadPath,
  documentRuntimeFromPreparedBundle,
  hostDocumentTarget,
  sha256File,
  validateLockedFile,
  validatePreparedBundle,
  withResourcePrepareLock,
} from "./document-processing-resource-cache.mjs";
import {
  ORT_BASE_MANIFEST_FILENAME,
  computeMacOrtBaseFingerprint,
  computePreparedBundleFingerprint,
  resolveMacOrtSourceArtifacts,
  validateMacOrtBaseCache,
} from "./prepare-document-processing.mjs";

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "agenteam-document-cache-test-"));
  test.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("host target selection covers every supported build host", () => {
  assert.equal(hostDocumentTarget("darwin", "arm64"), "aarch64-apple-darwin");
  assert.equal(hostDocumentTarget("darwin", "x64"), "x86_64-apple-darwin");
  assert.equal(hostDocumentTarget("win32", "x64"), "x86_64-pc-windows-msvc");
  assert.equal(hostDocumentTarget("linux", "x64"), "x86_64-unknown-linux-gnu");
  assert.equal(
    hostDocumentTarget("linux", "arm64"),
    "aarch64-unknown-linux-gnu",
  );
  assert.throws(() => hostDocumentTarget("win32", "arm64"), /Unsupported/);
});

test("download cache paths are content addressed and reject corrupt bytes", () => {
  const root = scratch();
  const bytes = Buffer.from("locked document resource");
  const source = join(root, "source.bin");
  writeFileSync(source, bytes);
  const entry = { size: bytes.length, sha256: sha256File(source) };
  const cached = contentAddressedDownloadPath(root, entry, "model.onnx");

  assert.equal(basename(cached), `${entry.sha256}-model.onnx`);
  mkdirSync(join(root, "downloads"), { recursive: true });
  writeFileSync(cached, bytes);
  assert.equal(validateLockedFile(cached, entry), true);
  writeFileSync(cached, Buffer.from("corrupt"));
  assert.equal(validateLockedFile(cached, entry), false);
});

test("locked downloads reject an unbounded or invalid timeout", async () => {
  const root = scratch();
  await assert.rejects(
    acquireLockedResource({
      cacheRoot: root,
      entry: {
        size: 1,
        sha256: "0".repeat(64),
        url: "https://example.invalid",
      },
      cacheName: "fixture.bin",
      downloadTimeoutMs: 0,
    }),
    /download timeout must be positive/,
  );
});

test("build fingerprint is deterministic and invalidates source or metadata changes", () => {
  const root = scratch();
  const source = join(root, "source");
  mkdirSync(source);
  writeFileSync(join(source, "worker.rs"), "fn main() {}\n");
  const args = {
    projectRoot: root,
    inputs: [source],
    metadata: { target: "test", schema: 2 },
  };
  const first = computeBuildFingerprint(args);
  assert.equal(computeBuildFingerprint(args), first);

  writeFileSync(
    join(source, "worker.rs"),
    'fn main() { println!("changed"); }\n',
  );
  assert.notEqual(computeBuildFingerprint(args), first);
  assert.notEqual(
    computeBuildFingerprint({
      ...args,
      metadata: { target: "other", schema: 2 },
    }),
    computeBuildFingerprint(args),
  );
});

function createPreparedBundle(root, fingerprint, architecture = "arm64") {
  const files = {
    worker: "agenteam-document-worker",
    onnxRuntime: "native/onnxruntime.dylib",
    pdfium: "native/pdfium.dylib",
    detectorModel: "models/det.onnx",
    recognizerModel: "models/rec.onnx",
    dictionary: "models/dict.txt",
  };
  for (const path of Object.values(files)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, `fixture:${path}`);
  }
  const resource = (path) => ({
    path,
    size: readFileSync(join(root, path)).length,
    sha256: sha256File(join(root, path)),
    license: "MIT",
    upstreamRevision: "fixture-v1",
    artifactSource: "fixture",
    signing: { kind: "sha256-manifest", identity: "fixture" },
  });
  mkdirSync(join(root, "legal", "PDFIUM-third-party-licenses"), {
    recursive: true,
  });
  for (const name of [
    "NOTICE",
    "ANYDOC",
    "OFFICE",
    "PADDLE",
    "ORT",
    "PDFIUM",
  ]) {
    writeFileSync(join(root, "legal", name), name);
  }
  writeFileSync(
    join(root, "legal", "PDFIUM-third-party-licenses", "LICENSE"),
    "third party",
  );
  chmodSync(join(root, files.worker), 0o755);
  const legalFiles = [
    ...["NOTICE", "ANYDOC", "OFFICE", "PADDLE", "ORT", "PDFIUM"].map((name) =>
      join(root, "legal", name),
    ),
    join(root, "legal", "PDFIUM-third-party-licenses", "LICENSE"),
  ].map((path) => ({
    path: path.slice(root.length + 1).replaceAll("\\", "/"),
    size: readFileSync(path).length,
    sha256: sha256File(path),
  }));
  writeFileSync(
    join(root, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      pipelineVersion: "pipeline-v1",
      platform: "macos",
      architecture,
      buildFingerprint: fingerprint,
      worker: resource(files.worker),
      files: {
        onnxRuntime: resource(files.onnxRuntime),
        pdfium: resource(files.pdfium),
        detectorModel: resource(files.detectorModel),
        recognizerModel: resource(files.recognizerModel),
        dictionary: resource(files.dictionary),
      },
      legalFiles,
    }),
  );
}

function expectedPreparedBundle(target, architecture, buildFingerprint) {
  return {
    target,
    pipelineVersion: "pipeline-v1",
    platform: "macos",
    architecture,
    buildFingerprint,
    requiredLegalFiles: [
      "NOTICE",
      "ANYDOC",
      "OFFICE",
      "PADDLE",
      "ORT",
      "PDFIUM",
    ],
  };
}

test("prepared bundle validation closes warm-cache corruption and target drift", () => {
  const root = scratch();
  createPreparedBundle(root, "a".repeat(64));
  const expected = {
    pipelineVersion: "pipeline-v1",
    platform: "macos",
    architecture: "arm64",
    buildFingerprint: "a".repeat(64),
    requiredLegalFiles: [
      "NOTICE",
      "ANYDOC",
      "OFFICE",
      "PADDLE",
      "ORT",
      "PDFIUM",
    ],
  };
  assert.equal(validatePreparedBundle(root, expected), true);
  assert.equal(
    validatePreparedBundle(root, { ...expected, architecture: "x64" }),
    false,
  );

  const manifestPath = join(root, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.files.unexpected = manifest.files.dictionary;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.equal(validatePreparedBundle(root, expected), false);
  delete manifest.files.unexpected;
  writeFileSync(manifestPath, JSON.stringify(manifest));

  manifest.worker.signing.identity = "";
  writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.equal(validatePreparedBundle(root, expected), false);
  manifest.worker.signing.identity = "fixture";
  writeFileSync(manifestPath, JSON.stringify(manifest));

  chmodSync(join(root, manifest.worker.path), 0o644);
  assert.equal(
    validatePreparedBundle(root, expected, { hostPlatform: "darwin" }),
    false,
  );
  assert.equal(
    validatePreparedBundle(root, expected, { hostPlatform: "linux" }),
    false,
  );
  if (process.platform !== "win32") {
    assert.equal(validatePreparedBundle(root, expected), false);
  } else {
    assert.equal(validatePreparedBundle(root, expected), true);
  }
  chmodSync(join(root, manifest.worker.path), 0o755);

  writeFileSync(join(root, "legal", "NOTICE"), "corrupt but nonempty");
  assert.equal(validatePreparedBundle(root, expected), false);
  writeFileSync(join(root, "legal", "NOTICE"), "NOTICE");

  writeFileSync(join(root, "models", "det.onnx"), "corrupt");
  assert.equal(validatePreparedBundle(root, expected), false);
});

test("exact-target prepared runtime ignores the opposite packaging projection", () => {
  const root = scratch();
  const armFingerprint = "a".repeat(64);
  const x64Fingerprint = "b".repeat(64);
  const armExpected = expectedPreparedBundle(
    "aarch64-apple-darwin",
    "arm64",
    armFingerprint,
  );
  const x64Expected = expectedPreparedBundle(
    "x86_64-apple-darwin",
    "x64",
    x64Fingerprint,
  );

  const armProjection = join(root, "arm-current-projection");
  const x64Prepared = join(root, "prepared", "x86_64-apple-darwin");
  createPreparedBundle(armProjection, armFingerprint, "arm64");
  createPreparedBundle(x64Prepared, x64Fingerprint, "x64");

  const x64Runtime = documentRuntimeFromPreparedBundle(
    x64Prepared,
    x64Expected,
  );
  assert.equal(x64Runtime.target, "x86_64-apple-darwin");
  assert.equal(x64Runtime.architecture, "x64");
  assert.equal(
    documentRuntimeFromPreparedBundle(armProjection, x64Expected),
    null,
  );
  const x64Projection = join(root, "x64-current-projection");
  const armPrepared = join(root, "prepared", "aarch64-apple-darwin");
  createPreparedBundle(x64Projection, x64Fingerprint, "x64");
  createPreparedBundle(armPrepared, armFingerprint, "arm64");
  const armRuntime = documentRuntimeFromPreparedBundle(
    armPrepared,
    armExpected,
  );
  assert.equal(armRuntime.target, "aarch64-apple-darwin");
  assert.equal(armRuntime.architecture, "arm64");
  assert.equal(
    documentRuntimeFromPreparedBundle(x64Projection, armExpected),
    null,
  );
});

test("prepare lock serializes concurrent callers in one repository cache", async () => {
  const root = scratch();
  const events = [];
  let releaseFirst;
  let markFirstEntered;
  let markSecondWaiting;
  const firstEntered = new Promise((resolve) => {
    markFirstEntered = resolve;
  });
  const secondWaiting = new Promise((resolve) => {
    markSecondWaiting = resolve;
  });
  const release = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const first = withResourcePrepareLock(
    root,
    async () => {
      events.push("first:start");
      markFirstEntered();
      await release;
      events.push("first:end");
    },
    { pollMs: 1 },
  );
  await firstEntered;
  const second = withResourcePrepareLock(
    root,
    async () => {
      events.push("second:start");
    },
    { pollMs: 1, onWait: markSecondWaiting },
  );
  await secondWaiting;
  assert.deepEqual(events, ["first:start"]);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(events, ["first:start", "first:end", "second:start"]);
});

test('locked resource transport is bounded by default and validates before publishing cache', async t => {
  const root = scratch();
  const bytes = Buffer.from('locked resource');
  const fixture = join(root, 'source'); writeFileSync(fixture, bytes);
  const server = createServer((_req, res) => res.end(bytes));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const entry = { size: bytes.length, sha256: sha256File(fixture), url: `http://127.0.0.1:${server.address().port}/resource` };
  const timeouts = [];
  t.mock.method(AbortSignal, 'timeout', ms => { timeouts.push(ms); return new AbortController().signal; });
  const options = { cacheRoot: root, entry, cacheName: 'test.bin' };
  const cached = await acquireLockedResource(options);
  assert.deepEqual(timeouts, [30 * 60 * 1000]);
  assert.deepEqual(readFileSync(cached), bytes);
  server.closeAllConnections(); server.close();
  assert.equal(await acquireLockedResource({ ...options, offline: true }), cached);
  writeFileSync(cached, 'corrupt');
  await assert.rejects(acquireLockedResource({ ...options, fetchBytes: async () => Buffer.from('bad') }), /digest mismatch/);
  assert.equal(validateLockedFile(cached, entry), false);
});

test('Node plus curl share five attempts and curl has enough time for its remaining four', async t => {
  const { default: childProcess } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const root = scratch(); const bytes = Buffer.from('curl resource');
  const fixture = join(root, 'source'); writeFileSync(fixture, bytes);
  let nodeCalls = 0;
  const server = createServer((_req, res) => { nodeCalls++; res.writeHead(503); res.end('busy'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const entry = { size: bytes.length, sha256: sha256File(fixture), url: `http://127.0.0.1:${server.address().port}/resource` };
  let calls = 0;
  const stub = t.mock.method(childProcess, 'execFileSync', (binary, args, options) => {
    calls++;
    assert.equal(binary, 'curl');
    assert.equal(args[args.indexOf('--max-time') + 1], '300');
    assert.equal(args[args.indexOf('--retry') + 1], '3');
    assert.ok(options.timeout >= 4 * 300_000 + 3000);
    writeFileSync(args[args.indexOf('--output') + 1], bytes);
  });
  syncBuiltinESMExports();
  try {
    const path = await acquireLockedResource({ cacheRoot: root, entry, cacheName: 'test.bin', downloadTimeoutMs: 300_000 });
    assert.deepEqual(readFileSync(path), bytes);
    assert.equal(calls, 1);
    assert.equal(nodeCalls, 1);
  } finally { stub.mock.restore(); syncBuiltinESMExports(); }
});

function createOrtFixtureSources(root, dylibPayload = "unsigned-ort-macho-v1") {
  const artifactRoot = join(root, "ort-build-out");
  const legalRoot = join(root, "ort-source-tree");
  mkdirSync(artifactRoot, { recursive: true });
  mkdirSync(legalRoot, { recursive: true });
  writeFileSync(join(artifactRoot, "libonnxruntime.1.28.0.dylib"), dylibPayload);
  writeFileSync(join(legalRoot, "LICENSE"), "MIT License - ONNX Runtime\n");
  writeFileSync(join(legalRoot, "ThirdPartyNotices.txt"), "Third Party Notices\n");
  return { artifactRoot, legalRoot };
}

test("macOS ORT base layer reuses verified unsigned dylib across appVersion bumps while final bundle fingerprint tracks appVersion and signingIdentity", () => {
  const root = scratch();
  const recipeFile = join(root, "recipe.mjs");
  writeFileSync(recipeFile, "export const recipe = 1;\n");
  const cacheRoot = join(root, "cache");
  const ortEntry = {
    version: "1.28.0",
    license: "MIT",
    upstreamRevision: "v1.28.0",
    libraryPattern: "libonnxruntime*.dylib",
    sourceBuild: {
      repository: "https://github.com/microsoft/onnxruntime.git",
      commit: "1111111111111111111111111111111111111111",
      deploymentTarget: "13.0",
    },
  };
  const toolchain = {
    xcodeVersion: "Xcode 26.0\nBuild version 26A100",
    macosSdkVersion: "26.0",
    cmakeVersion: "cmake version 3.31.6",
    clangVersion: "Apple clang version 17.0.0",
  };

  const baseFp1 = computeMacOrtBaseFingerprint({
    projectRoot: root,
    target: "aarch64-apple-darwin",
    ortEntry,
    toolchain,
    inputs: [recipeFile],
  });
  const baseFp2 = computeMacOrtBaseFingerprint({
    projectRoot: root,
    target: "aarch64-apple-darwin",
    ortEntry,
    toolchain,
    inputs: [recipeFile],
  });
  assert.equal(baseFp1, baseFp2);

  // Final prepared bundle fingerprint MUST still change on appVersion or signingIdentity change
  const bundleBaseArgs = {
    projectRoot: root,
    target: "aarch64-apple-darwin",
    pipelineVersion: 1,
    targetLock: { platform: "macos", architecture: "arm64", onnxRuntime: ortEntry },
    sharedLock: {},
    rustcIdentity: "rustc 1.92.0",
    inputs: [recipeFile],
  };
  const bundleV1Unsigned = computePreparedBundleFingerprint({
    ...bundleBaseArgs,
    appVersion: "0.8.16",
    signingIdentity: "development-build",
  });
  const bundleV2Unsigned = computePreparedBundleFingerprint({
    ...bundleBaseArgs,
    appVersion: "0.8.17",
    signingIdentity: "development-build",
  });
  const bundleV2Signed = computePreparedBundleFingerprint({
    ...bundleBaseArgs,
    appVersion: "0.8.17",
    signingIdentity: "Developer ID Application: AgenTeam (TEAM123456)",
  });
  assert.notEqual(bundleV1Unsigned, bundleV2Unsigned);
  assert.notEqual(bundleV2Unsigned, bundleV2Signed);

  let buildCount = 0;
  const first = resolveMacOrtSourceArtifacts({
    cacheRoot,
    target: "aarch64-apple-darwin",
    ortEntry,
    ortBaseFingerprint: baseFp1,
    force: false,
    buildFromSource: () => {
      buildCount += 1;
      return createOrtFixtureSources(join(root, `build-${buildCount}`));
    },
  });
  assert.equal(buildCount, 1);
  assert.equal(first.fromBaseCache, false);

  const manifest = JSON.parse(
    readFileSync(join(first.baseDir, ORT_BASE_MANIFEST_FILENAME), "utf8"),
  );
  assert.equal(manifest.signed, false);
  assert.equal(manifest.libraryFilename, "libonnxruntime.1.28.0.dylib");
  assert.equal(manifest.files.length, 3);

  // Simulated next release (appVersion bump): same ortBaseFingerprint hits cache without rebuilding
  const second = resolveMacOrtSourceArtifacts({
    cacheRoot,
    target: "aarch64-apple-darwin",
    ortEntry,
    ortBaseFingerprint: baseFp2,
    force: false,
    buildFromSource: () => {
      buildCount += 1;
      throw new Error("should not rebuild on verified ORT base cache hit");
    },
  });
  assert.equal(buildCount, 1);
  assert.equal(second.fromBaseCache, true);
  assert.equal(second.artifactRoot, first.artifactRoot);
  assert.equal(second.legalRoot, first.legalRoot);
});

test("macOS ORT base layer invalidates on commit, deploymentTarget, toolchain, or recipe change", () => {
  const root = scratch();
  const recipeFile = join(root, "recipe.mjs");
  writeFileSync(recipeFile, "export const recipe = 1;\n");
  const ortEntry = {
    version: "1.28.0",
    license: "MIT",
    upstreamRevision: "v1.28.0",
    libraryPattern: "libonnxruntime*.dylib",
    sourceBuild: {
      repository: "https://github.com/microsoft/onnxruntime.git",
      commit: "1111111111111111111111111111111111111111",
      deploymentTarget: "13.0",
    },
  };
  const toolchain = {
    xcodeVersion: "Xcode 26.0",
    macosSdkVersion: "26.0",
    cmakeVersion: "3.31.6",
    clangVersion: "17.0.0",
  };
  const base = computeMacOrtBaseFingerprint({
    projectRoot: root,
    target: "aarch64-apple-darwin",
    ortEntry,
    toolchain,
    inputs: [recipeFile],
  });

  const diffCommit = computeMacOrtBaseFingerprint({
    projectRoot: root,
    target: "aarch64-apple-darwin",
    ortEntry: {
      ...ortEntry,
      sourceBuild: { ...ortEntry.sourceBuild, commit: "2222222222222222222222222222222222222222" },
    },
    toolchain,
    inputs: [recipeFile],
  });
  const diffDeploy = computeMacOrtBaseFingerprint({
    projectRoot: root,
    target: "aarch64-apple-darwin",
    ortEntry: {
      ...ortEntry,
      sourceBuild: { ...ortEntry.sourceBuild, deploymentTarget: "14.0" },
    },
    toolchain,
    inputs: [recipeFile],
  });
  const diffSdk = computeMacOrtBaseFingerprint({
    projectRoot: root,
    target: "aarch64-apple-darwin",
    ortEntry,
    toolchain: { ...toolchain, macosSdkVersion: "26.1" },
    inputs: [recipeFile],
  });
  const diffArch = computeMacOrtBaseFingerprint({
    projectRoot: root,
    target: "x86_64-apple-darwin",
    ortEntry,
    toolchain,
    inputs: [recipeFile],
  });
  assert.notEqual(diffCommit, base);
  assert.notEqual(diffDeploy, base);
  assert.notEqual(diffSdk, base);
  assert.notEqual(diffArch, base);

  writeFileSync(recipeFile, "export const recipe = 2;\n");
  const diffRecipe = computeMacOrtBaseFingerprint({
    projectRoot: root,
    target: "aarch64-apple-darwin",
    ortEntry,
    toolchain,
    inputs: [recipeFile],
  });
  assert.notEqual(diffRecipe, base);
});

test("macOS ORT base layer rejects 1-byte dylib tamper, missing license, or extra file and falls back to clean rebuild", () => {
  const root = scratch();
  const recipeFile = join(root, "recipe.mjs");
  writeFileSync(recipeFile, "export const recipe = 1;\n");
  const cacheRoot = join(root, "cache");
  const ortEntry = {
    version: "1.28.0",
    license: "MIT",
    upstreamRevision: "v1.28.0",
    libraryPattern: "libonnxruntime*.dylib",
    sourceBuild: {
      repository: "https://github.com/microsoft/onnxruntime.git",
      commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      deploymentTarget: "13.0",
    },
  };
  const toolchain = {
    xcodeVersion: "Xcode 26.0",
    macosSdkVersion: "26.0",
    cmakeVersion: "3.31.6",
    clangVersion: "17.0.0",
  };
  const fp = computeMacOrtBaseFingerprint({
    projectRoot: root,
    target: "aarch64-apple-darwin",
    ortEntry,
    toolchain,
    inputs: [recipeFile],
  });
  const expected = {
    target: "aarch64-apple-darwin",
    ortBaseFingerprint: fp,
    commit: ortEntry.sourceBuild.commit,
    deploymentTarget: ortEntry.sourceBuild.deploymentTarget,
    libraryPattern: ortEntry.libraryPattern,
  };

  let buildCount = 0;
  const first = resolveMacOrtSourceArtifacts({
    cacheRoot,
    target: "aarch64-apple-darwin",
    ortEntry,
    ortBaseFingerprint: fp,
    force: false,
    buildFromSource: () => {
      buildCount += 1;
      return createOrtFixtureSources(join(root, `build-${buildCount}`), "ABCDEFGH12345678");
    },
  });
  assert.equal(buildCount, 1);

  // Flip exactly 1 byte while keeping exact file size identical
  const cachedDylib = join(first.baseDir, "native", "libonnxruntime.1.28.0.dylib");
  const tampered = Buffer.from(readFileSync(cachedDylib));
  tampered[0] ^= 0x01;
  writeFileSync(cachedDylib, tampered);
  assert.equal(validateMacOrtBaseCache(first.baseDir, expected), null);

  // Resolver must reject tampered cache and cleanly rebuild
  const rebuilt = resolveMacOrtSourceArtifacts({
    cacheRoot,
    target: "aarch64-apple-darwin",
    ortEntry,
    ortBaseFingerprint: fp,
    force: false,
    buildFromSource: () => {
      buildCount += 1;
      return createOrtFixtureSources(join(root, `build-${buildCount}`), "ABCDEFGH12345678");
    },
  });
  assert.equal(buildCount, 2);
  assert.equal(rebuilt.fromBaseCache, false);
  assert.ok(validateMacOrtBaseCache(rebuilt.baseDir, expected));

  // Unexpected extra file must fail validation
  writeFileSync(join(rebuilt.baseDir, "native", "injected.dylib"), "evil");
  assert.equal(validateMacOrtBaseCache(rebuilt.baseDir, expected), null);
  rmSync(join(rebuilt.baseDir, "native", "injected.dylib"));
  assert.ok(validateMacOrtBaseCache(rebuilt.baseDir, expected));

  // Missing LICENSE must fail validation
  rmSync(join(rebuilt.baseDir, "legal", "LICENSE"));
  assert.equal(validateMacOrtBaseCache(rebuilt.baseDir, expected), null);
});

test("build_windows.ps1 SkipNpmCi guard verifies lockfile consistency and preserves default npm ci", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  const script = readFileSync(join(repoRoot, "build_windows.ps1"), "utf8");
  assert.match(script, /\[switch\]\$SkipNpmCi/);
  assert.match(script, /\$env:AGENTEAM_SKIP_NPM_CI -eq '1'/);
  assert.match(script, /& npm ci --no-audit --no-fund/);

  const match = script.match(/\$lockVerifyScript = @'\r?\n([\s\S]*?)\r?\n'@/);
  assert.ok(match, "build_windows.ps1 must embed lockfile verification script for SkipNpmCi");
  const verifyScript = match[1];

  const dir = scratch();
  const rootLock = join(dir, "package-lock.json");
  const installedLock = join(dir, ".package-lock.json");

  const validRoot = {
    name: "agenteam",
    version: "0.8.16",
    lockfileVersion: 3,
    packages: {
      "": { name: "agenteam", version: "0.8.16" },
      "node_modules/esbuild": { version: "0.27.7", integrity: "sha512-aaa" },
      "node_modules/@esbuild/darwin-arm64": { version: "0.27.7", optional: true, integrity: "sha512-mac" },
    },
  };
  const validInstalled = {
    name: "agenteam",
    version: "0.8.16",
    lockfileVersion: 3,
    packages: {
      "node_modules/esbuild": { version: "0.27.7", integrity: "sha512-aaa" },
    },
  };
  writeFileSync(rootLock, JSON.stringify(validRoot));
  writeFileSync(installedLock, JSON.stringify(validInstalled));
  execFileSync(process.execPath, ["-e", verifyScript, rootLock, installedLock], { stdio: "pipe" });

  // Version mismatch must fail
  writeFileSync(
    installedLock,
    JSON.stringify({
      ...validInstalled,
      packages: { "node_modules/esbuild": { version: "0.25.0", integrity: "sha512-aaa" } },
    }),
  );
  assert.throws(() =>
    execFileSync(process.execPath, ["-e", verifyScript, rootLock, installedLock], { stdio: "pipe" }),
  );

  // Missing required package must fail
  writeFileSync(installedLock, JSON.stringify({ ...validInstalled, packages: {} }));
  assert.throws(() =>
    execFileSync(process.execPath, ["-e", verifyScript, rootLock, installedLock], { stdio: "pipe" }),
  );

  // Unexpected extra package must fail
  writeFileSync(
    installedLock,
    JSON.stringify({
      ...validInstalled,
      packages: {
        ...validInstalled.packages,
        "node_modules/rogue": { version: "1.0.0", integrity: "sha512-bad" },
      },
    }),
  );
  assert.throws(() =>
    execFileSync(process.execPath, ["-e", verifyScript, rootLock, installedLock], { stdio: "pipe" }),
  );
});

test("build_macos.sh runs prepare-cuse-bundle.mjs --locked before prepare-native-inference.mjs and tauri build", () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  const script = readFileSync(join(repoRoot, "build_macos.sh"), "utf8");
  const buildSectionStart = script.indexOf('[7/7]');
  assert.notEqual(buildSectionStart, -1);
  const targetLoopStart = script.indexOf('for TARGET in "${BUILD_TARGETS[@]}"; do', buildSectionStart);
  assert.notEqual(targetLoopStart, -1);
  const loopBody = script.slice(targetLoopStart);
  const cuseIndex = loopBody.indexOf('prepare-cuse-bundle.mjs" "$TARGET" --locked');
  const nativeInfIndex = loopBody.indexOf('prepare-native-inference.mjs" "$TARGET"');
  const tauriBuildIndex = loopBody.indexOf('tauri:build:prepared');
  assert.ok(cuseIndex !== -1, "build_macos.sh must invoke prepare-cuse-bundle.mjs --locked");
  assert.ok(nativeInfIndex !== -1, "build_macos.sh must invoke prepare-native-inference.mjs");
  assert.ok(tauriBuildIndex !== -1, "build_macos.sh must invoke tauri:build:prepared");
  assert.ok(
    cuseIndex < nativeInfIndex && nativeInfIndex < tauriBuildIndex,
    `expected Cuse check (${cuseIndex}) before native inference (${nativeInfIndex}) and tauri build (${tauriBuildIndex})`,
  );
});
