/**
 * Crisp pixel-art animated stage for built-in AgenTeam templates:
 *   - 'project-execution': Pixel-lead commander at whiteboard + 3 refined
 *     agent workstations (Claude, Codex, Gemini) below
 *   - 'advisory-team': 4 distinct brand pixel sprites (Claude, DeepSeek,
 *     Gemini, Codex) seated around a wooden roundtable taking turns speaking
 *
 * Shares sprite art & pixel aesthetics with `features/team-office/pixel/characters.ts`
 * and `assets/workspace-icons/avatarArt.tsx` (`pixel-lead`) so the launcher cards,
 * workspace icons, and Agent Overview share one cohesive pixel world.
 */

import { memo, useEffect, useRef } from 'react';
import { characterFrame, type Pixel, type PixelAction } from '@/features/team-office/pixel/characters';
import type { ModelFamily } from '@/features/team-office/pixel/types';
import type { TeamTemplateId } from './builtinTemplates';

interface TemplatePixelSceneProps {
  scene: TeamTemplateId;
  active: boolean;
  className?: string;
}

// 256×152 preserves exact 128:76 (32:19) aspect ratio while giving 48×44 sprites
// full 1:1 native pixel fidelity with zero downscaling blur.
const CANVAS_W = 256;
const CANVAS_H = 152;
const TOTAL_FRAMES = 48;
const ACTIVE_FRAME_MS = 100;
const IDLE_FRAME_MS = 280;

interface ScenePalette {
  wall: string;
  wallTrim: string;
  floorA: string;
  floorB: string;
  carpetOuter: string;
  carpetInner: string;
  windowFrame: string;
  windowGlass: string;
  boardFrame: string;
  boardBg: string;
  deskTop: string;
  deskEdge: string;
  deskFront: string;
  deskLeg: string;
  monitorFrame: string;
  monitorScreen: string;
  frameOuter: string;
  frameInner: string;
  tableRim: string;
  tableTop: string;
  tableHi: string;
  tableLeg: string;
  bubbleBg: string;
  bubbleBorder: string;
  bubbleDot: string;
  packetLead: string;
  potTerracotta: string;
  leafDark: string;
  leafLight: string;
}

function getPalette(dark: boolean, active: boolean): ScenePalette {
  if (dark) {
    return {
      wall: active ? '#272320' : '#22201E',
      wallTrim: '#35302B',
      floorA: active ? '#2B2724' : '#252321',
      floorB: active ? '#25211E' : '#211F1D',
      carpetOuter: active ? '#3B2C24' : '#302A26',
      carpetInner: active ? '#49362C' : '#37302B',
      windowFrame: '#453F3A',
      windowGlass: '#323E4D',
      boardFrame: '#4E463F',
      boardBg: '#1D2F2A',
      deskTop: '#7B6148',
      deskEdge: '#5D4734',
      deskFront: '#473628',
      deskLeg: '#33271D',
      monitorFrame: '#161B24',
      monitorScreen: '#1E293B',
      frameOuter: '#4A433C',
      frameInner: '#2A2724',
      tableRim: '#5C432D',
      tableTop: '#8A6748',
      tableHi: '#A47D5B',
      tableLeg: '#433020',
      bubbleBg: '#2F2C29',
      bubbleBorder: '#57504A',
      bubbleDot: '#E8A88A',
      packetLead: '#E8906C',
      potTerracotta: '#9A543B',
      leafDark: '#2F7D4E',
      leafLight: '#49A96E',
    };
  }

  return {
    wall: active ? '#F5F0E7' : '#F2EFEA',
    wallTrim: '#E2DACD',
    floorA: active ? '#FBF9F4' : '#F7F5F1',
    floorB: active ? '#F3EEE5' : '#EFECE6',
    carpetOuter: active ? '#F0DFD0' : '#E7E3DC',
    carpetInner: active ? '#F7ECE2' : '#EFECE6',
    windowFrame: '#D6CEC2',
    windowGlass: '#DCEAF8',
    boardFrame: '#8E7861',
    boardBg: '#274038',
    deskTop: '#C9A882',
    deskEdge: '#AE8B66',
    deskFront: '#967452',
    deskLeg: '#71563B',
    monitorFrame: '#29303D',
    monitorScreen: '#1E293B',
    frameOuter: '#C9BFA9',
    frameInner: '#FCFBF8',
    tableRim: '#8C6744',
    tableTop: '#C69F76',
    tableHi: '#DAB790',
    tableLeg: '#6E4F33',
    bubbleBg: '#FFFFFF',
    bubbleBorder: '#C7BFB2',
    bubbleDot: '#C86747',
    packetLead: '#D97757',
    potTerracotta: '#BD6949',
    leafDark: '#3E8E5A',
    leafLight: '#5DB87B',
  };
}

