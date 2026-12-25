import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';

import type { MeetingTeamDirectoryEntry } from '../../../shared/meetingMentions';
import courtSceneWideUrl from './assets/court-scene-wide.png';
import emperor1Url from './assets/emperor-1.png';
import emperor2Url from './assets/emperor-2.png';
import eunuch1Url from './assets/eunuch-1.png';
import eunuch2Url from './assets/eunuch-2.png';
import minister1Url from './assets/minister-1.png';
import minister2Url from './assets/minister-2.png';

const SCENE_W = 330;
const SCENE_H = 113;
const EMPEROR_W = 15;
const EMPEROR_H = 19;
const EUNUCH_W = 19;
const EUNUCH_H = 16;
const MINISTER_W = 14;
const MINISTER_H = 18;
const CHAR_SCALE = 1.35;
const RENDER_ZOOM = 3;
const STAGE_HEIGHT_STORAGE_KEY = 'agenteam:meetingStageHeightPx';
const MIN_STAGE_HEIGHT_PX = 160;
const MAX_STAGE_VIEWPORT_RATIO = 0.68;
const STAGE_CROP_VERTICAL_BIAS = 0.44;

function loadStoredStageHeight(): number | null {
  try {
    const raw = window.localStorage.getItem(STAGE_HEIGHT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < MIN_STAGE_HEIGHT_PX) return null;
    return Math.round(parsed);
  } catch {
    return null;
  }
}

function saveStoredStageHeight(heightPx: number | null): void {
  try {
    if (heightPx === null) {
      window.localStorage.removeItem(STAGE_HEIGHT_STORAGE_KEY);
    } else {
      window.localStorage.setItem(STAGE_HEIGHT_STORAGE_KEY, String(Math.round(heightPx)));
    }
  } catch {
    // Ignore storage errors in restricted environments
  }
}

export interface CourtMinisterLayout {
  team: MeetingTeamDirectoryEntry;
  idx: number;
  x: number;
  y: number;
  w: number;
  h: number;
  isSpeaking: boolean;
}

export interface CourtStageLayout {
  sw: number;
  sh: number;
  emperor: { x: number; y: number; w: number; h: number };
  eunuch: { x: number; y: number; w: number; h: number };
  ministers: CourtMinisterLayout[];
}

export function computeCourtStageLayout(
  visibleTeams: readonly MeetingTeamDirectoryEntry[],
  speakingTeamIds: ReadonlySet<string>,
): CourtStageLayout {
  const ew = EMPEROR_W * CHAR_SCALE;
  const eh = EMPEROR_H * CHAR_SCALE;
  const uw = EUNUCH_W * CHAR_SCALE;
  const uh = EUNUCH_H * CHAR_SCALE;
  const mw = MINISTER_W * CHAR_SCALE;
  const mh = MINISTER_H * CHAR_SCALE;

  const emperor = { x: 41 - ew / 2, y: 57 - eh, w: ew, h: eh };
  const eunuch = { x: 62 - uw / 2, y: 89 - uh, w: uw, h: uh };

  const hallLeft = 92;
  const hallRight = SCENE_W - 14;
  const hallW = hallRight - hallLeft;
  const twoRows = visibleTeams.length > 5;
  const topCount = twoRows ? Math.ceil(visibleTeams.length / 2) : visibleTeams.length;
  const botCount = twoRows ? visibleTeams.length - topCount : 0;

  const ministers: CourtMinisterLayout[] = visibleTeams.map((team, idx) => {
    const isBot = twoRows && idx >= topCount;
    const rIdx = isBot ? idx - topCount : idx;
    const rTot = isBot ? botCount : topCount;
    const slotW = hallW / Math.max(1, rTot);
    const baseX = hallLeft + slotW * (rIdx + 0.5) - mw / 2;
    const bottomY = twoRows ? (isBot ? 92 : 47) : 66;
    const isSpeaking = speakingTeamIds.has(team.agentId);
    return {
      team,
      idx,
      x: Math.max(hallLeft - 4, baseX + (isSpeaking ? -4 : 0)),
      y: bottomY - mh,
      w: mw,
      h: mh,
      isSpeaking,
    };
  });

  return { sw: SCENE_W, sh: SCENE_H, emperor, eunuch, ministers };
}

interface LoadedSprites {
  sceneWide: HTMLImageElement;
  emperor: [HTMLImageElement, HTMLImageElement];
  eunuch: [HTMLImageElement, HTMLImageElement];
  minister: [HTMLImageElement, HTMLImageElement];
}

