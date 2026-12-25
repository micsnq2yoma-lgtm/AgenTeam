import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { load as parseYaml } from 'js-yaml';
import {
  buildReleaseManifest,
  validateReleaseManifest,
  verifyInstaller,
} from './agenteam-release.mjs';
import {
  IMMUTABLE_CACHE_CONTROL,
  LATEST_CACHE_CONTROL,
  publishMacosReleaseToR2,
} from './publish-r2-release.mjs';
import { importProfile } from './import-agenteam-profile.mjs';

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agenteam-release-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function resolvePosixBash() {
  if (process.platform !== 'win32') return 'bash';
  if (process.env.AGENTEAM_TEST_BASH) return process.env.AGENTEAM_TEST_BASH;
  const candidates = [];
  const git = spawnSync('where.exe', ['git'], { encoding: 'utf8' });
  if (git.status === 0) {
    for (const line of git.stdout
      .split(/\r?\n/)
      .map(value => value.trim())
      .filter(Boolean)) {
      const root = resolve(dirname(line), '..');
      candidates.push(join(root, 'bin', 'bash.exe'), join(root, 'usr', 'bin', 'bash.exe'));
    }
  }
  candidates.push('C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe');
  return candidates.find(candidate => existsSync(candidate)) ?? null;
}

function extractWorkflowStep(workflowText, stepName) {
  const normalized = workflowText.replace(/\r\n/g, '\n');
  const marker = `      - name: ${stepName}`;
  const start = normalized.indexOf(marker);
  assert.notEqual(start, -1, `missing workflow step: ${stepName}`);
  const rest = normalized.slice(start + marker.length);
  const nextStep = rest.search(/\n {6}- (?:name:|uses:)|\n {2}[a-z0-9_-]+:/i);
  return nextStep === -1 ? normalized.slice(start) : normalized.slice(start, start + marker.length + nextStep);
}

function extractWorkflowJob(workflowText, jobId) {
  const normalized = workflowText.replace(/\r\n/g, '\n');
  const header = `\n  ${jobId}:\n`;
  const start = normalized.indexOf(header);
  assert.notEqual(start, -1, `missing workflow job: ${jobId}`);
  const rest = normalized.slice(start + header.length);
  const nextJob = rest.search(/\n {2}[A-Za-z0-9_-]+:\n/);
  return normalized.slice(start, nextJob === -1 ? normalized.length : start + header.length + nextJob);
}

test('the release verifier accepts Tauri signatures and rejects altered files and foreign keys', async t => {
  const dir = await scratch(t);
  const cli = resolve(import.meta.dirname, '../node_modules/@tauri-apps/cli/tauri.js');
  const signer = (...args) => execFileSync(process.execPath, [cli, 'signer', ...args], { stdio: 'pipe' });
  const artifact = join(dir, 'candidate.exe');
  const key = join(dir, 'test.key');
  await writeFile(artifact, 'release verifier fixture');
  signer('generate', '--ci', '--password', 'fixture', '--write-keys', key);
  signer('sign', '--password', 'fixture', '--private-key-path', key, artifact);
  const signature = await readFile(artifact + '.sig', 'utf8');
  const publicKey = await readFile(key + '.pub', 'utf8');
  await verifyInstaller(artifact, signature, publicKey);
  const componentKey = await readFile(resolve(import.meta.dirname, '../src-tauri/component-resources.pub'), 'utf8');
  await assert.rejects(verifyInstaller(artifact, signature, componentKey), /signing key/);
  await writeFile(artifact, 'altered release verifier fixture');
  await assert.rejects(verifyInstaller(artifact, signature, publicKey), /Invalid installer signature/);
});