/**
 * Project Lead sprite: 1:1 pixel replica of the canonical `pixel-lead` avatar
 * from `assets/workspace-icons/avatarArt.tsx` (`base: '#E3876A'`, `eyes: 'pill'`,
 * `mouth: null`, 16×16 chamfered coral square at 2× integer cell scale) paired
 * with a compact navy commander jacket so it stays in proportion with the
 * 48×44 model sprites below.
 */
const PIXEL_LEAD_BASE = '#E3876A';
const PIXEL_LEAD_OUTLINE = '#724435'; // darken('#E3876A', 0.5)
const PIXEL_LEAD_SHADE = '#BF7159';   // darken('#E3876A', 0.16)
const PIXEL_LEAD_HI = '#EEB5A3';      // lighten('#E3876A', 0.38)
const PIXEL_LEAD_INK = '#1b1715';

function inPixelLeadHead(x: number, y: number): boolean {
  return x >= 1 && x <= 14 && y >= 3 && y <= 14 && !((x === 1 || x === 14) && (y === 3 || y === 14));
}

function leadSpriteFrame(frame: number): Pixel[] {
  const f = ((Math.floor(frame) % 4) + 4) % 4;
  const bob = f === 2 ? -1 : 0;
  const blinking = f === 3;
  const pixels: Pixel[] = [];
  const r = (x: number, y: number, w: number, h: number, color: string) => {
    pixels.push([x, y + bob, w, h, color]);
  };

  // 16×16 `pixel-lead` head rendered at exact 2× cell size (width 28px, height 24px)
  // centered inside the 48×44 sprite frame (ox = 8, oy = -2 → x: 10..37, y: 4..27).
  const cell = 2;
  const headOx = 8;
  const headOy = -2;
  for (let gy = 0; gy < 16; gy++) {
    for (let gx = 0; gx < 16; gx++) {
      if (!inPixelLeadHead(gx, gy)) continue;
      const edge = !inPixelLeadHead(gx - 1, gy)
        || !inPixelLeadHead(gx + 1, gy)
        || !inPixelLeadHead(gx, gy - 1)
        || !inPixelLeadHead(gx, gy + 1);
      const col = edge
        ? PIXEL_LEAD_OUTLINE
        : !inPixelLeadHead(gx, gy + 2)
          ? PIXEL_LEAD_SHADE
          : PIXEL_LEAD_BASE;
      r(headOx + gx * cell, headOy + gy * cell, cell, cell, col);
    }
  }

  // Exact top-left highlight cells from avatarArt.tsx
  for (const [gx, gy] of [[4, 4], [5, 4], [3, 5], [3, 6]]) {
    r(headOx + gx * cell, headOy + gy * cell, cell, cell, PIXEL_LEAD_HI);
  }

  // Exact vertical pill eyes ([5..6, 7..9] and [9..10, 7..9]) with top-left white specular
  if (blinking) {
    r(headOx + 5 * cell, headOy + 8 * cell, 2 * cell, cell, PIXEL_LEAD_INK);
    r(headOx + 9 * cell, headOy + 8 * cell, 2 * cell, cell, PIXEL_LEAD_INK);
  } else {
    for (const ex of [5, 9]) {
      r(headOx + ex * cell, headOy + 7 * cell, 2 * cell, 3 * cell, PIXEL_LEAD_INK);
      r(headOx + ex * cell, headOy + 7 * cell, cell, cell, '#ffffff');
    }
  }

  // Compact navy commander jacket, coral tie, arms & shoes beneath the pixel-lead head
  r(14, 28, 20, 9, '#0C151D');
  r(15, 28, 18, 8, '#162635');
  r(21, 28, 6, 3, '#FFF3EC');
  r(23, 29, 2, 5, PIXEL_LEAD_BASE);
  r(23, 29, 1, 3, PIXEL_LEAD_HI);
  // Arms
  r(10, 29, 4, 4, '#0C151D');
  r(11, 30, 2, 2, '#162635');
  r(34, 29, 4, 4, '#0C151D');
  r(35, 30, 2, 2, '#162635');
  // Shoes
  r(16, 37, 6, 3, '#0C151D');
  r(26, 37, 6, 3, '#0C151D');
  r(17, 37, 4, 2, PIXEL_LEAD_SHADE);
  r(27, 37, 4, 2, PIXEL_LEAD_SHADE);

  return pixels;
}

