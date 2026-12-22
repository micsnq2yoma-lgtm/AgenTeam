import {
  GLOBAL_SIDEBAR_DEFAULT_WIDTH,
  GLOBAL_SIDEBAR_MAX_WIDTH,
} from '@/utils/globalSidebarPreference';

/**
 * Width (px) at or below which the sidebar brand remains completely calm and
 * static with zero animation overhead.
 * Default sidebar width is 256px (min 224px); adding an 8px deadband guarantees
 * both narrow and default widths stay 100% static, while dragging wider
 * smoothly energizes the arcs up to GLOBAL_SIDEBAR_MAX_WIDTH (480px).
 */
export const SIDEBAR_BRAND_ELECTRIC_THRESHOLD_WIDTH = GLOBAL_SIDEBAR_DEFAULT_WIDTH + 8;
export const SIDEBAR_BRAND_ELECTRIC_MAX_WIDTH = GLOBAL_SIDEBAR_MAX_WIDTH;

// Scaled ×0.95 from 48px to stay in the same proportion to the shrunk brand row
// (static mark 36.1px, electric CSS box 43.7px, both ×0.95 from 38px/46px).
export const ELECTRIC_LOGO_CSS_SIZE = 45.6;
export const ELECTRIC_ARC_CANVAS_HEIGHT = 44;
export const ELECTRIC_ARC_BLEED_X = 4;

export interface ElectricPalette {
  orange: string;
  darkBotStatic: string;
  darkBotStaticEye: string;
  lineStatic: string;
  darkBotShock: string;
  darkBotShockRim: string | null;
  glowOuter: string;
  glowMid: string;
  goldMain: string;
  goldBright: string;
  coreWhite: string;
}

export interface ElectricArcOptions {
  intensity: number;
  seed: number;
  thickness?: number;
  amplitude?: number;
  segments?: number;
  forkCount?: number;
  scale?: number;
  pal: ElectricPalette;
}

export function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(t: number): number {
  const clamped = clamp(t, 0, 1);
  return clamped * clamped * (3 - 2 * clamped);
}

/** Deterministic PRNG for crisp per-tick lightning snapshots. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Returns 0 when collapsed or at/below the default narrow threshold,
 * smoothly ramping to 1 at GLOBAL_SIDEBAR_MAX_WIDTH.
 */
export function computeElectricIntensity(width: number, expanded: boolean): number {
  if (!expanded || !Number.isFinite(width) || width <= SIDEBAR_BRAND_ELECTRIC_THRESHOLD_WIDTH) {
    return 0;
  }
  return clamp(
    (width - SIDEBAR_BRAND_ELECTRIC_THRESHOLD_WIDTH)
      / (SIDEBAR_BRAND_ELECTRIC_MAX_WIDTH - SIDEBAR_BRAND_ELECTRIC_THRESHOLD_WIDTH),
    0,
    1,
  );
}

/**
 * Computes the single-side arc slot width (px) between N—T and T—E.
 * Starts at 0 at the threshold so there is no abrupt jump, and grows
 * proportionally with the extra sidebar width up to a balanced cap.
 */
export function computeElectricArcGapPx(width: number, intensity: number): number {
  if (intensity <= 0 || !Number.isFinite(width)) return 0;
  const extraWidth = Math.max(0, width - SIDEBAR_BRAND_ELECTRIC_THRESHOLD_WIDTH);
  return clamp(Math.round(extraWidth * 0.44), 4, 100);
}

export function resolveElectricPalette(isDark: boolean, accentOverride?: string): ElectricPalette {
  const accent = accentOverride && accentOverride.trim().length > 0 ? accentOverride.trim() : null;
  if (isDark) {
    return {
      orange: accent ?? '#D97752',
      darkBotStatic: '#DDD6CB',
      darkBotStaticEye: '#1D1A17',
      lineStatic: '#C6BEB2',
      darkBotShock: '#1F1C19',
      darkBotShockRim: 'rgba(255, 212, 64, 0.55)',
      glowOuter: 'rgba(255, 200, 28, 0.50)',
      glowMid: 'rgba(255, 214, 48, 0.72)',
      goldMain: '#FFB800',
      goldBright: '#FFD426',
      coreWhite: '#FFFFFF',
    };
  }
  return {
    orange: accent ?? '#B85C38',
    darkBotStatic: '#2C2925',
    darkBotStaticEye: '#FFFFFF',
    lineStatic: '#2C2925',
    darkBotShock: '#24211E',
    darkBotShockRim: null,
    glowOuter: 'rgba(255, 208, 40, 0.45)',
    glowMid: 'rgba(255, 190, 20, 0.68)',
    goldMain: '#FFB800',
    goldBright: '#FFD426',
    coreWhite: '#FFFFFF',
  };
}

