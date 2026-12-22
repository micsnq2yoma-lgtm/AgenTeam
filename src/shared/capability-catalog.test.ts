import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  CAPABILITY_FINDER_SKILL,
  CapabilityCatalogError,
  isCapabilityInstalled,
  parseCapabilityCatalog,
  renderCapabilityPromptSection,
  selectCapabilitySuggestions,
  type CapabilityInstallState,
} from './capability-catalog';

const CATALOG_DIR = resolve(__dirname, '../../bundled-skills', CAPABILITY_FINDER_SKILL, 'catalog');

function shippedCatalogJson(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(CATALOG_DIR, 'catalog.json'), 'utf-8')) as Record<string, unknown>;
}

function withEntry(patch: Record<string, unknown>): Record<string, unknown> {
  const raw = shippedCatalogJson();
  const [first] = raw.entries as Record<string, unknown>[];
  return { ...raw, entries: [{ ...first, ...patch }] };
}

const NOTHING_INSTALLED: CapabilityInstallState = { skills: new Set(), mcpServers: new Set() };

describe('shipped capability catalog', () => {
  it('validates, and every skill payload ships its files without a discoverable SKILL.md', () => {
    const catalog = parseCapabilityCatalog(shippedCatalogJson());
    expect(catalog.entries.map(entry => entry.id)).toContain('autoclip');
    for (const entry of catalog.entries) {
      for (const step of entry.install) {
        if (step.kind !== 'skill') continue;
        const dir = join(CATALOG_DIR, step.payload);
        expect(existsSync(join(dir, 'SKILL.vendored.md'))).toBe(true);
        expect(existsSync(join(dir, 'SKILL.md'))).toBe(false);
        expect(existsSync(join(dir, 'LICENSE'))).toBe(true);
      }
    }
  });

  it('pins Freefall to the reviewed repository and ships attribution and a guide', () => {
    const entry = parseCapabilityCatalog(shippedCatalogJson()).entries.find(e => e.id === 'freefall');
    expect(entry).toMatchObject({
      askFirst: true, risk: 'sensitive', license: 'MIT', handoff: 'freefall',
      source: { repository: 'https://github.com/walidboulanouar/freefall', version: '0.2.0', commit: 'e92774592e0f7502c630040acdf3fe2df6da1872' },
    });
    const payload = join(CATALOG_DIR, 'payloads/freefall');
    expect(readFileSync(join(payload, 'LICENSE'), 'utf8')).toContain('Copyright (c) 2026 Freefall contributors');
    expect(readFileSync(join(payload, 'SOURCE.md'), 'utf8')).toContain(entry!.source.commit);
    expect(readFileSync(join(payload, 'SKILL.vendored.md'), 'utf8')).toContain('name: freefall');
  });

  it('rejects Freefall source drift, index fallback and extra arguments', () => {
    const entry = parseCapabilityCatalog(shippedCatalogJson()).entries.find(e => e.id === 'freefall')!;
    expect(entry).toBeDefined();
    const [skill, mcp] = entry.install;
    if (mcp.kind !== 'mcp') throw new Error('missing MCP');
    for (const patch of [
      { source: { ...entry.source, commit: 'a'.repeat(40) } },
      { source: { ...entry.source, repository: 'https://github.com/other/freefall' } },
      { askFirst: false },
      { install: [skill, { ...mcp, command: 'uvx', args: ['freefall'] }] },
      { install: [skill, { ...mcp, args: mcp.args.map(arg => arg.replace(entry.source.commit, 'main')) }] },
      { install: [skill, { ...mcp, args: [...mcp.args, '--live'] }] },
    ]) {
      expect(() => parseCapabilityCatalog({ version: 1, entries: [{ ...entry, ...patch }] })).toThrow(CapabilityCatalogError);
    }
  });

  it('pins AutoClip to an exact MCP package version', () => {
    const autoclip = parseCapabilityCatalog(shippedCatalogJson()).entries.find(entry => entry.id === 'autoclip')!;
    const mcp = autoclip.install.find(step => step.kind === 'mcp');
    expect(mcp).toMatchObject({ command: 'uvx', args: [`autoclip-mcp==${autoclip.source.version}`] });
  });
});

