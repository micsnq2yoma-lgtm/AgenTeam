import type { ReactNode } from 'react';

import type { WorkspaceAvatarCharacter, WorkspaceAvatarStyle } from './index';

/**
 * Avatar art. Every style draws the same head — the rounded square of the
 * AgenTeam logo tile, with no accessories — so characters differ only in
 * colour and expression. Vector styles use a 64-unit grid; `pixel` uses a
 * 16-unit grid so each cell is one device pixel in the 16px sidebar slot.
 * Gradient, clip and filter IDs are prefixed with `uid` so many avatars can
 * share one document.
 */
export interface AvatarArt {
  viewBox: string;
  pixelated?: boolean;
  /** Colour token for styles drawn in `currentColor`. */
  color?: string;
  content: ReactNode;
}

// ── colour helpers ────────────────────────────────────────────────────────
const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const toHex = (values: number[]) =>
  `#${values.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
const mix = (a: string, b: string, t: number) => {
  const to = channels(b);
  return toHex(channels(a).map((v, i) => v + (to[i] - v) * t));
};
const lighten = (c: string, t: number) => mix(c, '#ffffff', t);
const darken = (c: string, t: number) => mix(c, '#000000', t);

const roundedRect = (x: number, y: number, w: number, h: number, r: number) =>
  `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;

// ── shared head and face geometry (64-unit grid, vertically centered at y=32) ──
const HEAD = roundedRect(7, 10, 50, 44, 15);
const EYE_Y = 25.5;
const MOUTH_Y = 43.5;
const EYE_W = 6.4;
const EYE_H = 11;
const EYE_L = 24;
const EYE_R = 40;
const TILE = 'M14 0H50A14 14 0 0 1 64 14V50A14 14 0 0 1 50 64H14A14 14 0 0 1 0 50V14A14 14 0 0 1 14 0Z';

function eyePaths(eyes: WorkspaceAvatarCharacter['eyes']): { fill: string[]; stroke: string[] } {
  const pill = (cx: number) => roundedRect(cx - EYE_W / 2, EYE_Y, EYE_W, EYE_H, EYE_W / 2);
  const cy = EYE_Y + EYE_H / 2;
  const dot = (cx: number) => `M${cx - 5} ${cy + 1}a5 5 0 1 0 10 0a5 5 0 1 0-10 0`;
  switch (eyes) {
    case 'pill': return { fill: [pill(EYE_L), pill(EYE_R)], stroke: [] };
    case 'round': return { fill: [dot(EYE_L), dot(EYE_R)], stroke: [] };
    case 'happy': return { fill: [], stroke: [EYE_L, EYE_R].map((x) => `M${x - 5} ${cy + 2.5}c2-6 8-6 10 0`) };
    case 'wink': return { fill: [pill(EYE_L)], stroke: [`M${EYE_R - 4} ${cy}h8`] };
    case 'sleepy': return { fill: [], stroke: [EYE_L, EYE_R].map((x) => `M${x - 4.5} ${cy}c3 2.6 6 2.6 9 0`) };
  }
}

function Face({ c, color, strokeWidth = 2.8, highlight, mouth = c.mouth }: {
  c: WorkspaceAvatarCharacter;
  color: string;
  strokeWidth?: number;
  highlight?: string;
  mouth?: WorkspaceAvatarCharacter['mouth'];
}) {
  const eyes = eyePaths(c.eyes);
  const highlights: ReactNode[] = [];
  if (highlight && (c.eyes === 'pill' || c.eyes === 'wink')) {
    highlights.push(<ellipse key="hl" cx={EYE_L - 1} cy={EYE_Y + 2.6} rx={1.3} ry={1.7} fill={highlight} />);
  }
  if (highlight && c.eyes === 'pill') {
    highlights.push(<ellipse key="hr" cx={EYE_R - 1} cy={EYE_Y + 2.6} rx={1.3} ry={1.7} fill={highlight} />);
  }
  if (highlight && c.eyes === 'round') {
    highlights.push(
      <circle key="hl" cx={EYE_L - 1.3} cy={EYE_Y + 5.3} r={1.4} fill={highlight} />,
      <circle key="hr" cx={EYE_R - 1.3} cy={EYE_Y + 5.3} r={1.4} fill={highlight} />,
    );
  }
  return (
    <>
      {eyes.fill.map((d) => <path key={d} d={d} fill={color} />)}
      {eyes.stroke.map((d) => <path key={d} d={d} stroke={color} strokeWidth={strokeWidth} fill="none" strokeLinecap="round" />)}
      {highlights}
      {mouth === 'smile' && (
        <path d={`M27 ${MOUTH_Y}c3 3 7 3 10 0`} stroke={color} strokeWidth={strokeWidth * 0.85} fill="none" strokeLinecap="round" />
      )}
      {mouth === 'o' && <circle cx={32} cy={MOUTH_Y + 1.5} r={2.6} fill={color} />}
    </>
  );
}

