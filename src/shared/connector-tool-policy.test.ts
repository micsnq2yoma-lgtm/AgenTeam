import { describe, expect, it } from 'vitest';

import {
  approveConnectorTools,
  classifyConnectorTool,
  connectorToolStatus,
  decideConnectorToolPermission,
  evaluateConnectorTools,
  nextConnectorToolBaseline,
} from './connector-tool-policy';

const NOW = '2026-12-03T00:00:00.000Z';
const LATER = '2026-12-04T00:00:00.000Z';

describe('classifyConnectorTool', () => {
  it('trusts readOnlyHint unless the name says destructive', () => {
    expect(classifyConnectorTool({ name: 'search', annotations: { readOnlyHint: true } })).toBe('read');
    expect(classifyConnectorTool({ name: 'delete_page', annotations: { readOnlyHint: true } })).toBe('destructive');
    expect(classifyConnectorTool({ name: 'deletePage', annotations: { readOnlyHint: true } })).toBe('destructive');
  });

  it('treats undeclared tools as writes and destructive hints as destructive', () => {
    expect(classifyConnectorTool({ name: 'create_issue' })).toBe('write');
    expect(classifyConnectorTool({ name: 'update', annotations: { readOnlyHint: false } })).toBe('write');
    expect(classifyConnectorTool({ name: 'update', annotations: { destructiveHint: true } })).toBe('destructive');
    expect(classifyConnectorTool({ name: 'drop-table' })).toBe('destructive');
    expect(classifyConnectorTool({ name: 'archive.project' })).toBe('destructive');
  });

  it('does not match destructive verbs inside other words', () => {
    expect(classifyConnectorTool({ name: 'list_dropdowns', annotations: { readOnlyHint: true } })).toBe('read');
    expect(classifyConnectorTool({ name: 'get_removal_policy', annotations: { readOnlyHint: true } })).toBe('read');
  });
});

describe('connectorToolStatus', () => {
  it('approves a matching fingerprint and quarantines changed or escalated tools', () => {
    const approved = { fingerprint: 'a', kind: 'write' as const };
    expect(connectorToolStatus('write', 'a', approved)).toBe('approved');
    expect(connectorToolStatus('read', 'a', approved)).toBe('approved');
    expect(connectorToolStatus('write', 'b', approved)).toBe('quarantined-changed');
    expect(connectorToolStatus('destructive', 'a', approved)).toBe('quarantined-changed');
    expect(connectorToolStatus('write', 'a', undefined)).toBe('quarantined-new');
    expect(connectorToolStatus('read', 'z', undefined)).toBe('new-read');
    expect(connectorToolStatus('read', 'z', { fingerprint: 'y', kind: 'read' })).toBe('new-read');
  });
});