function loadSprite(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

function drawSpeechBubble(
  ctx: CanvasRenderingContext2D,
  cx: number,
  topY: number,
  zoom: number,
  frameIdx: number,
) {
  const bw = 16 * zoom;
  const bh = 9 * zoom;
  const bx = Math.round(cx - bw / 2);
  const by = Math.max(2 * zoom, Math.round(topY - bh - 3 * zoom));
  ctx.fillStyle = '#fffaf2';
  ctx.fillRect(bx, by, bw, bh);
  ctx.strokeStyle = '#2c2925';
  ctx.lineWidth = Math.max(1, Math.round(zoom * 0.7));
  ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
  const dy = by + Math.round(bh / 2) - Math.round(zoom / 2);
  for (let d = 0; d < 3; d++) {
    ctx.fillStyle = (frameIdx + d) % 2 === 0 ? '#b85c38' : '#8f887e';
    ctx.fillRect(bx + (3 + d * 4) * zoom, dy, 2 * zoom, 2 * zoom);
  }
}

interface CourtPlaqueProps {
  label: string;
  cx: number;
  topY: number;
  sw: number;
  sh: number;
  testId: string;
  title?: string;
  ariaLabel?: string;
  onClick?: () => void;
}

const CourtPlaque = memo(function CourtPlaque({
  label,
  cx,
  topY,
  sw,
  sh,
  testId,
  title,
  ariaLabel,
  onClick,
}: CourtPlaqueProps) {
  const vpRef = useRef<HTMLSpanElement | null>(null);
  const trackRef = useRef<HTMLSpanElement | null>(null);
  const [marquee, setMarquee] = useState<{ overflowing: boolean; shift: string; dur: string }>({
    overflowing: false,
    shift: '0px',
    dur: '3s',
  });

  useEffect(() => {
    const measure = () => {
      const vp = vpRef.current;
      const track = trackRef.current;
      if (!vp || !track) return;
      const iw = vp.clientWidth || 64;
      if (track.scrollWidth > iw + 1) {
        const shiftPx = -(track.scrollWidth - iw + 8);
        const durSec = Math.max(2.4, (track.scrollWidth - iw) / 18 + 1.6);
        setMarquee({
          overflowing: true,
          shift: `${shiftPx}px`,
          dur: `${durSec.toFixed(2)}s`,
        });
      } else {
        setMarquee((prev) => (prev.overflowing ? { overflowing: false, shift: '0px', dur: '3s' } : prev));
      }
    };
    const raf = window.requestAnimationFrame(measure);
    window.addEventListener('resize', measure);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && vpRef.current) {
      ro = new ResizeObserver(measure);
      ro.observe(vpRef.current);
    }
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', measure);
      ro?.disconnect();
    };
  }, [label]);

  const leftPct = `${((cx / sw) * 100).toFixed(3)}%`;
  const topPct = `${((topY / sh) * 100).toFixed(3)}%`;
  const style = {
    left: leftPct,
    top: topPct,
    ['--marquee-shift' as string]: marquee.shift,
    ['--marquee-dur' as string]: marquee.dur,
  };

  const inner = (
    <span ref={vpRef} className="meeting-court-plaque-vp">
      <span ref={trackRef} className="meeting-court-plaque-track">
        {label}
      </span>
    </span>
  );

  if (!onClick) {
    return (
      <div
        title={title}
        aria-label={ariaLabel ?? label}
        data-testid={testId}
        className={`meeting-court-plaque meeting-court-plaque--static${marquee.overflowing ? ' is-overflowing' : ''}`}
        style={style}
      >
        {inner}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={ariaLabel ?? label}
      data-testid={testId}
      className={`meeting-court-plaque${marquee.overflowing ? ' is-overflowing' : ''}`}
      style={style}
    >
      {inner}
    </button>
  );
});

export interface CourtMeetingStageProps {
  visibleTeams: readonly MeetingTeamDirectoryEntry[];
  speakingTeamIds: ReadonlySet<string>;
  mentionableTeamIds?: ReadonlySet<string>;
  eunuchThinking?: boolean;
  eunuchBoostTick?: number;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onSelectMinister: (team: MeetingTeamDirectoryEntry) => void;
  onSelectEunuch: () => void;
}