/** High-DPI canvas sizing helper; returns null safely in headless/jsdom environments. */
export function fitElectricCanvas(
  canvas: HTMLCanvasElement,
  cssW: number,
  cssH: number,
): CanvasRenderingContext2D | null {
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    return null;
  }
  if (!ctx) return null;

  const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2.5);
  const targetW = Math.max(1, Math.round(cssW * dpr));
  const targetH = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

/**
 * Core v5 dual-strand white-core golden lightning renderer:
 * 1) Soft pure-yellow atmospheric halo (zero muddy brown),
 * 2) Solid pure-white core (#FFFFFF) between upper & lower strands,
 * 3) Dual bright-gold outer strands (#FFB800 / #FFD426),
 * 4) Crisp pure-white center highlight filament,
 * 5) Fine outer lightning forks & micro-sparks.
 */
export function drawElectricArc(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  opts: ElectricArcOptions,
): void {
  const {
    intensity,
    seed,
    thickness = 2.55,
    amplitude = 3.8,
    segments = 12,
    forkCount = 4,
    scale = 1,
    pal,
  } = opts;

  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy);
  if (dist < 2 || intensity <= 0.005) return;

  const rng = mulberry32(seed);
  const ux = dx / dist;
  const uy = dy / dist;
  const nx = -uy;
  const ny = ux;

  const nSeg = Math.max(5, Math.round(segments));
  const centerPts: Array<{ x: number; y: number }> = [];
  const upperPts: Array<{ x: number; y: number }> = [];
  const lowerPts: Array<{ x: number; y: number }> = [];

  const effAmp = amplitude * (0.35 + 0.65 * intensity) * scale;
  const effThick = thickness * (0.45 + 0.55 * intensity) * scale;

  for (let i = 0; i <= nSeg; i++) {
    const t = i / nSeg;
    const env = Math.sin(Math.PI * t);
    const jitter = (rng() - 0.5) * 2 * effAmp * env;
    const cx = x1 + dx * t + nx * jitter;
    const cy = y1 + dy * t + ny * jitter;
    centerPts.push({ x: cx, y: cy });

    const swell = (0.52 + 0.72 * rng()) * effThick * (0.35 + 0.65 * env);
    const asym = (rng() - 0.5) * effThick * 0.45 * env;
    upperPts.push({
      x: cx + nx * (swell + asym),
      y: cy + ny * (swell + asym),
    });
    lowerPts.push({
      x: cx - nx * (swell - asym),
      y: cy - ny * (swell - asym),
    });
  }

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 1) Outer soft pure-yellow atmospheric halo (zero dark brown)
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(centerPts[0].x, centerPts[0].y);
  for (let i = 1; i < centerPts.length; i++) {
    ctx.lineTo(centerPts[i].x, centerPts[i].y);
  }
  ctx.strokeStyle = pal.glowOuter;
  ctx.lineWidth = effThick * 3.8;
  ctx.shadowColor = 'rgba(255, 208, 40, 0.85)';
  ctx.shadowBlur = 11 * scale * (0.5 + 0.5 * intensity);
  ctx.stroke();

  ctx.strokeStyle = pal.glowMid;
  ctx.lineWidth = effThick * 2.2;
  ctx.shadowColor = 'rgba(255, 184, 0, 0.75)';
  ctx.shadowBlur = 5 * scale;
  ctx.stroke();
  ctx.restore();

  // 2) Solid pure-white core fill between upper & lower strands
  ctx.beginPath();
  ctx.moveTo(upperPts[0].x, upperPts[0].y);
  for (let i = 1; i < upperPts.length; i++) {
    ctx.lineTo(upperPts[i].x, upperPts[i].y);
  }
  for (let i = lowerPts.length - 1; i >= 0; i--) {
    ctx.lineTo(lowerPts[i].x, lowerPts[i].y);
  }
  ctx.closePath();
  ctx.fillStyle = pal.coreWhite;
  ctx.fill();

  // 3) Dual bright-gold outer strands (#FFB800 / #FFD426)
  const strandW = Math.max(0.95, 1.35 * scale * (0.7 + 0.3 * intensity));
  ctx.strokeStyle = pal.goldMain;
  ctx.lineWidth = strandW;
  ctx.beginPath();
  ctx.moveTo(upperPts[0].x, upperPts[0].y);
  for (let i = 1; i < upperPts.length; i++) {
    ctx.lineTo(upperPts[i].x, upperPts[i].y);
  }
  ctx.stroke();

  ctx.strokeStyle = pal.goldBright;
  ctx.beginPath();
  ctx.moveTo(lowerPts[0].x, lowerPts[0].y);
  for (let i = 1; i < lowerPts.length; i++) {
    ctx.lineTo(lowerPts[i].x, lowerPts[i].y);
  }
  ctx.stroke();

  // 4) Crisp pure-white inner highlight filament
  ctx.strokeStyle = pal.coreWhite;
  ctx.lineWidth = Math.max(0.8, 1.15 * scale);
  ctx.beginPath();
  ctx.moveTo(centerPts[0].x, centerPts[0].y);
  for (let i = 1; i < centerPts.length; i++) {
    ctx.lineTo(centerPts[i].x, centerPts[i].y);
  }
  ctx.stroke();

  // 5) Fine lightning forks & micro-sparks along outer edges
  const actualForks = Math.round(forkCount * intensity);
  for (let f = 0; f < actualForks; f++) {
    const idx = 1 + Math.floor(rng() * (nSeg - 2));
    const side = rng() > 0.5 ? 1 : -1;
    const basePt = side > 0 ? upperPts[idx] : lowerPts[idx];
    const forkLen = (4.5 + rng() * 8.5) * scale * (0.55 + 0.45 * intensity);
    const angleBase = Math.atan2(ny * side, nx * side) + (rng() - 0.5) * 1.15;
    const midX = basePt.x + Math.cos(angleBase) * (forkLen * 0.55);
    const midY = basePt.y + Math.sin(angleBase) * (forkLen * 0.55);
    const angle2 = angleBase + (rng() - 0.5) * 0.9;
    const endX = midX + Math.cos(angle2) * (forkLen * 0.52);
    const endY = midY + Math.sin(angle2) * (forkLen * 0.52);

    ctx.save();
    ctx.strokeStyle = pal.goldMain;
    ctx.lineWidth = Math.max(0.8, 1.15 * scale);
    ctx.shadowColor = 'rgba(255, 208, 40, 0.8)';
    ctx.shadowBlur = 3 * scale;
    ctx.beginPath();
    ctx.moveTo(basePt.x, basePt.y);
    ctx.lineTo(midX, midY);
    ctx.lineTo(endX, endY);
    ctx.stroke();

    ctx.shadowBlur = 0;
    ctx.strokeStyle = pal.coreWhite;
    ctx.lineWidth = Math.max(0.45, 0.55 * scale);
    ctx.stroke();

    if (rng() > 0.42) {
      const spR = (0.7 + rng() * 0.75) * scale;
      ctx.fillStyle = pal.goldBright;
      ctx.beginPath();
      ctx.arc(
        endX + (rng() - 0.5) * 2 * scale,
        endY + (rng() - 0.5) * 2 * scale,
        spR * 1.45,
        0,
        Math.PI * 2,
      );
      ctx.fill();
      ctx.fillStyle = pal.coreWhite;
      ctx.beginPath();
      ctx.arc(endX, endY, spR * 0.75, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  ctx.restore();
}

const SPIKE_ANGLES_COUNT = 12;
const SPIKE_PROFILES: readonly (readonly number[])[] = [
  [1.18, 0.85, 1.32, 0.92, 1.15, 0.88, 1.28, 0.95, 1.10, 0.86, 1.25, 0.90],
  [1.22, 0.90, 1.12, 0.86, 1.30, 0.92, 1.18, 0.85, 1.26, 0.90, 1.16, 0.88],
  [1.16, 0.88, 1.28, 0.90, 1.14, 0.85, 1.24, 0.92, 1.32, 0.88, 1.18, 0.90],
];

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

interface RobotNode {
  x: number;
  y: number;
  jx: number;
  jy: number;
  color: string;
  type: 'orange' | 'dark';
}

function drawRobotNode(
  ctx: CanvasRenderingContext2D,
  node: RobotNode,
  eff: number,
  tick: number,
  idx: number,
  pal: ElectricPalette,
): void {
  const cx = node.jx;
  const cy = node.jy;

  ctx.save();

  if (eff <= 0.04) {
    const w = 23.5;
    const h = 21.5;
    drawRoundedRectPath(ctx, cx - w / 2, cy - h / 2, w, h, 5.2);
    ctx.fillStyle = node.color;
    ctx.fill();

    const eyeColor = node.type === 'orange' ? '#FFFFFF' : pal.darkBotStaticEye;
    ctx.fillStyle = eyeColor;
    drawRoundedRectPath(ctx, cx - 5.2, cy - 3.6, 2.8, 6.4, 1.3);
    ctx.fill();
    drawRoundedRectPath(ctx, cx + 2.4, cy - 3.6, 2.8, 6.4, 1.3);
    ctx.fill();
    ctx.restore();
    return;
  }

  const sp = smoothstep(clamp((eff - 0.04) / 0.72, 0, 1));
  const profile = SPIKE_PROFILES[idx];
  const baseInner = lerp(11.6, 9.8, sp);
  const baseOuter = lerp(12.2, 18.2, sp);
  const rng = mulberry32(tick * 353 + idx * 911);
  const tipPositions: Array<{ x: number; y: number; ang: number }> = [];

  ctx.save();
  ctx.shadowColor = node.type === 'orange'
    ? 'rgba(255, 198, 36, 0.55)'
    : 'rgba(255, 200, 32, 0.45)';
  ctx.shadowBlur = 8 * sp;

  ctx.beginPath();
  const totalPts = SPIKE_ANGLES_COUNT * 2;
  for (let i = 0; i < totalPts; i++) {
    const ang = (i / totalPts) * Math.PI * 2 - Math.PI / 2 + idx * 0.22;
    const isPeak = i % 2 === 0;
    const peakIdx = i >> 1;
    const r = isPeak
      ? baseOuter * profile[peakIdx] + (rng() - 0.5) * 1.4 * sp
      : baseInner * (0.94 + (rng() - 0.5) * 0.08 * sp);
    const px = cx + Math.cos(ang) * r;
    const py = cy + Math.sin(ang) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);

    if (isPeak && profile[peakIdx] >= 1.22) {
      tipPositions.push({ x: px, y: py, ang });
    }
  }
  ctx.closePath();
  ctx.fillStyle = node.color;
  ctx.fill();

  if (node.type === 'dark' && pal.darkBotShockRim) {
    ctx.strokeStyle = pal.darkBotShockRim;
    ctx.lineWidth = 0.8;
    ctx.stroke();
  }
  ctx.restore();

  if (eff < 0.16) {
    const eyeColor = node.type === 'orange' ? '#FFFFFF' : pal.darkBotStaticEye;
    ctx.fillStyle = eyeColor;
    drawRoundedRectPath(ctx, cx - 5.2, cy - 3.6, 2.8, 6.4, 1.3);
    ctx.fill();
    drawRoundedRectPath(ctx, cx + 2.4, cy - 3.6, 2.8, 6.4, 1.3);
    ctx.fill();
  } else if (node.type === 'orange') {
    const eyeR = lerp(3.0, 4.1, sp);
    const pupilR = lerp(1.2, 1.65, sp);
    const eyeSep = 4.6;
    const eyeOffY = -0.3;

    for (const side of [-1, 1]) {
      const ex = cx + side * eyeSep;
      const ey = cy + eyeOffY;
      ctx.fillStyle = '#FFFFFF';
      ctx.beginPath();
      ctx.arc(ex, ey, eyeR, 0, Math.PI * 2);
      ctx.fill();

      const px = ex + (rng() - 0.5) * 0.7 * sp;
      const py = ey + (rng() - 0.5) * 0.7 * sp;
      ctx.fillStyle = '#24211E';
      ctx.beginPath();
      ctx.arc(px, py, pupilR, 0, Math.PI * 2);
      ctx.fill();
    }
  } else {
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 2.75;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    ctx.beginPath();
    ctx.moveTo(cx - 7.6, cy - 3.3);
    ctx.lineTo(cx - 2.6, cy - 0.2);
    ctx.lineTo(cx - 7.6, cy + 3.0);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(cx + 7.6, cy - 3.3);
    ctx.lineTo(cx + 2.6, cy - 0.2);
    ctx.lineTo(cx + 7.6, cy + 3.0);
    ctx.stroke();
  }

  if (eff > 0.14) {
    for (const tp of tipPositions) {
      const flicker = 0.55 + 0.45 * rng();
      const dotR = (1.9 + 1.0 * flicker) * sp;
      const ox = tp.x + Math.cos(tp.ang) * (1.8 * sp);
      const oy = tp.y + Math.sin(tp.ang) * (1.8 * sp);

      ctx.save();
      ctx.shadowColor = 'rgba(255, 208, 40, 0.9)';
      ctx.shadowBlur = 5 * sp;
      ctx.fillStyle = pal.goldMain;
      ctx.beginPath();
      ctx.arc(ox, oy, dotR, 0, Math.PI * 2);
      ctx.fill();

      ctx.shadowBlur = 0;
      ctx.fillStyle = pal.coreWhite;
      ctx.beginPath();
      ctx.arc(ox, oy, dotR * 0.52, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  ctx.restore();
}

/**
 * Draws the v5 ATM 3-robot mark transitioning smoothly from calm static lines
 * into spiky shocked robots with dual-strand white-core golden triangle lightning.
 */
export function drawElectricATMLogo(
  ctx: CanvasRenderingContext2D,
  size: number,
  intensity: number,
  tick: number,
  pal: ElectricPalette,
): void {
  const eff = clamp(intensity, 0, 1);
  const scale = size / 100;

  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.scale(scale, scale);

  const baseNodes: Array<{ x: number; y: number; color: string; type: 'orange' | 'dark' }> = [
    { x: 50, y: 26, color: pal.orange, type: 'orange' },
    { x: 27, y: 69, color: eff > 0.12 ? pal.darkBotShock : pal.darkBotStatic, type: 'dark' },
    { x: 73, y: 69, color: eff > 0.12 ? pal.darkBotShock : pal.darkBotStatic, type: 'dark' },
  ];

  const jitterAmt = eff > 0.02 ? 0.4 + 1.15 * eff : 0;
  const nodes: RobotNode[] = baseNodes.map((n, idx) => {
    const r = mulberry32(tick * 997 + idx * 311);
    return {
      ...n,
      jx: n.x + (r() - 0.5) * 2 * jitterAmt,
      jy: n.y + (r() - 0.5) * 2 * jitterAmt,
    };
  });

  if (eff < 0.35) {
    const lineAlpha = 1 - smoothstep(eff / 0.35);
    ctx.save();
    ctx.globalAlpha = lineAlpha;
    ctx.strokeStyle = pal.lineStatic;
    ctx.lineWidth = 4.6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(nodes[0].jx, nodes[0].jy);
    ctx.lineTo(nodes[1].jx, nodes[1].jy);
    ctx.lineTo(nodes[2].jx, nodes[2].jy);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
  }

  if (eff > 0.02) {
    const pairs: Array<[RobotNode, RobotNode, number]> = [
      [nodes[0], nodes[1], 101],
      [nodes[0], nodes[2], 202],
      [nodes[1], nodes[2], 303],
    ];
    for (const [a, b, salt] of pairs) {
      drawElectricArc(ctx, a.jx, a.jy, b.jx, b.jy, {
        intensity: eff,
        seed: tick * 131 + salt,
        thickness: 4.4,
        amplitude: 5.0,
        segments: 8,
        forkCount: 1,
        scale: 1,
        pal,
      });
    }
  }

  for (let idx = 0; idx < nodes.length; idx++) {
    drawRobotNode(ctx, nodes[idx], eff, tick, idx, pal);
  }

  ctx.restore();
}
