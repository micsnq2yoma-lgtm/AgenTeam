import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import yaml from 'js-yaml';
import { verifyInstaller } from './agenteam-release.mjs';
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

function parseWorkflow(text, label) {
  const parsed = yaml.load(text);
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `${label} must parse to a YAML mapping`);
  assert.ok(parsed.jobs && typeof parsed.jobs === 'object', `${label} must define jobs`);
  return parsed;
}

function assertNoDirectInputsInRuns(parsed, label) {
  for (const [jobId, job] of Object.entries(parsed.jobs)) {
    for (const step of job.steps ?? []) {
      if (typeof step.run === 'string') {
        assert.doesNotMatch(
          step.run,
          /\$\{\{\s*inputs\./,
          `${label} job ${jobId} step "${step.name ?? step.uses ?? 'run'}" must pass inputs through env, never directly inside run`,
        );
      }
    }
  }
}

const extractWorkflowStep = (workflowText, stepName) => {
  const marker = `      - name: ${stepName}`;
  const start = workflowText.indexOf(marker);
  assert.notEqual(start, -1, `missing workflow step: ${stepName}`);
  const rest = workflowText.slice(start + marker.length);
  const nextStep = rest.search(/\r?\n {6}- (?:name:|uses:)|\r?\n {2}[a-z0-9_-]+:/i);
  return nextStep === -1 ? workflowText.slice(start) : workflowText.slice(start, start + marker.length + nextStep);
};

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
    /Swatinem\/rust-cache@[0-9a-f]{40}[\s\S]*workspaces:\s*\|\s*\r?\n\s*src-tauri\s*\r?\n\s*src-tauri\/document-worker\s*\r?\n[\s\S]*cache-on-failure:\s*false/,
  );
  assert.match(releaseWorkflow, /actions\/setup-node@[0-9a-f]{40}[\s\S]*cache:\s*'npm'/);
  assert.doesNotMatch(releaseWorkflow, /branches:\s*\[codex\/agenteam-release\]/);
  assert.doesNotMatch(releaseWorkflow, /^ {2}draft:\r?$/m);
  assert.doesNotMatch(releaseWorkflow, /publish_r2:/);
  assert.doesNotMatch(releaseWorkflow, /publish_macos_r2:/);
  assert.match(releaseWorkflow, /node scripts\/publish-r2-release\.mjs candidate --private-candidate/);
  assert.equal(tauriConf.bundle.windows.nsis.compression, 'zlib');

  const cargoToml = await readFile(join(repoRoot, 'src-tauri/Cargo.toml'), 'utf8');
  assert.match(cargoToml, /\[profile\.release\][\s\S]*opt-level\s*=\s*3[\s\S]*lto\s*=\s*"thin"[\s\S]*codegen-units\s*=\s*16[\s\S]*strip\s*=\s*true/);
});