// ── pixel: 16×16 cells, one per device pixel at 16px (y=2..13 → centered at 8.0) ──
const inPixelHead = (x: number, y: number) =>
  x >= 1 && x <= 14 && y >= 2 && y <= 13 && !((x === 1 || x === 14) && (y === 2 || y === 13));

function pixelCells(c: WorkspaceAvatarCharacter): Map<string, string> {
  const grid: (string | null)[][] = Array.from({ length: 16 }, () => Array<string | null>(16).fill(null));
  const set = (x: number, y: number, col: string) => {
    if (x >= 0 && x < 16 && y >= 0 && y < 16) grid[y][x] = col;
  };
  const outline = darken(c.base, 0.5);
  const ink = '#1b1715';
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      if (!inPixelHead(x, y)) continue;
      const edge = !inPixelHead(x - 1, y) || !inPixelHead(x + 1, y) || !inPixelHead(x, y - 1) || !inPixelHead(x, y + 1);
      set(x, y, edge ? outline : !inPixelHead(x, y + 2) ? darken(c.base, 0.16) : c.base);
    }
  }
  for (const [x, y] of [[4, 3], [5, 3], [3, 4], [3, 5]]) set(x, y, lighten(c.base, 0.38));
  const tallEye = (xs: number[], top: number, h: number) => {
    for (let y = top; y < top + h; y++) for (const x of xs) set(x, y, ink);
    set(xs[0], top, '#ffffff');
  };
  const cells = (points: number[][]) => points.forEach(([x, y]) => set(x, y, ink));
  switch (c.eyes) {
    case 'pill': tallEye([5, 6], 6, 3); tallEye([9, 10], 6, 3); break;
    case 'round': tallEye([5, 6], 7, 2); tallEye([9, 10], 7, 2); break;
    case 'happy': cells([[4, 8], [5, 7], [6, 7], [7, 8], [8, 8], [9, 7], [10, 7], [11, 8]]); break;
    case 'wink': tallEye([5, 6], 6, 3); cells([[9, 7], [10, 7]]); break;
    case 'sleepy': cells([[4, 7], [5, 8], [6, 8], [7, 7], [8, 7], [9, 8], [10, 8], [11, 7]]); break;
  }
  if (c.mouth === 'smile') cells([[6, 10], [7, 11], [8, 11], [9, 10]]);
  if (c.mouth === 'o') cells([[7, 10], [8, 10], [7, 11], [8, 11]]);
  if (c.eyes === 'happy' || c.mouth === 'smile') {
    set(3, 9, lighten(c.base, 0.55));
    set(12, 9, lighten(c.base, 0.55));
  }
  // One path per colour keeps the DOM small in long project lists.
  const byColour = new Map<string, string>();
  grid.forEach((row, y) => row.forEach((col, x) => {
    if (col) byColour.set(col, `${byColour.get(col) ?? ''}M${x} ${y}h1v1h-1z`);
  }));
  return byColour;
}

const pixelCache = new Map<string, Map<string, string>>();

function pixel(c: WorkspaceAvatarCharacter): AvatarArt {
  let cells = pixelCache.get(c.id);
  if (!cells) {
    cells = pixelCells(c);
    pixelCache.set(c.id, cells);
  }
  return {
    viewBox: '0 0 16 16',
    pixelated: true,
    content: [...cells].map(([col, d]) => <path key={col} d={d} fill={col} />),
  };
}

// ── line: the retired glyph library's look — hue line work, 14% body ──────
function line(c: WorkspaceAvatarCharacter): AvatarArt {
  return {
    viewBox: '0 0 64 64',
    color: `var(--agent-avatar-${c.id})`,
    content: (
      <>
        <path d={HEAD} fill="currentColor" fillOpacity={0.14} stroke="currentColor" strokeWidth={4.2} strokeLinejoin="round" />
        <Face c={c} color="currentColor" strokeWidth={4.2} />
      </>
    ),
  };
}

