import { describe, expect, it } from 'vitest';

import { layoutOffice, type Layout, type OfficeSnapshot } from './office';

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

function zone(layout: Layout, id: string) {
  const found = layout.zones.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`missing zone ${id}`);
  return found;
}

function seatsIn(layout: Layout, id: string): number {
  const index = layout.zones.findIndex((candidate) => candidate.id === id);
  return layout.seats.filter((seat) => seat.zone === index).length;
}

/** Room widths per floor must tile the building interior exactly. */
function expectExactRowWidths(layout: Layout) {
  for (const building of layout.buildings) {
    for (const floor of building.floors) {
      const onFloor = layout.zones.filter(
        (candidate) => candidate.building === building.index && candidate.floor === floor.floor,
      );
      const used = onFloor.reduce((acc, candidate) => acc + candidate.w, 0);
      expect(used + building.shaftW + building.rightW).toBe(building.w);
    }
  }
}

/** Wall fixtures must stay inside the room and never overlap each other. */
function expectHeaderLayoutSafe(layout: Layout) {
  for (const candidate of layout.zones) {
    expect(candidate.signboard.x).toBeGreaterThanOrEqual(candidate.x);
    expect(candidate.signboard.y).toBeGreaterThanOrEqual(candidate.y);
    expect(candidate.signboard.y + candidate.signboard.h).toBeLessThanOrEqual(candidate.y + candidate.topH);
    expect(candidate.blackboard.x).toBeGreaterThanOrEqual(candidate.signboard.x + candidate.signboard.w);
    expect(candidate.blackboard.y).toBeGreaterThanOrEqual(candidate.y);
    expect(candidate.blackboard.x + candidate.blackboard.w).toBeLessThanOrEqual(candidate.x + candidate.w);
  }
}

const MIN_SAFE_ROOM_W = { full: 240, compact: 116, mini: 104 } as const;

describe('adaptive room sizing', () => {
  it('spreads [24, 7, 2] by agent count and seats all 24 agents of the big team', () => {
    const layout = layoutOffice(makeSnapshot([24, 7, 2]), { width: 1280, height: 680 });

    const big = zone(layout, 'team-1');
    const mid = zone(layout, 'team-2');
    const small = zone(layout, 'team-3');

    // Every agent gets a seat — no `+8` fold behind the signboard.
    expect(seatsIn(layout, 'team-1')).toBe(24);
    expect(seatsIn(layout, 'team-2')).toBe(7);
    expect(seatsIn(layout, 'team-3')).toBe(2);
    expect(layout.seats).toHaveLength(33);

    // Width follows agent count, not a mechanical 1/N split.
    expect(big.w).toBeGreaterThan(mid.w);
    expect(big.w).toBeGreaterThan(small.w * 1.5);
    expect(big.cols).toBeGreaterThanOrEqual(5);
    expect(big.cols).toBeGreaterThan(mid.cols);
    expect(small.cols).toBeLessThanOrEqual(3);
    expect(small.w).toBeGreaterThanOrEqual(MIN_SAFE_ROOM_W[layout.density]);

    expectExactRowWidths(layout);
    expectHeaderLayoutSafe(layout);
  });

  it('keeps a single 30-agent team fully seated instead of folding over half of it', () => {
    const layout = layoutOffice(makeSnapshot([30]), { width: 1280, height: 680 });
    expect(layout.seats).toHaveLength(30);
    expect(seatsIn(layout, 'team-1')).toBe(30);
    expect(zone(layout, 'team-1').cols).toBeGreaterThanOrEqual(6);
    expectExactRowWidths(layout);
    expectHeaderLayoutSafe(layout);
  });

  it('gives equal rooms to [1, 1] and never squeezes them below the header-safe minimum', () => {
    const layout = layoutOffice(makeSnapshot([1, 1]), { width: 1280, height: 680 });
    const first = zone(layout, 'team-1');
    const second = zone(layout, 'team-2');
    expect(seatsIn(layout, 'team-1')).toBe(1);
    expect(seatsIn(layout, 'team-2')).toBe(1);
    expect(Math.abs(first.w - second.w)).toBeLessThanOrEqual(1);
    expect(first.w).toBeGreaterThanOrEqual(MIN_SAFE_ROOM_W[layout.density]);
    expect(second.w).toBeGreaterThanOrEqual(MIN_SAFE_ROOM_W[layout.density]);
    expectExactRowWidths(layout);
    expectHeaderLayoutSafe(layout);
  });

  it('handles an empty team alongside [5, 12] without collapsing the empty room', () => {
    const layout = layoutOffice(makeSnapshot([0, 5, 12]), { width: 1280, height: 680 });
    expect(seatsIn(layout, 'team-1')).toBe(0);
    expect(seatsIn(layout, 'team-2')).toBe(5);
    expect(seatsIn(layout, 'team-3')).toBe(12);
    const empty = zone(layout, 'team-1');
    expect(empty.w).toBeGreaterThanOrEqual(MIN_SAFE_ROOM_W[layout.density]);
    expect(zone(layout, 'team-3').w).toBeGreaterThan(zone(layout, 'team-2').w);
    expectExactRowWidths(layout);
    expectHeaderLayoutSafe(layout);
  });

  it('keeps sparse floors tight and gives the freed height to the crowded floor', () => {
    const layout = layoutOffice(makeSnapshot([24, 1, 1, 1, 1]), { width: 1080, height: 680 });
    expect(layout.tier).toBe('floors');
    const building = layout.buildings[0]!;
    expect(building.floors.length).toBeGreaterThanOrEqual(2);

    const heightOf = (id: string) => {
      const target = zone(layout, id);
      return building.floors.find(
        (floor) => floor.floor === target.floor && floor.building === target.building,
      )!.h;
    };
    const crowded = heightOf('team-1');
    // The bottom floor seats only two one-agent teams, so it stays tight.
    const sparse = heightOf('team-4');
    expect(zone(layout, 'team-1').floor).not.toBe(zone(layout, 'team-4').floor);
    // The 24-agent floor needs four desk rows; the one-agent floor needs one.
    expect(crowded).toBeGreaterThan(sparse + 40);
    expectExactRowWidths(layout);
    expectHeaderLayoutSafe(layout);
  });
});
