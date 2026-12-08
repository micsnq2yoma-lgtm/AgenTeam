/**
 * TeamOffice — the 「智能体总览」 view. Every team is a department room with a
 * hanging department signboard, a wall-mounted team memory blackboard, and
 * seated agents showing real-time work states (see teamOfficeModel.ts).
 *
 * Clicking an agent opens its conversation; clicking a team's memory blackboard
 * opens that team's memory editor; clicking the '+' button starts a new agent.
 * The scenery, plaque, blackboard and wording follow the chosen scene skin.
 *
 * Adaptive full-bleed layout: layoutOffice steps through 5 tiers
 * (room → dense → floors → tower → campus) and stretches rooms/backdrop to fill
 * the entire measured viewport without blank side margins.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ArrowLeftIcon, CheckIcon, ChevronDownIcon, CloseIcon, PaletteIcon, PlusIcon } from '@/components/icons';
import TeamSoulPanel from '@/components/TeamSoulPanel';
import { useToastOptional } from '@/components/Toast';
import { Popover } from '@/components/ui/Popover';
import type { SessionMetadata } from '@/api/sessionClient';
import { normalizeTeamOfficeSkin, TEAM_OFFICE_SKIN_IDS, type Project, type TeamOfficeSkinId } from '@/config/types';
import { useConfig } from '@/hooks/useConfig';
import { refreshEmployees, useEmployees } from '@/hooks/useEmployees';
import { useShowAutomationSessions } from '@/hooks/useShowAutomationSessions';
import { usePassiveWorkspaceSessions } from '@/hooks/useTaskCenterData';
import { useResolvedTheme } from '@/theme';
import { collectArchivedEmployeeSessionIds } from '@/utils/sessionVisibility';

import {
  canvasBackingScale,
  layoutOffice,
  OfficeRenderer,
  seatedLabels,
  type OfficeSnapshot,
  type OfficeViewport,
} from './pixel/office';
import { OFFICE_SKINS } from './pixel/skins';
import { buildTeamOffice, type EmployeeStatus } from './teamOfficeModel';

const STATUS_ORDER: readonly EmployeeStatus[] = ['working', 'scheduled', 'on-call', 'idle', 'resting'];

/** Status dot tokens follow DESIGN.md §5.4 global status dot palette. */
const STATUS_DOT: Record<EmployeeStatus, string> = {
  working: 'bg-[var(--status-running)]',
  scheduled: 'bg-[var(--accent-warm)]',
  'on-call': 'bg-[var(--success)]',
  idle: 'bg-[var(--ink-subtle)]',
  resting: 'bg-[var(--ink-muted)]',
};

const SIGNBOARD_TEXT_CLASS: Record<TeamOfficeSkinId, string> = {
  office: 'text-[var(--ink)]',
  court: 'text-[#F4D57E] tracking-wide',
  starship: 'text-[#E0FFF9] tracking-wide',
};

const BLACKBOARD_TEXT_CLASS: Record<TeamOfficeSkinId, string> = {
  office: 'text-[#EAF1E8]/90',
  court: 'text-[#F1E6C8]/90',
  starship: 'text-[#A6F4EC]/95',
};

const REFRESH_CLOCK_MS = 60_000;

interface TeamOfficeProps {
  projects: readonly Project[];
  onOpenEmployee: (session: SessionMetadata, project: Project) => void;
  onHireEmployee: (project: Project) => void;
  onOpenTeamMemory?: (project: Project) => void;
}