// ── clay ──────────────────────────────────────────────────────────────────
function clay(c: WorkspaceAvatarCharacter, uid: string): AvatarArt {
  const b = c.base;
  return {
    viewBox: '0 0 64 64',
    content: (
      <>
        <defs>
          <radialGradient id={`${uid}g`} cx="38%" cy="30%" r="75%">
            <stop offset="0" stopColor={lighten(b, 0.5)} />
            <stop offset=".5" stopColor={b} />
            <stop offset="1" stopColor={darken(b, 0.38)} />
          </radialGradient>
          <radialGradient id={`${uid}s`}>
            <stop offset="0" stopColor="#000" stopOpacity={0.26} />
            <stop offset="1" stopColor="#000" stopOpacity={0} />
          </radialGradient>
          <filter id={`${uid}soft`}><feGaussianBlur stdDeviation={1.6} /></filter>
        </defs>
        <ellipse cx={32} cy={57.5} rx={22} ry={3.6} fill={`url(#${uid}s)`} />
        <path d={HEAD} fill={`url(#${uid}g)`} />
        <path d={HEAD} fill="none" stroke={darken(b, 0.45)} strokeOpacity={0.3} strokeWidth={1} />
        <ellipse cx={20} cy={EYE_Y - 8} rx={7} ry={3.4} fill="#fff" opacity={0.45} filter={`url(#${uid}soft)`} />
        <Face c={c} color="#211a17" strokeWidth={3.2} highlight="rgba(255,255,255,.9)" />
        <ellipse cx={15} cy={MOUTH_Y - 1} rx={3.6} ry={2.2} fill="#ff7a7a" opacity={0.35} />
        <ellipse cx={49} cy={MOUTH_Y - 1} rx={3.6} ry={2.2} fill="#ff7a7a" opacity={0.35} />
      </>
    ),
  };
}

// ── cyber ─────────────────────────────────────────────────────────────────
const CYBER_GRID = Array.from({ length: 7 }, (_, i) => `M${i * 10 + 2} 0V64M0 ${i * 10 + 2}H64`).join('');

function cyber(c: WorkspaceAvatarCharacter, uid: string): AvatarArt {
  const n = c.neon;
  const bg = '#0a0e1a';
  return {
    viewBox: '0 0 64 64',
    content: (
      <>
        <defs>
          <filter id={`${uid}glow`} x="-20%" y="-20%" width="140%" height="140%">
            <feGaussianBlur stdDeviation={1.4} result="b" />
            <feMerge><feMergeNode in="b" /><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
          </filter>
          <pattern id={`${uid}scan`} width={64} height={2} patternUnits="userSpaceOnUse">
            <rect width={64} height={1} fill="#000" opacity={0.22} />
          </pattern>
        </defs>
        <path d={TILE} fill={bg} />
        <path d={CYBER_GRID} stroke={n} strokeOpacity={0.08} strokeWidth={0.6} />
        <g opacity={0.55}>
          <path d={HEAD} transform="translate(-1.2 0)" fill="none" stroke="#00e5ff" strokeWidth={1.4} />
          <path d={HEAD} transform="translate(1.2 0)" fill="none" stroke="#ff2bd6" strokeWidth={1.4} />
        </g>
        <g filter={`url(#${uid}glow)`}>
          <path d={HEAD} fill={mix(bg, n, 0.12)} stroke={n} strokeWidth={2.4} />
          <path d={roundedRect(13, EYE_Y - 2.5, 38, 16, 8)} fill="#05070d" stroke={n} strokeOpacity={0.5} strokeWidth={1.2} />
          <Face c={c} color={n} strokeWidth={2.6} mouth={null} />
          <path
            d={`M26 ${MOUTH_Y + 3}h12`}
            stroke={n}
            strokeWidth={2}
            strokeDasharray={c.mouth ? '2 2' : undefined}
            strokeOpacity={c.mouth ? undefined : 0.6}
          />
        </g>
        <path d={TILE} fill={`url(#${uid}scan)`} />
      </>
    ),
  };
}

// ── oil ───────────────────────────────────────────────────────────────────
type Stroke = [d: string, colour: string, width: number, opacity: number];
const strokes = (list: Stroke[]) =>
  list.map(([d, col, w, o]) => <path key={d} d={d} stroke={col} strokeWidth={w} strokeOpacity={o} fill="none" strokeLinecap="round" />);

