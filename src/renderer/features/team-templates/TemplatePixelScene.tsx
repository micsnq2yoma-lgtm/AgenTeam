/**
 * Crisp pixel-art animated stage for built-in AgenTeam templates:
 *   - 'project-execution': Team Lead commanding at whiteboard + 3 agent desks below
 *   - 'advisory-team': 4 agents seated around a wooden roundtable discussing in turns
 *
 * Supports light & dark themes, respects `prefers-reduced-motion`, and cleans up
 * all timers/observers on unmount.
 */

import { memo, useEffect, useRef } from 'react';
import type { TeamTemplateId } from './builtinTemplates';

interface TemplatePixelSceneProps {
  scene: TeamTemplateId;
  active: boolean;
  className?: string;
}

const CANVAS_W = 128;
const CANVAS_H = 76;
const TOTAL_FRAMES = 48;
const ACTIVE_FRAME_MS = 95;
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
  boardTray: string;
  frameOuter: string;
  frameInner: string;
  deskTop: string;
  deskFront: string;
  deskLeg: string;
  chair: string;
  monitorFrame: string;
  monitorScreen: string;
  shadow: string;
  routeDot: string;
  bubbleBg: string;
  bubbleBorder: string;
  tableRim: string;
  tableTop: string;
  tableHighlight: string;
  tablePedestal: string;
  tableFoot: string;
  docBg: string;
  centerIdleOuter: string;
}

