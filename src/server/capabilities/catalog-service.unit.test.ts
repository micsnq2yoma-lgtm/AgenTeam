import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CAPABILITY_FINDER_SKILL } from '../../shared/capability-catalog';
import {
  __resetCapabilityCatalogCacheForTest,
  checkCapability,
  findCapability,
  findExecutableOnPath,
  getCapabilityCatalogPromptSection,
  loadCapabilityCatalog,
  readCapabilityInstallState,
  readDismissedCapabilities,
  setCapabilityDismissed,
  type CapabilityPaths,
} from './catalog-service';

const SHIPPED_CATALOG = resolve(dirname(fileURLToPath(import.meta.url)), '../../../bundled-skills', CAPABILITY_FINDER_SKILL, 'catalog', 'catalog.json');

let root: string;
let paths: CapabilityPaths;
const noMcp = () => [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agenteam-capability-'));
  const catalogDir = join(root, 'catalog');
  mkdirSync(catalogDir);
  copyFileSync(SHIPPED_CATALOG, join(catalogDir, 'catalog.json'));
  paths = { catalogDir, skillsRoot: join(root, 'skills'), dismissedFile: join(root, 'data', 'dismissed.json') };
  __resetCapabilityCatalogCacheForTest();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  __resetCapabilityCatalogCacheForTest();
});

function installSkill(name: string): void {
  mkdirSync(join(paths.skillsRoot, name), { recursive: true });
  writeFileSync(join(paths.skillsRoot, name, 'SKILL.md'), '---\nname: x\n---\n');
}

describe('capability prompt section', () => {
  it('only exposes sensitive Freefall by explicit lookup', () => {
    const section = getCapabilityCatalogPromptSection(paths, noMcp);
    expect(section).toContain('<agenteam-capability-catalog>');
    expect(section).toMatch(/^- autoclip: /m);
    expect(section).not.toMatch(/^- freefall: /m);
    expect(findCapability(loadCapabilityCatalog(paths.catalogDir), 'freefall')?.risk).toBe('sensitive');
  });

  it('hides an entry once all its steps are installed, but not when only the Skill is', () => {
    installSkill('autoclip');
    expect(getCapabilityCatalogPromptSection(paths, noMcp)).toMatch(/^- autoclip: /m);
    expect(getCapabilityCatalogPromptSection(paths, () => ['autoclip'])).not.toMatch(/^- autoclip: /m);
    installSkill('freefall');
    expect(getCapabilityCatalogPromptSection(paths, () => ['autoclip'])).not.toMatch(/^- freefall: /m);
    expect(getCapabilityCatalogPromptSection(paths, () => ['autoclip', 'freefall'])).toBe('');
  });

  it('hides a dismissed entry and shows it again after undismiss', async () => {
    expect(await setCapabilityDismissed('autoclip', true, paths.dismissedFile)).toEqual(['autoclip']);
    const remaining = getCapabilityCatalogPromptSection(paths, noMcp);
    expect(remaining).not.toMatch(/^- autoclip: /m);
    expect(remaining).not.toMatch(/^- freefall: /m);
    expect(await setCapabilityDismissed('autoclip', false, paths.dismissedFile)).toEqual([]);
    expect(getCapabilityCatalogPromptSection(paths, noMcp)).toMatch(/autoclip/);
    expect(JSON.parse(readFileSync(paths.dismissedFile!, 'utf-8'))).toEqual({ version: 1, dismissed: [] });
  });

  it('returns nothing instead of throwing for a missing or invalid catalog', () => {
    expect(getCapabilityCatalogPromptSection({ ...paths, catalogDir: null }, noMcp)).toBe('');
    writeFileSync(join(paths.catalogDir!, 'catalog.json'), JSON.stringify({ version: 1, entries: [{ id: 'bad' }] }));
    __resetCapabilityCatalogCacheForTest();
    expect(getCapabilityCatalogPromptSection(paths, noMcp)).toBe('');
    expect(() => loadCapabilityCatalog(paths.catalogDir)).toThrow(/Invalid capability catalog/);
  });
});

describe('install state and dismissals', () => {
  it('only counts Skill folders that contain a SKILL.md', () => {
    mkdirSync(join(paths.skillsRoot, 'empty'), { recursive: true });
    installSkill('autoclip');
    const state = readCapabilityInstallState(paths.skillsRoot, () => ['autoclip']);
    expect([...state.skills]).toEqual(['autoclip']);
    expect(state.mcpServers.has('autoclip')).toBe(true);
  });

  it('treats an unreadable dismissal file as empty', () => {
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(paths.dismissedFile!, 'not json');
    expect(readDismissedCapabilities(paths.dismissedFile)).toEqual(new Set());
  });
});

describe('environment check', () => {
  it('finds executables on PATH without running them', () => {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'uv'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'uv'), 0o755);
    expect(findExecutableOnPath('uv', { PATH: bin }, 'linux')).toBe(join(bin, 'uv'));
    expect(findExecutableOnPath('ffmpeg', { PATH: bin }, 'linux')).toBeNull();
    writeFileSync(join(bin, 'ffmpeg.EXE'), '');
    expect(findExecutableOnPath('ffmpeg', { PATH: bin, PATHEXT: '.EXE' }, 'win32')).toBe(join(bin, 'ffmpeg.EXE'));
  });

  it('reports each missing requirement with its install hint', () => {
    const autoclip = findCapability(loadCapabilityCatalog(paths.catalogDir), 'autoclip')!;
    const result = checkCapability(autoclip, { PATH: join(root, 'nowhere') });
    expect(result.ready).toBe(false);
    expect(result.requirements.map(req => req.command)).toEqual(['uv', 'ffmpeg', 'ffprobe']);
    expect(result.requirements.every(req => !req.found && req.hint.length > 0)).toBe(true);
  });
});
