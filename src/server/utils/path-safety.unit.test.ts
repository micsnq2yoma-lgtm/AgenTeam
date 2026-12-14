import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type * as PathSafety from './path-safety';

const isWin = process.platform === 'win32';

// path-safety resolves homedir() and AGENTEAM_DATA_DIR lazily at call time, so
// keep HOME/USERPROFILE stubbed for the lifetime of this test file so tests
// never touch the real user profile (D5), and a real HOME inside a blacklisted
// tree (e.g. /root when running as root) cannot mask HOME-relative assertions.
// macOS tmpdir lives under /var (blacklisted), so use the gitignored
// node_modules cache there; elsewhere the OS temp directory is outside the
// system blacklist.
const scratchBase = process.platform === 'darwin'
  ? path.join(process.cwd(), 'node_modules', '.cache')
  : tmpdir();
let fakeHome: string;
let validateExternalReadPathNode: typeof PathSafety.validateExternalReadPathNode;
let getToolAttachmentRoot: typeof PathSafety.getToolAttachmentRoot;
const homedir = () => fakeHome;

beforeAll(async () => {
  mkdirSync(scratchBase, { recursive: true });
  fakeHome = mkdtempSync(path.join(scratchBase, 'ma-pathsafety-home-'));
  vi.stubEnv('HOME', fakeHome);
  vi.stubEnv('USERPROFILE', fakeHome);
  vi.resetModules();
  ({ validateExternalReadPathNode, getToolAttachmentRoot } = await import('./path-safety'));
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(fakeHome, { recursive: true, force: true });
});

describe('validateExternalReadPathNode — input validation', () => {
  it('rejects empty and relative paths', () => {
    expect(validateExternalReadPathNode('').ok).toBe(false);
    expect(validateExternalReadPathNode('relative/path.txt').ok).toBe(false);
    expect(validateExternalReadPathNode('./x.txt').ok).toBe(false);
  });
});

describe('validateExternalReadPathNode — blacklist (lexical, no fs)', () => {
  // canonicalizeSymlinks:false → pure lexical check, deterministic + no disk.
  const lexical = (p: string) => validateExternalReadPathNode(p, { canonicalizeSymlinks: false });

  it.skipIf(isWin)('rejects POSIX system directories', () => {
    expect(lexical('/etc/passwd').ok).toBe(false);
    expect(lexical('/usr/bin/node').ok).toBe(false);
    expect(lexical('/root/.bashrc').ok).toBe(false);
    // Folds .. before checking — can't escape via traversal.
    expect(lexical('/home/user/../../etc/shadow').ok).toBe(false);
  });

  it('rejects credential paths under HOME (.ssh, .aws, …)', () => {
    const home = homedir();
    expect(lexical(path.join(home, '.ssh', 'id_rsa')).ok).toBe(false);
    expect(lexical(path.join(home, '.aws', 'credentials')).ok).toBe(false);
    expect(lexical(path.join(home, '.config', 'op', 'config')).ok).toBe(false);
    expect(lexical(path.join(home, '.agenteam', 'codex', 'auth.json')).ok).toBe(false);
    expect(lexical(path.join(home, '.agenteam', 'credentials', 'grok-oauth.json')).ok).toBe(false);
  });

  it('protects only Managed Codex auth.json, not sibling runtime state', () => {
    const managedHome = path.join(homedir(), '.agenteam', 'codex');
    expect(lexical(path.join(managedHome, 'auth.json')).ok).toBe(false);
    expect(lexical(path.join(managedHome, 'generated_images', 'thread', 'call.png')).ok).toBe(true);
    expect(lexical(path.join(managedHome, 'config.toml')).ok).toBe(true);
  });

  it('allows an ordinary file under HOME/Documents', () => {
    const ok = lexical(path.join(homedir(), 'Documents', 'notes.txt'));
    expect(ok.ok).toBe(true);
  });

  it('protects credential paths and resolves tool attachment root inside redirected AGENTEAM_DATA_DIR', () => {
    const sandboxDir = path.join(homedir(), 'qa-sandbox-data');
    const prevDataDir = process.env.AGENTEAM_DATA_DIR;
    process.env.AGENTEAM_DATA_DIR = sandboxDir;
    try {
      expect(getToolAttachmentRoot()).toBe(path.join(sandboxDir, 'generated', 'tool-attachments'));
      expect(lexical(path.join(sandboxDir, 'codex', 'auth.json')).ok).toBe(false);
      expect(lexical(path.join(sandboxDir, 'credentials', 'oauth.json')).ok).toBe(false);
      expect(lexical(path.join(sandboxDir, 'codex', 'config.toml')).ok).toBe(true);
    } finally {
      if (prevDataDir === undefined) delete process.env.AGENTEAM_DATA_DIR;
      else process.env.AGENTEAM_DATA_DIR = prevDataDir;
    }
  });
});