function drawPixels(
  ctx: CanvasRenderingContext2D,
  pixels: readonly Pixel[],
  ox: number,
  oy: number,
): void {
  const rx = Math.round(ox);
  const ry = Math.round(oy);
  for (let i = 0; i < pixels.length; i++) {
    const [x, y, w, h, color] = pixels[i];
    ctx.fillStyle = color;
    ctx.fillRect(rx + x, ry + y, w, h);
  }
}

function drawSprite(
  ctx: CanvasRenderingContext2D,
  kind: ModelFamily | 'pixel-lead',
  action: PixelAction,
  animFrame: number,
  ox: number,
  oy: number,
): void {
  const pixels = kind === 'pixel-lead'
    ? leadSpriteFrame(animFrame)
    : characterFrame(kind, action, animFrame, false);
  drawPixels(ctx, pixels, ox, oy);
}

function drawSpeechBubble(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  p: ScenePalette,
  accentColor: string,
  dotStep: number,
  tailSide: 'left' | 'right' | 'center' = 'center',
): void {
  const bx = Math.round(x);
  const by = Math.round(y);
  const bw = 20;
  const bh = 11;
  ctx.fillStyle = p.bubbleBorder;
  ctx.fillRect(bx + 1, by, bw - 2, 1);
  ctx.fillRect(bx + 1, by + bh - 1, bw - 2, 1);
  ctx.fillRect(bx, by + 1, 1, bh - 2);
  ctx.fillRect(bx + bw - 1, by + 1, 1, bh - 2);
  ctx.fillStyle = p.bubbleBg;
  ctx.fillRect(bx + 1, by + 1, bw - 2, bh - 2);

  // Tail
  const tx = tailSide === 'left' ? bx + 4 : tailSide === 'right' ? bx + bw - 7 : bx + 8;
  ctx.fillStyle = p.bubbleBorder;
  ctx.fillRect(tx, by + bh, 3, 2);
  ctx.fillStyle = p.bubbleBg;
  ctx.fillRect(tx + 1, by + bh - 1, 2, 2);

  // 3 animated typing dots
  for (let i = 0; i < 3; i++) {
    const activeDot = i === dotStep % 3;
    ctx.fillStyle = activeDot ? accentColor : p.bubbleBorder;
    ctx.fillRect(bx + 4 + i * 5, by + (activeDot ? 4 : 5), 2, 2);
  }
}