test('ISS-017 macOS unsigned DMG workflow and isolated release.yml channel uphold all redlines', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  const macosConf = JSON.parse(await readFile(join(repoRoot, 'src-tauri/tauri.macos.conf.json'), 'utf8'));
  const unsignedWorkflow = await readFile(join(repoRoot, '.github/workflows/macos-unsigned-dmg.yml'), 'utf8');
  const releaseWorkflow = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');

  // macOS isolated static feed & bundle identity
  assert.equal(macosConf.identifier, 'com.agenteam.desktop');
  assert.equal(macosConf.bundle.macOS.minimumSystemVersion, '13.5');
  assert.deepEqual(macosConf.plugins.updater.endpoints, [
    'https://download.agenteamhub.com/releases/latest-macos.json',
  ]);

  // macos-unsigned-dmg.yml: free macos-26 runner, never self-hosted, isolated ephemeral caches, Info.plist checks, no public candidate artifact
  assert.match(unsignedWorkflow, /runs-on:\s*macos-26/);
  assert.doesNotMatch(unsignedWorkflow, /self-hosted/i);
  assert.match(unsignedWorkflow, /Swatinem\/rust-cache@[0-9a-f]{40}[\s\S]*src-tauri[\s\S]*src-tauri\/document-worker/);
  assert.match(unsignedWorkflow, /shared-key:\s*macos-unsigned-dmg-ephemeral-/);
  assert.match(unsignedWorkflow, /save-if:\s*false/);
  assert.match(unsignedWorkflow, /path:\s*src-tauri\/resources\/document-processing-cache\/prepared/);
  assert.match(unsignedWorkflow, /\.\/build_macos\.sh\s+--ci\s+--unsigned\s+--target/);
  assert.match(unsignedWorkflow, /CFBundleIdentifier/);
  assert.match(unsignedWorkflow, /com\.agenteam\.desktop/);
  assert.match(unsignedWorkflow, /LSMinimumSystemVersion/);
  assert.match(unsignedWorkflow, /13\.5/);
  assert.doesNotMatch(unsignedWorkflow, /upload-artifact/);
  assert.doesNotMatch(unsignedWorkflow, /download-artifact/);
  assert.doesNotMatch(unsignedWorkflow, /retention-days:\s*14/);
  assert.match(unsignedWorkflow, /permissions:\s*\r?\n\s*contents:\s*read/);
  assert.match(unsignedWorkflow, /github\.repository == 'micsnq2yoma-lgtm\/AgenTeam'/);
  assert.match(unsignedWorkflow, /not retained|forbids publishing candidate installer artifacts/i);

  // release.yml: isolated macos_arm64 -> private beta candidate channel; never blocks Windows candidate
  const buildMacosScript = await readFile(join(repoRoot, 'build_macos.sh'), 'utf8');
  assert.doesNotMatch(releaseWorkflow, /self-hosted/i);
  assert.doesNotMatch(releaseWorkflow, /publish_macos_r2:/);
  assert.doesNotMatch(releaseWorkflow, /publish_macos_r2:\r?\n(?:\s+[^\r\n]+\r?\n){0,4}\s+type:\s*boolean/);
  assert.match(
    releaseWorkflow,
    /macos_arm64:\s*\r?\n\s*needs:\s*prepare\s*\r?\n\s*if:\s*github\.repository == 'micsnq2yoma-lgtm\/AgenTeam' && github\.ref == 'refs\/heads\/main' && needs\.prepare\.outputs\.mode == 'candidate' && needs\.prepare\.outputs\.build_macos == 'true'\s*\r?\n\s*runs-on:\s*macos-26\s*\r?\n\s*environment:\s*agenteam-beta-publish/,
  );
  const signingGateStep = extractWorkflowStep(releaseWorkflow, 'Check Apple Developer ID and Notary secrets');
  assert.match(signingGateStep, /id:\s*signing_gate/);
  assert.match(signingGateStep, /signing_ready=false/);
  assert.match(signingGateStep, /target_status=TARGET_DISABLED/);
  assert.match(signingGateStep, /TAURI_SIGNING_PRIVATE_KEY:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY\s*\}\}/);
  assert.match(signingGateStep, /\[ -n "\$\{TAURI_SIGNING_PRIVATE_KEY:-\}" \]/);

  // macOS runners use BSD base64 (-D), never GNU --decode
  const managedCodexWorkflow = await readFile(join(repoRoot, '.github/workflows/publish-managed-codex.yml'), 'utf8');
  assert.doesNotMatch(releaseWorkflow, /base64\s+--decode/);
  assert.doesNotMatch(managedCodexWorkflow, /base64\s+--decode/);
  const keychainStep = extractWorkflowStep(releaseWorkflow, 'Import Apple Developer ID certificate and API key into ephemeral keychain');
  assert.match(keychainStep, /printf '%s' "\$APPLE_CERTIFICATE_BASE64" \| base64 -D > "\$CERT_PATH"/);
  assert.match(keychainStep, /printf '%s' "\$APPLE_API_KEY_BASE64" \| base64 -D > "\$API_KEY_PATH"/);
  assert.match(managedCodexWorkflow, /printf '%s' "\$APPLE_CERTIFICATE_BASE64" \| base64 -D > "\$CERT_PATH"/);

  // Build-vs-signing isolation (D-01A): unsigned compile runs with zero signing keys;
  // Apple Developer ID signing/notarization and Tauri updater signing run in dedicated post-compile steps.
  const unsignedCompileStep = extractWorkflowStep(releaseWorkflow, 'Compile unsigned AgenTeam.app (aarch64) with zero signing keys');
  assert.match(unsignedCompileStep, /\.\/build_macos\.sh --ci --unsigned --target aarch64-apple-darwin(?:\r?\n|$)/);
  assert.doesNotMatch(unsignedCompileStep, /TAURI_SIGNING_PRIVATE_KEY|APPLE_/);
  const tauriSignMacStep = extractWorkflowStep(releaseWorkflow, 'Sign macOS updater archive with Tauri updater key');
  assert.match(tauriSignMacStep, /TAURI_SIGNING_PRIVATE_KEY:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY\s*\}\}/);
  assert.match(tauriSignMacStep, /TAURI_SIGNING_PRIVATE_KEY_PASSWORD:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY_PASSWORD\s*\}\}/);
  assert.match(tauriSignMacStep, /tauri\.js signer sign candidate-macos\/\*_aarch64\.app\.tar\.gz/);

  // Unsigned and --allow-missing-updater-key paths must disable createUpdaterArtifacts so Tauri CLI 2.11+ never hard-fails without a key
  const unsignedFnMatch = buildMacosScript.match(/build_unsigned_target\(\)\s*\{[\s\S]{0,400}?\r?\n\}/);
  assert.ok(unsignedFnMatch, 'build_unsigned_target() function must exist in build_macos.sh');
  assert.match(unsignedFnMatch[0], /"createUpdaterArtifacts":false/);
  assert.match(
    buildMacosScript,
    /if \[ "\$ALLOW_MISSING_UPDATER_KEY" = true \] && \[ -z "\$\{TAURI_SIGNING_PRIVATE_KEY:-\}" \]; then\r?\n\s+BUILD_ASSETS_CONFIG='[^']*"createUpdaterArtifacts":false[^']*'\r?\nelse\r?\n\s+BUILD_ASSETS_CONFIG='[^']*'\r?\nfi/,
  );
  assert.match(releaseWorkflow, /security set-key-partition-list -S apple-tool:,apple:,codesign:/);
  assert.match(releaseWorkflow, /COPYFILE_DISABLE=1 tar -C "\$\{BUNDLE_DIR\}\/macos" -czf "\$TAR_PATH" "AgenTeam\.app"/);
  assert.match(releaseWorkflow, /xcrun stapler validate "\$\{VERIFY_TMP\}\/AgenTeam\.app"/);
  assert.match(releaseWorkflow, /xcrun notarytool submit "\$DMG_PATH"/);
  assert.match(releaseWorkflow, /xcrun stapler staple "\$DMG_PATH"/);
  assert.match(releaseWorkflow, /com\.apple\.security\.get-task-allow/);
  assert.match(
    releaseWorkflow,
    /node scripts\/publish-r2-release\.mjs candidate-macos --private-candidate --release-id "\$RELEASE_ID" --target "\$TARGET" --version "\$VERSION" --source-sha "\$SOURCE_SHA"/,
  );
  assert.doesNotMatch(releaseWorkflow, /node scripts\/publish-r2-release\.mjs candidate-macos --platform darwin-aarch64/);
  assert.doesNotMatch(releaseWorkflow, /node scripts\/agenteam-release\.mjs candidate-macos/);
  assert.doesNotMatch(releaseWorkflow, /actions\/upload-artifact/);
});