function oil(c: WorkspaceAvatarCharacter, uid: string): AvatarArt {
  const b = c.base;
  const bg = mix(darken(b, 0.55), '#1d2a44', 0.55);
  return {
    viewBox: '0 0 64 64',
    content: (
      <>
        <defs>
          <radialGradient id={`${uid}g`} cx="35%" cy="30%" r="80%">
            <stop offset="0" stopColor={lighten(b, 0.45)} />
            <stop offset=".55" stopColor={b} />
            <stop offset="1" stopColor={darken(b, 0.4)} />
          </radialGradient>
          <clipPath id={`${uid}clip`}><path d={HEAD} /></clipPath>
          <filter id={`${uid}oil`} x="-5%" y="-5%" width="110%" height="110%">
            <feTurbulence type="fractalNoise" baseFrequency={0.09} numOctaves={2} seed={4} result="n" />
            <feDisplacementMap in="SourceGraphic" in2="n" scale={3.2} xChannelSelector="R" yChannelSelector="G" result="d" />
            <feTurbulence type="fractalNoise" baseFrequency={0.9} numOctaves={2} seed={9} result="g" />
            <feColorMatrix in="g" type="matrix" values="0 0 0 0 .5  0 0 0 0 .5  0 0 0 0 .5  0 0 0 .55 0" result="gg" />
            <feComposite in="gg" in2="d" operator="in" result="tex" />
            <feBlend in="tex" in2="d" mode="overlay" />
          </filter>
        </defs>
        <g filter={`url(#${uid}oil)`}>
          <path d={TILE} fill={bg} />
          {strokes([
            ['M2 8c14-6 30-8 60-2', mix(bg, '#c9a66b', 0.25), 5, 0.55],
            ['M0 60c20 5 40 4 64-3', mix(bg, '#000000', 0.2), 6, 0.6],
            ['M60 18c3 10 3 24-2 34', mix(bg, '#e8d9b0', 0.18), 4, 0.4],
          ])}
          <path d={HEAD} fill={`url(#${uid}g)`} />
          <g clipPath={`url(#${uid}clip)`}>
            {strokes([
              ['M8 18c10-4 24-4 34 1', lighten(b, 0.35), 4.5, 0.8],
              ['M10 25c9-3 20-3 28 0', lighten(b, 0.2), 4, 0.7],
              ['M46 20c5 4 8 10 8 18', darken(b, 0.18), 5, 0.7],
              ['M10 42c8 6 24 9 40 4', darken(b, 0.25), 5, 0.65],
              ['M14 31c4-1 8 0 10 2', lighten(b, 0.5), 2.5, 0.6],
            ])}
          </g>
          <path d={HEAD} fill="none" stroke={darken(b, 0.55)} strokeWidth={2} strokeOpacity={0.7} />
          <Face c={c} color="#1a1410" strokeWidth={2.8} highlight="#fff6e0" />
        </g>
      </>
    ),
  };
}

// ── watercolor sketch ─────────────────────────────────────────────────────
function watercolor(c: WorkspaceAvatarCharacter, uid: string): AvatarArt {
  const b = c.base;
  const pencil = '#3b3530';
  return {
    viewBox: '0 0 64 64',
    content: (
      <>
        <defs>
          <filter id={`${uid}wash`} x="-10%" y="-10%" width="120%" height="120%">
            <feTurbulence type="fractalNoise" baseFrequency={0.045} numOctaves={3} seed={11} result="n" />
            <feDisplacementMap in="SourceGraphic" in2="n" scale={7} xChannelSelector="R" yChannelSelector="G" result="d" />
            <feGaussianBlur in="d" stdDeviation={0.7} />
          </filter>
          <filter id={`${uid}rough`}>
            <feTurbulence type="fractalNoise" baseFrequency={0.05} numOctaves={2} seed={7} result="n" />
            <feDisplacementMap in="SourceGraphic" in2="n" scale={1.8} xChannelSelector="R" yChannelSelector="G" />
          </filter>
        </defs>
        <g filter={`url(#${uid}wash)`} opacity={0.85}>
          <path d={HEAD} fill={lighten(b, 0.25)} />
          <path d="M12 20c8-6 26-8 40-2" stroke={lighten(b, 0.55)} strokeWidth={6} fill="none" opacity={0.7} />
          <path d="M12 46c10 5 28 5 40-1" stroke={darken(b, 0.12)} strokeWidth={6} fill="none" opacity={0.55} />
        </g>
        <g filter={`url(#${uid}rough)`}>
          <path d={HEAD} fill="none" stroke={pencil} strokeWidth={1.6} />
          <path d={HEAD} transform="translate(.8 -.6) rotate(.6 32 32)" fill="none" stroke={pencil} strokeWidth={0.9} opacity={0.6} />
          <Face c={c} color={pencil} strokeWidth={2.4} />
          <path d={`M12 ${MOUTH_Y - 1}l3-1.5M49 ${MOUTH_Y - 2.5}l3 1.5`} stroke="#e07a7a" strokeWidth={1.6} strokeLinecap="round" opacity={0.8} />
        </g>
      </>
    ),
  };
}

const STYLE_ART: Record<WorkspaceAvatarStyle, (c: WorkspaceAvatarCharacter, uid: string) => AvatarArt> = {
  pixel,
  line,
  clay,
  cyber,
  oil,
  watercolor,
};

export function avatarArt(style: WorkspaceAvatarStyle, character: WorkspaceAvatarCharacter, uid: string): AvatarArt {
  return STYLE_ART[style](character, uid);
}
