import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  addCalendarDays,
  diffCalendarDays,
  formatLocalDateIso,
  isProjectItemAlertable,
  isProjectItemOverdue,
  type ProjectItem,
  type ProjectItemStatus,
} from '../../../shared/types/projectManagement';

export type GanttTimeScale = 'day' | 'week' | 'month';

export interface ProjectGanttViewProps {
  items: readonly ProjectItem[];
  scale: GanttTimeScale;
  selectedItemId: string | null;
  showDone: boolean;
  onToggleShowDone: () => void;
  onSelectItem: (item: ProjectItem) => void;
}

const TEAM_DOT_TOKENS = [
  'var(--accent)',
  'var(--info)',
  'var(--success)',
  'var(--warning)',
  'var(--accent-cool)',
  'var(--error)',
] as const;

const FOCUS_GROUP_KEY = '__focus__';

function getTeamDotColor(teamKey: string): string {
  let hash = 0;
  for (let i = 0; i < teamKey.length; i += 1) {
    hash = (hash * 31 + teamKey.charCodeAt(i)) >>> 0;
  }
  return TEAM_DOT_TOKENS[hash % TEAM_DOT_TOKENS.length];
}

interface BarFontMetrics {
  font: string;
  fontSizePx: number;
  letterSpacingPx: number;
  horizontalChromePx: number;
}

interface BarTextLayout {
  titleFits: boolean;
  shortLabelFits: boolean;
  externalLabelWidth: number;
}

function parsePx(value: string | undefined, fallbackPx: number): number {
  if (!value) return fallbackPx;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallbackPx;
}

function readTextFontMetrics(
  probe: HTMLElement | null,
  fallbackWeight: string,
  includeHorizontalChrome: boolean,
): BarFontMetrics {
  if (!probe || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return {
      font: `${fallbackWeight} 12px sans-serif`,
      fontSizePx: 12,
      letterSpacingPx: 0,
      horizontalChromePx: includeHorizontalChrome ? 18 : 0,
    };
  }
  const style = window.getComputedStyle(probe);
  const fontSizePx = parsePx(style.fontSize, 12);
  const fontWeight = style.fontWeight?.trim() || fallbackWeight;
  const fontFamily = style.fontFamily?.trim() || 'sans-serif';
  const fontStyle = style.fontStyle && style.fontStyle !== 'normal' ? `${style.fontStyle} ` : '';
  const letterSpacingPx =
    style.letterSpacing && style.letterSpacing !== 'normal'
      ? parsePx(style.letterSpacing, 0)
      : 0;
  const horizontalChromePx = includeHorizontalChrome
    ? parsePx(style.paddingLeft, 8)
      + parsePx(style.paddingRight, 8)
      + parsePx(style.borderLeftWidth, 1)
      + parsePx(style.borderRightWidth, 1)
    : 0;
  return {
    font: `${fontStyle}${fontWeight} ${fontSizePx}px ${fontFamily}`,
    fontSizePx,
    letterSpacingPx,
    horizontalChromePx,
  };
}

function estimateFallbackTextWidthPx(text: string, fontSizePx: number): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x2e80) width += fontSizePx;
    else if (code >= 0x41 && code <= 0x5a) width += fontSizePx * 0.78;
    else if (ch === ' ') width += fontSizePx * 0.3;
    else width += fontSizePx * 0.58;
  }
  return width;
}

function measureBarTextWidthPx(
  text: string,
  metrics: BarFontMetrics,
  context: CanvasRenderingContext2D | null,
): number {
  const fallbackWidth = estimateFallbackTextWidthPx(text, metrics.fontSizePx);
  if (!context) return fallbackWidth;
  try {
    context.font = metrics.font;
    const measured = context.measureText(text).width;
    if (!Number.isFinite(measured)) return fallbackWidth;
    return measured + Array.from(text).length * metrics.letterSpacingPx;
  } catch {
    return fallbackWidth;
  }
}

function computeBarTextLayout(
  title: string,
  shortLabel: string,
  availableWidthPx: number,
  metrics: BarFontMetrics,
  externalMetrics: BarFontMetrics,
  context: CanvasRenderingContext2D | null,
): BarTextLayout {
  // Keep a sub-pixel safety margin so text that is exactly at the edge is
  // shown externally instead of being clipped by browser sub-pixel rounding.
  const fitWidthPx = Math.max(0, availableWidthPx - 0.5);
  const titleFits = measureBarTextWidthPx(title, metrics, context) <= fitWidthPx;
  const shortLabelFits =
    !titleFits && measureBarTextWidthPx(shortLabel, metrics, context) <= fitWidthPx;
  const externalLabelWidth = measureBarTextWidthPx(title, externalMetrics, context);
  return { titleFits, shortLabelFits, externalLabelWidth };
}