function renderExecutionScene(
  ctx: CanvasRenderingContext2D,
  frame: number,
  active: boolean,
  dark: boolean,
): void {
  const p = getPalette(dark, active);
  const px = (x: number, y: number, w: number, h: number, color: string) => {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  };

  const t = frame / TOTAL_FRAMES;
  const animStep = Math.floor(frame / 3) % 4;

  // Wall & checkered floor
  px(0, 0, CANVAS_W, 44, p.wall);
  px(0, 44, CANVAS_W, 3, p.wallTrim);
  for (let y = 47; y < CANVAS_H; y += 12) {
    for (let x = 0; x < CANVAS_W; x += 12) {
      const alt = ((x / 12) + ((y - 47) / 12)) % 2 === 0;
      px(x, y, 12, 12, alt ? p.floorA : p.floorB);
    }
  }

  // Left sunlit window
  px(14, 8, 30, 24, p.windowFrame);
  px(16, 10, 12, 9, p.windowGlass);
  px(30, 10, 12, 9, p.windowGlass);
  px(16, 21, 12, 9, p.windowGlass);
  px(30, 21, 12, 9, p.windowGlass);

  // Command whiteboard / task board
  px(76, 6, 104, 34, p.boardFrame);
  px(79, 9, 98, 28, p.boardBg);
  // Task rows on board
  px(85, 14, 30, 3, '#E8906C');
  px(85, 20, 44, 2, '#94A3B8');
  px(85, 26, 26, 2, '#64748B');
  // Animated kanban progress chips
  const chipCols = ['#22C55E', '#38BDF8', '#F59E0B'];
  chipCols.forEach((col, i) => {
    const lit = (Math.floor(frame / 6) + i) % 3 === 0;
    px(142 + i * 11, 14, 8, 5, lit ? col : dark ? '#334155' : '#3C5A4F');
  });
  px(142, 23, 28, 2, '#4ADE80');
  px(142, 28, 20, 2, '#60A5FA');

  // Potted office plant (positioned left of top-right radio circle)
  px(196, 33, 12, 11, p.potTerracotta);
  px(195, 31, 14, 3, '#A25338');
  px(198, 22, 8, 9, p.leafDark);
  px(194, 25, 5, 6, p.leafLight);
  px(205, 24, 5, 6, p.leafLight);
  px(200, 18, 4, 5, p.leafLight);

  // Carpet beneath commander
  px(88, 56, 80, 20, p.carpetOuter);
  px(92, 59, 72, 14, p.carpetInner);

  // Dotted dispatch paths from lead to 3 agent desks
  const targets = [46, 128, 210];
  targets.forEach((tx, idx) => {
    const steps = 6;
    for (let s = 1; s < steps; s++) {
      const f = s / steps;
      const sx = 128 + (tx - 128) * f;
      const sy = 64 + (86 - 64) * f;
      px(sx - 1, sy, 2, 2, p.wallTrim);
    }
    // Traveling task packet
    const phase = (t * 2 + idx * 0.33) % 1;
    const kx = 128 + (tx - 128) * phase;
    const ky = 64 + (86 - 64) * phase;
    const packetColor = idx === 0 ? '#D77757' : idx === 1 ? '#4F78F6' : '#4387F7';
    px(kx - 2, ky - 2, 4, 4, packetColor);
    px(kx - 1, ky - 1, 2, 2, '#FFFFFF');
  });

  // Project Lead sprite matching canonical `pixel-lead` avatar
  drawSprite(ctx, 'pixel-lead', 'idle', animStep, 104, 24);

  // Bottom 3 agent workstations: Claude, Codex (GPT), Gemini
  const stations: Array<{ x: number; kind: ModelFamily; accent: string; codeColor: string }> = [
    { x: 22, kind: 'claude', accent: '#D77757', codeColor: '#FDBA74' },
    { x: 104, kind: 'codex', accent: '#4F78F6', codeColor: '#86E7F1' },
    { x: 186, kind: 'gemini', accent: '#4387F7', codeColor: '#93C5FD' },
  ];

  stations.forEach((st, idx) => {
    // Refined 48×44 sprite seated cleanly behind workstation (desk provides laptop/monitor)
    const bobOffset = active && ((frame + idx * 4) % 8 < 4) ? -1 : 0;
    drawSprite(ctx, st.kind, 'idle', (animStep + idx) % 4, st.x, 79 + bobOffset);

    // Wooden desk overlapping sprite feet (same seated baseline convention as team-office)
    const dx = st.x - 6;
    const dy = 114;
    px(dx, dy, 60, 7, p.deskTop);
    px(dx, dy + 7, 60, 2, p.deskEdge);
    px(dx + 2, dy + 9, 56, 13, p.deskFront);
    px(dx + 3, dy + 22, 5, 7, p.deskLeg);
    px(dx + 52, dy + 22, 5, 7, p.deskLeg);

    // Compact angled workstation monitor on right side of desk (never obscures sprite face)
    const mx = dx + 38;
    const my = dy - 9;
    px(mx, my, 18, 13, p.monitorFrame);
    px(mx + 2, my + 2, 14, 9, p.monitorScreen);
    px(mx + 7, my + 13, 4, 2, p.monitorFrame);
    px(mx + 5, my + 15, 8, 1, p.monitorFrame);
    // Animated typing code lines on monitor
    const lineW = 4 + ((frame + idx * 5) % 8);
    px(mx + 4, my + 4, lineW, 2, st.codeColor);
    px(mx + 4, my + 7, 5 + ((frame + idx * 3) % 6), 2, st.accent);

    // Keyboard & coffee mug on desk
    px(dx + 14, dy + 2, 18, 3, dark ? '#334155' : '#E5E7EB');
    px(dx + 5, dy + 1, 5, 4, st.accent);
    px(dx + 6, dy + 2, 3, 2, '#FFFFFF');

    // Delivery checkmark badge on active completion pulse
    if (idx === 2 && ((frame + 10) % 24 < 10)) {
      px(st.x + 36, 72, 14, 11, p.bubbleBg);
      px(st.x + 36, 72, 14, 1, dark ? '#166534' : '#86EFAC');
      px(st.x + 36, 82, 14, 1, dark ? '#166534' : '#86EFAC');
      px(st.x + 36, 72, 1, 11, dark ? '#166534' : '#86EFAC');
      px(st.x + 49, 72, 1, 11, dark ? '#166534' : '#86EFAC');
      px(st.x + 40, 77, 2, 2, '#22C55E');
      px(st.x + 42, 79, 2, 2, '#22C55E');
      px(st.x + 44, 77, 2, 2, '#22C55E');
      px(st.x + 46, 75, 2, 2, '#22C55E');
    }
  });
}