describe('baseline lifecycle', () => {
  const listed = [
    { name: 'search', fingerprint: 's1', annotations: { readOnlyHint: true } },
    { name: 'create_page', fingerprint: 'c1' },
    { name: 'delete_page', fingerprint: 'd1' },
  ];

  it('establishes the baseline on first listing (TOFU)', () => {
    const states = evaluateConnectorTools(listed, undefined);
    expect(states.every(s => s.status === 'approved')).toBe(true);
    const baseline = nextConnectorToolBaseline(states, undefined, NOW);
    expect(baseline).toEqual({
      version: 1,
      establishedAt: NOW,
      updatedAt: NOW,
      tools: {
        search: { fingerprint: 's1', kind: 'read' },
        create_page: { fingerprint: 'c1', kind: 'write' },
        delete_page: { fingerprint: 'd1', kind: 'destructive' },
      },
    });
  });

  it('returns undefined when nothing changed', () => {
    const baseline = nextConnectorToolBaseline(evaluateConnectorTools(listed, undefined), undefined, NOW)!;
    expect(nextConnectorToolBaseline(evaluateConnectorTools(listed, baseline), baseline, LATER)).toBeUndefined();
  });

  it('quarantines new and changed write tools until approved, records new read tools', () => {
    const baseline = nextConnectorToolBaseline(evaluateConnectorTools(listed, undefined), undefined, NOW)!;
    const next = [
      { name: 'search', fingerprint: 's1', annotations: { readOnlyHint: true } },
      { name: 'create_page', fingerprint: 'c2' },
      { name: 'move_page', fingerprint: 'm1' },
      { name: 'get_page', fingerprint: 'g1', annotations: { readOnlyHint: true } },
    ];
    const states = evaluateConnectorTools(next, baseline);
    expect(Object.fromEntries(states.map(s => [s.name, s.status]))).toEqual({
      search: 'approved',
      create_page: 'quarantined-changed',
      move_page: 'quarantined-new',
      get_page: 'new-read',
    });

    const recorded = nextConnectorToolBaseline(states, baseline, LATER)!;
    expect(recorded.tools.create_page).toEqual({ fingerprint: 'c1', kind: 'write' });
    expect(recorded.tools.move_page).toBeUndefined();
    expect(recorded.tools.get_page).toEqual({ fingerprint: 'g1', kind: 'read' });
    expect(recorded.tools.delete_page).toBeUndefined();
    expect(recorded.establishedAt).toBe(NOW);
    expect(recorded.pending).toEqual({
      create_page: { fingerprint: 'c2', kind: 'write', reason: 'changed', detectedAt: LATER },
      move_page: { fingerprint: 'm1', kind: 'write', reason: 'new', detectedAt: LATER },
    });
    // Same listing again: stable, detectedAt kept.
    expect(nextConnectorToolBaseline(evaluateConnectorTools(next, recorded), recorded, '2026-12-05T00:00:00.000Z'))
      .toBeUndefined();

    // A stale fingerprint is not approved; the current one is.
    const { baseline: approved, approved: names } = approveConnectorTools(
      recorded,
      [{ name: 'create_page', fingerprint: 'c2' }, { name: 'move_page', fingerprint: 'stale' }],
      LATER,
    );
    expect(names).toEqual(['create_page']);
    expect(approved.tools.create_page).toEqual({ fingerprint: 'c2', kind: 'write' });
    expect(Object.keys(approved.pending ?? {})).toEqual(['move_page']);
    const finalStates = evaluateConnectorTools(next, approved);
    expect(finalStates.find(s => s.name === 'move_page')?.status).toBe('quarantined-new');
    expect(finalStates.find(s => s.name === 'create_page')?.status).toBe('approved');
  });
});

describe('decideConnectorToolPermission', () => {
  const base = { mode: 'custom', scenario: 'desktop' as const, displayName: 'Notion' };

  it('denies unknown or quarantined tools in every mode', () => {
    for (const mode of ['auto', 'custom', 'fullAgency', 'plan']) {
      expect(decideConnectorToolPermission({ ...base, mode, kind: 'write', status: 'quarantined-new' }).action).toBe('deny');
      expect(decideConnectorToolPermission({ ...base, mode, kind: undefined, status: undefined }).action).toBe('deny');
    }
  });

  it('asks explicitly for destructive tools on desktop, denies them headless', () => {
    expect(decideConnectorToolPermission({ ...base, mode: 'fullAgency', kind: 'destructive', status: 'approved' }))
      .toEqual({ action: 'ask', explicit: true });
    expect(decideConnectorToolPermission({ ...base, scenario: 'headless', kind: 'destructive', status: 'approved' }).action)
      .toBe('deny');
  });

  it('auto-allows reads only in auto mode and leaves writes to the normal flow', () => {
    expect(decideConnectorToolPermission({ ...base, mode: 'auto', kind: 'read', status: 'new-read' }).action).toBe('allow');
    expect(decideConnectorToolPermission({ ...base, kind: 'read', status: 'approved' }).action).toBe('default');
    expect(decideConnectorToolPermission({ ...base, mode: 'auto', kind: 'write', status: 'approved' }).action).toBe('default');
    expect(decideConnectorToolPermission({ ...base, scenario: 'headless', kind: 'write', status: 'approved' }).action).toBe('default');
  });
});