test('ISS-023 candidate, promote, and yank workflows enforce private sealing, gates, approval, and no-overwrite contracts', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  const releaseWorkflow = await readFile(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
  const unsignedWorkflow = await readFile(join(repoRoot, '.github/workflows/macos-unsigned-dmg.yml'), 'utf8');
  const promoteWorkflow = await readFile(join(repoRoot, '.github/workflows/promote-release.yml'), 'utf8');
  const yankWorkflow = await readFile(join(repoRoot, '.github/workflows/yank-beta.yml'), 'utf8');

  const releaseDoc = parseWorkflow(releaseWorkflow, 'release.yml');
  const unsignedDoc = parseWorkflow(unsignedWorkflow, 'macos-unsigned-dmg.yml');
  const promoteDoc = parseWorkflow(promoteWorkflow, 'promote-release.yml');
  const yankDoc = parseWorkflow(yankWorkflow, 'yank-beta.yml');

  for (const [label, text, doc] of [
    ['release.yml', releaseWorkflow, releaseDoc],
    ['macos-unsigned-dmg.yml', unsignedWorkflow, unsignedDoc],
    ['promote-release.yml', promoteWorkflow, promoteDoc],
    ['yank-beta.yml', yankWorkflow, yankDoc],
  ]) {
    assert.deepEqual(Object.keys(doc.on ?? {}), ['workflow_dispatch'], `${label} must be workflow_dispatch only`);
    assertNoDirectInputsInRuns(doc, label);
    assert.doesNotMatch(text, /--clobber/, `${label} must never allow overwriting release assets`);
    assert.doesNotMatch(text, /actions\/upload-artifact/, `${label} must not upload public candidate artifacts`);
    assert.doesNotMatch(text, /actions\/download-artifact/, `${label} must not depend on public candidate artifacts`);
  }

  // ---- release.yml: protected-main manual beta candidate pipeline ----
  const releaseInputs = releaseDoc.on.workflow_dispatch.inputs;
  assert.equal(releaseInputs.source_sha.required, true);
  assert.ok(releaseInputs.release_id, 'release.yml must accept an optional release_id');
  assert.deepEqual(releaseInputs.targets.options, ['windows-x86_64', 'darwin-aarch64', 'all']);
  assert.equal(releaseInputs.activate_beta.default, true);
  assert.equal(releaseInputs.activate_beta.type, 'boolean');
  assert.deepEqual(releaseDoc.permissions, { contents: 'read' });
  assert.equal(releaseDoc.concurrency['cancel-in-progress'], false);
  assert.doesNotMatch(releaseWorkflow, /contents:\s*write/);
  assert.doesNotMatch(releaseWorkflow, /^ {2}push:/m);
  assert.doesNotMatch(releaseWorkflow, /github\.ref_type == 'tag'/);
  assert.doesNotMatch(releaseWorkflow, /gh release/);
  assert.doesNotMatch(releaseWorkflow, /secrets\.R2_/);
  assert.doesNotMatch(releaseWorkflow, /^\s*R2_(?:ACCOUNT_ID|ACCESS_KEY_ID|SECRET_ACCESS_KEY|BUCKET):/m);
  assert.doesNotMatch(releaseWorkflow, /--confirm-direct-production-publish/);

  for (const [jobId, job] of Object.entries(releaseDoc.jobs)) {
    if (jobId === 'prepare') continue;
    assert.match(String(job.if ?? ''), /github\.repository == 'micsnq2yoma-lgtm\/AgenTeam'/, `${jobId} needs repo guard`);
    assert.match(String(job.if ?? ''), /github\.ref == 'refs\/heads\/main'/, `${jobId} needs main-only guard`);
  }
  assert.equal(releaseDoc.jobs.windows_candidate.environment, 'agenteam-beta-publish');
  assert.equal(releaseDoc.jobs.macos_arm64.environment, 'agenteam-beta-publish');
  assert.deepEqual(releaseDoc.jobs.windows_gate.needs, ['prepare', 'windows_candidate']);
  assert.equal(releaseDoc.jobs.windows_gate.strategy['fail-fast'], false);
  assert.deepEqual(
    releaseDoc.jobs.windows_gate.strategy.matrix.include.map(entry => entry.baseline),
    ['Stable', 'ActiveBeta'],
  );
  assert.equal(releaseDoc.jobs.windows_gate.environment, 'agenteam-beta-publish');
  assert.deepEqual(releaseDoc.jobs.activate_beta_windows.needs, ['prepare', 'windows_candidate', 'windows_gate']);
  assert.match(String(releaseDoc.jobs.activate_beta_windows.if), /needs\.windows_gate\.result == 'success'/);
  assert.match(String(releaseDoc.jobs.activate_beta_windows.if), /inputs\.activate_beta == true/);
  assert.deepEqual(releaseDoc.jobs.macos_gate.needs, ['prepare', 'macos_arm64']);
  assert.equal(releaseDoc.jobs.macos_gate.environment, 'agenteam-beta-publish');
  assert.deepEqual(releaseDoc.jobs.activate_beta_macos.needs, ['prepare', 'macos_arm64', 'macos_gate']);
  assert.match(String(releaseDoc.jobs.activate_beta_macos.if), /needs\.macos_arm64\.outputs\.target_status == 'AVAILABLE'/);
  assert.match(String(releaseDoc.jobs.activate_beta_macos.if), /needs\.macos_gate\.result == 'success'/);
  assert.match(String(releaseDoc.jobs.activate_beta_macos.if), /inputs\.activate_beta == true/);

  assert.match(releaseWorkflow, /node scripts\/publish-r2-release\.mjs candidate --private-candidate --release-id "\$RELEASE_ID" --target "\$TARGET" --version "\$VERSION" --source-sha "\$SOURCE_SHA"/);
  assert.match(releaseWorkflow, /BETA_R2_ACCOUNT_ID/);
  assert.match(releaseWorkflow, /BETA_R2_BUCKET/);
  assert.match(releaseWorkflow, /BETA_R2_ACCESS_KEY_ID/);
  assert.match(releaseWorkflow, /BETA_R2_SECRET_ACCESS_KEY/);
  assert.match(releaseWorkflow, /\/v1\/desktop-updates\/admin\/candidates/);
  assert.match(releaseWorkflow, /body\.status !== 'STAGED'/);
  assert.match(releaseWorkflow, /body\.status !== 'ACTIVE'/);
  assert.match(releaseWorkflow, /active_release_id !== releaseId/);
  assert.match(releaseWorkflow, /\/activate/);
  assert.match(releaseWorkflow, /DESKTOP_RELEASE_ADMIN_TOKEN/);
  assert.match(releaseWorkflow, /pt_/);
  assert.match(releaseWorkflow, /TARGET_DISABLED/);
  assert.match(releaseWorkflow, /qa\/verify-windows-candidate-upgrade\.ps1/);
  assert.match(releaseWorkflow, /Resolve real Active Beta baseline from private R2 active-head pointer/);
  assert.match(releaseWorkflow, /-BaselineMode ActiveBeta -ActiveBetaInstallerPath \$env:ACTIVE_BETA_INSTALLER_PATH/);
  assert.match(releaseWorkflow, /-BaselineMode ActiveBeta -ActiveBetaInstallerPath 'N\/A'/);
  assert.match(releaseWorkflow, /-BaselineMode Stable/);
  assert.match(releaseWorkflow, /--qa-sandbox/);
  assert.match(releaseWorkflow, /qa\/harness\/evidence-pack\.mjs/);
  assert.match(releaseWorkflow, /verifyEvidencePack/);
  assert.match(releaseWorkflow, /hashFileStreaming/);
  assert.match(releaseWorkflow, /--qa-mock-hub-url/);

  // ---- macos-unsigned-dmg.yml: compile/verify only, never publishes installer bytes ----
  assert.deepEqual(unsignedDoc.permissions, { contents: 'read' });
  assert.equal(unsignedDoc.jobs.build_unsigned_dmg['runs-on'], 'macos-26');
  assert.match(String(unsignedDoc.jobs.build_unsigned_dmg.if), /github\.repository == 'micsnq2yoma-lgtm\/AgenTeam'/);
  for (const step of unsignedDoc.jobs.build_unsigned_dmg.steps ?? []) {
    assert.doesNotMatch(String(step.uses ?? ''), /upload-artifact|download-artifact/);
  }

  // ---- promote-release.yml: approval-gated single-package promotion + metadata-only GitHub release ----
  const promoteInputs = promoteDoc.on.workflow_dispatch.inputs;
  for (const inputName of [
    'release_id',
    'target',
    'version',
    'sha256',
    'artifact_filename',
    'source_sha',
    'create_github_release',
  ]) {
    assert.ok(promoteInputs[inputName], `promote-release.yml missing dispatch input ${inputName}`);
  }
  assert.deepEqual(promoteInputs.target.options, ['windows-x86_64', 'darwin-aarch64']);
  assert.equal(promoteInputs.create_github_release.default, false);
  assert.deepEqual(promoteDoc.permissions, { contents: 'read' });
  assert.equal(promoteDoc.concurrency.group, 'promote-release-${{ inputs.target }}');
  assert.equal(promoteDoc.concurrency['cancel-in-progress'], false);
  assert.equal(promoteDoc.jobs.promote.environment, 'production-release');
  assert.match(String(promoteDoc.jobs.promote.if), /github\.repository == 'micsnq2yoma-lgtm\/AgenTeam'/);
  assert.match(String(promoteDoc.jobs.promote.if), /github\.ref == 'refs\/heads\/main'/);
  assert.match(promoteWorkflow, /node scripts\/promote-release\.mjs/);
  assert.match(promoteWorkflow, /--hub-url/);
  assert.match(promoteWorkflow, /BETA_R2_ACCOUNT_ID/);
  assert.match(promoteWorkflow, /R2_ACCOUNT_ID/);
  assert.match(promoteWorkflow, /DESKTOP_RELEASE_ADMIN_TOKEN/);
  assert.match(promoteWorkflow, /pt_/);
  assert.match(promoteWorkflow, /publicReadback\?\.signatureVerified !== true/);
  assert.match(promoteWorkflow, /hubPromote\?\.status !== 'PROMOTED'/);
  assert.match(promoteWorkflow, /GITHUB_STEP_SUMMARY/);
  assert.match(promoteWorkflow, /sanitize/);
  assert.doesNotMatch(promoteWorkflow, /TAURI_SIGNING_PRIVATE_KEY/);
  assert.doesNotMatch(promoteWorkflow, /APPLE_/);
  assert.doesNotMatch(promoteWorkflow, /gh release upload/i);
  assert.doesNotMatch(promoteWorkflow, /^ {2}push:/m);
  assert.doesNotMatch(promoteWorkflow, /github\.ref_type == 'tag'/);

  const finalJob = promoteDoc.jobs.create_github_release;
  assert.ok(finalJob, 'promote-release.yml must define the metadata-only GitHub release job');
  assert.deepEqual(finalJob.permissions, { contents: 'write' });
  assert.deepEqual(
    Array.isArray(finalJob.needs) ? finalJob.needs : [finalJob.needs],
    ['promote'],
  );
  assert.match(String(finalJob.if), /inputs\.create_github_release == true/);
  assert.equal((promoteWorkflow.match(/contents:\s*write/g) ?? []).length, 1, 'only the GitHub Release job may hold contents: write');
  for (const [jobId, job] of Object.entries(promoteDoc.jobs)) {
    if (jobId === 'create_github_release') continue;
    assert.notEqual(job.permissions?.contents, 'write', `${jobId} must not have contents: write`);
  }
  assert.match(promoteWorkflow, /gh api "repos\/\$\{GITHUB_REPOSITORY\}\/compare\/\$\{SOURCE_SHA\}\.\.\.main"/);
  assert.match(promoteWorkflow, /--method POST "repos\/\$\{GITHUB_REPOSITORY\}\/git\/refs"/);
  assert.match(promoteWorkflow, /gh release create "\$\{TAG\}"/);
  assert.match(promoteWorkflow, /--verify-tag/);
  assert.match(promoteWorkflow, /--notes-file release-meta\/notes\.md/);
  assert.match(promoteWorkflow, /latest\.json/);
  assert.match(promoteWorkflow, /latest-macos\.json/);
  assert.match(promoteWorkflow, /SHA256SUMS/);
  assert.match(promoteWorkflow, /metadata only; no installer bytes/i);

  // ---- yank-beta.yml: minimal-permission, main-only revoke with tombstone confirmation ----
  const yankInputs = yankDoc.on.workflow_dispatch.inputs;
  assert.ok(yankInputs.release_id);
  assert.ok(yankInputs.reason);
  assert.deepEqual(yankDoc.permissions, { contents: 'read' });
  assert.notEqual(yankDoc.jobs.yank.permissions?.contents, 'write');
  assert.match(String(yankDoc.jobs.yank.if), /github\.repository == 'micsnq2yoma-lgtm\/AgenTeam'/);
  assert.match(String(yankDoc.jobs.yank.if), /github\.ref == 'refs\/heads\/main'/);
  assert.match(String(yankDoc.jobs.yank.environment), /^(agenteam-beta-publish|beta-ops)$/);
  assert.equal(yankDoc.concurrency['cancel-in-progress'], false);
  assert.match(yankWorkflow, /\/v1\/desktop-updates\/admin\/candidates\/\$\{encodeURIComponent\(releaseId\)\}\/revoke/);
  assert.match(yankWorkflow, /body\.status !== 'REVOKED'/);
  assert.match(yankWorkflow, /active_release_id/);
  assert.match(yankWorkflow, /activeReleaseId === releaseId/);
  assert.match(yankWorkflow, /activeReleaseId === null/);
  assert.match(yankWorkflow, /DESKTOP_RELEASE_ADMIN_TOKEN/);
  assert.match(yankWorkflow, /pt_/);
  assert.match(yankWorkflow, /GITHUB_STEP_SUMMARY/);
  assert.match(yankWorkflow, /sanitize/);
  assert.doesNotMatch(yankWorkflow, /contents:\s*write/);
});