function createCanvasMeasureContext(): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null;
  try {
    const canvas = document.createElement('canvas');
    return canvas.getContext('2d');
  } catch {
    return null;
  }
}

interface GanttTimeline {
  rangeStart: string;
  totalDays: number;
  colWidthPx: number;
}

interface BarGeometry {
  barLeftPx: number;
  barWidthPx: number;
  barRightPx: number;
}

function computeBarGeometry(
  item: ProjectItem,
  timeline: GanttTimeline,
  pxPerDay: number,
  totalTimelineWidth: number,
): BarGeometry {
  const startOff = diffCalendarDays(item.startDate, timeline.rangeStart);
  const rawSpan = Math.max(1, diffCalendarDays(item.dueDate, item.startDate) + 1);
  const clampedStart = Math.min(
    Math.max(0, timeline.totalDays - 1),
    Math.max(0, startOff),
  );
  const barLeftPx = clampedStart * pxPerDay + 3;
  const desiredBarWidth = Math.max(48, rawSpan * pxPerDay - 6);
  const maxBarWidth = Math.max(24, totalTimelineWidth - barLeftPx - 3);
  const barWidthPx = Math.min(desiredBarWidth, maxBarWidth);
  return { barLeftPx, barWidthPx, barRightPx: barLeftPx + barWidthPx };
}

function areBarTextLayoutsEqual(
  prev: Record<string, BarTextLayout>,
  next: Record<string, BarTextLayout>,
): boolean {
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of nextKeys) {
    const a = prev[key];
    const b = next[key];
    if (!a || !b || a.titleFits !== b.titleFits || a.shortLabelFits !== b.shortLabelFits) {
      return false;
    }
    if (Math.abs(a.externalLabelWidth - b.externalLabelWidth) > 0.01) {
      return false;
    }
  }
  return true;
}

export function getStatusMeta(status: ProjectItemStatus, overdue: boolean): {
  label: string;
  badgeClass: string;
  barClass: string;
  dotColor: string;
} {
  if (overdue && status !== 'done') {
    return {
      label: '已超期',
      badgeClass: 'bg-[var(--error-bg)] text-[var(--error)] border-[color-mix(in_srgb,var(--error)_35%,var(--line))]',
      barClass: 'bg-[var(--error-bg)] border-[color-mix(in_srgb,var(--error)_45%,var(--line))] text-[var(--error)]',
      dotColor: 'var(--error)',
    };
  }
  switch (status) {
    case 'waiting_user':
      return {
        label: '待我处理',
        badgeClass: 'bg-[var(--error-bg)] text-[var(--error)] border-[color-mix(in_srgb,var(--error)_35%,var(--line))]',
        barClass: 'bg-[var(--error-bg)] border-[color-mix(in_srgb,var(--error)_45%,var(--line))] text-[var(--error)]',
        dotColor: 'var(--error)',
      };
    case 'due_soon':
      return {
        label: '临期',
        badgeClass: 'bg-[var(--warning-bg)] text-[var(--warning)] border-[color-mix(in_srgb,var(--warning)_35%,var(--line))]',
        barClass: 'bg-[var(--warning-bg)] border-[color-mix(in_srgb,var(--warning)_45%,var(--line))] text-[var(--warning)]',
        dotColor: 'var(--warning)',
      };
    case 'in_progress':
      return {
        label: '进行中',
        badgeClass: 'bg-[var(--info-bg)] text-[var(--info)] border-[color-mix(in_srgb,var(--info)_35%,var(--line))]',
        barClass: 'bg-[var(--info-bg)] border-[color-mix(in_srgb,var(--info)_45%,var(--line))] text-[var(--info)]',
        dotColor: 'var(--info)',
      };
    case 'paused':
      return {
        label: '暂缓',
        badgeClass: 'bg-[var(--paper-inset)] text-[var(--ink-secondary)] border-[var(--line)]',
        barClass: 'bg-[var(--paper-inset)] border-[var(--line)] text-[var(--ink-secondary)]',
        dotColor: 'var(--ink-muted)',
      };
    case 'done':
      return {
        label: '已完成',
        badgeClass: 'bg-[var(--success-bg)] text-[var(--success)] border-[color-mix(in_srgb,var(--success)_35%,var(--line))]',
        barClass: 'bg-[var(--success-bg)] border-[color-mix(in_srgb,var(--success)_45%,var(--line))] text-[var(--success)]',
        dotColor: 'var(--success)',
      };
  }
}

