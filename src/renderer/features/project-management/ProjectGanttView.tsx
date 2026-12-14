import { memo, useMemo, useState } from 'react';
import {
  addCalendarDays,
  diffCalendarDays,
  formatLocalDateIso,
  isProjectItemOverdue,
  type ProjectItem,
  type ProjectItemStatus,
} from '../../../shared/types/projectManagement';

export type GanttTimeScale = 'day' | 'week' | 'month';

export interface ProjectGanttViewProps {
  items: readonly ProjectItem[];
  scale: GanttTimeScale;
  selectedItemId: string | null;
  onSelectItem: (item: ProjectItem) => void;
}

const MORANDI_TEAM_DOTS = [
  '#B85C38',
  '#447EB5',
  '#3D8E5E',
  '#9A6B4C',
  '#7B68A6',
  '#B5843A',
] as const;

function getTeamDotColor(teamName: string): string {
  let hash = 0;
  for (let i = 0; i < teamName.length; i += 1) {
    hash = (hash * 31 + teamName.charCodeAt(i)) >>> 0;
  }
  return MORANDI_TEAM_DOTS[hash % MORANDI_TEAM_DOTS.length];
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
      badgeClass: 'bg-[#FCE9DD] text-[#A84E2B] border-[#E2A688] dark:bg-[#B85C38]/25 dark:text-[#F4A98B] dark:border-[#E07E58]/40',
      barClass: 'bg-[#FCE9DD] border-[#E2A688] text-[#A84E2B] dark:bg-[#B85C38]/30 dark:border-[#E07E58]/50 dark:text-[#F4A98B]',
      dotColor: '#D4643B',
    };
  }
  switch (status) {
    case 'waiting_user':
      return {
        label: '待我处理',
        badgeClass: 'bg-[#FCE9DD] text-[#A84E2B] border-[#E2A688] dark:bg-[#B85C38]/25 dark:text-[#F4A98B] dark:border-[#E07E58]/40',
        barClass: 'bg-[#FCE9DD] border-[#E2A688] text-[#A84E2B] dark:bg-[#B85C38]/30 dark:border-[#E07E58]/50 dark:text-[#F4A98B]',
        dotColor: '#D4643B',
      };
    case 'due_soon':
      return {
        label: '临期',
        badgeClass: 'bg-[#FDF2D8] text-[#8E5E14] border-[#E2BE72] dark:bg-[#C78A22]/25 dark:text-[#F0CA7B] dark:border-[#E0AE4C]/40',
        barClass: 'bg-[#FDF2D8] border-[#E2BE72] text-[#8E5E14] dark:bg-[#C78A22]/30 dark:border-[#E0AE4C]/50 dark:text-[#F0CA7B]',
        dotColor: '#C78A22',
      };
    case 'in_progress':
      return {
        label: '进行中',
        badgeClass: 'bg-[#E6EFF8] text-[#2C5D8C] border-[#A0BFE0] dark:bg-[#447EB5]/25 dark:text-[#9BC5F0] dark:border-[#6FA8E3]/40',
        barClass: 'bg-[#E6EFF8] border-[#A0BFE0] text-[#2C5D8C] dark:bg-[#447EB5]/25 dark:border-[#6FA8E3]/45 dark:text-[#9BC5F0]',
        dotColor: '#447EB5',
      };
    case 'paused':
      return {
        label: '暂缓',
        badgeClass: 'bg-[#EFEBE4] text-[#736A5F] border-[#CFC6B8] dark:bg-white/10 dark:text-[#B8AEA3] dark:border-white/20',
        barClass: 'bg-[#EFEBE4] border-[#CFC6B8] text-[#736A5F] dark:bg-white/10 dark:border-white/20 dark:text-[#B8AEA3]',
        dotColor: '#9E9488',
      };
    case 'done':
      return {
        label: '已完成',
        badgeClass: 'bg-[#E3F2E8] text-[#2B6F47] border-[#A4D1B4] dark:bg-[#3D8E5E]/25 dark:text-[#87D5A7] dark:border-[#5CC086]/40',
        barClass: 'bg-[#E3F2E8] border-[#A4D1B4] text-[#2B6F47] dark:bg-[#3D8E5E]/25 dark:border-[#5CC086]/45 dark:text-[#87D5A7]',
        dotColor: '#3D8E5E',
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
  onSelectItem,
}: ProjectGanttViewProps) {
  const [collapsedTeams, setCollapsedTeams] = useState<Set<string>>(() => new Set());
  const todayIso = useMemo(() => formatLocalDateIso(), []);

  const grouped = useMemo(() => {
    const map = new Map<string, ProjectItem[]>();
    for (const item of items) {
      const key = item.teamName || '未分配团队';
      const list = map.get(key);
      if (list) list.push(item);
      else map.set(key, [item]);
    }
    return Array.from(map.entries());
  }, [items]);

  const timeline = useMemo(
    () => buildTimeline(items, scale, todayIso),
    [items, scale, todayIso],
  );

  const totalTimelineWidth = timeline.columns.length * timeline.colWidthPx;
  const pxPerDay = totalTimelineWidth / timeline.totalDays;
  const todayOffsetDays = diffCalendarDays(todayIso, timeline.rangeStart);
  const todayLineLeftPx =
    todayOffsetDays >= 0 && todayOffsetDays < timeline.totalDays
      ? (todayOffsetDays + 0.5) * pxPerDay
      : null;

  const toggleTeam = (teamName: string) => {
    setCollapsedTeams((prev) => {
      const next = new Set(prev);
      if (next.has(teamName)) next.delete(teamName);
      else next.add(teamName);
      return next;
    });
  };

  return (
    <div
      className="flex min-h-0 flex-1 overflow-auto"
      data-project-gantt-view
    >
      <div className="flex min-w-full flex-col">
        {/* Sticky header row */}
        <div className="sticky top-0 z-10 flex border-b border-[var(--line)] bg-[var(--paper-elevated)]">
          <div className="sticky left-0 z-20 flex w-[280px] shrink-0 items-center justify-between border-r border-[var(--line)] bg-[var(--paper-elevated)] px-4 py-2 text-xs font-semibold text-[var(--ink-secondary)]">
            <span>团队 / 事项</span>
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
          {grouped.map(([teamName, teamItems]) => {
            const isCollapsed = collapsedTeams.has(teamName);
            const dotColor = getTeamDotColor(teamName);
            return (
              <div key={teamName} className="flex flex-col">
                {/* Team group header */}
                <div className="flex border-b border-[var(--line-subtle)] bg-[var(--paper-inset)]/55">
                  <button
                    type="button"
                    onClick={() => toggleTeam(teamName)}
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
                </div>

                {/* Team items */}
                {!isCollapsed &&
                  teamItems.map((item) => {
                    const overdue = isProjectItemOverdue(item);
                    const meta = getStatusMeta(item.status, overdue);
                    const isSelected = selectedItemId === item.id;
                    const startOff = diffCalendarDays(item.startDate, timeline.rangeStart);
                    const rawSpan = Math.max(1, diffCalendarDays(item.dueDate, item.startDate) + 1);
                    const clampedStart = Math.min(
                      Math.max(0, timeline.totalDays - 1),
                      Math.max(0, startOff),
                    );
                    const barLeftPx = clampedStart * pxPerDay + 3;
                    const barWidthPx = Math.max(
                      48,
                      Math.min(
                        Math.max(48, (timeline.totalDays - clampedStart) * pxPerDay - 6),
                        rawSpan * pxPerDay - 6,
                      ),
                    );

                    return (
                      <div
                        key={item.id}
                        data-project-gantt-row={item.id}
                        className={`flex border-b border-[var(--line-subtle)] transition-colors ${
                          isSelected
                            ? 'bg-[color-mix(in_srgb,var(--accent)_10%,var(--paper))]'
                            : 'hover:bg-[var(--paper-inset)]/35'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => onSelectItem(item)}
                          className={`sticky left-0 z-10 flex w-[280px] shrink-0 items-center justify-between gap-2 border-r border-[var(--line)] px-4 py-2.5 text-left transition-colors ${
                            isSelected
                              ? 'bg-[color-mix(in_srgb,var(--accent)_10%,var(--paper))]'
                              : 'bg-[var(--paper)] hover:bg-[var(--paper-inset)]/45'
                          }`}
                        >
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
                            {meta.label}
                          </span>
                        </button>

                        <div
                          className="relative flex h-11 shrink-0 items-center"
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
                            title={`${item.title} (${item.startDate} ~ ${item.dueDate})`}
                          >
                            {item.progressPercent > 0 && item.progressPercent < 100 && (
                              <span
                                className="pointer-events-none absolute inset-y-0 left-0 bg-current opacity-15"
                                style={{ width: `${item.progressPercent}%` }}
                                aria-hidden="true"
                              />
                            )}
                            <span className="relative truncate">
                              {item.title}
                            </span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
});