function renderRoundtableScene(
  ctx: CanvasRenderingContext2D,
  frame: number,
  active: boolean,
  dark: boolean,
): void {
  const p = getPalette(dark, active);
  const px = (x: number, y: number, w: number, h: number, color: string) => {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  };

  const animStep = Math.floor(frame / 3) % 4;
  // Active speaker rotates smoothly around the 4 advisors: 0=Claude, 1=Gemini, 2=GPT, 3=DeepSeek
  const speaker = Math.floor(frame / 12) % 4;
  const subProgress = (frame % 12) / 12;

  // Conference room wall & warm checkered floor
  px(0, 0, CANVAS_W, 38, p.wall);
  px(0, 38, CANVAS_W, 3, p.wallTrim);
  for (let y = 41; y < CANVAS_H; y += 12) {
    for (let x = 0; x < CANVAS_W; x += 12) {
      const alt = ((x / 12) + ((y - 41) / 12)) % 2 === 0;
      px(x, y, 12, 12, alt ? p.floorA : p.floorB);
    }
  }

  // Left & mid-right framed wall art (kept clear of top-right selection badge)
  px(16, 8, 34, 21, p.frameOuter);
  px(18, 10, 30, 17, p.frameInner);
  px(22, 14, 18, 3, '#D77757');
  px(22, 19, 12, 3, '#94A3B8');
  px(38, 19, 6, 4, '#10A37F');

  px(168, 8, 34, 21, p.frameOuter);
  px(170, 10, 30, 17, p.frameInner);
  px(174, 14, 7, 9, '#4387F7');
  px(183, 16, 7, 7, '#4D8FE8');
  px(192, 13, 4, 10, '#F6CF52');

  // Large rounded warm rug beneath the roundtable
  px(52, 50, 152, 86, p.carpetOuter);
  px(44, 58, 168, 70, p.carpetOuter);
  px(58, 56, 140, 74, p.carpetInner);
  px(50, 64, 156, 58, p.carpetInner);

  const speakerHop = [0, -1, -2, -1][animStep];

  // North advisor: Claude (warm coral 4-legged pixel sprite, behind table north edge)
  drawSprite(ctx, 'claude', 'idle', animStep, 104, 27 + (speaker === 0 ? speakerHop : 0));

  // West advisor: DeepSeek (spouting blue whale pixel sprite)
  drawSprite(ctx, 'deepseek', 'idle', (animStep + 1) % 4, 30, 62 + (speaker === 3 ? speakerHop : 0));

  // East advisor: Gemini (4-color Google concave star pixel sprite)
  drawSprite(ctx, 'gemini', 'idle', (animStep + 2) % 4, 178, 62 + (speaker === 1 ? speakerHop : 0));

  // Central octagonal wooden roundtable
  const tx = 84;
  const ty = 66;
  const tw = 88;
  const th = 44;
  // Table shadow
  px(tx + 8, ty + th, tw - 16, 5, dark ? '#1B1815' : '#DDD4C6');
  // Rim & top wood surface
  px(tx + 8, ty, tw - 16, th, p.tableRim);
  px(tx + 2, ty + 6, tw - 4, th - 12, p.tableRim);
  px(tx, ty + 11, tw, th - 22, p.tableRim);
  px(tx + 10, ty + 3, tw - 20, th - 6, p.tableTop);
  px(tx + 4, ty + 8, tw - 8, th - 16, p.tableTop);
  px(tx + 2, ty + 13, tw - 4, th - 26, p.tableTop);
  // Subtle wood grain highlight on top edge
  px(tx + 14, ty + 5, tw - 28, 3, p.tableHi);
  px(tx + 12, ty + 10, 18, 2, p.tableHi);
  // Table legs peeking underneath
  px(tx + 14, ty + th - 2, 6, 7, p.tableLeg);
  px(tx + tw - 20, ty + th - 2, 6, 7, p.tableLeg);

  // Discussion artifacts on the table: notes & central glowing consensus hub
  px(tx + 14, ty + 18, 12, 8, '#FAF7F0');
  px(tx + 16, ty + 20, 7, 2, '#94A3B8');
  px(tx + tw - 26, ty + 18, 12, 8, '#FAF7F0');
  px(tx + tw - 24, ty + 20, 7, 2, '#94A3B8');

  // Center crystal / consensus beacon pulsing in speaker's brand color
  const speakerColors = ['#D77757', '#4387F7', '#4F78F6', '#4D8FE8'];
  const activeColor = speakerColors[speaker];
  px(122, 82, 12, 12, dark ? '#3B3027' : '#A67C55');
  px(124, 84, 8, 8, activeColor);
  px(126, 86, 4, 4, '#FFFFFF');

  // Traveling idea spark from current speaker to center beacon
  const speakerOrigins: ReadonlyArray<readonly [number, number]> = [
    [128, 62],  // Claude (North)
    [182, 88],  // Gemini (East)
    [128, 114], // Codex (South)
    [74, 88],   // DeepSeek (West)
  ];
  const [ox, oy] = speakerOrigins[speaker];
  const sx = ox + (128 - ox) * subProgress;
  const sy = oy + (88 - oy) * subProgress;
  px(sx - 2, sy - 2, 5, 5, activeColor);
  px(sx - 1, sy - 1, 3, 3, '#FFFFFF');

  // South advisor: Codex / OpenAI native blue robot sprite, in front of south edge
  drawSprite(ctx, 'codex', 'idle', (animStep + 3) % 4, 104, 102 + (speaker === 2 ? speakerHop : 0));

  // Crisp speech bubble next to active speaker
  const dotStep = Math.floor(frame / 3) % 3;
  if (speaker === 0) {
    drawSpeechBubble(ctx, 146, 26, p, '#D77757', dotStep, 'left');
  } else if (speaker === 1) {
    drawSpeechBubble(ctx, 192, 46, p, '#4387F7', dotStep, 'center');
  } else if (speaker === 2) {
    drawSpeechBubble(ctx, 149, 108, p, '#4F78F6', dotStep, 'left');
  } else {
    drawSpeechBubble(ctx, 20, 46, p, '#4D8FE8', dotStep, 'right');
  }
}

