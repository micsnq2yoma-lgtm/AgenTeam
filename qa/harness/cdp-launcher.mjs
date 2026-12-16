/**
 * ISS-022 PR C — Focusless WebView2 CDP Launcher.
 *
 * Fail-closed sandbox path validation + background launch of candidate
 * `AgenTeam.exe` with `--qa-sandbox --qa-cdp-port --qa-no-focus --qa-mock-hub-url`,
 * attaching via Playwright `chromium.connectOverCDP` WITHOUT `bringToFront()`.
 */

import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';

function normalizeCompare(inputPath) {
  const normalized = normalize(resolve(inputPath)).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function pathsOverlap(pathA, pathB) {
  const a = normalizeCompare(pathA);
  const b = normalizeCompare(pathB);
  if (a === b) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);
}

function isUncPath(inputPath) {
  return /^\\\\|^\/\//.test(inputPath);
}

/**
 * Resolve the deepest existing ancestor via realpathSync so symlinks in parent
 * directories cannot bypass the overlap check against real `~/.agenteam`.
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

/**
 * Fail-closed validator for `--qa-sandbox` directory path.
 * Rejects:
 * - empty / whitespace-only
 * - relative paths
 * - UNC paths (`\\host\share`, `//host/share`)
 * - symbolic links (target itself or resolved ancestor pointing into real `~/.agenteam`)
 * - any overlap (equal, ancestor, descendant) with real `homedir()/.agenteam`
 *   (case-insensitive on Windows).
 */
export function validateQaSandboxPath(sandboxDir, options = {}) {
  const home = options.homeDir ?? homedir();
  if (typeof sandboxDir !== 'string' || sandboxDir.trim().length === 0) {
    throw new Error('QA sandbox path must be a non-empty string.');
  }
  const trimmed = sandboxDir.trim();
  if (isUncPath(trimmed)) {
    throw new Error(`QA sandbox path must not be a UNC path: ${trimmed}`);
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`QA sandbox path must be an absolute path: ${trimmed}`);
  }
  if (existsSync(trimmed) && lstatSync(trimmed).isSymbolicLink()) {
    throw new Error(`QA sandbox path must not be a symbolic link: ${trimmed}`);
  }

  const resolvedTarget = resolveWithExistingAncestor(trimmed);
  const forbiddenDirs = [
    join(home, '.agenteam'),
  ];
  for (const forbidden of forbiddenDirs) {
    const resolvedForbidden = resolveWithExistingAncestor(forbidden);
    if (pathsOverlap(resolvedTarget, resolvedForbidden)) {
      throw new Error(
        `QA sandbox path overlaps real user state directory (${resolvedForbidden}): ${resolvedTarget}`,
      );
    }
  }

  return resolvedTarget;
}

/**
 * Validate loopback-only mock hub URL (127.0.0.1 / localhost).
 */
export function validateLoopbackUrl(urlString, label = 'mockHubUrl') {
  if (typeof urlString !== 'string' || urlString.trim().length === 0) {
    throw new Error(`${label} must be a non-empty URL string.`);
  }
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error(`Invalid ${label}: ${urlString}`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`${label} must use http:// loopback protocol: ${urlString}`);
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error(`${label} must target 127.0.0.1 or localhost (zero outbound): ${urlString}`);
  }
  return parsed.toString().replace(/\/$/, '');
}

/**
 * Build deterministic CLI arguments for launching the candidate binary in QA sandbox mode.
 */
export function buildQaLaunchArgs(options) {
  const { sandboxDir, cdpPort, mockHubUrl, extraArgs = [], homeDir } = options;
  const safeSandbox = validateQaSandboxPath(sandboxDir, { homeDir });
  if (!Number.isInteger(cdpPort) || cdpPort < 1024 || cdpPort > 65535) {
    throw new Error(`cdpPort must be an integer in [1024, 65535], received: ${cdpPort}`);
  }
  const safeHubUrl = validateLoopbackUrl(mockHubUrl, 'mockHubUrl');
  return [
    '--qa-sandbox',
    safeSandbox,
    '--qa-cdp-port',
    String(cdpPort),
    '--qa-no-focus',
    '--qa-mock-hub-url',
    safeHubUrl,
    ...extraArgs,
  ];
}