test('first-launch import copies portable content once and excludes pending updates and credentials', async t => {
  const home = await scratch(t);
  const legacy = join(home, '.myagents');
  await mkdir(join(legacy, 'skills'), { recursive: true });
  await writeFile(join(legacy, 'skills', 'hello.md'), 'hello');
  await writeFile(join(legacy, 'pending_update.bin'), 'old installer');
  await writeFile(join(legacy, 'config.json'), 'private');
  assert.deepEqual(await importProfile(home), ['skills']);
  const dest = join(home, '.agenteam');
  assert.equal(await readFile(join(dest, 'skills', 'hello.md'), 'utf8'), 'hello');
  await assert.rejects(readFile(join(dest, 'config.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(dest, 'pending_update.bin')), { code: 'ENOENT' });
  await assert.rejects(importProfile(home), /already has a profile/);
  assert.equal(await readFile(join(legacy, 'config.json'), 'utf8'), 'private');
});

test('Windows upgrade verification script enforces disposable-runner guard, resource checks, and post-upgrade launch smoke', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  const upgradeScript = await readFile(join(repoRoot, 'qa/verify-windows-candidate-upgrade.ps1'), 'utf8');
  const releaseWorkflow = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');

  assert.match(upgradeScript, /GITHUB_ACTIONS\s+-ne\s+'true'/);
  assert.match(upgradeScript, /RUNNER_OS\s+-ne\s+'Windows'/);
  assert.match(upgradeScript, /GITHUB_REPOSITORY\s+-ne\s+'micsnq2yoma-lgtm\/AgenTeam'/);

  for (const requiredResource of [
    'server-dist.js',
    'nodejs/node.exe',
    'cli/agenteam.cjs',
    'document-processing',
    'claude-agent-sdk/claude.exe',
    'legal',
  ]) {
    assert.ok(upgradeScript.includes(`'${requiredResource}'`), `upgrade script must verify ${requiredResource}`);
  }

  assert.match(upgradeScript, /verify-license-contract\.mjs\s+--list-legal-files/);
  assert.match(upgradeScript, /skills\/upgrade-fixture/);
  assert.match(upgradeScript, /config\.json/);
  assert.match(upgradeScript, /Assert-UserDataIntact\s+'post-upgrade'/);
  assert.match(upgradeScript, /Assert-UserDataIntact\s+'post-launch'/);
  assert.match(upgradeScript, /app\.lock/);
  assert.match(upgradeScript, /Start-Sleep\s+-Seconds\s+3/);
  assert.match(upgradeScript, /taskkill\.exe\s+\/PID\s+\$app\.Id\s+\/T\s+\/F/);

  assert.match(releaseWorkflow, /timeout-minutes:\s*10[\s\S]*verify-windows-candidate-upgrade\.ps1/);
  assert.match(releaseWorkflow, /Start-Sleep\s+-Seconds\s+3/);
  assert.match(releaseWorkflow, /taskkill\.exe\s+\/PID\s+\$app\.Id\s+\/T\s+\/F/);
});

test('self-hosted release mirror, updater endpoint, upgrade feed, and release CI caches stay aligned', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  const tauriConf = JSON.parse(await readFile(join(repoRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
  const upgradeScript = await readFile(join(repoRoot, 'qa/verify-windows-candidate-upgrade.ps1'), 'utf8');
  const publishScript = await readFile(join(repoRoot, 'publish_windows.ps1'), 'utf8');
  const releaseWorkflow = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');

  assert.deepEqual(tauriConf.plugins.updater.endpoints, [
    'https://download.agenteamhub.com/releases/latest.json',
  ]);
  assert.match(upgradeScript, /https:\/\/download\.agenteamhub\.com\/releases\/latest\.json/);
  assert.doesNotMatch(upgradeScript, /api\.github\.com\/repos\/micsnq2yoma-lgtm\/AgenTeam\/releases\/latest/);
  assert.match(publishScript, /https:\/\/download\.agenteamhub\.com\/releases/);
  assert.match(publishScript, /--base-url\s+\$BaseUrl/);
  assert.match(
    releaseWorkflow,
    /Swatinem\/rust-cache@v2[\s\S]*workspaces:\s*\|\s*\r?\n\s*src-tauri\s*\r?\n\s*src-tauri\/document-worker\s*\r?\n[\s\S]*cache-on-failure:\s*true/,
  );
  assert.match(releaseWorkflow, /actions\/setup-node@v4[\s\S]*cache:\s*'npm'/);
  assert.match(releaseWorkflow, /publish_r2:[\s\S]*default:\s*false/);
  assert.doesNotMatch(releaseWorkflow, /branches:\s*\[codex\/agenteam-release\]/);
  assert.doesNotMatch(releaseWorkflow, /^ {2}draft:\r?$/m);
  assert.match(
    releaseWorkflow,
    /publish_r2:\s*\r?\n\s*if:\s*github\.ref_type == 'tag' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.publish_r2 == true\)/,
  );
  assert.match(releaseWorkflow, /needs:\s*\[windows,\s*upgrade\]/);
  assert.match(
    releaseWorkflow,
    /node scripts\/publish-r2-release\.mjs candidate --confirm-direct-production-publish(?:\r?\n|$)/,
  );
  assert.match(
    releaseWorkflow,
    /files=\(candidate\/latest\.json candidate\/\*-setup\.exe\.sig candidate\/SHA256SUMS\)/,
  );
  assert.match(releaseWorkflow, /gh release create "\$GITHUB_REF_NAME" "\$\{files\[@\]\}"/);
  assert.doesNotMatch(releaseWorkflow, /gh release create[^\n]*candidate\/\*/);
  assert.equal(tauriConf.bundle.windows.nsis.compression, 'lzma');

  const cargoToml = await readFile(join(repoRoot, 'src-tauri/Cargo.toml'), 'utf8');
  assert.doesNotMatch(cargoToml, /^tauri\s*=.*"devtools"|^\s*panic\s*=\s*"abort"/m);
  assert.match(await readFile(join(repoRoot, 'src-tauri/nsis/installer.nsi'), 'utf8'), /SetCompressor \/SOLID "{{compression}}"/);
  assert.match(cargoToml, /\[profile\.release\][\s\S]*opt-level\s*=\s*3[\s\S]*lto\s*=\s*"thin"[\s\S]*codegen-units\s*=\s*16[\s\S]*strip\s*=\s*true/);
});

test('ISS-017 macOS release workflows are decoupled from release.yml and uphold signed/unsigned redlines', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  const macosConf = JSON.parse(await readFile(join(repoRoot, 'src-tauri/tauri.macos.conf.json'), 'utf8'));
  const buildMacosScript = await readFile(join(repoRoot, 'build_macos.sh'), 'utf8');
  const unsignedWorkflowText = await readFile(join(repoRoot, '.github/workflows/macos-unsigned-dmg.yml'), 'utf8');
  const releaseWorkflowText = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  const macosWorkflowText = await readFile(join(repoRoot, '.github/workflows/release-macos.yml'), 'utf8');
  const managedCodexWorkflow = await readFile(join(repoRoot, '.github/workflows/publish-managed-codex.yml'), 'utf8');
  const releaseWorkflow = parseYaml(releaseWorkflowText);
  const macosWorkflow = parseYaml(macosWorkflowText);

  // macOS isolated static feed & bundle identity
  assert.equal(macosConf.identifier, 'com.agenteam.desktop');
  assert.equal(macosConf.bundle.macOS.minimumSystemVersion, '13.5');
  assert.deepEqual(macosConf.plugins.updater.endpoints, [
    'https://download.agenteamhub.com/releases/latest-macos.json',
  ]);

  // macos-unsigned-dmg.yml: free macos-15 runner, never self-hosted, dual caches, Info.plist checks, 14-day artifact
  assert.match(unsignedWorkflowText, /runs-on:\s*macos-15/);
  assert.doesNotMatch(unsignedWorkflowText, /runs-on:\s*macos-26|self-hosted/i);
  assert.match(unsignedWorkflowText, /Swatinem\/rust-cache@v2[\s\S]*src-tauri[\s\S]*src-tauri\/document-worker/);
  assert.match(unsignedWorkflowText, /path:\s*src-tauri\/resources\/document-processing-cache\/prepared/);
  assert.match(unsignedWorkflowText, /\.\/build_macos\.sh\s+--ci\s+--unsigned\s+--target/);
  assert.match(unsignedWorkflowText, /CFBundleIdentifier/);
  assert.match(unsignedWorkflowText, /com\.agenteam\.desktop/);
  assert.match(unsignedWorkflowText, /LSMinimumSystemVersion/);
  assert.match(unsignedWorkflowText, /13\.5/);
  assert.match(unsignedWorkflowText, /retention-days:\s*14/);

  // release.yml: Windows-only pipeline with zero macOS coupling
  assert.doesNotMatch(releaseWorkflowText, /macos/i);
  assert.doesNotMatch(releaseWorkflowText, /APPLE_|notarytool|stapler/i);
  assert.deepEqual(Object.keys(releaseWorkflow.jobs), ['windows', 'upgrade', 'publish_r2']);
  assert.deepEqual(Object.keys(releaseWorkflow.on.workflow_dispatch.inputs), ['qa_baseline', 'publish_r2']);
  assert.doesNotMatch(releaseWorkflowText, /self-hosted/i);
  assert.match(
    releaseWorkflowText,
    /Swatinem\/rust-cache@v2[\s\S]*workspaces:[\s\S]*src-tauri[\s\S]*src-tauri\/document-worker[\s\S]*cache-on-failure:\s*true/
  );
  assert.match(releaseWorkflowText, /publish_r2:[\s\S]*default:\s*false/);
  assert.match(
    releaseWorkflowText,
    /node scripts\/publish-r2-release\.mjs candidate --confirm-direct-production-publish(?:\r?\n|$)/
  );

  // release-macos.yml: manual-only trigger, independent concurrency, and explicit inputs
  assert.deepEqual(Object.keys(macosWorkflow.on), ['workflow_dispatch']);
  const macosInputs = macosWorkflow.on.workflow_dispatch.inputs;
  assert.equal(macosInputs.ref_tag.type, 'string');
  assert.equal(macosInputs.ref_tag.required, false);
  assert.equal(macosInputs.ref_tag.default, '');
  assert.equal(macosInputs.mode.type, 'choice');
  assert.equal(macosInputs.mode.default, 'auto');
  assert.deepEqual(macosInputs.mode.options, ['auto', 'unsigned_internal', 'signed_notarized']);
  assert.equal(macosInputs.publish_macos_r2.type, 'boolean');
  assert.equal(macosInputs.publish_macos_r2.default, false);
  assert.equal(macosWorkflow.permissions.contents, 'read');
  assert.equal(macosWorkflow.concurrency.group, 'agenteam-release-macos-${{ inputs.ref_tag || github.ref_name }}');
  assert.equal(macosWorkflow.concurrency['cancel-in-progress'], false);
  assert.doesNotMatch(macosWorkflowText, /self-hosted/i);
  assert.doesNotMatch(
    macosWorkflowText,
    /runs-on:\s*macos-15(?:\s|$)/,
    'release-macos.yml must not run on macos-15 (Xcode 16 / macOS 15 SDK lacks MTLSamplerReductionMode required by apple-metal v0.8.8)'
  );
  assert.deepEqual(Object.keys(macosWorkflow.jobs), ['macos_arm64_unsigned', 'macos_arm64_signed', 'publish_macos_r2']);
  assert.equal(macosWorkflow.jobs.prepare, undefined, 'no shared prepare job may force agenteam-signing on unsigned runs');
  assert.doesNotMatch(macosWorkflowText, /needs\.prepare/);

  // Both build tracks run on the free macos-26 public pool (Xcode 26 / macOS 26 SDK,
  // required by apple-metal v0.8.8) with queue headroom, and fail fast if the SDK drifts
  for (const jobId of ['macos_arm64_unsigned', 'macos_arm64_signed']) {
    assert.equal(macosWorkflow.jobs[jobId]['runs-on'], 'macos-26');
    assert.equal(macosWorkflow.jobs[jobId]['timeout-minutes'], 360);
    const sdkStep = macosWorkflow.jobs[jobId].steps.find(
      step => step.name === 'Verify macOS 26 SDK toolchain'
    );
    assert.ok(sdkStep, `${jobId} must verify the active Xcode / macOS 26 SDK before building`);
    assert.match(sdkStep.run, /xcodebuild -version/);
    assert.match(sdkStep.run, /xcrun --sdk macosx --show-sdk-version/);
    assert.match(sdkStep.run, /SDK_MAJOR\}?" -lt 26/);
    assert.match(sdkStep.run, /exit 1/);
  }

  // Unsigned internal track is physically decoupled from agenteam-signing:
  // no environment, no secrets, so `--ref main` dispatches never hit environment protection rules
  const unsignedJob = macosWorkflow.jobs.macos_arm64_unsigned;
  const unsignedJobText = extractWorkflowJob(macosWorkflowText, 'macos_arm64_unsigned');
  assert.equal(unsignedJob.environment, undefined, 'macos_arm64_unsigned must never declare an environment');
  assert.doesNotMatch(unsignedJobText, /^\s+environment:/m);
  assert.doesNotMatch(unsignedJobText, /secrets\./);
  assert.doesNotMatch(unsignedJobText, /agenteam-signing/);
  assert.match(
    unsignedJob.if,
    /github\.repository == 'micsnq2yoma-lgtm\/AgenTeam' && \(inputs\.mode == 'unsigned_internal' \|\| \(inputs\.mode == 'auto' && github\.ref_type != 'tag'\)\)/
  );
  assert.doesNotMatch(unsignedJob.if, /signed_notarized/);
  assert.equal(unsignedJob.concurrency?.['cancel-in-progress'], false);
  assert.equal(
    unsignedJob.concurrency?.group,
    'agenteam-release-macos-unsigned-${{ inputs.ref_tag || github.ref_name }}'
  );

  // Signed notarized track stays pinned to the agenteam-signing environment and
  // only runs for explicit signed_notarized or auto dispatched on a tag ref
  const signedJob = macosWorkflow.jobs.macos_arm64_signed;
  assert.equal(signedJob.environment, 'agenteam-signing');
  assert.match(
    signedJob.if,
    /github\.repository == 'micsnq2yoma-lgtm\/AgenTeam' && \(inputs\.mode == 'signed_notarized' \|\| \(inputs\.mode == 'auto' && github\.ref_type == 'tag'\)\)/
  );
  assert.doesNotMatch(signedJob.if, /unsigned_internal/);

  // ref_tag is validated before checkout and never interpolated into run scripts
  for (const jobId of ['macos_arm64_unsigned', 'macos_arm64_signed']) {
    const steps = macosWorkflow.jobs[jobId].steps;
    const validateRefStep = steps.find(step => step.id === 'ref');
    assert.ok(validateRefStep, `${jobId} must validate ref_tag before checkout`);
    assert.match(validateRefStep.env.REF_TAG, /^\$\{\{\s*inputs\.ref_tag\s*\}\}$/);
    assert.ok(
      validateRefStep.run.includes('^v(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$'),
      `${jobId} ref_tag must be validated against the strict SemVer tag regex`
    );
    const checkoutIndex = steps.findIndex(
      step => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')
    );
    assert.ok(checkoutIndex !== -1, `${jobId} must checkout the target ref`);
    assert.ok(
      steps.indexOf(validateRefStep) < checkoutIndex,
      `${jobId} must validate ref_tag before checking out`
    );
  }
  for (const job of Object.values(macosWorkflow.jobs)) {
    for (const step of job.steps ?? []) {
      assert.doesNotMatch(
        step.run ?? '',
        /\$\{\{\s*inputs\.ref_tag\s*\}\}/,
        'ref_tag must not be interpolated into shell'
      );
    }
  }
  for (const jobId of ['macos_arm64_unsigned', 'macos_arm64_signed', 'publish_macos_r2']) {
    const checkout = macosWorkflow.jobs[jobId].steps.find(
      step => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')
    );
    assert.ok(checkout, `${jobId} must checkout the target ref`);
    assert.equal(checkout.with.ref, '${{ inputs.ref_tag || github.ref_name }}');
  }

  // Signing gate lives only inside the protected signed track: all Apple + updater secrets required,
  // signed_notarized fails loudly when any is missing, auto degrades to a safe skip
  const signingGateStep = signedJob.steps.find(step => step.id === 'signing_gate');
  assert.ok(signingGateStep, 'macos_arm64_signed must gate on Apple signing secrets');
  for (const secretName of [
    'APPLE_SIGNING_IDENTITY',
    'APPLE_CERTIFICATE_BASE64',
    'APPLE_CERTIFICATE_PASSWORD',
    'APPLE_API_ISSUER',
    'APPLE_API_KEY',
    'APPLE_API_KEY_BASE64',
    'TAURI_SIGNING_PRIVATE_KEY',
  ]) {
    assert.match(signingGateStep.env[secretName], new RegExp(`^\\$\\{\\{\\s*secrets\\.${secretName}\\s*\\}\\}$`));
    assert.ok(signingGateStep.run.includes(`\${${secretName}:-}`), `${secretName} must be part of the signing gate`);
  }
  assert.match(signingGateStep.run, /signed_notarized requested/);
  assert.match(signingGateStep.run, /exit 1/);
  assert.match(signingGateStep.run, /echo "signing_ready=\$\{SIGNING_READY\}" >> "\$GITHUB_OUTPUT"/);
  assert.equal(signedJob.outputs.artifact_ready, '${{ steps.signing_gate.outputs.signing_ready }}');

  // Signed track preserves the original Developer ID / notarization / staple pipeline
  const signedJobText = extractWorkflowJob(macosWorkflowText, 'macos_arm64_signed');
  assert.doesNotMatch(signedJobText, /--unsigned/);
  const keychainStep = extractWorkflowStep(
    macosWorkflowText,
    'Import Apple Developer ID certificate and API key into ephemeral keychain'
  );
  assert.match(keychainStep, /printf '%s' "\$APPLE_CERTIFICATE_BASE64" \| base64 -D > "\$CERT_PATH"/);
  assert.match(keychainStep, /printf '%s' "\$APPLE_API_KEY_BASE64" \| base64 -D > "\$API_KEY_PATH"/);
  assert.match(macosWorkflowText, /security set-key-partition-list -S apple-tool:,apple:,codesign:/);
  const signedBuildStep = extractWorkflowStep(macosWorkflowText, 'Build, sign, and notarize AgenTeam.app (aarch64)');
  assert.match(signedBuildStep, /TAURI_SIGNING_PRIVATE_KEY:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY\s*\}\}/);
  assert.match(
    signedBuildStep,
    /TAURI_SIGNING_PRIVATE_KEY_PASSWORD:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY_PASSWORD\s*\}\}/
  );
  assert.match(signedBuildStep, /\.\/build_macos\.sh --ci --target aarch64-apple-darwin(?:\r?\n|$)/);
  assert.doesNotMatch(signedBuildStep, /--allow-missing-updater-key/);
  assert.match(
    macosWorkflowText,
    /COPYFILE_DISABLE=1 tar -C "\$\{BUNDLE_DIR\}\/macos" -czf "\$TAR_PATH" "AgenTeam\.app"/
  );
  assert.match(macosWorkflowText, /xcrun stapler validate "\$\{VERIFY_TMP\}\/AgenTeam\.app"/);
  assert.match(macosWorkflowText, /xcrun notarytool submit "\$DMG_PATH"/);
  assert.match(macosWorkflowText, /xcrun stapler staple "\$DMG_PATH"/);
  assert.match(macosWorkflowText, /com\.apple\.security\.get-task-allow/);
  assert.ok(
    signedJob.steps.some(
      step => step.uses === 'actions/upload-artifact@v4' && step.with.name === 'AgenTeam-macOS-arm64-${{ github.sha }}'
    )
  );
  const signedGateIndex = signedJob.steps.indexOf(signingGateStep);
  assert.equal(signedGateIndex, 0, 'signing gate must be the first signed-job step');
  for (const step of signedJob.steps.slice(signedGateIndex + 1)) {
    const stepIf = step.if ?? '';
    const isCleanup = typeof step.name === 'string' && step.name.startsWith('Clean up ephemeral macOS signing keychain');
    assert.ok(
      stepIf.includes("steps.signing_gate.outputs.signing_ready == 'true'"),
      `signed step must be gated by signing_ready: ${step.name ?? step.uses}`
    );
    if (isCleanup) assert.ok(stepIf.includes('always()'), 'keychain cleanup must still run after failures');
  }

  // Unsigned track produces an unmistakably internal DMG artifact and never touches R2 / latest-macos.json
  assert.match(unsignedJobText, /\.\/build_macos\.sh --ci --unsigned --target aarch64-apple-darwin/);
  assert.match(unsignedJobText, /AgenTeam_\$\{VERSION\}_aarch64-unsigned-internal\.dmg/);
  assert.match(unsignedJobText, /SHA256SUMS\.macos-unsigned/);
  assert.match(unsignedJobText, /README-UNSIGNED-INSTALL\.txt/);
  assert.match(unsignedJobText, /xattr -cr \/Applications\/AgenTeam\.app/);
  assert.doesNotMatch(unsignedJobText, /publish-r2-release|agenteam-release\.mjs|latest-macos\.json|publish_macos_r2/);
  assert.doesNotMatch(unsignedJobText, /APPLE_|TAURI_SIGNING_PRIVATE_KEY|notarytool|stapler/);
  const unsignedIdentityStep = unsignedJob.steps.find(step => step.id === 'identity');
  assert.ok(unsignedIdentityStep, 'unsigned track must verify package.json version matches ref_tag');
  assert.match(unsignedIdentityStep.run, /version=\$\{VERSION\}/);
  const unsignedPackageStep = unsignedJob.steps.find(
    step => step.name === 'Package unsigned internal DMG, checksums, and install notice'
  );
  assert.ok(unsignedPackageStep, 'unsigned track must package the internal DMG');
  const readmeHeredoc = unsignedPackageStep.run.match(/<<'EOF'\n([\s\S]*?)\nEOF\n/);
  assert.ok(readmeHeredoc, 'unsigned packaging step must write README-UNSIGNED-INSTALL.txt via heredoc');
  for (const line of readmeHeredoc[1].split('\n')) {
    assert.equal(/^\s/.test(line), false, `README line must not carry YAML indentation: ${JSON.stringify(line)}`);
  }
  assert.ok(readmeHeredoc[1].startsWith('AgenTeam macOS (aarch64) unsigned internal test build'));
  assert.ok(readmeHeredoc[1].includes('xattr -cr /Applications/AgenTeam.app'));
  const unsignedUpload = unsignedJob.steps.find(step => step.uses === 'actions/upload-artifact@v4');
  assert.ok(unsignedUpload, 'unsigned track must upload a workflow artifact');
  assert.equal(
    unsignedUpload.with.name,
    'AgenTeam-macOS-arm64-unsigned-${{ steps.identity.outputs.version }}-${{ github.sha }}'
  );
  assert.equal(unsignedUpload.with['retention-days'], 14);
  assert.equal(unsignedUpload.with['if-no-files-found'], 'error');

  // Hard safety lock: publish_macos_r2 only runs for signed_notarized + explicit publish + signed artifact
  // and never gets triggered by the unsigned_internal track
  const publishJob = macosWorkflow.jobs.publish_macos_r2;
  assert.deepEqual(publishJob.needs, ['macos_arm64_signed']);
  assert.equal(publishJob.environment, 'agenteam-signing');
  assert.match(publishJob.if, /inputs\.publish_macos_r2 == true/);
  assert.match(publishJob.if, /needs\.macos_arm64_signed\.outputs\.artifact_ready == 'true'/);
  assert.match(
    publishJob.if,
    /\(inputs\.mode == 'signed_notarized' \|\| \(inputs\.mode == 'auto' && github\.ref_type == 'tag'\)\)/
  );
  assert.doesNotMatch(publishJob.if, /unsigned/);
  assert.equal(unsignedJob.needs, undefined, 'unsigned track must run independently without needs');
  for (const [jobId, job] of Object.entries(macosWorkflow.jobs)) {
    const needs = Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
    assert.ok(
      !needs.includes('macos_arm64_unsigned'),
      `${jobId} must not depend on the unsigned track`
    );
  }
  const publishJobText = extractWorkflowJob(macosWorkflowText, 'publish_macos_r2');
  assert.match(
    publishJobText,
    /node scripts\/agenteam-release\.mjs candidate-macos --platform darwin-aarch64 --changelog CHANGELOG\.md/
  );
  assert.match(
    publishJobText,
    /node scripts\/publish-r2-release\.mjs candidate-macos --platform darwin-aarch64 --confirm-direct-production-publish(?:\r?\n|$)/
  );

  // macOS runners use BSD base64 (-D), never GNU --decode
  assert.doesNotMatch(macosWorkflowText, /base64\s+--decode/);
  assert.doesNotMatch(releaseWorkflowText, /base64\s+--decode/);
  assert.doesNotMatch(managedCodexWorkflow, /base64\s+--decode/);
  assert.match(managedCodexWorkflow, /printf '%s' "\$APPLE_CERTIFICATE_BASE64" \| base64 -D > "\$CERT_PATH"/);

  // Unsigned and --allow-missing-updater-key paths must disable createUpdaterArtifacts so Tauri CLI 2.11+ never hard-fails without a key
  const unsignedFnMatch = buildMacosScript.match(/build_unsigned_target\(\)\s*\{[\s\S]{0,400}?\r?\n\}/);
  assert.ok(unsignedFnMatch, 'build_unsigned_target() function must exist in build_macos.sh');
  assert.match(unsignedFnMatch[0], /"createUpdaterArtifacts":false/);
  assert.match(
    buildMacosScript,
    /if \[ "\$ALLOW_MISSING_UPDATER_KEY" = true \] && \[ -z "\$\{TAURI_SIGNING_PRIVATE_KEY:-\}" \]; then\r?\n\s+BUILD_ASSETS_CONFIG='[^']*"createUpdaterArtifacts":false[^']*'\r?\nelse\r?\n\s+BUILD_ASSETS_CONFIG='[^']*'\r?\nfi/
  );
});