export default memo(function TeamOffice({
  projects,
  onOpenEmployee,
  onHireEmployee,
  onOpenTeamMemory,
}: TeamOfficeProps) {
  const { t } = useTranslation('launcher');
  const resolvedTheme = useResolvedTheme();
  const isDark = resolvedTheme.resolvedColorScheme === 'dark';
  const { config, updateConfig } = useConfig();
  const toast = useToastOptional();
  const skin = normalizeTeamOfficeSkin(config.teamOfficeSkin);
  const words = `teamOffice.skins.${skin}`;
  const skinButtonRef = useRef<HTMLButtonElement>(null);
  const [skinMenuOpen, setSkinMenuOpen] = useState(false);
  const [savingSkin, setSavingSkin] = useState(false);
  const [memoryProject, setMemoryProject] = useState<Project | null>(null);
  const projectPaths = useMemo(() => projects.map((project) => project.path), [projects]);
  const data = usePassiveWorkspaceSessions(projectPaths);
  const employees = useEmployees();
  const showAutomationSessions = useShowAutomationSessions();
  const archivedEmployeeSessionIds = useMemo(
    () => collectArchivedEmployeeSessionIds(employees),
    [employees],
  );

  useEffect(() => {
    void refreshEmployees();
  }, []);

  // Resting is time-based, so re-derive once a minute even without new data.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), REFRESH_CLOCK_MS);
    return () => window.clearInterval(timer);
  }, []);

  const office = useMemo(
    () => buildTeamOffice({
      projects,
      sessions: data.sessions,
      sessionTags: data.sessionTagsMap,
      now,
      showAutomationSessions,
      archivedEmployeeSessionIds,
    }),
    [archivedEmployeeSessionIds, data.sessionTagsMap, data.sessions, now, projects, showAutomationSessions],
  );

  const [focusedProjectId, setFocusedProjectId] = useState<string | null>(null);
  const effectiveFocusedId = useMemo(
    () => (focusedProjectId && office.snapshot.departments.some((d) => d.id === focusedProjectId) ? focusedProjectId : null),
    [focusedProjectId, office.snapshot.departments],
  );

  const activeSnapshot = useMemo<OfficeSnapshot>(() => {
    if (!effectiveFocusedId) return office.snapshot;
    return {
      at: office.snapshot.at,
      departments: office.snapshot.departments.filter((d) => d.id === effectiveFocusedId),
      people: office.snapshot.people.filter((p) => p.departmentId === effectiveFocusedId),
    };
  }, [effectiveFocusedId, office.snapshot]);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<OfficeRenderer | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [viewport, setViewport] = useState<OfficeViewport | null>(null);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w <= 0 || h <= 0) return;
      setViewport((prev) => (prev && prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [projects.length]);

  const layout = useMemo(() => layoutOffice(activeSnapshot, viewport), [activeSnapshot, viewport]);
  const labels = useMemo(() => seatedLabels(activeSnapshot, layout), [activeSnapshot, layout]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof canvas.getContext !== 'function') return;
    let renderer: OfficeRenderer;
    try {
      renderer = new OfficeRenderer(canvas);
    } catch {
      return; // No 2D context (e.g. a test DOM); the HTML overlay still works.
    }
    rendererRef.current = renderer;
    renderer.start();
    return () => {
      renderer.stop();
      rendererRef.current = null;
    };
  }, []);

  useEffect(() => {
    rendererRef.current?.setSkin(OFFICE_SKINS[skin], isDark);
  }, [isDark, skin]);

  useEffect(() => {
    rendererRef.current?.setSnapshot(activeSnapshot, viewport);
  }, [activeSnapshot, viewport]);

  useEffect(() => {
    if (rendererRef.current) rendererRef.current.selected = hovered;
  }, [hovered]);

  useEffect(() => {
    if (!memoryProject) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMemoryProject(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [memoryProject]);

  const activate = useCallback((personId: string) => {
    const entry = office.entries.get(personId);
    if (!entry) return;
    onOpenEmployee(entry.session, entry.project);
  }, [office.entries, onOpenEmployee]);

  const handleOpenMemory = useCallback((project: Project) => {
    if (onOpenTeamMemory) {
      onOpenTeamMemory(project);
      return;
    }
    setMemoryProject(project);
  }, [onOpenTeamMemory]);

  const handleSelectSkin = useCallback(async (nextSkin: TeamOfficeSkinId) => {
    setSkinMenuOpen(false);
    if (nextSkin === skin || savingSkin || !updateConfig) return;
    setSavingSkin(true);
    try {
      await updateConfig({ teamOfficeSkin: nextSkin });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast?.error(t('teamOffice.skinSaveFailed', { message }));
    } finally {
      setSavingSkin(false);
    }
  }, [savingSkin, skin, t, toast, updateConfig]);

  const hitTest = useCallback((event: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return rendererRef.current?.hitTest(
      (event.clientX - rect.left) / rect.width,
      (event.clientY - rect.top) / rect.height,
    ) ?? null;
  }, []);

  const scale = layout.scale;
  const naturalW = Math.round(layout.width * scale);
  const naturalH = Math.round(layout.height * scale);
  const fitsViewport = Boolean(viewport && naturalW <= viewport.width && naturalH <= viewport.height);
  // Stretch cleanly to exact viewport pixels when the layout fits, eliminating
  // fractional rounding seams around the edges.
  const width = fitsViewport && viewport ? viewport.width : naturalW;
  const height = fitsViewport && viewport ? viewport.height : naturalH;
  const scaleX = width / layout.width;
  const scaleY = height / layout.height;

  const backing = canvasBackingScale(layout.density, layout.width, layout.height);
  const isCompact = layout.density !== 'full';
  const isMini = layout.density === 'mini';
  const statusText = (status: EmployeeStatus) => t(`teamOffice.status.${status}`);
  const compactLabelMaxWidth = Math.max(58, Math.round(44 * scaleX));
  const sceneBg = isDark ? OFFICE_SKINS[skin].dark.floorA : OFFICE_SKINS[skin].light.floorA;

  const hoveredLabel = hovered ? labels.find((l) => l.agentId === hovered) ?? null : null;
  const hoveredEntry = hoveredLabel ? office.entries.get(hoveredLabel.agentId) ?? null : null;

  return (
    <section
      className="flex h-full min-h-0 w-full flex-col"
      aria-label={t('teamOffice.title')}
      data-team-office
      data-team-office-skin={skin}
      data-team-office-tier={layout.tier}
    >
      <header className="flex w-full shrink-0 flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold text-[var(--ink)]">{t('teamOffice.title')}</h2>
            {projects.length > 0 && effectiveFocusedId ? (
              <button
                type="button"
                onClick={() => setFocusedProjectId(null)}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2 py-0.5 text-xs text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                data-team-office-back
              >
                <ArrowLeftIcon className="h-3 w-3" />
                {t('teamOffice.backToOverview')}
              </button>
            ) : projects.length > 0 && viewport ? (
              <span
                className="rounded-full border border-[var(--line)] bg-[var(--paper-elevated)] px-2 py-0.5 text-xs text-[var(--ink-muted)]"
                data-team-office-tier-badge
              >
                {t(`teamOffice.tiers.${layout.tier}`)}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-sm text-[var(--ink-muted)]" data-team-office-summary>
            {t(`${words}.summary`, office.counts)}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
          <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--ink-muted)]" aria-label={t('teamOffice.legend')}>
            {STATUS_ORDER.map((status) => (
              <li key={status} className="inline-flex items-center gap-1.5">
                <span className={`h-2 w-2 rounded-full ${STATUS_DOT[status]}`} aria-hidden="true" />
                {statusText(status)}
              </li>
            ))}
          </ul>
          <button
            ref={skinButtonRef}
            type="button"
            disabled={savingSkin}
            onClick={() => setSkinMenuOpen((prev) => !prev)}
            aria-haspopup="menu"
            aria-expanded={skinMenuOpen}
            aria-label={t('teamOffice.skinSwitcherLabel')}
            data-team-office-skin-trigger
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:border-[var(--line-strong)] hover:text-[var(--ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:opacity-60"
          >
            <PaletteIcon className="h-3.5 w-3.5 shrink-0" />
            <span>{t(`${words}.name`)}</span>
            <ChevronDownIcon className={`h-3 w-3 shrink-0 transition-transform ${skinMenuOpen ? 'rotate-180' : ''}`} />
          </button>
          <Popover
            open={skinMenuOpen}
            onClose={() => setSkinMenuOpen(false)}
            anchorRef={skinButtonRef}
            placement="bottom-end"
            className="min-w-[148px] p-1"
          >
            <div
              role="radiogroup"
              aria-label={t('teamOffice.skinSwitcherLabel')}
              className="flex flex-col gap-0.5"
              data-team-office-skin-menu
            >
              {TEAM_OFFICE_SKIN_IDS.map((id) => {
                const active = skin === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-team-office-skin-option={id}
                    onClick={() => void handleSelectSkin(id)}
                    className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                      active
                        ? 'bg-[var(--paper-inset)] font-medium text-[var(--ink)]'
                        : 'text-[var(--ink-muted)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]'
                    }`}
                  >
                    <span>{t(`teamOffice.skins.${id}.name`)}</span>
                    {active ? <CheckIcon className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" /> : null}
                  </button>
                );
              })}
            </div>
          </Popover>
        </div>
      </header>

      {projects.length === 0 ? (
        <div className="mx-auto mt-10 max-w-sm text-center" data-team-office-empty>
          <p className="text-sm font-medium text-[var(--ink)]">{t('teamOffice.emptyTitle')}</p>
        </div>
      ) : (
        <div
          ref={viewportRef}
          className={`mt-3 flex min-h-0 w-full flex-1 rounded-xl border border-[var(--line)] ${
            fitsViewport ? 'overflow-hidden' : 'items-center justify-center overflow-auto'
          }`}
          style={{ backgroundColor: sceneBg }}
          data-team-office-viewport
        >
          <div className="relative shrink-0" style={{ width, height }} data-team-office-stage>
            <canvas
              ref={canvasRef}
              width={Math.max(1, Math.ceil(layout.width * backing))}
              height={Math.max(1, Math.ceil(layout.height * backing))}
              aria-hidden="true"
              className="block"
              style={{ width, height, imageRendering: 'pixelated', cursor: hovered ? 'pointer' : 'default' }}
              onMouseMove={(event) => setHovered(hitTest(event))}
              onMouseLeave={() => setHovered(null)}
              onClick={(event) => {
                const personId = hitTest(event);
                if (personId) activate(personId);
              }}
            />

            {layout.zones.map((zone) => {
              const project = projects.find((candidate) => candidate.id === zone.id);
              if (!project) return null;
              const hidden = office.hiddenStaff.get(project.id) ?? 0;
              const canZoom = isCompact && !effectiveFocusedId;

              const signLeft = zone.signboard.x * scaleX;
              const signTop = zone.signboard.y * scaleY;
              const signWidth = zone.signboard.w * scaleX;
              const signHeight = zone.signboard.h * scaleY;

              const boardLeft = zone.blackboard.x * scaleX;
              const boardTop = zone.blackboard.y * scaleY;
              const boardWidth = zone.blackboard.w * scaleX;
              const boardHeight = zone.blackboard.h * scaleY;

              const hireLeft = zone.x * scaleX + (isMini ? 3 : 8);
              const hireTop = (zone.y + zone.topH) * scaleY + (isMini ? 2 : 6);

              return (
                <div
                  key={zone.id}
                  data-team-office-department={project.id}
                  data-team-office-zone-width={zone.w}
                  data-team-office-zone-cols={zone.cols}
                >
                  {/* Hanging department signboard text overlay */}
                  <div
                    className="absolute flex items-center justify-center overflow-hidden px-1.5"
                    style={{ left: signLeft, top: signTop, width: signWidth, height: signHeight }}
                    data-team-office-signboard={project.id}
                  >
                    {canZoom ? (
                      <button
                        type="button"
                        onClick={() => setFocusedProjectId(project.id)}
                        title={t('teamOffice.zoomDepartment', { project: zone.name })}
                        className={`flex h-full w-full items-center justify-center truncate font-semibold transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                          isMini ? 'text-xs leading-none' : 'text-xs leading-tight'
                        } ${SIGNBOARD_TEXT_CLASS[skin]}`}
                      >
                        <span className="truncate">{zone.name}</span>
                        {hidden > 0 && (
                          <span className="ml-1 shrink-0 font-normal opacity-75">
                            {t('teamOffice.more', { count: hidden })}
                          </span>
                        )}
                      </button>
                    ) : (
                      <span
                        className={`flex w-full items-center justify-center truncate text-sm font-semibold leading-tight ${SIGNBOARD_TEXT_CLASS[skin]}`}
                      >
                        <span className="truncate">{zone.name}</span>
                        {hidden > 0 && (
                          <span className="ml-1 shrink-0 text-xs font-normal opacity-75">
                            {t('teamOffice.more', { count: hidden })}
                          </span>
                        )}
                      </span>
                    )}
                  </div>

                  {/* Interactive wall-mounted team memory blackboard */}
                  <button
                    type="button"
                    onClick={() => handleOpenMemory(project)}
                    aria-label={t('teamOffice.memoryBoardOf', { project: zone.name })}
                    title={t('teamOffice.memoryBoardOf', { project: zone.name })}
                    data-team-office-blackboard={project.id}
                    style={{ left: boardLeft, top: boardTop, width: boardWidth, height: boardHeight }}
                    className="group/board absolute flex items-start justify-center rounded-sm transition-shadow hover:ring-2 hover:ring-[var(--accent)]/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                  >
                    {!isMini && boardWidth >= 56 && (
                      <span
                        className={`mt-1 truncate px-1 text-xs font-medium leading-none opacity-90 transition-opacity group-hover/board:opacity-100 ${BLACKBOARD_TEXT_CLASS[skin]}`}
                      >
                        {t('teamOffice.memoryBoard')}
                      </span>
                    )}
                  </button>

                  {/* Compact "new agent" action positioned cleanly on the floor edge */}
                  <button
                    type="button"
                    onClick={() => onHireEmployee(project)}
                    style={{ left: Math.max(zone.x * scaleX + 4, hireLeft), top: hireTop }}
                    className={`absolute inline-flex shrink-0 items-center gap-1 rounded bg-[var(--paper-elevated)]/90 text-[var(--ink-muted)] shadow-xs transition-colors hover:text-[var(--accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                      isMini ? 'p-0.5' : isCompact ? 'p-1 text-xs' : 'rounded-md px-2 py-0.5 text-xs'
                    }`}
                    aria-label={t(`${words}.hireIn`, { project: zone.name })}
                    title={t(`${words}.hireIn`, { project: zone.name })}
                  >
                    <PlusIcon className={isMini ? 'h-2.5 w-2.5' : 'h-3 w-3'} />
                    {!isCompact && t(`${words}.hire`)}
                  </button>
                </div>
              );
            })}

            {labels.map((label) => {
              const entry = office.entries.get(label.agentId);
              if (!entry) return null;
              const x = label.left * width;
              const name = label.name;
              const accessibleLabel = `${name} · ${statusText(entry.status)}`;
              const dotClass = `${STATUS_DOT[entry.status]}${entry.status === 'working' ? ' animate-pulse' : ''}`;

              if (isMini) {
                return (
                  <button
                    key={label.agentId}
                    type="button"
                    onClick={() => activate(label.agentId)}
                    onMouseEnter={() => setHovered(label.agentId)}
                    onMouseLeave={() => setHovered(null)}
                    onFocus={() => setHovered(label.agentId)}
                    onBlur={() => setHovered(null)}
                    aria-label={accessibleLabel}
                    className="absolute flex items-end justify-center rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                    style={{
                      left: label.hitLeft * width,
                      top: label.hitTop * height,
                      width: Math.max(12, label.hitWidth * width),
                      height: Math.max(12, label.hitHeight * height),
                    }}
                    data-team-office-person={label.agentId}
                    data-status={entry.status}
                  >
                    <span
                      className={`mb-0.5 h-1.5 w-1.5 shrink-0 rounded-full ring-1 ring-[var(--paper-elevated)] ${dotClass}`}
                      aria-hidden="true"
                    />
                    <span className="sr-only">{name}</span>
                  </button>
                );
              }

              return (
                <div key={label.agentId}>
                  {!isCompact && label.bubble && (
                    <div
                      className="pointer-events-none absolute max-w-[160px] -translate-x-1/2 -translate-y-full rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-2 py-1 text-xs leading-snug text-[var(--ink)] shadow-sm"
                      style={{ left: x, top: label.bubbleTop * height }}
                      data-team-office-bubble
                    >
                      <span className="line-clamp-2">{label.bubble}</span>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => activate(label.agentId)}
                    onMouseEnter={() => setHovered(label.agentId)}
                    onMouseLeave={() => setHovered(null)}
                    onFocus={() => setHovered(label.agentId)}
                    onBlur={() => setHovered(null)}
                    aria-label={accessibleLabel}
                    className={`absolute inline-flex -translate-x-1/2 items-center gap-1 rounded-md bg-[var(--paper-elevated)]/90 text-xs leading-tight text-[var(--ink)] shadow-xs transition-colors hover:bg-[var(--paper-elevated)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                      isCompact ? 'px-1 py-0.5' : 'max-w-[132px] px-1.5 py-0.5'
                    }`}
                    style={{
                      left: x,
                      top: label.top * height,
                      ...(isCompact ? { maxWidth: compactLabelMaxWidth } : {}),
                    }}
                    data-team-office-person={label.agentId}
                    data-status={entry.status}
                  >
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
                    <span className="truncate">{name}</span>
                  </button>
                </div>
              );
            })}

            {hoveredLabel && hoveredEntry && (
              <div
                className="pointer-events-none absolute z-20 inline-flex max-w-[220px] -translate-x-1/2 -translate-y-full items-center gap-1.5 rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2 py-1 text-xs leading-tight text-[var(--ink)] shadow-md"
                style={{
                  left: Math.max(80, Math.min(width - 80, hoveredLabel.left * width)),
                  top: Math.max(28, hoveredLabel.hitTop * height - 6),
                }}
                data-team-office-tooltip
              >
                <span className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[hoveredEntry.status]}`} aria-hidden="true" />
                <span className="truncate font-medium">{hoveredLabel.name}</span>
                <span className="shrink-0 text-[var(--ink-muted)]">· {statusText(hoveredEntry.status)}</span>
              </div>
            )}
          </div>
        </div>
      )}

      {memoryProject && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label={`${memoryProject.displayName || memoryProject.name} · ${t('teamOffice.memoryBoard')}`}
          data-team-office-memory-dialog={memoryProject.id}
          onClick={() => setMemoryProject(null)}
        >
          <div
            className="flex h-[min(78vh,680px)] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper)] shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--line)] px-5 py-3">
              <div className="flex min-w-0 items-center gap-2">
                <h3 className="truncate text-base font-semibold text-[var(--ink)]">
                  {memoryProject.displayName || memoryProject.name}
                </h3>
                <span className="rounded-md bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
                  {t('teamOffice.memoryBoard')}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setMemoryProject(null)}
                aria-label={t('teamOffice.closeMemoryBoard')}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
              >
                <CloseIcon className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              <TeamSoulPanel agentDir={memoryProject.path} initialDoc="memory" />
            </div>
          </div>
        </div>
      )}
    </section>
  );
});