interface TimelineColumn {
  key: string;
  label: string;
  subLabel?: string;
  startDate: string;
  spanDays: number;
  isWeekend: boolean;
  isToday: boolean;
}

function buildTimeline(items: readonly ProjectItem[], scale: GanttTimeScale, todayIso: string): {
  rangeStart: string;
  totalDays: number;
  columns: TimelineColumn[];
  colWidthPx: number;
} {
  let minOffset = -3;
  let maxOffset = scale === 'day' ? 14 : scale === 'week' ? 35 : 75;

  for (const item of items) {
    const startOff = diffCalendarDays(item.startDate, todayIso);
    const dueOff = diffCalendarDays(item.dueDate, todayIso);
    if (startOff - 2 < minOffset) minOffset = startOff - 2;
    if (dueOff + 4 > maxOffset) maxOffset = dueOff + 4;
  }

  minOffset = Math.max(minOffset, -45);
  maxOffset = Math.min(maxOffset, 120);

  const rangeStart = addCalendarDays(todayIso, minOffset);
  const totalDays = Math.max(14, maxOffset - minOffset + 1);
  const columns: TimelineColumn[] = [];

  if (scale === 'day') {
    const weekdays = ['日', '一', '二', '三', '四', '五', '六'];
    for (let i = 0; i < totalDays; i += 1) {
      const dateStr = addCalendarDays(rangeStart, i);
      const [y, m, d] = dateStr.split('-').map(Number);
      const dt = new Date(y, m - 1, d);
      const dayOfWeek = dt.getDay();
      columns.push({
        key: dateStr,
        label: `${m}/${d}`,
        subLabel: dateStr === todayIso ? '今天' : weekdays[dayOfWeek],
        startDate: dateStr,
        spanDays: 1,
        isWeekend: dayOfWeek === 0 || dayOfWeek === 6,
        isToday: dateStr === todayIso,
      });
    }
    return { rangeStart, totalDays, columns, colWidthPx: 44 };
  }

  if (scale === 'week') {
    const weekCount = Math.ceil(totalDays / 7);
    const alignedTotalDays = weekCount * 7;
    for (let w = 0; w < weekCount; w += 1) {
      const startDate = addCalendarDays(rangeStart, w * 7);
      const endDate = addCalendarDays(startDate, 6);
      const todayDelta = diffCalendarDays(todayIso, startDate);
      columns.push({
        key: `w-${startDate}`,
        label: `${startDate.slice(5)} ~ ${endDate.slice(5)}`,
        subLabel: todayDelta >= 0 && todayDelta < 7 ? '本周' : undefined,
        startDate,
        spanDays: 7,
        isWeekend: false,
        isToday: todayDelta >= 0 && todayDelta < 7,
      });
    }
    return { rangeStart, totalDays: alignedTotalDays, columns, colWidthPx: 112 };
  }

  // Month scale: group into 15-day / half-month buckets for crisp alignment.
  const bucketCount = Math.ceil(totalDays / 15);
  const alignedTotalDays = bucketCount * 15;
  for (let b = 0; b < bucketCount; b += 1) {
    const startDate = addCalendarDays(rangeStart, b * 15);
    const [y, m, d] = startDate.split('-').map(Number);
    const todayDelta = diffCalendarDays(todayIso, startDate);
    columns.push({
      key: `m-${startDate}`,
      label: `${y}/${String(m).padStart(2, '0')} ${d <= 15 ? '上旬' : '下旬'}`,
      subLabel: todayDelta >= 0 && todayDelta < 15 ? '当前' : undefined,
      startDate,
      spanDays: 15,
      isWeekend: false,
      isToday: todayDelta >= 0 && todayDelta < 15,
    });
  }
  return { rangeStart, totalDays: alignedTotalDays, columns, colWidthPx: 120 };
}