test('workflow Summary sanitizers fold ASCII controls and yank reason escapes Markdown', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  for (const file of ['release.yml', 'promote-release.yml', 'yank-beta.yml']) {
    const text = await readFile(join(repoRoot, '.github/workflows', file), 'utf8');
    const definitions = [...text.matchAll(/const sanitize = [^\r\n]+;/g)].map(match => match[0]);
    assert.ok(definitions.length > 0, `${file} must define an inline sanitize helper`);
    for (const definition of definitions) {
      const sanitize = new Function(`${definition}\nreturn sanitize;`)();
      const dirty = 'a\u0000b\u0001c\u001fd\u007fe\rf\ng\th  i';
      assert.equal(sanitize(dirty), 'a b c d e f g h i');
      assert.ok(!Array.from(sanitize(dirty)).some(ch => ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f));
      assert.ok(sanitize('x'.repeat(500)).length <= 240);
      assert.equal(sanitize(undefined), '');
    }
  }

  const yankWorkflow = await readFile(join(repoRoot, '.github/workflows/yank-beta.yml'), 'utf8');
  const sanitizeLine = yankWorkflow.match(/const sanitize = [^\r\n]+;/);
  const markdownLine = yankWorkflow.match(/const sanitizeMarkdown = [^\r\n]+;/);
  assert.ok(sanitizeLine && markdownLine, 'yank-beta.yml must define sanitize and sanitizeMarkdown');
  const { sanitizeMarkdown } = new Function(
    `${sanitizeLine[0]}\n${markdownLine[0]}\nreturn { sanitizeMarkdown };`,
  )();
  const injected = '[click](https://evil.example) ![img](https://evil.example/a.png) # Fake heading';
  const escaped = sanitizeMarkdown(injected);
  assert.ok(escaped.includes('\\[click\\]\\(https://evil.example\\)'));
  assert.ok(escaped.includes('\\!\\[img\\]\\(https://evil.example/a.png\\)'));
  assert.ok(escaped.includes('\\# Fake heading'));
  assert.doesNotMatch(escaped, /(?<!\\)\[/);
  assert.equal(sanitizeMarkdown('\u0000\u0007  '), '\\(none\\)');
  assert.match(yankWorkflow, /- Reason: \$\{sanitizeMarkdown\(body\.revoked_reason \?\? reason\)\}/);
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

test('ISS-024 PR-1 structural YAML contracts: 40-char SHA pinning, rust-cache governance, cache isolation, Test gate, warm-cache-only, and A/B metrics', async () => {
  const repoRoot = resolve(import.meta.dirname, '..');
  const workflowNames = [
    'release.yml',
    'macos-unsigned-dmg.yml',
    'promote-release.yml',
    'yank-beta.yml',
    'linux-package.yml',
  ];
  const docs = new Map();
  const texts = new Map();
  for (const name of workflowNames) {
    const text = await readFile(join(repoRoot, '.github/workflows', name), 'utf8');
    texts.set(name, text);
    docs.set(name, parseWorkflow(text, name));
  }

  // 1. Every third-party action reference in all 5 workflows must be pinned to a 40-char lowercase commit SHA.
  const pinnedShaRe = /^[^@]+@[0-9a-f]{40}$/;
  for (const name of workflowNames) {
    const doc = docs.get(name);
    for (const [jobId, job] of Object.entries(doc.jobs)) {
      const steps = job.steps ?? [];
      for (const step of steps) {
        if (!step.uses) continue;
        assert.match(
          String(step.uses),
          pinnedShaRe,
          `${name} job ${jobId} must pin action to a 40-char commit SHA: ${step.uses}`,
        );
      }

      // 2. Every job using Swatinem/rust-cache must install Rust 1.92.0 before it,
      //    keep multiline workspaces (no '->'), and enforce strict cache hygiene.
      const rustCacheIdx = steps.findIndex((s) => String(s.uses ?? '').startsWith('Swatinem/rust-cache@'));
      if (rustCacheIdx !== -1) {
        const rustToolchainIdx = steps.findIndex((s) => String(s.uses ?? '').startsWith('dtolnay/rust-toolchain@'));
        assert.ok(
          rustToolchainIdx !== -1 && rustToolchainIdx < rustCacheIdx,
          `${name} job ${jobId} must run dtolnay/rust-toolchain before Swatinem/rust-cache`,
        );
        const rcWith = steps[rustCacheIdx].with ?? {};
        const workspaces = String(rcWith.workspaces ?? '');
        assert.ok(workspaces.includes('src-tauri'), `${name} job ${jobId} rust-cache must include src-tauri`);
        assert.ok(
          workspaces.includes('src-tauri/document-worker'),
          `${name} job ${jobId} rust-cache must include src-tauri/document-worker`,
        );
        assert.doesNotMatch(workspaces, /->/, `${name} job ${jobId} rust-cache workspaces must keep multiline syntax without '->'`);
        assert.equal(rcWith['cache-on-failure'], false, `${name} job ${jobId} must set cache-on-failure: false`);
        assert.equal(rcWith['cache-workspace-crates'], false, `${name} job ${jobId} must set cache-workspace-crates: false`);
        assert.equal(rcWith['cache-bin'], false, `${name} job ${jobId} must set cache-bin: false`);
        if (name === 'macos-unsigned-dmg.yml') {
          assert.equal(rcWith['save-if'], false, 'macos-unsigned-dmg.yml must never save rust-cache');
          assert.match(String(rcWith['shared-key'] ?? ''), /^macos-unsigned-dmg-ephemeral-/);
          assert.doesNotMatch(String(rcWith['shared-key'] ?? ''), /^macos-release-/);
        } else {
          assert.equal(
            rcWith['save-if'],
            "${{ github.ref == 'refs/heads/main' }}",
            `${name} job ${jobId} must restrict rust-cache save-if to refs/heads/main`,
          );
        }
      }
    }
  }

  // 3. macos-unsigned-dmg.yml must never share formal release cache keys or write caches.
  const unsignedDoc = docs.get('macos-unsigned-dmg.yml');
  for (const step of unsignedDoc.jobs.build_unsigned_dmg.steps ?? []) {
    const uses = String(step.uses ?? '');
    if (uses.startsWith('actions/cache')) {
      assert.ok(
        uses.startsWith('actions/cache/restore@'),
        `macos-unsigned-dmg.yml cache step "${step.name}" must be read-only actions/cache/restore`,
      );
      const key = String(step.with?.key ?? '');
      assert.match(key, /ephemeral/, `macos-unsigned-dmg.yml cache key must be isolated ephemeral key: ${key}`);
      assert.doesNotMatch(key, /^docproc-prepared-\$\{\{/, 'macos-unsigned-dmg.yml must not share formal docproc-prepared key');
      assert.doesNotMatch(key, /^macos-ort-base-/, 'macos-unsigned-dmg.yml must not share formal macos-ort-base key');
    }
  }

  // 4. release.yml D-03A: prepare has actions: read and enforces latest same-source_sha Test run attempt green.
  const releaseDoc = docs.get('release.yml');
  const releaseText = texts.get('release.yml');
  assert.equal(releaseDoc.jobs.prepare.permissions?.actions, 'read');
  const testGateStep = (releaseDoc.jobs.prepare.steps ?? []).find((s) =>
    String(s.name ?? '').includes('same-source_sha main Test'),
  );
  assert.ok(testGateStep, 'release.yml prepare must enforce same-source_sha Test gate');
  assert.match(String(testGateStep.run), /actions\/workflows\/test\.yml\/runs\?head_sha=/);
  assert.match(String(testGateStep.run), /\/attempts\/\$\{attemptNumber\}/);
  assert.match(String(testGateStep.run), /runAttempt\?\.status !== 'completed' \|\| runAttempt\?\.conclusion !== 'success'/);
  assert.match(String(testGateStep.run), /ci-verdict/);

  // 5. release.yml mode: candidate | warm-cache-only with zero signing secrets on warm jobs and --features tauri/custom-protocol --bins.
  const modeInput = releaseDoc.on.workflow_dispatch.inputs.mode;
  assert.equal(modeInput.default, 'candidate');
  assert.deepEqual(modeInput.options, ['candidate', 'warm-cache-only']);
  for (const warmJobId of ['warm_cache_windows', 'warm_cache_macos']) {
    const warmJob = releaseDoc.jobs[warmJobId];
    assert.ok(warmJob, `release.yml must define ${warmJobId}`);
    assert.equal(warmJob.environment, undefined, `${warmJobId} must not attach signing environment`);
    assert.match(String(warmJob.if), /needs\.prepare\.outputs\.mode == 'warm-cache-only'/);
    const warmYaml = yaml.dump(warmJob);
    assert.doesNotMatch(warmYaml, /TAURI_SIGNING_PRIVATE_KEY|APPLE_|BETA_R2_|DESKTOP_RELEASE_ADMIN_TOKEN/);
    assert.match(warmYaml, /--features tauri\/custom-protocol --bins/);
  }

  // 6. Build vs signing key isolation: compile steps never receive signing secrets.
  const winBuildStep = (releaseDoc.jobs.windows_candidate.steps ?? []).find((s) => s.name === 'Build NSIS installer');
  assert.ok(winBuildStep, 'windows_candidate must define Build NSIS installer step');
  assert.doesNotMatch(yaml.dump(winBuildStep), /TAURI_SIGNING_PRIVATE_KEY|BETA_R2_|DESKTOP_RELEASE_ADMIN_TOKEN/);
  assert.match(String(winBuildStep.run), /SkipNpmCi/);

  const macBuildStep = (releaseDoc.jobs.macos_arm64.steps ?? []).find((s) =>
    String(s.name ?? '').includes('Compile unsigned AgenTeam.app'),
  );
  assert.ok(macBuildStep, 'macos_arm64 must compile unsigned app before loading Apple certs');
  assert.doesNotMatch(yaml.dump(macBuildStep), /TAURI_SIGNING_PRIVATE_KEY|APPLE_|BETA_R2_|DESKTOP_RELEASE_ADMIN_TOKEN/);

  // 7. D-07A A/B metrics summary steps exist on all build, gate, and warm-cache jobs.
  for (const metricsJobId of [
    'windows_candidate',
    'windows_gate',
    'macos_arm64',
    'macos_gate',
    'warm_cache_windows',
    'warm_cache_macos',
  ]) {
    const job = releaseDoc.jobs[metricsJobId];
    const metricsStep = (job.steps ?? []).find((s) => String(s.name ?? '').includes('A/B'));
    assert.ok(metricsStep, `${metricsJobId} must append A/B metrics to GITHUB_STEP_SUMMARY`);
    if (metricsJobId === 'macos_arm64') {
      assert.equal(metricsStep.if, "always() && steps.signing_gate.outputs.signing_ready == 'true'");
    } else {
      assert.equal(metricsStep.if, 'always()');
    }
    assert.match(String(metricsStep.run), /GITHUB_STEP_SUMMARY/);
    assert.match(String(metricsStep.run), /cache_key/);
    assert.match(String(metricsStep.run), /cache_hit_status/);
    assert.match(String(metricsStep.run), /cargo --timings summary/);
  }

  // 8. Windows docproc-prepared cache and macOS ORT base cache are wired in release.yml.
  assert.match(releaseText, /docproc-prepared-\$\{\{ runner\.os \}\}-x86_64-pc-windows-msvc-/);
  assert.match(releaseText, /macos-ort-base-aarch64-/);

  // 9. qa/verify-windows-candidate-upgrade.ps1 has removed #296 SkipLegacy transition bypass.
  const upgradeScript = await readFile(join(repoRoot, 'qa/verify-windows-candidate-upgrade.ps1'), 'utf8');
  assert.doesNotMatch(upgradeScript, /SkipLegacy/);
  assert.doesNotMatch(upgradeScript, /RequireSignature/);
});
