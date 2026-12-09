// Pixel office canvas, ported from AgenTeam packages/pixel-office/src/index.ts
// (MIT, see THIRD_PARTY_NOTICES.md). Departments represent teams, each with a
// hanging department signboard, a wall-mounted team memory blackboard, and
// seated agents (conversations).
//
// Adaptive layout ("growing building"): as teams and agents grow, layoutOffice
// steps through 5 tiers — room → dense → floors → tower → campus — choosing the
// first tier that fits inside the viewport without scrolling, and then expands
// room/backdrop geometry so the scene fills the entire viewport cleanly.
import {
  characterFrame,
  FRAME_MS,
  SPRITE_HEIGHT,
  SPRITE_WIDTH,
  type PixelAction,
} from "./characters";
import { OFFICE_SKINS, type OfficePalette, type OfficeSkin, type SkinPainter } from "./skins";
import type { ModelFamily } from "./types";

export interface OfficePerson {
  agentId: string;
  departmentId: string | null;
  name: string;
  title: string;
  model: string;
  /** Sprite family (legacy field name from the source package). */
  eye: ModelFamily;
  isLead: boolean;
  anim: PixelAction;
  bubble?: string | null;
  pendingCards: number;
}

export interface OfficeSnapshot {
  at: string;
  departments: Array<{ id: string; name: string; icon: string }>;
  people: OfficePerson[];
}

export type { OfficePalette } from "./skins";

export type OfficeTier = "room" | "dense" | "floors" | "tower" | "campus";
export type OfficeDensity = "full" | "compact" | "mini";
export type BuildingShell = "none" | "floors" | "tower";

export interface OfficeViewport {
  width: number;
  height: number;
}