function getPalette(dark: boolean, active: boolean): ScenePalette {
  if (dark) {
    return {
      wall: active ? '#27231F' : '#23201D',
      wallTrim: '#3C352E',
      floorA: active ? '#201D1A' : '#1D1B18',
      floorB: active ? '#26221E' : '#221F1C',
      carpetOuter: active ? '#352B23' : '#2D2722',
      carpetInner: active ? '#3E3228' : '#332C26',
      windowFrame: '#4A4239',
      windowGlass: '#263847',
      boardFrame: '#6E5A44',
      boardBg: '#192E28',
      boardTray: '#534333',
      frameOuter: '#4A4239',
      frameInner: '#2F2A25',
      deskTop: '#7D6D5D',
      deskFront: '#38332E',
      deskLeg: '#1C1917',
      chair: '#524D47',
      monitorFrame: '#18181B',
      monitorScreen: active ? '#0F172A' : '#1E293B',
      shadow: 'rgba(0,0,0,0.34)',
      routeDot: 'rgba(232,126,90,0.42)',
      bubbleBg: '#2F2B27',
      bubbleBorder: '#575049',
      tableRim: '#8C6542',
      tableTop: '#A47952',
      tableHighlight: '#BA8F68',
      tablePedestal: '#5E442E',
      tableFoot: '#473322',
      docBg: '#D6D0C7',
      centerIdleOuter: '#5C4A3A',
    };
  }
  return {
    wall: active ? '#F5EFE6' : '#F2EFEA',
    wallTrim: '#DDD4C6',
    floorA: active ? '#FAF7F1' : '#F7F5F0',
    floorB: active ? '#F2ECE1' : '#EFECE6',
    carpetOuter: active ? '#EFE1D4' : '#EAE4DC',
    carpetInner: active ? '#F7EDE3' : '#F2EEE8',
    windowFrame: '#DFD7CA',
    windowGlass: '#E9F2F7',
    boardFrame: '#8C765C',
    boardBg: '#233B34',
    boardTray: '#6E5A44',
    frameOuter: '#D8CFC2',
    frameInner: '#FAF8F4',
    deskTop: '#C8B9A6',
    deskFront: '#44403C',
    deskLeg: '#292524',
    chair: '#57534E',
    monitorFrame: '#27272A',
    monitorScreen: active ? '#1E293B' : '#334155',
    shadow: 'rgba(60,48,36,0.16)',
    routeDot: 'rgba(200,103,71,0.28)',
    bubbleBg: '#FFFFFF',
    bubbleBorder: '#D6CEC2',
    tableRim: '#B5885E',
    tableTop: '#CDA074',
    tableHighlight: '#DDB48B',
    tablePedestal: '#7C5D41',
    tableFoot: '#644931',
    docBg: '#FAF8F4',
    centerIdleOuter: '#E7D5C0',
  };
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

  // Studio wall & checkered floor
  px(0, 0, CANVAS_W, 28, p.wall);
  px(0, 28, CANVAS_W, 2, p.wallTrim);
  for (let y = 30; y < CANVAS_H; y += 6) {
    for (let x = 0; x < CANVAS_W; x += 6) {
      const alt = ((x / 6) + (y / 6)) % 2 === 0;
      px(x, y, 6, 6, alt ? p.floorA : p.floorB);
    }
  }

  // Left window
  px(6, 5, 16, 13, p.windowFrame);
  px(7, 6, 14, 11, p.windowGlass);
  px(13, 6, 2, 11, p.windowFrame);
  px(7, 11, 14, 1, p.windowFrame);

  // Right wall plant
  px(112, 20, 6, 6, '#C87D55');
  px(111, 19, 8, 2, '#B66B44');
  px(113, 14, 4, 5, '#4A9E62');
  px(111, 16, 3, 3, '#3D8853');
  px(116, 15, 3, 4, '#5CB474');

  // Command Whiteboard
  px(38, 4, 52, 20, p.boardFrame);
  px(39, 5, 50, 18, p.boardBg);
  const step = Math.floor(t * 6);
  px(43, 8, 16, 2, '#E9E2D0');
  px(43, 12, 22, 2, '#9EC5B3');
  px(43, 16, 14, 2, '#9EC5B3');
  px(70, 8, 4, 3, step >= 1 ? '#4ADE80' : '#F59E0B');
  px(76, 8, 4, 3, step >= 3 ? '#4ADE80' : '#F59E0B');
  px(82, 8, 4, 3, step >= 5 ? '#4ADE80' : '#F59E0B');
  px(41, 23, 46, 1, p.boardTray);

  // Lead platform rug
  px(49, 29, 30, 8, p.carpetOuter);
  px(50, 30, 28, 6, p.carpetInner);

  // Team Lead commanding with baton
  const leadBob = Math.sin(t * Math.PI * 4) > 0.4 ? -1 : 0;
  const lx = 60;
  const ly = 19 + leadBob;
  px(59, 34, 10, 2, p.shadow);
  px(lx + 1, ly + 8, 6, 6, '#C86747');
  px(lx + 3, ly + 8, 2, 5, '#FDFCF9');
  px(lx + 2, ly + 14, 2, 2, '#3A3530');
  px(lx + 5, ly + 14, 2, 2, '#3A3530');
  px(lx, ly + 1, 8, 7, '#F3C5A2');
  px(lx, ly, 8, 2, '#3B2F2A');
  px(lx + 2, ly + 4, 1, 2, '#241E1B');
  px(lx + 5, ly + 4, 1, 2, '#241E1B');

  const wave = Math.round(Math.sin(t * Math.PI * 4) * 2);
  px(lx + 7, ly + 8 - Math.max(0, wave), 3, 2, '#C86747');
  px(lx + 9, ly + 6 - wave, 2, 1, '#EAB308');
  px(lx + 11, ly + 5 - wave, 2, 1, '#FACC15');
  if (active && frame % 7 < 4) {
    px(lx + 3, ly - 4, 2, 2, '#F59E0B');
    px(lx + 2, ly - 3, 4, 1, '#FDE047');
  }

  // Flying command packets from Lead -> 3 desks
  const desks: ReadonlyArray<{ x: number; kind: 'claude' | 'gemini' | 'deepseek' }> = [
    { x: 18, kind: 'claude' },
    { x: 56, kind: 'gemini' },
    { x: 94, kind: 'deepseek' },
  ];

  desks.forEach((d, idx) => {
    const startX = 64;
    const startY = 35;
    const endX = d.x + 8;
    const endY = 50;
    for (let s = 1; s <= 5; s++) {
      const f = s / 6;
      px(startX + (endX - startX) * f, startY + (endY - startY) * f, 1, 1, p.routeDot);
    }
    const phase = (t * 2 + idx * 0.33) % 1;
    if (active && phase < 0.65) {
      const f = phase / 0.65;
      const sx = startX + (endX - startX) * f;
      const sy = startY + (endY - startY) * f - Math.sin(f * Math.PI) * 3;
      px(sx - 1, sy - 1, 3, 3, '#F59E0B');
      px(sx, sy, 1, 1, '#FFFBEB');
    }
  });

  // 3 executor agents at desks
  desks.forEach((d, idx) => {
    const dx = d.x;
    const dy = 48;
    const typing = (frame + idx * 3) % 4 < 2;
    const donePulse = (t + idx * 0.33) % 1 > 0.72;

    px(dx + 4, dy + 1, 8, 9, p.chair);
    const bob = typing ? 0 : 1;
    if (d.kind === 'claude') {
      px(dx + 4, dy + 1 + bob, 8, 7, '#D97757');
      px(dx + 5, dy + 2 + bob, 6, 4, '#E89578');
      px(dx + 5, dy + 4 + bob, 1, 1, '#292524');
      px(dx + 10, dy + 4 + bob, 1, 1, '#292524');
    } else if (d.kind === 'gemini') {
      px(dx + 4, dy + 1 + bob, 8, 7, '#4285F4');
      px(dx + 6, dy + bob, 4, 2, '#EA4335');
      px(dx + 3, dy + 3 + bob, 2, 2, '#FBBC04');
      px(dx + 11, dy + 3 + bob, 2, 2, '#34A853');
      px(dx + 6, dy + 4 + bob, 1, 1, '#1E293B');
      px(dx + 9, dy + 4 + bob, 1, 1, '#1E293B');
    } else {
      px(dx + 3, dy + 2 + bob, 10, 6, '#3B66F5');
      px(dx + 5, dy + 5 + bob, 6, 3, '#DBEAFE');
      px(dx + 12, dy + 1 + bob, 2, 3, '#2563EB');
      px(dx + 5, dy + 4 + bob, 1, 1, '#0F172A');
      if (active && typing) {
        px(dx + 7, dy - 1, 1, 2, '#93C5FD');
        px(dx + 6, dy - 2, 3, 1, '#93C5FD');
      }
    }

    // Desk
    px(dx, dy + 9, 16, 4, p.deskTop);
    px(dx, dy + 13, 16, 5, p.deskFront);
    px(dx + 1, dy + 18, 2, 3, p.deskLeg);
    px(dx + 13, dy + 18, 2, 3, p.deskLeg);

    // Monitor with scrolling code lines
    px(dx + 3, dy + 6, 9, 6, p.monitorFrame);
    px(dx + 4, dy + 7, 7, 4, p.monitorScreen);
    if (active) {
      px(dx + 5, dy + 8, typing ? 5 : 3, 1, '#38BDF8');
      px(dx + 5, dy + 10, typing ? 3 : 5, 1, '#4ADE80');
    }

    // Desk LED
    px(dx + 7, dy + 15, 2, 2, donePulse ? '#22C55E' : '#F59E0B');

    // Done checkmark bubble
    if (active && donePulse) {
      px(dx + 11, dy - 5, 7, 6, p.bubbleBg);
      px(dx + 11, dy - 5, 7, 1, dark ? '#166534' : '#BBF7D0');
      px(dx + 11, dy, 7, 1, dark ? '#166534' : '#BBF7D0');
      px(dx + 13, dy - 2, 1, 1, '#22C55E');
      px(dx + 14, dy - 1, 1, 1, '#22C55E');
      px(dx + 15, dy - 2, 1, 1, '#22C55E');
      px(dx + 16, dy - 3, 1, 1, '#22C55E');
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

  const t = frame / TOTAL_FRAMES;

  // Conference room wall & checkered floor
  px(0, 0, CANVAS_W, 20, p.wall);
  px(0, 20, CANVAS_W, 2, p.wallTrim);
  for (let y = 22; y < CANVAS_H; y += 6) {
    for (let x = 0; x < CANVAS_W; x += 6) {
      const alt = ((x / 6) + (y / 6)) % 2 === 0;
      px(x, y, 6, 6, alt ? p.floorA : p.floorB);
    }
  }

  // Rug under roundtable
  px(36, 28, 56, 38, p.carpetOuter);
  px(32, 33, 64, 28, p.carpetOuter);
  px(40, 31, 48, 32, p.carpetInner);

  // Decorative wall frames
  px(10, 5, 18, 11, p.frameOuter);
  px(11, 6, 16, 9, p.frameInner);
  px(13, 8, 12, 2, '#C86747');
  px(13, 11, 8, 2, '#94A3B8');

  px(82, 5, 18, 11, p.frameOuter);
  px(83, 6, 16, 9, p.frameInner);
  px(85, 8, 5, 5, '#4285F4');
  px(92, 9, 5, 4, '#22C55E');

  // 4-phase clockwise speaking turns + central consensus flash
  const speaker = Math.floor(t * 4) % 4;
  const sub = (t * 4) % 1;
  const consensus = active && frame % 14 >= 10;

  const drawAdvisor = (
    x: number,
    y: number,
    kind: 'claude' | 'gemini' | 'openai' | 'deepseek',
    speaking: boolean,
  ) => {
    const bob = speaking && frame % 4 < 2 ? -1 : 0;
    const yy = y + bob;
    px(x + 1, y + 12, 10, 2, p.shadow);
    px(x + 2, yy + 8, 8, 4, p.chair);
    if (kind === 'claude') {
      px(x + 1, yy + 1, 10, 8, '#D97757');
      px(x + 3, yy + 2, 6, 5, '#F2B299');
      px(x + 3, yy + 4, 1, 2, '#292524');
      px(x + 8, yy + 4, 1, 2, '#292524');
    } else if (kind === 'gemini') {
      px(x + 1, yy + 1, 10, 8, '#4285F4');
      px(x + 4, yy, 4, 2, '#EA4335');
      px(x, yy + 4, 2, 2, '#FBBC04');
      px(x + 10, yy + 4, 2, 2, '#34A853');
      px(x + 4, yy + 4, 1, 2, '#0F172A');
      px(x + 7, yy + 4, 1, 2, '#0F172A');
    } else if (kind === 'openai') {
      px(x + 1, yy + 1, 10, 8, '#27272A');
      px(x + 3, yy + 2, 6, 5, '#F4F4F5');
      px(x + 4, yy + 4, 1, 2, '#18181B');
      px(x + 7, yy + 4, 1, 2, '#18181B');
    } else {
      px(x + 1, yy + 2, 10, 7, '#3B66F5');
      px(x + 3, yy + 5, 6, 4, '#DBEAFE');
      px(x + 4, yy + 4, 1, 2, '#0F172A');
      px(x + 7, yy + 4, 1, 2, '#0F172A');
    }

    if (active && speaking) {
      const bx = x + 1;
      const by = yy - 10;
      px(bx, by, 12, 7, p.bubbleBg);
      px(bx + 1, by - 1, 10, 1, p.bubbleBorder);
      px(bx + 1, by + 7, 10, 1, p.bubbleBorder);
      px(bx - 1, by + 1, 1, 5, p.bubbleBorder);
      px(bx + 12, by + 1, 1, 5, p.bubbleBorder);
      px(bx + 4, by + 8, 2, 1, p.bubbleBg);
      if (sub < 0.55) {
        const dotCount = 1 + (frame % 3);
        for (let d = 0; d < dotCount; d++) {
          px(bx + 2 + d * 3, by + 3, 2, 2, '#C86747');
        }
      } else {
        px(bx + 5, by + 1, 2, 3, '#F59E0B');
        px(bx + 4, by + 2, 4, 2, '#FACC15');
        px(bx + 5, by + 5, 2, 1, '#78716C');
      }
    }
  };

  drawAdvisor(58, 16, 'claude', speaker === 0);
  drawAdvisor(22, 36, 'deepseek', speaker === 3);
  drawAdvisor(94, 36, 'gemini', speaker === 1);

  // Wooden pixel roundtable
  px(44, 53, 40, 6, p.shadow);
  px(58, 52, 12, 6, p.tablePedestal);
  px(55, 57, 18, 2, p.tableFoot);
  px(46, 33, 36, 20, p.tableRim);
  px(42, 36, 44, 14, p.tableRim);
  px(47, 34, 34, 17, p.tableTop);
  px(44, 37, 40, 11, p.tableTop);
  px(49, 35, 30, 2, p.tableHighlight);

  // Table documents
  px(48, 41, 6, 4, p.docBg);
  px(49, 42, 4, 1, '#94A3B8');
  px(74, 41, 6, 4, p.docBg);
  px(75, 42, 4, 1, '#94A3B8');

  // Central consensus beacon
  if (consensus) {
    px(60, 39, 8, 6, '#FEF3C7');
    px(61, 38, 6, 8, '#FDE68A');
    px(62, 40, 4, 4, '#F59E0B');
    px(63, 41, 2, 2, '#FFFBEB');
  } else {
    px(61, 40, 6, 4, p.centerIdleOuter);
    px(62, 41, 4, 2, '#C86747');
  }

  // Idea spark traveling from speaker toward center
  if (active && sub > 0.3 && sub < 0.85) {
    const origins: ReadonlyArray<readonly [number, number]> = [
      [64, 28],
      [94, 42],
      [64, 60],
      [34, 42],
    ];
    const [ox, oy] = origins[speaker];
    const progress = (sub - 0.3) / 0.55;
    const sx = ox + (64 - ox) * progress;
    const sy = oy + (42 - oy) * progress;
    px(sx - 1, sy - 1, 2, 2, '#F59E0B');
  }

  drawAdvisor(58, 56, 'openai', speaker === 2);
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