test('release-macos.yml ref_tag validation regex rejects shell-injection and non-SemVer inputs', async () => {
  const workflowText = await readFile(resolve(import.meta.dirname, '../.github/workflows/release-macos.yml'), 'utf8');
  const literal = workflowText.match(/\/\^([^/\n$]+)\$\//);
  assert.ok(literal, 'release-macos.yml must embed the anchored ref_tag regex');
  const regex = new RegExp(`^${literal[1]}$`);
  for (const valid of ['v0.0.0', 'v0.9.2', 'v1.2.3', 'v10.20.30']) {
    assert.equal(regex.test(valid), true, valid);
  }
  for (const invalid of [
    '0.9.2',
    'v01.2.3',
    'v1.2',
    'v1.2.3.4',
    'v1.2.3-rc.1',
    'main',
    'v1.2.3; rm -rf /',
    'v1.2.3$(id)',
    'v1.2.3\nid',
    'refs/tags/v1.2.3',
  ]) {
    assert.equal(regex.test(invalid), false, invalid);
  }
});

test('release-macos.yml signing gate never lets unsigned_internal become signed_notarized', async t => {
  const bash = resolvePosixBash();
  const bashProbe = bash ? spawnSync(bash, ['-c', 'true'], { encoding: 'utf8' }) : null;
  if (!bash || bashProbe.error || bashProbe.status !== 0) {
    t.skip('Git Bash is not available on this host');
    return;
  }
  const workflowText = await readFile(resolve(import.meta.dirname, '../.github/workflows/release-macos.yml'), 'utf8');
  const workflow = parseYaml(workflowText);
  const gateStep = workflow.jobs.macos_arm64_signed.steps.find(step => step.id === 'signing_gate');
  assert.ok(gateStep, 'macos_arm64_signed must define the signing_gate step');
  const secretNames = [
    'APPLE_SIGNING_IDENTITY',
    'APPLE_CERTIFICATE_BASE64',
    'APPLE_CERTIFICATE_PASSWORD',
    'APPLE_API_ISSUER',
    'APPLE_API_KEY',
    'APPLE_API_KEY_BASE64',
    'TAURI_SIGNING_PRIVATE_KEY',
  ];
  const dir = await scratch(t);
  let sequence = 0;
  const runGate = async (requestedMode, secretsPresent) => {
    const outputName = `github-output-${++sequence}.txt`;
    const env = {
      ...process.env,
      REQUESTED_MODE: requestedMode,
      GITHUB_OUTPUT: outputName,
    };
    for (const name of secretNames) env[name] = secretsPresent ? 'fixture-value' : '';
    const result = spawnSync(bash, ['-c', `set -euo pipefail\n${gateStep.run}`], {
      encoding: 'utf8',
      env,
      cwd: dir,
    });
    let output = '';
    try {
      output = await readFile(join(dir, outputName), 'utf8');
    } catch {
      output = '';
    }
    return { status: result.status, output, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };

  assert.match((await runGate('auto', false)).output, /signing_ready=false/);
  assert.match((await runGate('auto', true)).output, /signing_ready=true/);
  assert.match((await runGate('unsigned_internal', true)).output, /signing_ready=false/);
  assert.match((await runGate('unsigned_internal', false)).output, /signing_ready=false/);
  assert.match((await runGate('signed_notarized', true)).output, /signing_ready=true/);
  const refused = await runGate('signed_notarized', false);
  assert.notEqual(refused.status, 0, 'signed_notarized must fail loudly when secrets are missing');
  assert.match(refused.stderr, /signed_notarized requested/);
  assert.doesNotMatch(refused.output, /signing_ready=true/);
  const autoMissing = await runGate('auto', false);
  assert.equal(autoMissing.status, 0, 'auto with missing secrets must safely skip instead of failing');
  assert.match(autoMissing.stdout + autoMissing.stderr, /skipping signed & notarized/);
});

test('.github/workflows YAML files parse cleanly and declare jobs', async () => {
  const workflowDir = resolve(import.meta.dirname, '../.github/workflows');
  const entries = (await readdir(workflowDir)).filter(name => /\.ya?ml$/.test(name));
  assert.ok(entries.includes('release.yml'));
  assert.ok(entries.includes('release-macos.yml'));
  for (const name of entries) {
    const doc = parseYaml(await readFile(join(workflowDir, name), 'utf8'));
    assert.ok(doc && typeof doc === 'object', `${name} must parse into a YAML mapping`);
    assert.ok(
      doc.jobs && typeof doc.jobs === 'object' && Object.keys(doc.jobs).length > 0,
      `${name} must declare jobs`
    );
  }
});

test('publishMacosReleaseToR2 uploads macOS artifacts and flips only releases/latest-macos.json', async t => {
  const dir = await scratch(t);
  const version = '0.8.11';
  const dmgName = `AgenTeam_${version}_aarch64.dmg`;
  const tarName = `AgenTeam_${version}_aarch64.app.tar.gz`;
  const sigName = `${tarName}.sig`;
  const dmgBytes = Buffer.from('fake-dmg-payload');
  const tarBytes = Buffer.from('fake-tar-payload-signed-content');
  const baseUrl = 'https://download.agenteamhub.com/releases';
  const tarUrl = `${baseUrl}/v${version}/${tarName}`;
  const latestUrl = `${baseUrl}/latest-macos.json`;

  const cli = resolve(import.meta.dirname, '../node_modules/@tauri-apps/cli/tauri.js');
  const signer = (...args) => execFileSync(process.execPath, [cli, 'signer', ...args], { stdio: 'pipe' });
  const key = join(dir, 'macos-signing.key');
  signer('generate', '--ci', '--password', 'fixture', '--write-keys', key);
  await writeFile(join(dir, dmgName), dmgBytes);
  await writeFile(join(dir, tarName), tarBytes);
  signer('sign', '--password', 'fixture', '--private-key-path', key, join(dir, tarName));
  const signature = (await readFile(join(dir, sigName), 'utf8')).trim();
  const publicKey = await readFile(`${key}.pub`, 'utf8');
  const sumsRaw = `deadbeef  fixture\n`;
  await writeFile(join(dir, 'SHA256SUMS.macos'), sumsRaw);
  const manifest = {
    version,
    platforms: {
      'darwin-aarch64': {
        signature,
        url: tarUrl,
      },
    },
  };
  const manifestRaw = JSON.stringify(manifest, null, 2) + '\n';
  await writeFile(join(dir, 'latest-macos.json'), manifestRaw);

  const uploadedKeys = [];
  const uploadedOptions = new Map();
  const mockClient = {
    async getObject() {
      return null;
    },
    async putObjectBuffer(keyName, buffer, options = {}) {
      uploadedKeys.push(keyName);
      uploadedOptions.set(keyName, options);
      return { key: keyName, bytes: buffer.length };
    },
  };
  const mockFetch = async (url) => {
    const parsed = new URL(url);
    const path = parsed.pathname;
    if (path === `/releases/v${version}/${dmgName}`) {
      return new Response(dmgBytes, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': IMMUTABLE_CACHE_CONTROL,
          'content-length': String(dmgBytes.length),
        },
      });
    }
    if (path === `/releases/v${version}/${tarName}`) {
      return new Response(tarBytes, {
        status: 200,
        headers: {
          'content-type': 'application/gzip',
          'cache-control': IMMUTABLE_CACHE_CONTROL,
          'content-length': String(tarBytes.length),
        },
      });
    }
    if (path === `/releases/v${version}/${sigName}`) {
      return new Response(`${signature}\n`, {
        status: 200,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': IMMUTABLE_CACHE_CONTROL,
          'content-length': String(Buffer.byteLength(`${signature}\n`)),
        },
      });
    }
    if (path === '/releases/latest-macos.json') {
      return new Response(manifestRaw, {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': LATEST_CACHE_CONTROL,
          'content-length': String(Buffer.byteLength(manifestRaw)),
        },
      });
    }
    throw new Error(`Unexpected public fetch: ${url}`);
  };

  const result = await publishMacosReleaseToR2(dir, {
    client: mockClient,
    fetchImpl: mockFetch,
    sleep: async () => {},
    verifyAttempts: 1,
    pubkey: publicKey,
  });

  assert.equal(result.version, version);
  assert.equal(result.latestUrl, latestUrl);
  assert.equal(result.verifiedVersion, version);
  assert.ok(uploadedKeys.includes('releases/latest-macos.json'));
  assert.ok(!uploadedKeys.includes('releases/latest.json'), 'must NEVER touch Windows releases/latest.json');
  assert.ok(uploadedKeys.includes(`releases/v${version}/${dmgName}`));
  assert.ok(uploadedKeys.includes(`releases/v${version}/${tarName}`));
  assert.ok(uploadedKeys.includes(`releases/v${version}/${sigName}`));
  assert.equal(uploadedOptions.get(`releases/v${version}/${dmgName}`).ifNoneMatch, '*');
  assert.equal(uploadedOptions.get('releases/latest-macos.json').ifNoneMatch, '*');
  assert.equal(uploadedOptions.get('releases/latest.json'), undefined);
  assert.equal(result.tarReadback.signatureVerified, true);
});