export const ProjectGanttView = memo(function ProjectGanttView({
  items,
  scale,
  selectedItemId,
  showDone,
  onToggleShowDone,
  onSelectItem,
}: ProjectGanttViewProps) {
  const [collapsedTeams, setCollapsedTeams] = useState<Set<string>>(() => new Set());
  const probeRef = useRef<HTMLSpanElement | null>(null);
  const externalProbeRef = useRef<HTMLSpanElement | null>(null);
  const [fontRevision, setFontRevision] = useState(0);
  const [barTextLayout, setBarTextLayout] = useState<Record<string, BarTextLayout>>({});
  const todayIso = useMemo(() => formatLocalDateIso(), []);
  const todayDate = useMemo(() => {
    const [year, month, day] = todayIso.split('-').map(Number);
    return new Date(year, month - 1, day, 12, 0, 0);
  }, [todayIso]);

  const { focusItems, activeGroups, doneItems } = useMemo(() => {
    const focus: ProjectItem[] = [];
    const done: ProjectItem[] = [];
    const teamMap = new Map<string, ProjectItem[]>();
    for (const item of items) {
      if (item.status === 'done') {
        done.push(item);
        continue;
      }
      if (isProjectItemAlertable(item, todayDate)) {
        focus.push(item);
        continue;
      }
      const key = item.teamId ? `project:${item.teamId}` : `name:${item.teamName}`;
      const list = teamMap.get(key);
      if (list) list.push(item);
      else teamMap.set(key, [item]);
    }
    return {
      focusItems: focus,
      activeGroups: Array.from(teamMap.entries()),
      doneItems: done,
    };
  }, [items, todayDate]);

  const timeline = useMemo(() => {
    const timelineItems = showDone ? items : items.filter((item) => item.status !== 'done');
    return buildTimeline(timelineItems, scale, todayIso);
  }, [items, scale, showDone, todayIso]);

  const totalTimelineWidth = timeline.columns.length * timeline.colWidthPx;
  const pxPerDay = totalTimelineWidth / timeline.totalDays;
  const todayOffsetDays = diffCalendarDays(todayIso, timeline.rangeStart);
  const todayLineLeftPx =
    todayOffsetDays >= 0 && todayOffsetDays < timeline.totalDays
      ? (todayOffsetDays + 0.5) * pxPerDay
      : null;

  const measureBarTextLayouts = useCallback(() => {
    const metrics = readTextFontMetrics(probeRef.current, '600', true);
    const externalMetrics = readTextFontMetrics(externalProbeRef.current, '500', false);
    const context = createCanvasMeasureContext();
    const nextLayout: Record<string, BarTextLayout> = {};
    for (const item of items) {
      const { barWidthPx } = computeBarGeometry(
        item,
        timeline,
        pxPerDay,
        totalTimelineWidth,
      );
      const meta = getStatusMeta(item.status, isProjectItemOverdue(item, todayDate));
      const shortLabel =
        item.progressPercent > 0 && item.progressPercent < 100
          ? `${item.progressPercent}%`
          : meta.label;
      const availableWidthPx = Math.max(0, barWidthPx - metrics.horizontalChromePx);
      nextLayout[item.id] = computeBarTextLayout(
        item.title,
        shortLabel,
        availableWidthPx,
        metrics,
        externalMetrics,
        context,
      );
    }
    setBarTextLayout((prev) =>
      areBarTextLayoutsEqual(prev, nextLayout) ? prev : nextLayout,
    );
  }, [items, pxPerDay, timeline, todayDate, totalTimelineWidth]);

  useEffect(() => {
    const bump = () => setFontRevision((prev) => prev + 1);
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    if (fonts?.ready) {
      fonts.ready.then(bump).catch(() => {});
    }
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') {
      return;
    }
    const observer = new MutationObserver(bump);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-font-size', 'data-theme', 'class', 'style'],
    });
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    // Measure after commit (and whenever font settings change) via a microtask
    // so layout updates land before paint without synchronous setState in an effect.
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) measureBarTextLayouts();
    });
    return () => {
      cancelled = true;
    };
  }, [fontRevision, measureBarTextLayouts]);

  const toggleTeam = (teamKey: string) => {
    setCollapsedTeams((prev) => {
      const next = new Set(prev);
      if (next.has(teamKey)) next.delete(teamKey);
      else next.add(teamKey);
      return next;
    });
  };

  const renderGroupTrack = () => (
    <div
      className="relative shrink-0"
      style={{ width: `${totalTimelineWidth}px` }}
    >
      {todayLineLeftPx !== null && (
        <div
          className="pointer-events-none absolute inset-y-0 w-[1.5px] bg-[var(--accent)] opacity-60"
          style={{ left: `${todayLineLeftPx}px` }}
          aria-hidden="true"
        />
      )}
    </div>
  );

  const renderItemRow = (item: ProjectItem, rowKind: 'focus' | 'team' | 'done') => {
    const overdue = isProjectItemOverdue(item, todayDate);
    const meta = getStatusMeta(item.status, overdue);
    const isFocus = rowKind === 'focus';
    const isSelected = selectedItemId === item.id;
    const { barLeftPx, barWidthPx, barRightPx } = computeBarGeometry(
      item,
      timeline,
      pxPerDay,
      totalTimelineWidth,
    );
    const shortLabel =
      item.progressPercent > 0 && item.progressPercent < 100
        ? `${item.progressPercent}%`
        : meta.label;
    const {
      titleFits,
      shortLabelFits,
      externalLabelWidth,
    } = barTextLayout[item.id] ?? {
      titleFits: false,
      shortLabelFits: false,
      externalLabelWidth: Number.POSITIVE_INFINITY,
    };
    const rightLabelSpace = Math.max(0, totalTimelineWidth - barRightPx - 10);
    const leftLabelSpace = Math.max(0, barLeftPx - 10);
    const rightFits = externalLabelWidth <= Math.max(0, rightLabelSpace - 0.5);
    const leftFits = externalLabelWidth <= Math.max(0, leftLabelSpace - 0.5);
    const externalSide = rightFits
      ? 'right'
      : leftFits
        ? 'left'
        : rightLabelSpace >= leftLabelSpace
          ? 'right'
          : 'left';
    const externalStyle =
      externalSide === 'right'
        ? {
            left: `${barRightPx + 6}px`,
            maxWidth: `${Math.max(24, rightLabelSpace)}px`,
          }
        : {
            right: `${totalTimelineWidth - barLeftPx + 6}px`,
            maxWidth: `${Math.max(24, leftLabelSpace)}px`,
            textAlign: 'right' as const,
          };

    const rowToneClass = isFocus
      ? 'bg-[color-mix(in_srgb,var(--error)_6%,var(--paper))]'
      : item.status === 'in_progress'
        ? 'bg-[color-mix(in_srgb,var(--info)_5%,var(--paper))]'
        : item.status === 'paused'
          ? 'bg-[color-mix(in_srgb,var(--accent)_4%,var(--paper))]'
          : '';
    const indicatorClass = isFocus
      ? 'bg-[var(--error)]'
      : item.status === 'in_progress'
        ? 'bg-[var(--info)]'
        : item.status === 'paused'
          ? 'bg-[var(--accent)]'
          : item.status === 'done'
            ? 'bg-[var(--success)]'
            : '';
    const badgeLabel =
      !overdue && item.status === 'in_progress'
        ? `${meta.label} ${item.progressPercent}%`
        : meta.label;
    const leftButtonClass = isSelected
      ? 'bg-[color-mix(in_srgb,var(--accent)_10%,var(--paper))]'
      : rowToneClass
        ? `${rowToneClass} hover:bg-[var(--paper-inset)]/45`
        : 'bg-[var(--paper)] hover:bg-[var(--paper-inset)]/45';

    return (
      <div
        key={item.id}
        data-project-gantt-row={item.id}
        data-project-gantt-row-kind={rowKind}
        className={`relative flex border-b border-[var(--line-subtle)] transition-colors ${
          isSelected
            ? 'bg-[color-mix(in_srgb,var(--accent)_10%,var(--paper))]'
            : rowToneClass || 'hover:bg-[var(--paper-inset)]/35'
        }`}
      >
        <button
          type="button"
          onClick={() => onSelectItem(item)}
          className={`sticky left-0 z-10 flex w-[280px] shrink-0 items-center justify-between gap-2 border-r border-[var(--line)] px-4 py-2.5 text-left transition-colors ${leftButtonClass}`}
        >
          {indicatorClass && (
            <span
              className={`absolute inset-y-0 left-0 w-[3px] ${indicatorClass}`}
              aria-hidden="true"
            />
          )}
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-[var(--ink)]">
            {item.title}
          </span>
          <span
            className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-semibold ${meta.badgeClass}`}
          >
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: meta.dotColor }}
              aria-hidden="true"
            />
            {badgeLabel}
          </span>
        </button>

        <div
          className="relative flex h-11 shrink-0 items-center overflow-hidden"
          style={{ width: `${totalTimelineWidth}px` }}
        >
          {/* Subtle grid columns */}
          <div className="pointer-events-none absolute inset-0 flex">
            {timeline.columns.map((col) => (
              <div
                key={col.key}
                className={`h-full shrink-0 border-r border-[var(--line-subtle)]/70 ${
                  col.isToday
                    ? 'bg-[var(--accent-warm-subtle)]/75'
                    : col.isWeekend
                      ? 'bg-[var(--paper-inset)]/30'
                      : ''
                }`}
                style={{ width: `${timeline.colWidthPx}px` }}
              />
            ))}
          </div>

          {/* Today vertical indicator */}
          {todayLineLeftPx !== null && (
            <div
              className="pointer-events-none absolute inset-y-0 z-[1] w-[1.5px] bg-[var(--accent)] opacity-75"
              style={{ left: `${todayLineLeftPx}px` }}
              aria-hidden="true"
            />
          )}

          {/* Rounded Gantt bar */}
          <button
            type="button"
            onClick={() => onSelectItem(item)}
            data-project-gantt-bar={item.id}
            className={`relative z-[2] flex h-7 items-center overflow-hidden rounded-lg border px-2 text-left text-xs font-semibold shadow-xs transition-transform hover:-translate-y-px ${meta.barClass} ${
              isSelected ? 'ring-2 ring-[var(--accent)] ring-offset-1 ring-offset-[var(--paper)]' : ''
            }`}
            style={{
              marginLeft: `${barLeftPx}px`,
              width: `${barWidthPx}px`,
            }}
            title={`${item.title}${item.blockerNote ? ' · ' + item.blockerNote : ''} (${item.startDate} ~ ${item.dueDate})`}
          >
            {item.progressPercent > 0 && item.progressPercent < 100 && (
              <span
                className="pointer-events-none absolute inset-y-0 left-0 bg-current opacity-15"
                style={{ width: `${item.progressPercent}%` }}
                aria-hidden="true"
              />
            )}
            {(titleFits || shortLabelFits) && (
              <span className="relative truncate">
                {titleFits ? item.title : shortLabel}
              </span>
            )}
          </button>

          {!titleFits && (
            <span
              data-project-gantt-external-label={item.id}
              className={`pointer-events-none absolute top-1/2 z-[2] block -translate-y-1/2 truncate text-xs font-medium ${
                isFocus ? 'text-[var(--error)]' : 'text-[var(--ink-secondary)]'
              }`}
              style={externalStyle}
              title={item.title}
            >
              {item.title}
            </span>
          )}
        </div>
      </div>
    );
  };

  const focusCollapsed = collapsedTeams.has(FOCUS_GROUP_KEY);

  return (
    <div
      className="relative flex min-h-0 flex-1 overflow-auto"
      data-project-gantt-view
    >
      <span
        ref={probeRef}
        aria-hidden="true"
        className="pointer-events-none invisible absolute left-0 top-0 whitespace-nowrap border px-2 text-xs font-semibold"
      />
      <span
        ref={externalProbeRef}
        aria-hidden="true"
        className="pointer-events-none invisible absolute left-0 top-0 whitespace-nowrap text-xs font-medium"
      />
      <div className="flex min-w-full flex-col">
        {/* Sticky header row */}
        <div className="sticky top-0 z-10 flex border-b border-[var(--line)] bg-[var(--paper-elevated)]">
          <div className="sticky left-0 z-20 flex w-[280px] shrink-0 items-center justify-between border-r border-[var(--line)] bg-[var(--paper-elevated)] px-4 py-2 text-xs font-semibold text-[var(--ink-secondary)]">
            <span>焦点分组 / 事项</span>
            <span className="text-xs font-normal text-[var(--ink-muted)]">
              共 {items.length} 项
            </span>
          </div>
          <div
            className="relative flex shrink-0"
            style={{ width: `${totalTimelineWidth}px` }}
          >
            {timeline.columns.map((col) => (
              <div
                key={col.key}
                className={`flex shrink-0 flex-col items-center justify-center border-r border-[var(--line-subtle)] py-1.5 text-xs ${
                  col.isToday
                    ? 'bg-[var(--accent-warm-subtle)] font-semibold text-[var(--accent)]'
                    : col.isWeekend
                      ? 'bg-[var(--paper-inset)]/50 text-[var(--ink-muted)]'
                      : 'text-[var(--ink-secondary)]'
                }`}
                style={{ width: `${timeline.colWidthPx}px` }}
              >
                <span>{col.label}</span>
                {col.subLabel && (
                  <span className="text-xs opacity-75">{col.subLabel}</span>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Grouped rows */}
        <div className="flex flex-1 flex-col">
          {focusItems.length > 0 && (
            <div className="flex flex-col">
              <div className="flex border-b border-[color-mix(in_srgb,var(--error)_22%,var(--line-subtle))] bg-[color-mix(in_srgb,var(--error)_7%,var(--paper-inset))]">
                <button
                  type="button"
                  onClick={() => toggleTeam(FOCUS_GROUP_KEY)}
                  className="sticky left-0 z-10 flex w-[280px] shrink-0 items-center gap-2 border-r border-[var(--line)] bg-[var(--error-bg)] px-4 py-2 text-left text-xs font-semibold text-[var(--error)]"
                  aria-expanded={!focusCollapsed}
                >
                  <span className="text-xs opacity-80">
                    {focusCollapsed ? '▸' : '▾'}
                  </span>
                  <span
                    className="h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--error)]"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 truncate">需立即处理 / 逾期</span>
                  <span className="rounded-full bg-[var(--paper-elevated)] px-1.5 py-0.5 text-xs font-medium text-[var(--error)]">
                    {focusItems.length}
                  </span>
                </button>
                {renderGroupTrack()}
              </div>

              {!focusCollapsed && focusItems.map((item) => renderItemRow(item, 'focus'))}
            </div>
          )}

          {activeGroups.map(([teamKey, teamItems]) => {
            const teamName = teamItems[0].teamName || '未分配团队';
            const isCollapsed = collapsedTeams.has(teamKey);
            const dotColor = getTeamDotColor(teamKey);
            return (
              <div key={teamKey} className="flex flex-col">
                {/* Team group header */}
                <div className="flex border-b border-[var(--line-subtle)] bg-[var(--paper-inset)]/55">
                  <button
                    type="button"
                    onClick={() => toggleTeam(teamKey)}
                    className="sticky left-0 z-10 flex w-[280px] shrink-0 items-center gap-2 border-r border-[var(--line)] bg-[var(--paper-inset)] px-4 py-2 text-left text-xs font-semibold text-[var(--ink)] hover:bg-[var(--paper-inset)]/80"
                    aria-expanded={!isCollapsed}
                  >
                    <span className="text-xs text-[var(--ink-muted)]">
                      {isCollapsed ? '▸' : '▾'}
                    </span>
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: dotColor }}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">{teamName}</span>
                    <span className="rounded-full bg-[var(--paper-elevated)] px-1.5 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
                      {teamItems.length}
                    </span>
                  </button>
                  {renderGroupTrack()}
                </div>

                {/* Team items */}
                {!isCollapsed && teamItems.map((item) => renderItemRow(item, 'team'))}
              </div>
            );
          })}

          {doneItems.length > 0 && (
            <div className="flex flex-col" data-project-gantt-done-archive>
              <div className="flex border-b border-[var(--line-subtle)] bg-[var(--paper-inset)]/55">
                <button
                  type="button"
                  data-project-gantt-done-toggle
                  aria-expanded={showDone}
                  onClick={onToggleShowDone}
                  className="sticky left-0 z-10 flex w-[280px] shrink-0 items-center justify-between gap-2 border-r border-[var(--line)] bg-[var(--paper-inset)] px-4 py-2 text-left text-xs font-semibold text-[var(--ink-secondary)] hover:bg-[var(--paper-inset)]/80"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="text-[var(--ink-muted)]">
                      {showDone ? '▾' : '▸'}
                    </span>
                    <span className="truncate">已完成归档 · {doneItems.length} 项</span>
                  </span>
                  <span className="shrink-0 text-xs font-medium text-[var(--success)]">
                    {showDone ? '收起' : '展开'}
                  </span>
                </button>
                {renderGroupTrack()}
              </div>
              {showDone && doneItems.map((item) => renderItemRow(item, 'done'))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
