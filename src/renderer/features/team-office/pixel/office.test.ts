import { describe, expect, it } from 'vitest';

import { layoutOffice, type OfficeSnapshot } from './office';

function makeSnapshot(teamSizes: readonly number[]): OfficeSnapshot {
  const departments = teamSizes.map((_, idx) => ({
    id: `team-${idx + 1}`,
    name: `团队 ${idx + 1}`,
    icon: 'building',
  }));
  const people = teamSizes.flatMap((count, teamIdx) =>
    Array.from({ length: count }, (_, personIdx) => ({
      agentId: `t${teamIdx + 1}-a${personIdx + 1}`,
      departmentId: `team-${teamIdx + 1}`,
      name: `智能体 ${teamIdx + 1}-${personIdx + 1}`,
      title: 'Member',
      model: 'claude',
      eye: 'claude' as const,
      isLead: false,
      anim: 'idle' as const,
      pendingCards: 0,
    })),
  );
  return { at: '2026-12-07T00:00:00Z', departments, people };
}

describe('layoutOffice', () => {
  it.each([
    { label: '4 teams / 14 agents (7+3+2+2, compactCols=4)', sizes: [7, 3, 2, 2] },
    { label: '4 teams / 14 agents (4+4+3+3, compactCols=3)', sizes: [4, 4, 3, 3] },
  ])('keeps $label in 2x2 floors across windowed and fullscreen widescreens', ({ sizes }) => {
    const snapshot = makeSnapshot(sizes);

    const windowed = layoutOffice(snapshot, { width: 1080, height: 680 });
    expect(windowed.tier).toBe('floors');
    expect(windowed.buildings).toHaveLength(1);
    expect(windowed.buildings[0]!.floors).toHaveLength(2);
    expect(windowed.scale).toBe(2.25);

    const fullscreen = layoutOffice(snapshot, { width: 1620, height: 940 });
    expect(fullscreen.tier).toBe('floors');
    expect(fullscreen.buildings).toHaveLength(1);
    expect(fullscreen.buildings[0]!.floors).toHaveLength(2);
    expect(fullscreen.scale).toBe(3.25);
    // Horizontal fill is balanced and vertical floor stretch stays tight (no empty floor desert).
    const fsBuilding = fullscreen.buildings[0]!;
    expect(fsBuilding.w / fullscreen.width).toBeGreaterThan(0.9);
    expect(fullscreen.height / fsBuilding.h).toBeLessThan(1.15);

    const fullHd = layoutOffice(snapshot, { width: 1920, height: 1080 });
    expect(fullHd.tier).toBe('floors');
    expect(fullHd.buildings).toHaveLength(1);
    expect(fullHd.buildings[0]!.floors).toHaveLength(2);
    expect(fullHd.scale).toBe(3.5);
    expect(fullHd.buildings[0]!.w / fullHd.width).toBeGreaterThan(0.9);
    expect(fullHd.height / fullHd.buildings[0]!.h).toBeLessThan(1.2);
  });

  it('keeps 1-team and 2-team layouts in room when full scale fits and allows dense on narrow 2-team viewports', () => {
    const oneTeam = makeSnapshot([3]);
    expect(layoutOffice(oneTeam, { width: 1080, height: 680 }).tier).toBe('room');
    expect(layoutOffice(oneTeam, { width: 1620, height: 940 }).tier).toBe('room');

    const twoTeams = makeSnapshot([3, 3]);
    expect(layoutOffice(twoTeams, { width: 1080, height: 680 }).tier).toBe('room');
    expect(layoutOffice(twoTeams, { width: 1620, height: 940 }).tier).toBe('room');
    // Narrow viewport where full room does not fit (700/480 < 1.75) and 1x2 dense beats 2x1 floors in scale.
    expect(layoutOffice(twoTeams, { width: 700, height: 500 }).tier).toBe('dense');
  });

  it('prefers multi-floor over overly stretched single-row room on 3-team widescreen', () => {
    const threeTeams = makeSnapshot([3, 3, 3]);
    const layout = layoutOffice(threeTeams, { width: 1920, height: 1080 });
    expect(layout.tier).toBe('floors');
    expect(layout.scale).toBeGreaterThanOrEqual(3.25);
  });

  it('preserves tower, campus, and unmeasured viewport fallback tiers', () => {
    const unmeasured = layoutOffice(makeSnapshot([3, 3]));
    expect(unmeasured.tier).toBe('room');
    expect(unmeasured.scale).toBe(2);

    const towerLayout = layoutOffice(makeSnapshot(Array.from({ length: 16 }, () => 6)), {
      width: 1080,
      height: 680,
    });
    expect(towerLayout.tier).toBe('tower');

    const campusLayout = layoutOffice(makeSnapshot(Array.from({ length: 20 }, () => 16)), {
      width: 1040,
      height: 280,
    });
    expect(campusLayout.tier).toBe('campus');
    expect(campusLayout.buildings.length).toBeGreaterThanOrEqual(2);
  });
});