async function waitForCdpEndpoint(cdpUrl, timeoutMs, pollIntervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  const versionUrl = `${cdpUrl}/json/version`;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(versionUrl);
      if (response.ok) {
        return await response.json();
      }
      lastError = new Error(`HTTP ${response.status} from ${versionUrl}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolveTimer) => setTimeout(resolveTimer, pollIntervalMs));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for CDP endpoint ${versionUrl}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

async function ensureWindowsQaWindow(pid, timeoutMs, execFileImpl) {
  await execFileImpl('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    fileURLToPath(new URL('./ensure-qa-window.ps1', import.meta.url)),
    '-CandidatePid', String(pid),
  ], { windowsHide: true, timeout: timeoutMs }); // Hide only the helper console.
}

/**
 * Launch candidate AgenTeam binary in focusless QA sandbox mode and attach via
 * Playwright `chromium.connectOverCDP` (never calls `bringToFront()`).
 */
export async function launchQaCandidate(options) {
  const {
    binaryPath,
    sandboxDir,
    cdpPort,
    mockHubUrl,
    extraArgs = [],
    timeoutMs = 30_000,
    env: extraEnv = {},
    homeDir,
    spawnImpl = spawn,
    execFileImpl = promisify(execFile),
    platform = process.platform,
    connectOverCdpImpl,
    waitForCdpImpl = waitForCdpEndpoint,
  } = options;

  const safeSandbox = validateQaSandboxPath(sandboxDir, { homeDir });
  if (typeof binaryPath !== 'string' || !existsSync(binaryPath) || !statSync(binaryPath).isFile()) {
    throw new Error(`Candidate binary does not exist: ${binaryPath}`);
  }

  const args = buildQaLaunchArgs({
    sandboxDir: safeSandbox,
    cdpPort,
    mockHubUrl,
    extraArgs,
    homeDir,
  });

  mkdirSync(safeSandbox, { recursive: true });
  const webviewDataDir = join(safeSandbox, 'webview2-userdata');
  mkdirSync(webviewDataDir, { recursive: true });

  const lockFilePath = join(safeSandbox, '.qa-cdp.lock');
  writeFileSync(
    lockFilePath,
    JSON.stringify({ pid: process.pid, cdpPort, createdAt: new Date().toISOString() }),
    'utf8',
  );

  const cdpUrl = `http://127.0.0.1:${cdpPort}`;
  const baseEnv = { ...process.env };
  delete baseEnv.AGENTEAM_QA_SANDBOX;
  delete baseEnv.AGENTEAM_DATA_DIR;
  delete baseEnv.AGENTEAM_CONFIG_DIR;
  delete baseEnv.AGENTEAM_HOME;
  const childEnv = {
    ...baseEnv,
    ...extraEnv,
    // data-root.ts contract: AGENTEAM_QA_SANDBOX is a boolean flag ("1") and
    // AGENTEAM_DATA_DIR carries the sandbox path (conflicting legacy dir vars scrubbed).
    AGENTEAM_QA_SANDBOX: '1',
    AGENTEAM_DATA_DIR: safeSandbox,
    AGENTEAM_QA_CDP_PORT: String(cdpPort),
    AGENTEAM_QA_NO_FOCUS: '1',
    AGENTEAM_QA_MOCK_HUB_URL: validateLoopbackUrl(mockHubUrl, 'mockHubUrl'),
    WEBVIEW2_USER_DATA_FOLDER: webviewDataDir,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}`,
  };
  delete childEnv.AGENTEAM_CONFIG_DIR;
  delete childEnv.AGENTEAM_HOME;

  const child = spawnImpl(binaryPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    // Leave windowsHide unset: SW_HIDE would override the first ShowWindow
    // on Windows. --qa-no-focus lets Rust use SW_SHOWNOACTIVATE instead.
    env: childEnv,
  });

  let browser = null;
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      if (browser && typeof browser.close === 'function') {
        await browser.close();
      }
    } catch {
      // Ignore disconnect errors during teardown
    }
    try {
      const isChildAlive = () =>
        child != null &&
        typeof child.kill === 'function' &&
        (child.exitCode === null || child.exitCode === undefined) &&
        (child.signalCode === null || child.signalCode === undefined);

      if (isChildAlive()) {
        const waitForExit = (ms) =>
          new Promise((resolveExit) => {
            if (!isChildAlive()) {
              resolveExit(true);
              return;
            }
            let settled = false;
            const onExit = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolveExit(true);
            };
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              if (typeof child.off === 'function') {
                child.off('exit', onExit);
              }
              resolveExit(false);
            }, ms);
            if (typeof child.once === 'function') {
              child.once('exit', onExit);
            }
          });

        child.kill('SIGTERM');
        const exitedGracefully = await waitForExit(300);
        if (!exitedGracefully && isChildAlive()) {
          child.kill('SIGKILL');
        }
      }
    } catch {
      // Process already exited
    }
    try {
      if (existsSync(lockFilePath)) {
        rmSync(lockFilePath, { force: true });
      }
    } catch {
      // Best-effort lock cleanup
    }
  };

  try {
    const deadline = Date.now() + timeoutMs;
    await waitForCdpImpl(cdpUrl, timeoutMs);
    // Some Windows hosts still leave the QA WebView hidden after its first show.
    if (platform === 'win32' && child.pid && child.exitCode === null) {
      await ensureWindowsQaWindow(child.pid, Math.max(1000, deadline - Date.now()), execFileImpl);
    }

    if (typeof connectOverCdpImpl === 'function') {
      browser = await connectOverCdpImpl(cdpUrl);
    } else {
      const playwright = await import('playwright');
      browser = await playwright.chromium.connectOverCDP(cdpUrl);
    }

    const contexts = typeof browser.contexts === 'function' ? browser.contexts() : [];
    const firstContext = contexts[0] ?? null;
    const pages = firstContext && typeof firstContext.pages === 'function' ? firstContext.pages() : [];
    const page = pages[0] ?? null;
    // IMPORTANT: Never call page.bringToFront() — keep tests strictly background/focusless.

    return {
      child,
      browser,
      page,
      cdpUrl,
      sandboxDir: safeSandbox,
      lockFilePath,
      args,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