export const CourtMeetingStage = memo(function CourtMeetingStage({
  visibleTeams,
  speakingTeamIds,
  mentionableTeamIds,
  eunuchThinking = false,
  eunuchBoostTick = 0,
  collapsed,
  onToggleCollapsed,
  onSelectMinister,
  onSelectEunuch,
}: CourtMeetingStageProps) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const spritesRef = useRef<LoadedSprites | null>(null);
  const eunuchBoostUntilRef = useRef(0);
  const dragStateRef = useRef<{ startY: number; startHeight: number; naturalHeight: number } | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [spritesReady, setSpritesReady] = useState(false);

  useEffect(() => () => {
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
  }, []);
  const [frameWidth, setFrameWidth] = useState(0);
  const [customHeightPx, setCustomHeightPx] = useState<number | null>(() => loadStoredStageHeight());
  const [isResizing, setIsResizing] = useState(false);
  const customHeightRef = useRef<number | null>(customHeightPx);

  useEffect(() => {
    customHeightRef.current = customHeightPx;
  }, [customHeightPx]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const measure = () => {
      const w = frame.getBoundingClientRect().width;
      if (w > 0) setFrameWidth(w);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  const naturalHeightPx = frameWidth > 0 ? Math.round((frameWidth * SCENE_H) / SCENE_W) : 0;
  const maxHeightPx = useMemo(() => {
    const viewportCap = typeof window !== 'undefined' && window.innerHeight > 0
      ? Math.round(window.innerHeight * MAX_STAGE_VIEWPORT_RATIO)
      : 640;
    if (naturalHeightPx <= 0) return Math.max(MIN_STAGE_HEIGHT_PX, viewportCap);
    return Math.max(MIN_STAGE_HEIGHT_PX, Math.min(naturalHeightPx, viewportCap));
  }, [naturalHeightPx]);

  const clampedCustomHeightPx = customHeightPx !== null
    ? Math.max(MIN_STAGE_HEIGHT_PX, Math.min(customHeightPx, maxHeightPx))
    : null;

  const verticalCropOffsetPx =
    clampedCustomHeightPx !== null && naturalHeightPx > clampedCustomHeightPx
      ? Math.round((clampedCustomHeightPx - naturalHeightPx) * STAGE_CROP_VERTICAL_BIAS)
      : 0;

  const handleDividerPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (collapsed) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-testid="court-stage-fold-handle"]')) return;
      if (event.button !== 0) return;

      const frame = frameRef.current;
      const measuredRect = frame?.getBoundingClientRect();
      const measuredW = measuredRect?.width || frameWidth;
      const computedNaturalH = measuredW > 0
        ? Math.round((measuredW * SCENE_H) / SCENE_W)
        : Math.round(measuredRect?.height || 260);
      const startH = Math.round(
        measuredRect?.height && measuredRect.height > 0
          ? measuredRect.height
          : (customHeightRef.current ?? computedNaturalH),
      );

      dragStateRef.current = {
        startY: event.clientY,
        startHeight: startH,
        naturalHeight: computedNaturalH,
      };
      setIsResizing(true);
      event.preventDefault();

      const handleMove = (moveEvent: PointerEvent) => {
        const drag = dragStateRef.current;
        if (!drag) return;
        const viewportCap = window.innerHeight > 0
          ? Math.round(window.innerHeight * MAX_STAGE_VIEWPORT_RATIO)
          : 640;
        const maxH = Math.max(MIN_STAGE_HEIGHT_PX, Math.min(drag.naturalHeight, viewportCap));
        const nextH = Math.max(
          MIN_STAGE_HEIGHT_PX,
          Math.min(maxH, Math.round(drag.startHeight + (moveEvent.clientY - drag.startY))),
        );
        customHeightRef.current = nextH;
        setCustomHeightPx(nextH);
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', handleMove);
        window.removeEventListener('pointerup', handleUp);
        window.removeEventListener('pointercancel', handleUp);
      };

      const handleUp = () => {
        if (dragStateRef.current) {
          saveStoredStageHeight(customHeightRef.current);
          dragStateRef.current = null;
        }
        setIsResizing(false);
        cleanup();
        dragCleanupRef.current = null;
      };

      dragCleanupRef.current?.();
      dragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', handleMove);
      window.addEventListener('pointerup', handleUp);
      window.addEventListener('pointercancel', handleUp);
    },
    [collapsed, frameWidth],
  );

  const handleDividerDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (collapsed) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-testid="court-stage-fold-handle"]')) return;
      customHeightRef.current = null;
      setCustomHeightPx(null);
      saveStoredStageHeight(null);
    },
    [collapsed],
  );
  const [frameIdx, setFrameIdx] = useState(0);
  const [boostFrameIdx, setBoostFrameIdx] = useState(0);

  const layout = useMemo(
    () => computeCourtStageLayout(visibleTeams, speakingTeamIds),
    [speakingTeamIds, visibleTeams],
  );

  // Trigger brief eunuch swing boost whenever a new decree is sent
  useEffect(() => {
    if (eunuchBoostTick > 0) {
      eunuchBoostUntilRef.current = Date.now() + 1400;
    }
  }, [eunuchBoostTick]);

  // Load 7 pixel sprite PNGs once
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      loadSprite(courtSceneWideUrl),
      loadSprite(emperor1Url),
      loadSprite(emperor2Url),
      loadSprite(eunuch1Url),
      loadSprite(eunuch2Url),
      loadSprite(minister1Url),
      loadSprite(minister2Url),
    ])
      .then(([sceneWide, emp1, emp2, eun1, eun2, min1, min2]) => {
        if (cancelled) return;
        spritesRef.current = {
          sceneWide,
          emperor: [emp1, emp2],
          eunuch: [eun1, eun2],
          minister: [min1, min2],
        };
        setSpritesReady(true);
      })
      .catch(() => {
        // Non-fatal in headless / JSDOM environments without image decoding
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 2-frame synchronized rhythm (560ms) + fast eunuch swing when active (160ms)
  useEffect(() => {
    if (collapsed) return;
    const baseTimer = window.setInterval(() => {
      setFrameIdx((prev) => 1 - prev);
    }, 560);
    const boostTimer = window.setInterval(() => {
      if (eunuchThinking || Date.now() < eunuchBoostUntilRef.current) {
        setBoostFrameIdx((prev) => 1 - prev);
      }
    }, 160);
    return () => {
      window.clearInterval(baseTimer);
      window.clearInterval(boostTimer);
    };
  }, [collapsed, eunuchThinking]);

  // Paint canvas whenever layout, sprites, or animation frame updates
  useEffect(() => {
    const canvas = canvasRef.current;
    const sprites = spritesRef.current;
    if (!canvas || !sprites || !spritesReady) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const z = RENDER_ZOOM;
    canvas.width = layout.sw * z;
    canvas.height = layout.sh * z;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    ctx.drawImage(sprites.sceneWide, 0, 0, layout.sw, layout.sh, 0, 0, layout.sw * z, layout.sh * z);

    // Emperor (fixed)
    ctx.drawImage(
      sprites.emperor[frameIdx],
      0,
      0,
      EMPEROR_W,
      EMPEROR_H,
      Math.round(layout.emperor.x * z),
      Math.round(layout.emperor.y * z),
      Math.round(layout.emperor.w * z),
      Math.round(layout.emperor.h * z),
    );

    // Eunuch (fixed, swings faster when thinking or right after sending)
    const isBoosted = eunuchThinking || Date.now() < eunuchBoostUntilRef.current;
    const ef = isBoosted ? boostFrameIdx : frameIdx;
    ctx.drawImage(
      sprites.eunuch[ef],
      0,
      0,
      EUNUCH_W,
      EUNUCH_H,
      Math.round(layout.eunuch.x * z),
      Math.round(layout.eunuch.y * z),
      Math.round(layout.eunuch.w * z),
      Math.round(layout.eunuch.h * z),
    );
    if (eunuchThinking) {
      drawSpeechBubble(
        ctx,
        (layout.eunuch.x + layout.eunuch.w / 2) * z,
        layout.eunuch.y * z,
        z,
        frameIdx,
      );
    }

    // Ministers (dynamic, sorted top-to-bottom for proper overlap)
    const sortedMinisters = [...layout.ministers].sort((a, b) => a.y - b.y);
    for (const m of sortedMinisters) {
      ctx.drawImage(
        sprites.minister[frameIdx],
        0,
        0,
        MINISTER_W,
        MINISTER_H,
        Math.round(m.x * z),
        Math.round(m.y * z),
        Math.round(m.w * z),
        Math.round(m.h * z),
      );
      if (m.isSpeaking) {
        drawSpeechBubble(ctx, (m.x + m.w / 2) * z, m.y * z, z, frameIdx);
      }
    }
  }, [boostFrameIdx, eunuchThinking, frameIdx, layout, spritesReady]);

  const handleCanvasClick = useCallback(
    (event: ReactMouseEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const px = (event.clientX - rect.left) * (SCENE_W / rect.width);
      const py = (event.clientY - rect.top) * (SCENE_H / rect.height);

      // Hit-test eunuch first
      if (
        px >= layout.eunuch.x
        && px <= layout.eunuch.x + layout.eunuch.w
        && py >= layout.eunuch.y
        && py <= layout.eunuch.y + layout.eunuch.h
      ) {
        onSelectEunuch();
        return;
      }

      // Hit-test ministers (reverse order so front-row wins on overlap)
      for (let i = layout.ministers.length - 1; i >= 0; i--) {
        const m = layout.ministers[i]!;
        if (px >= m.x && px <= m.x + m.w && py >= m.y && py <= m.y + m.h) {
          onSelectMinister(m.team);
          return;
        }
      }
    },
    [layout, onSelectEunuch, onSelectMinister],
  );

  return (
    <>
      <section
        className={`meeting-stage-shell${collapsed ? ' is-collapsed' : ''}${isResizing ? ' is-resizing' : ''}`}
        aria-hidden={collapsed}
        data-testid="court-meeting-stage"
        data-collapsed={collapsed ? 'true' : 'false'}
      >
        <div className="min-h-0 overflow-hidden">
          <div
            ref={frameRef}
            className="meeting-stage-frame w-full"
            style={clampedCustomHeightPx !== null ? { height: `${clampedCustomHeightPx}px` } : undefined}
            data-testid="court-stage-frame"
          >
            <div className="meeting-stage-badge-tl">议事殿</div>
            <div className="meeting-stage-badge-bl">点击大臣或公公即可 @</div>
            <canvas
              width={SCENE_W * RENDER_ZOOM}
              height={SCENE_H * RENDER_ZOOM}
              ref={canvasRef}
              onClick={handleCanvasClick}
              className="meeting-stage-canvas"
              style={verticalCropOffsetPx !== 0 ? { transform: `translateY(${verticalCropOffsetPx}px)` } : undefined}
              data-testid="court-stage-canvas"
            />
            <div
              className="meeting-stage-plaque-layer"
              style={
                verticalCropOffsetPx !== 0 && naturalHeightPx > 0
                  ? { height: `${naturalHeightPx}px`, bottom: 'auto', transform: `translateY(${verticalCropOffsetPx}px)` }
                  : undefined
              }
              data-testid="court-plaque-layer"
            >
              <CourtPlaque
                label="YOU"
                cx={layout.emperor.x + layout.emperor.w / 2}
                topY={layout.emperor.y + layout.emperor.h + 2}
                sw={layout.sw}
                sh={layout.sh}
                testId="court-plaque-emperor"
                title="YOU"
                ariaLabel="YOU"
              />
              <CourtPlaque
                label="公公 (会议助理)"
                cx={layout.eunuch.x + layout.eunuch.w / 2}
                topY={layout.eunuch.y + layout.eunuch.h + 2}
                sw={layout.sw}
                sh={layout.sh}
                testId="court-plaque-eunuch"
                title="公公 (会议助理)（点击 @ 会议助理）"
                ariaLabel="@公公（会议助理）"
                onClick={onSelectEunuch}
              />
              {layout.ministers.map((minister) => {
                const hasMentionableMembers =
                  !mentionableTeamIds || mentionableTeamIds.has(minister.team.agentId);
                return (
                  <CourtPlaque
                    key={minister.team.agentId}
                    label={minister.team.name}
                    cx={minister.x + minister.w / 2}
                    topY={minister.y + minister.h + 2}
                    sw={layout.sw}
                    sh={layout.sh}
                    testId={`court-plaque-${minister.team.agentId}`}
                    title={
                      hasMentionableMembers
                        ? `${minister.team.name}（点击 @ 负责人）`
                        : `${minister.team.name}（暂无可 @ 成员）`
                    }
                    ariaLabel={`@${minister.team.name}`}
                    onClick={() => onSelectMinister(minister.team)}
                  />
                );
              })}
            </div>
          </div>
        </div>
      </section>

      <div
        className={`meeting-stage-divider${!collapsed ? ' is-resizable' : ''}${isResizing ? ' is-resizing' : ''}`}
        onPointerDown={handleDividerPointerDown}
        onDoubleClick={handleDividerDoubleClick}
        title={!collapsed ? '上下拖拽调整议事殿高度，双击恢复默认' : undefined}
        data-testid="court-stage-divider"
      >
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-expanded={!collapsed}
          title={collapsed ? '展开早朝议事殿' : '折叠早朝议事殿，聊天区全屏'}
          className={`meeting-stage-fold-handle${collapsed ? ' is-collapsed' : ''}`}
          data-testid="court-stage-fold-handle"
        >
          <span className="meeting-stage-fold-chevron" aria-hidden="true" />
          <span>{collapsed ? '展开' : '收起'}</span>
        </button>
      </div>
    </>
  );
});