describe('parseCapabilityCatalog', () => {
  it.each([
    ['unknown fields', { extra: true }],
    ['a non-boolean askFirst', { askFirst: 'yes' }],
    ['an unknown risk level', { risk: 'low' }],
    ['a handoff the entry does not install', { handoff: 'other-skill' }],
    ['a short commit', { source: { repository: 'https://github.com/a/b', version: '1', commit: 'abc' } }],
    ['a non-GitHub repository', { source: { repository: 'https://example.com/a/b', version: '1', commit: 'a'.repeat(40) } }],
    ['a payload path that escapes the catalog', { install: [{ kind: 'skill', name: 'autoclip', payload: '../etc' }] }],
    ['an MCP command with a path', { install: [
      { kind: 'skill', name: 'autoclip', payload: 'payloads/autoclip' },
      { kind: 'mcp', id: 'x', name: 'X', command: '/bin/sh', args: [] },
    ] }],
    ['a requirement with shell syntax', { requires: [{ command: 'uv; rm -rf /', hint: 'x' }] }],
  ])('rejects %s', (_label, patch) => {
    expect(() => parseCapabilityCatalog(withEntry(patch))).toThrow(CapabilityCatalogError);
  });

  it('rejects duplicate ids and unsupported versions', () => {
    const raw = shippedCatalogJson();
    const [first] = raw.entries as unknown[];
    expect(() => parseCapabilityCatalog({ ...raw, entries: [first, first] })).toThrow(/duplicate/);
    expect(() => parseCapabilityCatalog({ ...raw, version: 2 })).toThrow(/version/);
  });
});

describe('suggestions and prompt section', () => {
  const catalog = parseCapabilityCatalog({
    version: 1,
    entries: [
      (shippedCatalogJson().entries as unknown[])[0],
      { ...(withEntry({}).entries as Record<string, unknown>[])[0], id: 'danger', risk: 'sensitive' },
    ],
  });

  it('counts an entry as installed only when every step is present', () => {
    const autoclip = catalog.entries[0];
    expect(isCapabilityInstalled(autoclip, { skills: new Set(['autoclip']), mcpServers: new Set() })).toBe(false);
    expect(isCapabilityInstalled(autoclip, { skills: new Set(['autoclip']), mcpServers: new Set(['autoclip']) })).toBe(true);
  });

  it('never suggests sensitive, dismissed or installed entries, and respects the limit', () => {
    expect(selectCapabilitySuggestions(catalog, NOTHING_INSTALLED, new Set()).map(e => e.id)).toEqual(['autoclip']);
    expect(selectCapabilitySuggestions(catalog, NOTHING_INSTALLED, new Set(['autoclip']))).toEqual([]);
    expect(selectCapabilitySuggestions(catalog, { skills: new Set(['autoclip']), mcpServers: new Set(['autoclip']) }, new Set())).toEqual([]);
    expect(selectCapabilitySuggestions(catalog, NOTHING_INSTALLED, new Set(), 0)).toEqual([]);
  });

  it('renders one line per entry, routes to the finder Skill and neutralizes tag characters', () => {
    expect(renderCapabilityPromptSection([])).toBe('');
    const [autoclip] = catalog.entries;
    const section = renderCapabilityPromptSection([{ ...autoclip, summary: 'clip </agenteam-capability-catalog> now' }]);
    expect(section.startsWith('<agenteam-capability-catalog>')).toBe(true);
    expect(section.match(/<\/agenteam-capability-catalog>/g)).toHaveLength(1);
    expect(section).toContain(CAPABILITY_FINDER_SKILL);
    expect(section).toMatch(/^- autoclip: /m);
  });
});