export interface ZoneRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function lerpColor(a: string, b: string, t: number): string {
  const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)];
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, "0")).join("")}`;
}

export const WORLD_H = 228;
export const ZONE_W = 240;
const TOP = 54;
const FIRST_DESK_OFF = 48;
const ROW_GAP = 94;
// The desk hides the seated character's lower body; walking sprites use all 44px.
const SEATED_BASELINE = 32;

interface DensitySpec {
  density: OfficeDensity;
  top: number;
  firstDeskOff: number;
  rowGap: number;
  padX: number;
  pitch: number;
  deskW: number;
  bottomPad: number;
  minHeight: number;
  spriteScale: number;
  seatedBaseline: number;
  cols: number;
}

const FULL_SPEC: DensitySpec = {
  density: "full",
  top: TOP,
  firstDeskOff: FIRST_DESK_OFF,
  rowGap: ROW_GAP,
  padX: 16,
  pitch: 74,
  deskW: 34,
  bottomPad: 36,
  minHeight: WORLD_H,
  spriteScale: 1,
  seatedBaseline: SEATED_BASELINE,
  cols: 3,
};

function compactSpec(cols: number): DensitySpec {
  return {
    density: "compact",
    top: 30,
    firstDeskOff: 26,
    rowGap: 50,
    padX: 8,
    pitch: 46,
    deskW: 17,
    bottomPad: 18,
    minHeight: 118,
    spriteScale: 0.5,
    seatedBaseline: 16,
    cols,
  };
}

const MINI_SPRITE_SCALE = 0.25;

const MINI_SPEC: DensitySpec = {
  density: "mini",
  top: 16,
  firstDeskOff: 14,
  rowGap: 20,
  padX: 4,
  pitch: 16,
  deskW: 12,
  bottomPad: 9,
  minHeight: 54,
  spriteScale: MINI_SPRITE_SCALE,
  seatedBaseline: 9,
  cols: 6,
};

/**
 * Backing-store pixel multiplier so scaled-down sprites in compact (0.5x) and
 * mini/tower (0.25x) views still render their authentic model pixel artwork
 * (Gemini 4-color star, DeepSeek whale, Claude coral, etc.) crisply.
 */
export function canvasBackingScale(density: OfficeDensity, width: number, height: number): number {
  if (density === "full") return 1;
  if (density === "compact") return 2;
  const maxDim = Math.max(1, width, height);
  return Math.max(2, Math.min(4, Math.floor(3200 / maxDim)));
}

interface ShellMetrics {
  shaftW: number;
  rightW: number;
  roofH: number;
  slabH: number;
  groundH: number;
}

const SHELL_METRICS: Record<BuildingShell, ShellMetrics> = {
  none: { shaftW: 0, rightW: 0, roofH: 0, slabH: 0, groundH: 0 },
  floors: { shaftW: 22, rightW: 5, roofH: 20, slabH: 4, groundH: 12 },
  tower: { shaftW: 16, rightW: 4, roofH: 24, slabH: 3, groundH: 12 },
};

const SCALE_BOUNDS_FULL = { min: 1.75, max: 3.75 } as const;
const SCALE_BOUNDS_COMPACT = { min: 1.5, max: 3.5 } as const;
const SCALE_BOUNDS_MINI = { min: 1, max: 3.5 } as const;
const SCALE_QUANTUM = 4; // 0.25 increments keep pixel grids crisp while fitting cleanly
/**
 * Maximum acceptable vertical stretch (`availH / (plan.h * scale)`) for a
 * single-row layout (`room` on 3+ teams, or `dense` on 2+ teams) when a
 * multi-floor `floors` building can fill the viewport with better balance.
 */
const SINGLE_ROW_MAX_VERTICAL_STRETCH = 1.75;
const BUILDING_GAP = 14;
const MAX_TOWER_ZONES_PER_FLOOR = 5;
const MAX_CAMPUS_BUILDINGS = 5;

export interface LayoutZone {
  id: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  topH: number;
  building: number;
  /** 0-based floor index from bottom (0 = 1F). */
  floor: number;
  hasDivider: boolean;
  /** Hanging department signboard bounds in world coordinates. */
  signboard: ZoneRect;
  /** Wall-mounted team memory blackboard bounds in world coordinates. */
  blackboard: ZoneRect;
  /** Desk columns this room draws at its assigned width. */
  cols: number;
}

export interface LayoutFloor {
  building: number;
  /** 0-based floor index from bottom (0 = 1F). */
  floor: number;
  y: number;
  h: number;
}

export interface LayoutBuilding {
  index: number;
  x: number;
  y: number;
  w: number;
  h: number;
  shell: BuildingShell;
  shaftW: number;
  rightW: number;
  roofH: number;
  groundH: number;
  slabH: number;
  floors: LayoutFloor[];
}

export interface Seat {
  agentId: string;
  x: number;
  y: number;
  deskX: number;
  deskY: number;
  deskW: number;
  hitX: number;
  hitY: number;
  hitW: number;
  hitH: number;
  isLead: boolean;
  zone: number;
}

export interface Layout {
  tier: OfficeTier;
  density: OfficeDensity;
  scale: number;
  width: number;
  height: number;
  zones: LayoutZone[];
  buildings: LayoutBuilding[];
  seats: Seat[];
}

interface DeptGroup {
  id: string;
  name: string;
  staff: OfficePerson[];
}

function groupDepartments(snapshot: OfficeSnapshot): DeptGroup[] {
  const zoneIds = snapshot.departments.map((d) => d.id);
  if (snapshot.people.some((p) => !p.departmentId || !zoneIds.includes(p.departmentId))) {
    zoneIds.push("__none");
  }
  return zoneIds.map((id) => {
    const staff = snapshot.people.filter(
      (p) => (p.departmentId && zoneIds.includes(p.departmentId) ? p.departmentId : "__none") === id,
    );
    return {
      id,
      name: snapshot.departments.find((d) => d.id === id)?.name ?? "其他",
      staff,
    };
  });
}

function zoneWidth(spec: DensitySpec): number {
  if (spec.density === "full") return ZONE_W;
  return spec.padX * 2 + spec.cols * spec.pitch;
}

/**
 * Minimum safe room width. A room must always fit its left window, hanging
 * signboard, right-hand team-memory blackboard and the "+" floor button without
 * overlap, and seat at least two desk columns. Full-density rooms keep the
 * classic 240px zone; compact rooms are sized for two 46px desk columns plus
 * header breathing room.
 */
const FULL_MIN_ZONE_W = ZONE_W;
const COMPACT_MIN_ZONE_W = 116;
const MIN_ZONE_COLS = 2;
const MAX_COLS_FULL = 8;
const MAX_COLS_COMPACT = 6;
/** Aim for this many desk rows before widening a room; big teams get more columns. */
const TARGET_ROWS_FULL = 4;
const TARGET_ROWS_COMPACT = 2;

function maxZoneCols(spec: DensitySpec): number {
  if (spec.density === "full") return MAX_COLS_FULL;
  if (spec.density === "compact") return MAX_COLS_COMPACT;
  return spec.cols;
}

function minZoneWidth(spec: DensitySpec): number {
  if (spec.density === "full") return FULL_MIN_ZONE_W;
  if (spec.density === "compact") return COMPACT_MIN_ZONE_W;
  return spec.padX * 2 + spec.cols * spec.pitch;
}

/** How many desk columns a room of this width actually draws. */
function colsForWidth(spec: DensitySpec, width: number): number {
  if (spec.density === "mini") return spec.cols;
  const byWidth = Math.floor((width - spec.padX * 2) / spec.pitch);
  const minCols = spec.density === "full" ? Math.max(MIN_ZONE_COLS, spec.cols) : MIN_ZONE_COLS;
  return Math.max(minCols, Math.min(maxZoneCols(spec), byWidth));
}

/**
 * Columns a team is *asked* for in the first planning pass: enough to keep the
 * desk grid reasonably square, never below two columns.
 */
function desiredCols(dept: DeptGroup, spec: DensitySpec): number {
  if (spec.density === "mini") return spec.cols;
  const targetRows = spec.density === "full" ? TARGET_ROWS_FULL : TARGET_ROWS_COMPACT;
  const wanted = dept.staff.length > 0 ? Math.ceil(dept.staff.length / targetRows) : MIN_ZONE_COLS;
  return Math.max(MIN_ZONE_COLS, Math.min(maxZoneCols(spec), wanted));
}

function widthForCols(spec: DensitySpec, cols: number): number {
  return Math.max(minZoneWidth(spec), spec.padX * 2 + cols * spec.pitch);
}

function naturalZoneWidth(dept: DeptGroup, spec: DensitySpec): number {
  return widthForCols(spec, desiredCols(dept, spec));
}

function staffRows(dept: DeptGroup, spec: DensitySpec, width: number): number {
  const cols = colsForWidth(spec, width);
  return dept.staff.length > 0 ? Math.ceil(dept.staff.length / Math.max(1, cols)) : 0;
}

function zoneHeight(dept: DeptGroup, spec: DensitySpec, width: number): number {
  const rows = staffRows(dept, spec, width);
  if (rows === 0) return spec.minHeight;
  const lastDeskY = spec.top + spec.firstDeskOff + (rows - 1) * spec.rowGap;
  return Math.max(spec.minHeight, lastDeskY + spec.bottomPad);
}

/**
 * Split `total` integer units (desk columns or world pixels) across items in
 * proportion to `weights`, never exceeding `caps` when supplied. Uses the
 * D'Hondt-style largest-average method so teams with more agents reliably win
 * the marginal column/pixel and every unit is handed out.
 */
function apportion(total: number, weights: readonly number[], caps?: readonly number[]): number[] {
  const out = new Array<number>(weights.length).fill(0);
  if (weights.length === 0 || total <= 0) return out;
  for (let unit = 0; unit < total; unit++) {
    let best = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < weights.length; i++) {
      if (caps && out[i]! >= caps[i]!) continue;
      const score = weights[i]! / (out[i]! + 1);
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    }
    if (best < 0) break;
    out[best] = out[best]! + 1;
  }
  return out;
}

/**
 * Horizontal allocation for one floor: every team keeps its minimum safe room
 * width, then spare columns and pixels are handed out by agent count. Big
 * teams grow into 6-8 columns; one- or two-agent teams stay compact and never
 * get squeezed below the header-safe minimum.
 */
function allocateRowWidths(depts: readonly DeptGroup[], spec: DensitySpec, innerW: number): number[] {
  const desired = depts.map((dept) => naturalZoneWidth(dept, spec));
  const desiredColsList = depts.map((dept) => desiredCols(dept, spec));
  const weights = depts.map((dept) => Math.max(1, dept.staff.length));
  const desiredSum = desired.reduce((acc, w) => acc + w, 0);
  const spare = Math.max(0, innerW - desiredSum);

  let extraCols = Math.floor(spare / spec.pitch);
  if (spec.density !== "mini" && extraCols > 0) {
    const room = desiredColsList.map((cols) => Math.max(0, maxZoneCols(spec) - cols));
    const capacity = room.reduce((acc, n) => acc + n, 0);
    extraCols = Math.min(extraCols, capacity);
    const growth = apportion(extraCols, weights, room);
    return finishWidths(
      depts.map((_, i) => desired[i]! + growth[i]! * spec.pitch),
      weights,
      innerW,
    );
  }
  return finishWidths(desired, weights, innerW);
}

/** Hand out the remaining spare pixels so room widths sum exactly to `innerW`. */
function finishWidths(widths: readonly number[], weights: readonly number[], innerW: number): number[] {
  const used = widths.reduce((acc, w) => acc + w, 0);
  const leftover = Math.max(0, innerW - used);
  const shares = apportion(leftover, weights);
  return widths.map((w, i) => w + shares[i]!);
}

function computeZoneWallFixtures(
  zx: number,
  zy: number,
  zw: number,
  topH: number,
  density: OfficeDensity,
): { signboard: ZoneRect; blackboard: ZoneRect } {
  if (density === "full") {
    const boardW = Math.min(72, Math.max(48, Math.round(zw * 0.21)));
    const boardH = 28;
    const boardX = zx + zw - boardW - 14;
    const boardY = zy + 11;

    // Leave space for the left window (34px + 10px margin) and the right memory blackboard.
    const leftGuard = zx + 50;
    const rightGuard = boardX - 8;
    const maxSignW = Math.max(68, rightGuard - leftGuard);
    const signW = Math.min(168, Math.max(88, Math.min(Math.round(zw * 0.42), maxSignW)));
    const signH = 21;
    const centeredX = zx + Math.round((zw - signW) / 2);
    const signX = Math.max(leftGuard, Math.min(rightGuard - signW, centeredX));
    const signY = zy + 8;

    return {
      signboard: { x: signX, y: signY, w: signW, h: signH },
      blackboard: { x: boardX, y: boardY, w: boardW, h: boardH },
    };
  }

  if (density === "compact") {
    const boardW = Math.min(40, Math.max(24, Math.round(zw * 0.2)));
    const boardH = 16;
    const boardX = zx + zw - boardW - 6;
    const boardY = zy + 6;

    const leftGuard = zx + 22;
    const rightGuard = boardX - 4;
    const maxSignW = Math.max(44, rightGuard - leftGuard);
    const signW = Math.min(116, Math.max(50, Math.min(Math.round(zw * 0.48), maxSignW)));
    const signH = 14;
    const centeredX = zx + Math.round((zw - signW) / 2);
    const signX = Math.max(leftGuard, Math.min(rightGuard - signW, centeredX));
    const signY = zy + 4;

    return {
      signboard: { x: signX, y: signY, w: signW, h: signH },
      blackboard: { x: boardX, y: boardY, w: boardW, h: boardH },
    };
  }

  // Mini density
  const boardW = Math.min(16, Math.max(11, Math.round(zw * 0.16)));
  const boardH = Math.max(8, topH - 6);
  const boardX = zx + zw - boardW - 3;
  const boardY = zy + 2;

  const leftGuard = zx + 3;
  const rightGuard = boardX - 3;
  const signW = Math.max(24, Math.min(Math.round(zw * 0.62), rightGuard - leftGuard));
  const signH = Math.max(9, topH - 5);
  const signX = Math.max(leftGuard, Math.min(rightGuard - signW, zx + Math.round((zw - signW) / 2)));
  const signY = zy + 2;

  return {
    signboard: { x: signX, y: signY, w: signW, h: signH },
    blackboard: { x: boardX, y: boardY, w: boardW, h: boardH },
  };
}

interface BuildingPlan {
  w: number;
  h: number;
  shell: BuildingShell;
  spec: DensitySpec;
  rows: Array<{ depts: DeptGroup[]; h: number; w: number }>;
}

function planBuilding(depts: DeptGroup[], spec: DensitySpec, zonesPerFloor: number, shell: BuildingShell): BuildingPlan {
  const m = SHELL_METRICS[shell];
  const perFloor = Math.max(1, zonesPerFloor);
  const rows: Array<{ depts: DeptGroup[]; h: number; w: number }> = [];
  for (let i = 0; i < depts.length; i += perFloor) {
    const slice = depts.slice(i, i + perFloor);
    const widths = slice.map((dept) => naturalZoneWidth(dept, spec));
    const rowW = widths.reduce((acc, w) => acc + w, 0);
    const h = Math.max(spec.minHeight, ...slice.map((dept, idx) => zoneHeight(dept, spec, widths[idx]!)));
    rows.push({ depts: slice, h, w: rowW });
  }
  // A building is as wide as its widest floor; each floor's rooms are then
  // stretched/weighted to that shared width in materializeLayout.
  const rowWidth = rows.length > 0 ? Math.max(...rows.map((row) => row.w)) : zoneWidth(spec);
  const w = m.shaftW + rowWidth + m.rightW;
  const floorsH = rows.reduce((acc, row) => acc + row.h, 0) + Math.max(0, rows.length - 1) * m.slabH;
  const h = Math.max(spec.minHeight, m.roofH + floorsH + m.groundH);
  return { w, h, shell, spec, rows };
}

function materializeLayout(
  tier: OfficeTier,
  scale: number,
  plans: BuildingPlan[],
  viewport?: OfficeViewport | null,
): Layout {
  const baseH = Math.max(1, ...plans.map((p) => p.h));
  const baseW = plans.length === 0
    ? ZONE_W
    : plans.reduce((acc, p, idx) => acc + p.w + (idx > 0 ? BUILDING_GAP : 0), 0);

  const hasViewport = Boolean(viewport && viewport.width > 0 && viewport.height > 0);
  const vpWorldW = hasViewport ? Math.floor(viewport!.width / scale) : baseW;
  const vpWorldH = hasViewport ? Math.floor(viewport!.height / scale) : baseH;
  const totalW = Math.max(baseW, vpWorldW);
  const totalH = Math.max(baseH, vpWorldH);

  const zones: LayoutZone[] = [];
  const buildings: LayoutBuilding[] = [];
  const seats: Seat[] = [];
  const density = plans[0]?.spec.density ?? "full";

  // When rendering an indoor single-tier room/dense layout, stretch rooms and
  // floor height to fill the entire viewport so there are no empty margins.
  const expandSingleIndoor = plans.length === 1 && plans[0]!.shell === "none";
  // When rendering a single multi-floor building or tower with extra horizontal
  // space, widen rooms proportionally so the building feels full and balanced.
  const singleFloorsExtra = plans.length === 1 && plans[0]!.shell !== "none" && totalW > baseW
    ? Math.floor((totalW - baseW) * 0.85)
    : 0;

  const effectiveTotalContentW = baseW + singleFloorsExtra;
  let bx = expandSingleIndoor ? 0 : Math.max(0, Math.floor((totalW - effectiveTotalContentW) / 2));

  plans.forEach((plan, bi) => {
    const m = SHELL_METRICS[plan.shell];
    const planW = expandSingleIndoor
      ? totalW
      : plan.w + (bi === 0 ? singleFloorsExtra : 0);
    const planH = expandSingleIndoor ? totalH : plan.h;
    const by = totalH - planH;

    const innerW = planW - m.shaftW - m.rightW;

    // Widths are weighted per floor: every team keeps its header-safe minimum,
    // then spare columns/pixels follow agent count so large teams spread out.
    const rowWidths = plan.rows.map((row) => allocateRowWidths(row.depts, plan.spec, innerW));
    // The floor height each row genuinely needs at its assigned widths.
    const naturalHeights = plan.rows.map((row, ri) =>
      Math.max(
        plan.spec.minHeight,
        ...row.depts.map((dept, ci) => zoneHeight(dept, plan.spec, rowWidths[ri]![ci]!)),
      ),
    );
    // Any leftover vertical space goes to the floors with the most agents, so a
    // 1-2 person floor stays tight while a 24-person floor gets room to breathe.
    const slabTotal = Math.max(0, plan.rows.length - 1) * m.slabH;
    const naturalTotal = naturalHeights.reduce((acc, h) => acc + h, 0) + slabTotal + m.roofH + m.groundH;
    const verticalSpare = Math.max(0, planH - naturalTotal);
    const floorWeights = plan.rows.map((row) =>
      Math.max(1, row.depts.reduce((acc, dept) => acc + dept.staff.length, 0)),
    );
    const heightShares = apportion(verticalSpare, floorWeights);
    const rowHeights = naturalHeights.map((h, ri) => h + heightShares[ri]!);

    const floors: LayoutFloor[] = [];
    let fy = by + m.roofH;

    plan.rows.forEach((row, ri) => {
      const floorNum = plan.rows.length - 1 - ri;
      const rowH = rowHeights[ri]!;
      floors.push({ building: bi, floor: floorNum, y: fy, h: rowH });

      let zx = bx + m.shaftW;
      row.depts.forEach((dept, ci) => {
        const zw = rowWidths[ri]![ci]!;
        const zoneIndex = zones.length;
        const fixtures = computeZoneWallFixtures(zx, fy, zw, plan.spec.top, plan.spec.density);

        zones.push({
          id: dept.id,
          name: dept.name,
          x: zx,
          y: fy,
          w: zw,
          h: rowH,
          topH: plan.spec.top,
          building: bi,
          floor: floorNum,
          hasDivider: ci > 0,
          signboard: fixtures.signboard,
          blackboard: fixtures.blackboard,
          cols: colsForWidth(plan.spec, zw),
        });

        const spec = plan.spec;
        const pushSeat = (person: OfficePerson, deskX: number, deskY: number) => {
          const deskW = spec.deskW;
          if (spec.density === "mini") {
            const spriteW = SPRITE_WIDTH * spec.spriteScale;
            const spriteH = SPRITE_HEIGHT * spec.spriteScale;
            const sx = deskX + (deskW - spriteW) / 2;
            const sy = deskY - spec.seatedBaseline;
            seats.push({
              agentId: person.agentId,
              x: sx,
              y: sy,
              deskX,
              deskY,
              deskW,
              hitX: Math.min(sx, deskX) - 1,
              hitY: sy - 1,
              hitW: Math.max(spriteW, deskW) + 2,
              hitH: Math.max(spriteH, spec.seatedBaseline + 6),
              isLead: false,
              zone: zoneIndex,
            });
            return;
          }
          const spriteW = SPRITE_WIDTH * spec.spriteScale;
          const spriteH = SPRITE_HEIGHT * spec.spriteScale;
          const sx = deskX + (deskW - spriteW) / 2;
          const sy = deskY - spec.seatedBaseline;
          seats.push({
            agentId: person.agentId,
            x: sx,
            y: sy,
            deskX,
            deskY,
            deskW,
            hitX: Math.min(sx, deskX),
            hitY: sy,
            hitW: Math.max(spriteW, deskW),
            hitH: Math.max(spriteH, deskY + 14 * spec.spriteScale - sy),
            isLead: false,
            zone: zoneIndex,
          });
        };

        // Distribute desks cleanly inside the (possibly stretched) room width
        // and gently centre rows vertically inside generous floor height.
        const effectiveCols = Math.max(1, colsForWidth(spec, zw));
        const rowCount = dept.staff.length > 0 ? Math.ceil(dept.staff.length / effectiveCols) : 0;
        const neededFloorH = rowCount > 0
          ? spec.firstDeskOff + (rowCount - 1) * spec.rowGap + spec.bottomPad
          : 0;
        const extraFloorH = Math.max(0, rowH - spec.top - neededFloorH);
        const verticalOffset = Math.min(Math.round(extraFloorH * 0.35), spec.density === "full" ? 42 : 18);

        const extraW = Math.max(0, zw - (spec.padX * 2 + effectiveCols * spec.pitch));
        const pitchBoost = effectiveCols > 1
          ? Math.min(Math.round(spec.pitch * 0.35), Math.floor(extraW / effectiveCols))
          : 0;
        const effectivePitch = spec.pitch + pitchBoost;

        dept.staff.forEach((person, si) => {
          const staffRow = Math.floor(si / effectiveCols);
          const col = si % effectiveCols;
          const itemsInThisRow = Math.min(effectiveCols, dept.staff.length - staffRow * effectiveCols);
          const rowSpanW = (itemsInThisRow - 1) * effectivePitch + spec.deskW;
          const rowStartX = zx + Math.max(spec.padX, Math.round((zw - rowSpanW) / 2));
          const deskX = rowStartX + col * effectivePitch;
          const deskY = fy + spec.top + spec.firstDeskOff + verticalOffset + staffRow * spec.rowGap;
          pushSeat(person, deskX, deskY);
        });

        zx += zw;
      });

      fy += rowH + m.slabH;
    });

    buildings.push({
      index: bi,
      x: bx,
      y: by,
      w: planW,
      h: planH,
      shell: plan.shell,
      shaftW: m.shaftW,
      rightW: m.rightW,
      roofH: m.roofH,
      groundH: m.groundH,
      slabH: m.slabH,
      floors,
    });
    bx += planW + BUILDING_GAP;
  });

  return { tier, density, scale, width: totalW, height: totalH, zones, buildings, seats };
}

function fitScale(
  w: number,
  h: number,
  availW: number,
  availH: number,
  bounds: { readonly min: number; readonly max: number },
): number {
  const raw = Math.min(availW / w, availH / h);
  if (raw < bounds.min) return 0;
  const snapped = Math.floor(Math.min(bounds.max, raw) * SCALE_QUANTUM) / SCALE_QUANTUM;
  return snapped >= bounds.min ? snapped : bounds.min;
}

/**
 * Pure layout: places departments and seats into a growing building that
 * adapts to the viewport (`room → dense → floors → tower → campus`) and expands
 * its scene geometry to fill the measured viewport without blank side margins.
 * When `viewport` is omitted (e.g. unmeasured DOM or preview cards), falls back
 * to the single-row full-density `room` layout at scale 2.
 */
export function layoutOffice(snapshot: OfficeSnapshot, viewport?: OfficeViewport | null): Layout {
  const depts = groupDepartments(snapshot);
  if (depts.length === 0) {
    const emptyPlan = planBuilding([], FULL_SPEC, 1, "none");
    return materializeLayout("room", 2, [emptyPlan], viewport);
  }

  const hasViewport = Boolean(viewport && viewport.width > 0 && viewport.height > 0);
  if (!hasViewport) {
    const plan = planBuilding(depts, FULL_SPEC, depts.length, "none");
    return materializeLayout("room", 2, [plan]);
  }

  const availW = Math.max(120, viewport!.width);
  const availH = Math.max(120, viewport!.height);
  const maxStaff = Math.max(0, ...depts.map((d) => d.staff.length));
  const compactCols = maxStaff > 6 ? 4 : 3;
  const cmpSpec = compactSpec(compactCols);

  // Precompute the best multi-floor compact candidate (2+ floors with elevator
  // shaft & roof) so single-row `room` (on 3+ teams) and `dense` (on 2+ teams)
  // never win greedily when stacking floors yields larger sprites or avoids
  // excessive empty vertical floor space on wide fullscreen viewports.
  let bestFloors: { s: number; plan: BuildingPlan; floors: number } | null = null;
  if (depts.length > 1) {
    for (let perFloor = depts.length - 1; perFloor >= 1; perFloor--) {
      const plan = planBuilding(depts, cmpSpec, perFloor, "floors");
      const s = fitScale(plan.w, plan.h, availW, availH, SCALE_BOUNDS_COMPACT);
      if (s > 0 && (!bestFloors || s > bestFloors.s || (s === bestFloors.s && plan.rows.length < bestFloors.floors))) {
        bestFloors = { s, plan, floors: plan.rows.length };
      }
    }
  }

  // 1. Single-row full office (crisp hanging plaques, full memory blackboards).
  // For 1-2 teams, always prefer the spacious full room when it fits. For 3+
  // teams on wide/tall viewports, prefer a balanced multi-floor building when
  // `floors` achieves a generous scale (or avoids vertical empty floor stretch)
  // so 3-4+ team workspaces stay consistent across windowed and fullscreen views.
  {
    const plan = planBuilding(depts, FULL_SPEC, depts.length, "none");
    const s = fitScale(plan.w, plan.h, availW, availH, SCALE_BOUNDS_FULL);
    if (s > 0) {
      const roomVerticalStretch = availH / (plan.h * s);
      const floorsVerticalStretch = bestFloors
        ? availH / (bestFloors.plan.h * bestFloors.s)
        : Number.POSITIVE_INFINITY;
      const preferFloorsOverRoom =
        depts.length >= 3 &&
        Boolean(bestFloors) &&
        (bestFloors!.s >= 2.25 ||
          (roomVerticalStretch > SINGLE_ROW_MAX_VERTICAL_STRETCH &&
            floorsVerticalStretch < roomVerticalStretch));
      if (!preferFloorsOverRoom) {
        return materializeLayout("room", s, [plan], viewport);
      }
    }
  }

  // 2 & 3. Compare single-row compact (`dense`) against multi-floor (`floors`).
  // Both use compact density; prefer the higher scale (larger, clearer sprites
  // and wider rooms that do not truncate names). On a scale tie, prefer
  // `floors` when single-row `dense` would stretch vertically into empty floor.
  {
    const singleCompactCols = depts.length === 1 && maxStaff > 9 ? 5 : compactCols;
    const densePlan = planBuilding(depts, compactSpec(singleCompactCols), depts.length, "none");
    const denseS = fitScale(densePlan.w, densePlan.h, availW, availH, SCALE_BOUNDS_COMPACT);

    if (denseS > 0 && bestFloors) {
      const denseStretch = availH / (densePlan.h * denseS);
      const floorsStretch = availH / (bestFloors.plan.h * bestFloors.s);
      const preferFloors =
        bestFloors.s > denseS ||
        (bestFloors.s === denseS &&
          denseStretch > SINGLE_ROW_MAX_VERTICAL_STRETCH &&
          floorsStretch < denseStretch);
      if (preferFloors) {
        return materializeLayout("floors", bestFloors.s, [bestFloors.plan], viewport);
      }
      return materializeLayout("dense", denseS, [densePlan], viewport);
    }
    if (denseS > 0) return materializeLayout("dense", denseS, [densePlan], viewport);
    if (bestFloors) return materializeLayout("floors", bestFloors.s, [bestFloors.plan], viewport);
  }

  // 4. Single office tower (mini sprites, 6 columns per room, max 5 rooms per floor).
  {
    let best: { s: number; plan: BuildingPlan; aspectDiff: number } | null = null;
    const targetAspect = availW / availH;
    const maxPerFloor = Math.min(depts.length, MAX_TOWER_ZONES_PER_FLOOR);
    for (let perFloor = maxPerFloor; perFloor >= 1; perFloor--) {
      const plan = planBuilding(depts, MINI_SPEC, perFloor, "tower");
      const s = fitScale(plan.w, plan.h, availW, availH, SCALE_BOUNDS_MINI);
      const aspectDiff = Math.abs(plan.w / plan.h - targetAspect);
      if (s > 0 && (!best || s > best.s || (s === best.s && aspectDiff < best.aspectDiff))) {
        best = { s, plan, aspectDiff };
      }
    }
    if (best) return materializeLayout("tower", best.s, [best.plan], viewport);
  }

  // 5. Campus (2..5 towers side by side).
  const maxBuildings = Math.min(MAX_CAMPUS_BUILDINGS, depts.length);
  let fallback: { s: number; plans: BuildingPlan[]; tier: OfficeTier } | null = null;

  for (let k = 2; k <= maxBuildings; k++) {
    const perBuilding = Math.ceil(depts.length / k);
    const chunks: DeptGroup[][] = [];
    for (let i = 0; i < depts.length; i += perBuilding) {
      chunks.push(depts.slice(i, i + perBuilding));
    }
    let best: { s: number; plans: BuildingPlan[] } | null = null;
    for (let perFloor = Math.min(perBuilding, MAX_TOWER_ZONES_PER_FLOOR); perFloor >= 1; perFloor--) {
      const plans = chunks.map((chunk) => planBuilding(chunk, MINI_SPEC, perFloor, "tower"));
      const w = plans.reduce((acc, p, idx) => acc + p.w + (idx > 0 ? BUILDING_GAP : 0), 0);
      const h = Math.max(...plans.map((p) => p.h));
      const s = fitScale(w, h, availW, availH, SCALE_BOUNDS_MINI);
      if (s > 0 && (!best || s > best.s)) best = { s, plans };
      const continuous = Math.max(0.5, Math.min(availW / w, availH / h));
      if (!fallback || continuous > fallback.s) {
        fallback = { s: continuous, plans, tier: "campus" };
      }
    }
    if (best) return materializeLayout("campus", best.s, best.plans, viewport);
  }

  // Extreme small viewport fallback: fit single tower or campus continuously.
  const singleTower = planBuilding(depts, MINI_SPEC, Math.max(1, Math.ceil(Math.sqrt(depts.length))), "tower");
  const singleScale = Math.max(0.5, Math.min(availW / singleTower.w, availH / singleTower.h));
  if (!fallback || singleScale >= fallback.s) {
    return materializeLayout("tower", singleScale, [singleTower], viewport);
  }
  return materializeLayout(fallback.tier, fallback.s, fallback.plans, viewport);
}

export interface Label {
  agentId: string;
  name: string;
  model: string;
  title: string;
  anim: PixelAction;
  bubble: string | null;
  pendingCards: number;
  /** fractions of the canvas (0..1) for HTML overlay positioning */
  left: number;
  top: number;
  bubbleTop: number;
  /** normalized hit-box fractions (0..1) for interactive overlays in compact/mini modes */
  hitLeft: number;
  hitTop: number;
  hitWidth: number;
  hitHeight: number;
  isLead: boolean;
}

/**
 * Label positions for seated people, derived from the pure layout so React can
 * render overlays without reading back from the canvas renderer.
 */
export function seatedLabels(snapshot: OfficeSnapshot, layout: Layout): Label[] {
  return snapshot.people.flatMap((p) => {
    const seat = layout.seats.find((s) => s.agentId === p.agentId);
    if (!seat) return [];
    const centerX = seat.hitX + seat.hitW / 2;
    const labelY = layout.density === "full" ? seat.deskY + 18 : seat.hitY + seat.hitH;
    return [{
      agentId: p.agentId,
      name: p.name,
      model: p.model,
      title: p.title,
      anim: p.anim,
      bubble: p.bubble ?? null,
      pendingCards: p.pendingCards,
      left: centerX / layout.width,
      top: labelY / layout.height,
      bubbleTop: Math.max(4, seat.hitY - 6) / layout.height,
      hitLeft: seat.hitX / layout.width,
      hitTop: seat.hitY / layout.height,
      hitWidth: seat.hitW / layout.width,
      hitHeight: seat.hitH / layout.height,
      isLead: false,
    }];
  });
}

const MINI_DIGITS: Record<string, readonly string[]> = {
  "0": ["111", "101", "101", "101", "111"],
  "1": ["010", "110", "010", "010", "111"],
  "2": ["111", "001", "111", "100", "111"],
  "3": ["111", "001", "111", "001", "111"],
  "4": ["101", "101", "111", "001", "001"],
  "5": ["111", "100", "111", "001", "111"],
  "6": ["111", "100", "111", "101", "111"],
  "7": ["111", "001", "001", "001", "001"],
  "8": ["111", "101", "111", "101", "111"],
  "9": ["111", "101", "111", "001", "111"],
  F: ["111", "100", "110", "100", "100"],
  A: ["010", "101", "111", "101", "101"],
  B: ["110", "101", "110", "101", "110"],
  C: ["111", "100", "100", "100", "111"],
  D: ["110", "101", "101", "101", "110"],
  E: ["111", "100", "110", "100", "111"],
};

export class OfficeRenderer {
  private ctx: CanvasRenderingContext2D;
  private snapshot: OfficeSnapshot = { at: "", departments: [], people: [] };
  private viewport: OfficeViewport | null = null;
  private layout: Layout = layoutOffice(this.snapshot);
  private raf = 0;
  selected: string | null = null;
  reducedMotion = false;
  private skin: OfficeSkin = OFFICE_SKINS.office;
  private palette: OfficePalette = OFFICE_SKINS.office.light;
  private dark = false;
  private readonly painter: SkinPainter = {
    px: (c, x, y, w, h) => this.px(c, x, y, w, h),
    clip: (x, y, w, h, draw) => {
      this.ctx.save();
      this.ctx.beginPath();
      this.ctx.rect(x, y, w, h);
      this.ctx.clip();
      draw();
      this.ctx.restore();
    },
  };

  constructor(private canvas: HTMLCanvasElement) {
    const c = canvas.getContext("2d");
    if (!c) throw new Error("canvas 2d not available");
    this.ctx = c;
    this.reducedMotion = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  /** Swap the scenery and headwear; the next frame repaints with it. */
  setSkin(skin: OfficeSkin, dark: boolean) {
    this.skin = skin;
    this.dark = dark;
    this.palette = dark ? skin.dark : skin.light;
  }

  setSnapshot(s: OfficeSnapshot, viewport?: OfficeViewport | null) {
    this.snapshot = s;
    if (viewport !== undefined) this.viewport = viewport;
    this.layout = layoutOffice(s, this.viewport);
    this.syncBackingSize();
  }

  setLayout(layout: Layout) {
    this.layout = layout;
    this.syncBackingSize();
  }

  private backingScale(): number {
    return canvasBackingScale(this.layout.density, this.layout.width, this.layout.height);
  }

  private syncBackingSize() {
    const backing = this.backingScale();
    const bw = Math.max(1, Math.ceil(this.layout.width * backing));
    const bh = Math.max(1, Math.ceil(this.layout.height * backing));
    if (this.canvas.width !== bw || this.canvas.height !== bh) {
      this.canvas.width = bw;
      this.canvas.height = bh;
    }
  }

  labels(): Label[] {
    return seatedLabels(this.snapshot, this.layout);
  }

  zoneLabels() {
    return this.layout.zones.map((z) => ({ id: z.id, name: z.name, left: (z.x + z.w / 2) / this.layout.width }));
  }

  /** canvas pixel -> agent id */
  hitTest(fx: number, fy: number): string | null {
    const x = fx * this.layout.width;
    const y = fy * this.layout.height;
    for (const s of this.layout.seats) {
      if (x >= s.hitX && x <= s.hitX + s.hitW && y >= s.hitY && y <= s.hitY + s.hitH) return s.agentId;
    }
    return null;
  }

  /** Render one frame immediately (useful for deterministic previews/tests). */
  renderFrame(t = 0) {
    this.frame(t);
  }

  start() {
    const loop = (t: number) => {
      this.frame(t);
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    cancelAnimationFrame(this.raf);
  }

  /* ------------------------------------------------------------ */

  private px(c: string, x: number, y: number, w: number, h: number) {
    this.ctx.fillStyle = c;
    this.ctx.fillRect(Math.round(x), Math.round(y), w, h);
  }

  private drawMiniText(text: string, x: number, y: number, color: string) {
    let cx = Math.round(x);
    const cy = Math.round(y);
    for (const ch of text) {
      const glyph = MINI_DIGITS[ch];
      if (!glyph) {
        cx += 3;
        continue;
      }
      for (let r = 0; r < glyph.length; r++) {
        for (let c = 0; c < glyph[r]!.length; c++) {
          if (glyph[r]![c] === "1") this.px(color, cx + c, cy + r, 1, 1);
        }
      }
      cx += 4;
    }
  }

  private frame(t: number) {
    if (this.reducedMotion) t = 0;

    const backing = this.backingScale();
    this.ctx.setTransform(backing, 0, 0, backing, 0, 0);
    this.ctx.imageSmoothingEnabled = false;

    const P = this.palette;
    const { width: W, height: H, density, buildings, zones } = this.layout;
    const hasShell = buildings.some((b) => b.shell !== "none");

    if (hasShell) {
      this.drawBackdrop(W, H, t);
    } else {
      this.px(P.floorA, 0, 0, W, H);
    }

    for (const b of buildings) {
      if (b.shell !== "none") this.drawBuildingShell(b, buildings.length, t);
    }

    for (let zi = 0; zi < zones.length; zi++) {
      this.drawZone(zones[zi]!, density, t);
    }

    const byId = new Map(this.snapshot.people.map((p) => [p.agentId, p]));
    for (const s of this.layout.seats) {
      const p = byId.get(s.agentId);
      if (!p) continue;
      if (density === "mini") {
        this.drawMiniSeat(s, p, t);
      } else if (density === "compact") {
        this.drawCompactSeat(s, p, t);
      } else {
        this.px(P.chair, s.deskX + 12, s.deskY - 20, 18, 21);
        this.drawRobot(s.x, s.y, p, t);
        this.drawDesk(s.deskX, s.deskY, p.anim, t);
      }
    }

    if (this.selected) {
      const s = this.layout.seats.find((x) => x.agentId === this.selected);
      if (s) {
        const b = this.reducedMotion ? 0 : Math.floor(t / 300) % 2;
        if (density === "mini") {
          this.px(P.accent, s.hitX, s.hitY - 2 + b, s.hitW, 1);
          this.px(P.accent, s.hitX + Math.floor(s.hitW / 2) - 1, s.hitY - 3 + b, 2, 1);
        } else if (density === "compact") {
          const cx = s.hitX + Math.round(s.hitW / 2);
          this.px(P.accent, cx - 2, s.hitY - 5 + b, 4, 1);
          this.px(P.accent, cx - 1, s.hitY - 4 + b, 2, 1);
        } else {
          this.px(P.accent, s.x + 21, s.y - 10 + b, 6, 2);
          this.px(P.accent, s.x + 22, s.y - 8 + b, 4, 1);
          this.px(P.accent, s.x + 23, s.y - 7 + b, 2, 1);
        }
      }
    }
  }

  private drawBackdrop(W: number, H: number, t: number) {
    const P = this.palette;
    const sky = this.skin.id === "starship"
      ? P.sky
      : this.dark ? lerpColor(P.wall, P.sky, 0.35) : lerpColor(P.wall, P.sky, 0.45);
    this.px(sky, 0, 0, W, H);
    if (this.skin.id === "starship") {
      for (let i = 0; i < 32; i++) {
        const sx = (i * 53 + Math.floor(t / 300)) % Math.max(1, W);
        const sy = (i * 29) % Math.max(1, H - 12);
        this.px("#ffffff", sx, sy, 1, 1);
      }
    } else if (!this.dark) {
      for (let i = 0; i < 5; i++) {
        const cx = ((i * 97 + Math.floor(t / 400)) % (W + 30)) - 15;
        const cy = 4 + (i % 2) * 8;
        this.px("#ffffff", cx, cy, 12, 2);
        this.px("#ffffff", cx + 3, cy - 2, 6, 2);
      }
    }
    this.px(P.trim, 0, H - 4, W, 4);
  }

  private drawBuildingShell(b: LayoutBuilding, totalBuildings: number, t: number) {
    const P = this.palette;
    const facade = lerpColor(P.wallDark, P.trim, 0.45);
    const shaftBg = this.dark ? lerpColor(P.wall, P.desk, 0.45) : lerpColor(P.wallDark, P.trim, 0.7);
    const slab = this.skin.id === "court" ? P.trim : lerpColor(P.trim, P.shelf, 0.35);
    const roofColor = this.skin.id === "court" ? P.trim : P.shelf;
    const signBg = this.skin.id === "court" ? P.shelf : P.desk;

    // Exterior shell behind all rooms & shaft
    this.px(facade, b.x, b.y + b.roofH - 2, b.w, b.h - b.roofH + 2 - b.groundH);

    // Roof cornice & rooftop signboard
    this.px(roofColor, b.x - 2, b.y + b.roofH - 5, b.w + 4, 4);
    const signW = Math.min(b.w - 10, b.shell === "tower" ? 36 : 48);
    const signX = b.x + Math.round((b.w - signW) / 2);
    const signY = b.y + b.roofH - 14;
    this.px(signBg, signX, signY, signW, 8);
    this.px(roofColor, signX + 3, signY + 8, 2, 2);
    this.px(roofColor, signX + signW - 5, signY + 8, 2, 2);
    if (totalBuildings > 1) {
      const wing = String.fromCharCode(65 + (b.index % 5));
      this.drawMiniText(wing, signX + Math.floor((signW - 3) / 2), signY + 2, P.accent);
    } else {
      this.px(P.accent, signX + 4, signY + 3, signW - 8, 2);
    }

    // Antenna on towers
    if (b.shell === "tower") {
      const ax = signX + signW - 6;
      this.px(roofColor, ax, b.y + 3, 1, Math.max(2, signY - (b.y + 3)));
      const beacon = (!this.reducedMotion && Math.floor(t / 600) % 2 === 0) ? P.accent : P.screenOn;
      this.px(beacon, ax - 1, b.y + 1, 3, 2);
    }

    // Elevator shaft & floor labels
    this.px(shaftBg, b.x, b.y + b.roofH, b.shaftW, b.h - b.roofH - b.groundH);
    for (let i = 0; i < b.floors.length; i++) {
      const f = b.floors[i]!;
      const label = `${f.floor + 1}F`;
      const textW = label.length * 4 - 1;
      const tx = b.x + Math.max(1, Math.floor((b.shaftW - textW) / 2));
      const floorLabelColor = this.dark ? lerpColor(P.trim, P.code, 0.55) : P.desk;
      this.drawMiniText(label, tx, f.y + 3, floorLabelColor);
      const doorH = Math.min(f.h - 10, b.shell === "tower" ? 10 : 16);
      const doorW = Math.min(b.shaftW - 6, b.shell === "tower" ? 8 : 10);
      if (doorH >= 6 && doorW >= 6) {
        const dx = b.x + Math.floor((b.shaftW - doorW) / 2);
        const dy = f.y + f.h - doorH;
        this.px(P.trim, dx - 1, dy - 1, doorW + 2, doorH + 1);
        this.px(P.screenIdle, dx, dy, doorW, doorH);
        this.px(P.trim, dx + Math.floor(doorW / 2), dy, 1, doorH);
      }
      if (i < b.floors.length - 1) {
        this.px(slab, b.x, f.y + f.h, b.w, b.slabH);
      }
    }

    // Ground floor lobby strip & entrance doors
    const gy = b.y + b.h - b.groundH;
    this.px(slab, b.x, gy, b.w, 2);
    this.px(shaftBg, b.x, gy + 2, b.w, b.groundH - 2);
    const lobbyW = Math.min(16, Math.max(8, Math.floor(b.w * 0.14)));
    const lobbyX = b.x + Math.floor((b.w - lobbyW) / 2);
    this.px(P.screenIdle, lobbyX, gy + 3, lobbyW, b.groundH - 3);
    this.px(P.trim, lobbyX + Math.floor(lobbyW / 2), gy + 3, 1, b.groundH - 3);
  }

  private drawZone(z: LayoutZone, density: OfficeDensity, t: number) {
    const P = this.palette;
    const skin = this.skin;
    const d = this.painter;
    const topH = z.topH;

    // Floor tiles clipped to zone
    const tile = density === "mini" ? 4 : density === "compact" ? Math.max(6, Math.round(skin.floorTile * 0.6)) : skin.floorTile;
    for (let iy = 0; iy * tile + topH < z.h; iy++) {
      for (let ix = 0; ix * tile < z.w; ix++) {
        const tx = z.x + ix * tile;
        const ty = z.y + topH + iy * tile;
        const tw = Math.min(tile, z.x + z.w - tx);
        const th = Math.min(tile, z.y + z.h - ty);
        this.px((ix + iy) % 2 ? P.floorA : P.floorB, tx, ty, tw, th);
      }
    }

    // Wall + skin scenery + hanging department signboard + team memory blackboard
    const signLocalX = z.signboard.x - z.x;
    const signLocalY = z.signboard.y - z.y;
    const boardLocalX = z.blackboard.x - z.x;
    const boardLocalY = z.blackboard.y - z.y;

    if (density === "full") {
      this.px(P.wall, z.x, z.y, z.w, topH - 10);
      this.px(P.wallDark, z.x, z.y + topH - 10, z.w, 8);
      this.px(P.trim, z.x, z.y + topH - 2, z.w, 2);
      if (z.hasDivider) {
        this.px(P.wallDark, z.x - 1, z.y, 1, topH);
        this.px(P.trim, z.x, z.y, 1, z.h);
      }

      this.ctx.save();
      this.ctx.translate(z.x, z.y);
      // Left window
      skin.window(d, P, 12, t, 0);
      // Extra decorative window / wall centerpiece on wide stretched rooms without colliding with plaque or blackboard
      if (signLocalX >= 96) {
        skin.centerpiece(d, P, 54, t);
      }
      const rightMidStart = signLocalX + z.signboard.w + 10;
      if (boardLocalX - rightMidStart >= 38) {
        skin.window(d, P, rightMidStart + Math.floor((boardLocalX - rightMidStart - 30) / 2), t, 1);
      }
      // Hanging department signboard (centered)
      skin.signboard(d, P, signLocalX, signLocalY, z.signboard.w, z.signboard.h, t);
      // Team memory blackboard (right wall)
      skin.blackboard(d, P, boardLocalX, boardLocalY, z.blackboard.w, z.blackboard.h, t);
      // Corner floor prop (top-right floor corner)
      skin.corner(d, P, z.w - 14, topH + 4, t);
      this.ctx.restore();
    } else if (density === "compact") {
      this.px(P.wall, z.x, z.y, z.w, topH - 6);
      this.px(P.wallDark, z.x, z.y + topH - 6, z.w, 4);
      this.px(P.trim, z.x, z.y + topH - 2, z.w, 2);
      if (z.hasDivider) this.px(P.trim, z.x, z.y, 1, z.h);

      this.ctx.save();
      this.ctx.translate(z.x, z.y);
      // Scaled window on left + full-crisp signboard & blackboard in zone coordinates
      this.ctx.save();
      this.ctx.scale(0.5, 0.5);
      skin.window(d, P, 8, t, 0);
      skin.corner(d, P, z.w * 2 - 14, topH * 2 + 4, t);
      this.ctx.restore();
      skin.signboard(d, P, signLocalX, signLocalY, z.signboard.w, z.signboard.h, t);
      skin.blackboard(d, P, boardLocalX, boardLocalY, z.blackboard.w, z.blackboard.h, t);
      this.ctx.restore();
    } else {
      this.px(P.wall, z.x, z.y, z.w, topH - 2);
      this.px(P.wallDark, z.x, z.y + topH - 2, z.w, 1);
      this.px(P.trim, z.x, z.y + topH - 1, z.w, 1);
      if (z.hasDivider) this.px(P.trim, z.x, z.y, 1, z.h);

      this.ctx.save();
      this.ctx.translate(z.x, z.y);
      skin.signboard(d, P, signLocalX, signLocalY, z.signboard.w, z.signboard.h, t);
      skin.blackboard(d, P, boardLocalX, boardLocalY, z.blackboard.w, z.blackboard.h, t);
      this.ctx.restore();
    }
  }

  private drawCompactSeat(s: Seat, p: OfficePerson, t: number) {
    const P = this.palette;
    this.ctx.save();
    this.ctx.translate(s.deskX, s.deskY);
    this.ctx.scale(0.5, 0.5);
    this.px(P.chair, 12, -20, 18, 21);
    this.ctx.restore();

    this.ctx.save();
    this.ctx.translate(s.x, s.y);
    this.ctx.scale(0.5, 0.5);
    this.drawRobot(0, 0, p, t);
    this.ctx.restore();

    this.ctx.save();
    this.ctx.translate(s.deskX, s.deskY);
    this.ctx.scale(0.5, 0.5);
    this.drawDesk(0, 0, p.anim, t);
    this.ctx.restore();
  }

  private drawMiniSeat(s: Seat, p: OfficePerson, t: number) {
    const P = this.palette;
    const working = p.anim === "working";
    const resting = p.anim === "paused";
    const blink = !this.reducedMotion && Math.floor(t / 450 + s.deskX) % 2 === 1;

    // Chair behind the mini sprite
    this.px(P.chair, s.deskX + 2, s.deskY - 6, Math.max(6, s.deskW - 4), 6);

    // Render the exact same authentic model pixel sprite (Gemini 4-color star,
    // DeepSeek whale, Claude coral, etc.) used in room/compact views so tower
    // and campus buildings always match room details 1:1.
    this.ctx.save();
    this.ctx.translate(s.x, s.y);
    this.ctx.scale(MINI_SPRITE_SCALE, MINI_SPRITE_SCALE);
    this.drawRobot(0, 0, p, t);
    this.ctx.restore();

    // Mini desk & status-colored monitor in front of the seated sprite
    let screen = P.screenIdle;
    if (working) screen = blink ? P.screenOn : P.code;
    else if (p.anim === "thinking") screen = "#D9A441";
    else if (p.anim === "reading") screen = "#5B7FD6";
    else if (resting) screen = P.monitor;

    this.px(P.monitor, s.deskX + 1, s.deskY - 4, 5, 4);
    this.px(screen, s.deskX + 2, s.deskY - 3, 3, 2);
    this.px(P.deskTop, s.deskX, s.deskY, s.deskW, 2);
    this.px(P.desk, s.deskX, s.deskY + 2, s.deskW, 2);
  }

  private drawRobot(x: number, y: number, p: OfficeSnapshot["people"][number], t: number) {
    const frame = this.reducedMotion ? 0 : Math.floor(t / FRAME_MS);
    let top = SPRITE_HEIGHT;
    for (const [dx, dy, w, h, color] of characterFrame(p.eye, p.anim, frame)) {
      this.px(color, x + dx, y + dy, w, h);
      if (dy < top) top = dy;
    }
    this.skin.headwear?.(this.painter, this.palette, x + SPRITE_WIDTH / 2, y + top, t, false);
  }

  private drawDesk(dx: number, dy: number, anim: PixelAction, t: number) {
    const P = this.palette;
    const w = 34;
    this.px(P.deskTop, dx, dy, w, 4);
    this.px(P.desk, dx, dy + 4, w, 7);
    this.px(P.deskLeg, dx, dy + 10, w, 1);
    this.px(P.deskLeg, dx + 1, dy + 11, 3, 3);
    this.px(P.deskLeg, dx + w - 4, dy + 11, 3, 3);
    this.skin.deskProps(this.painter, P, dx, dy, anim, t, false);
  }
}