export const TemplatePixelScene = memo(function TemplatePixelScene({
  scene,
  active,
  className = '',
}: TemplatePixelSceneProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const frameRef = useRef(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = CANVAS_W;
    canvas.height = CANVAS_H;

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      return;
    }
    if (!ctx) return;

    const draw = () => {
      if (!ctx) return;
      ctx.imageSmoothingEnabled = false;
      const isDark = document.documentElement.classList.contains('dark');
      if (scene === 'project-execution') {
        renderExecutionScene(ctx, frameRef.current, active, isDark);
      } else {
        renderRoundtableScene(ctx, frameRef.current, active, isDark);
      }
    };

    draw();

    const reducedMotionQuery = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;
    const reducedMotion = reducedMotionQuery?.matches ?? false;

    const themeObserver = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => draw())
      : null;
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });

    const intervalMs = active ? ACTIVE_FRAME_MS : IDLE_FRAME_MS;
    const timer = reducedMotion
      ? null
      : window.setInterval(() => {
          frameRef.current = (frameRef.current + 1) % TOTAL_FRAMES;
          draw();
        }, intervalMs);

    return () => {
      if (timer !== null) window.clearInterval(timer);
      themeObserver?.disconnect();
    };
  }, [active, scene]);

  return (
    <canvas
      ref={canvasRef}
      width={CANVAS_W}
      height={CANVAS_H}
      aria-hidden="true"
      data-template-pixel-scene={scene}
      data-scene-active={active ? 'true' : 'false'}
      style={{ imageRendering: 'pixelated' }}
      className={`block aspect-[128/76] w-full ${className}`}
    />
  );
});

export default TemplatePixelScene;