test('release manifests inject validated release notes for Windows and macOS and release workflows wire CHANGELOG.md', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  const releaseWorkflow = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  const macosReleaseWorkflow = await readFile(join(repoRoot, '.github/workflows/release-macos.yml'), 'utf8');
  assert.match(releaseWorkflow, /node --test scripts\/agenteam-release\.test\.mjs scripts\/extract-release-notes\.test\.mjs/);
  assert.match(releaseWorkflow, /node scripts\/agenteam-release\.mjs candidate --changelog CHANGELOG\.md/);
  assert.doesNotMatch(releaseWorkflow, /candidate-macos/);
  assert.match(macosReleaseWorkflow, /node scripts\/agenteam-release\.mjs candidate-macos --platform darwin-aarch64 --changelog CHANGELOG\.md/);

  const winWithNotes = buildReleaseManifest({
    target: 'windows-x86_64',
    version: '0.8.20',
    signature: 'sig-win',
    notes: '  ### Added\n- Windows notes  \n',
  });
  assert.equal(winWithNotes.notes, '### Added\n- Windows notes');
  validateReleaseManifest(winWithNotes, { target: 'windows-x86_64', version: '0.8.20' });

  const macEmptyNotes = buildReleaseManifest({
    target: 'darwin-aarch64',
    version: '0.8.20',
    signature: 'sig-mac',
    notes: '',
  });
  assert.equal(macEmptyNotes.notes, '');
  validateReleaseManifest(macEmptyNotes, { target: 'darwin-aarch64', version: '0.8.20' });

  const legacyWithoutNotes = buildReleaseManifest({
    target: 'windows-x86_64',
    version: '0.8.20',
    signature: 'sig-win',
  });
  assert.equal('notes' in legacyWithoutNotes, false);
  validateReleaseManifest(legacyWithoutNotes, { target: 'windows-x86_64', version: '0.8.20' });

  assert.throws(
    () => validateReleaseManifest({ ...winWithNotes, notes: 123 }, { target: 'windows-x86_64', version: '0.8.20' }),
    /notes must be a string/,
  );
  assert.throws(
    () => validateReleaseManifest({ ...winWithNotes, notes: 'x'.repeat(16 * 1024 + 1) }, { target: 'windows-x86_64', version: '0.8.20' }),
    /notes exceed/,
  );
});