// Symlink-escape defense needs real inodes; POSIX only (Windows symlink needs
// elevation). The headline attack: ~/.codex/evil_link → /etc, read through it.
describe.skipIf(isWin)('validateExternalReadPathNode — symlink escape (real fs)', () => {
  // Sandbox under the isolated HOME (see scratchBase above for why not a bare
  // os.tmpdir() on macOS: /var is blacklisted and would mask these checks).
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(path.join(homedir(), '.ma-pathsafety-test-')); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  it('accepts a real regular file (canonicalize on)', () => {
    const f = path.join(dir, 'real.txt');
    writeFileSync(f, 'hi');
    expect(validateExternalReadPathNode(f).ok).toBe(true);
  });

  it('rejects a symlink leaf outright (defense-in-depth, before realpath)', () => {
    const link = path.join(dir, 'leaf_link');
    symlinkSync('/etc', link);
    const res = validateExternalReadPathNode(link);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toMatch(/symbolic link/i);
  });

  it('rejects a path whose parent symlink resolves into a blacklisted dir', () => {
    const evil = path.join(dir, 'evil_link');
    // Target /usr (a REAL dir on both macOS and Linux). NB: /etc and /var are
    // symlinks to /private/* on macOS; the macOS blacklist now ALSO lists
    // /private/etc | /private/var (gap closed — see the /private/* tests
    // below). /usr exercises the realpath→blacklist recheck portably here.
    symlinkSync('/usr', evil); // evil_link → /usr
    // realpath(evil_link/bin) === /usr/bin → blacklist catches /usr.
    const res = validateExternalReadPathNode(path.join(evil, 'bin'));
    expect(res.ok).toBe(false);
  });

  // Regression for the macOS /etc→/private/etc blacklist gap: realpath of a
  // symlink-escape into /etc lands in /private/etc, which the bare /etc entry
  // missed. The darwin blacklist now also lists /private/etc | /private/var.
  it.runIf(process.platform === 'darwin')('rejects realpath-escape into /private/etc (macOS /etc symlink)', () => {
    const evil = path.join(dir, 'etc_link');
    symlinkSync('/etc', evil); // /etc → /private/etc on macOS
    const res = validateExternalReadPathNode(path.join(evil, 'hosts'));
    expect(res.ok).toBe(false); // realpath → /private/etc/hosts → blacklisted
  });

  // Companion to the /private/etc case: /var → /private/var on macOS too, so
  // the /private/var blacklist entry must reject a symlink-escape into it.
  it.runIf(process.platform === 'darwin')('rejects realpath-escape into /private/var (macOS /var symlink)', () => {
    const evil = path.join(dir, 'var_link');
    symlinkSync('/var', evil); // /var → /private/var on macOS
    const res = validateExternalReadPathNode(path.join(evil, 'log'));
    expect(res.ok).toBe(false); // realpath → /private/var/log → blacklisted
  });
});