test('installed candidate must pass the production Release updater gate before R2', async () => {
  const load = path => readFile(resolve(import.meta.dirname, '..', path), 'utf8');
  const qa = await load('qa/verify-windows-candidate-upgrade.ps1');
  const workflow = await load('.github/workflows/release.yml');
  const main = await load('src-tauri/src/main.rs');
  assert.match(qa, /'in-app-update'[\s\S]*Invoke-ReleaseUpdaterCheck \$exe\.FullName \$baselinePackage \$baselineSigPath \$baseline[\s\S]*'post-launch'/);
  assert.match(workflow, /upgrade:\s+needs: windows[\s\S]*verify-windows-candidate-upgrade\.ps1\s+publish_r2:[\s\S]*?needs: \[windows, upgrade\]/);
  const upgrade = workflow.split('\n  upgrade:')[1].split('\n  publish_r2:')[0];
  assert.match(upgrade, /^\s*QA_BASELINE: \$\{\{ github\.event_name == 'workflow_dispatch' && github\.ref_type == 'branch' && !inputs\.publish_r2 && inputs\.qa_baseline \|\| '' \}\}\s*$/m);
  assert.match(upgrade, /if \(\$env:QA_BASELINE\) \{\s*if \(\$env:GITHUB_REF_TYPE -ne 'branch'\) \{ throw /);
  assert.match(main, /--release-updater-selfcheck[\s\S]+app_lib::run_updater_selfcheck[\s\S]+app_lib::is_cli_mode/);
  const probe = await load('src-tauri/src/updater/coordinator/selfcheck.rs');
  assert.match(probe, /build_plugin_update_from_manifest\([\s\S]*?\.await\?/);
  assert.match(probe, /Error::InsecureTransportProtocol/);
  assert.match(probe, /verify_with_key\(&bytes, &update\.signature/);
  assert.doesNotMatch(probe, /\.(install|download|download_and_install|run)\(/);
});

test('upgrade rejects a forced QA baseline on tag dispatch before selecting a historical feed', { skip: process.platform !== 'win32' }, async () => {
  const workflow = await readFile(resolve(import.meta.dirname, '../.github/workflows/release.yml'), 'utf8');
  // Execute only the actual guard and feed selection, never the installer.
  const script = workflow.match(/(if \(\$env:QA_BASELINE\) \{[\s\S]*?)\s+\.\/qa\/verify-windows-candidate-upgrade\.ps1/)[1];
  const run = ref => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    script + '\nWrite-Output $env:AGENTEAM_RELEASE_FEED_URL'], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_TYPE: ref,
      QA_BASELINE: '0.8.17', AGENTEAM_RELEASE_FEED_URL: '' },
  });
  for (const ref of ['tag', '']) {
    const rejected = run(ref);
    assert.equal(rejected.status, 1, rejected.stdout);
    assert.match(rejected.stderr, /QA baseline requires a branch/);
    assert.doesNotMatch(rejected.stdout, /latest\.json/);
  }
  const allowed = run('branch');
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.trim(), 'https://download.agenteamhub.com/releases/v0.8.17/latest.json');
});

test('Windows updater gate rejects nonzero, missing evidence and hung probes', { skip: process.platform !== 'win32' }, () => {
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    resolve(import.meta.dirname, '../qa/test-release-updater-check.ps1')], { stdio: 'inherit' });
});

test('IM tutorial imports resolve to WebP assets allowed by the packaged CSP', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  const components = join(repoRoot, 'src/renderer/components');
  const tutorials = new Set();
  for (const file of ['ImSettings/promotedPlugins.ts', 'AgentSettings/channels/ChannelWizard.tsx']) {
    const source = await readFile(join(components, file), 'utf8');
    for (const [, name] of source.matchAll(/assets\/([^/'"]+(?:step|setp|bot_add)[^/'"]*)'/g)) {
      assert.match(name, /\.webp$/);
      const image = await readFile(join(components, 'ImSettings/assets', name));
      assert.equal(image.toString('ascii', 8, 12), 'WEBP');
      tutorials.add(name);
    }
  }
  assert.equal(tutorials.size, 13);
  const config = JSON.parse(await readFile(join(repoRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
  assert.match(config.app.security.csp, /img-src 'self'/);
});
