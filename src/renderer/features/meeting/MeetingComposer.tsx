import { insertMention } from '@/utils/insertMention';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { CHAT_MIN_LINES, LINE_HEIGHT } from '@/components/chat-input/constants';
import { ALLOWED_IMAGE_MIME_TYPES } from '../../../shared/fileTypes';
import type { MeetingImage } from '../../../shared/types/meeting';
import { meetingDrafts as draftCache } from './meetingDrafts';
import { MeetingImages, imagePreview, useMeetingImages } from './MeetingImages';
import { PlusIcon, CheckIcon, ChevronDownIcon, CloseIcon, ArrowUpIcon } from '@/components/icons';

import ConfirmDialog from '@/components/ConfirmDialog';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import {
  expandMeetingMentions,
  extractTextShortcutMentions,
  MEETING_ALL_MENTION_TOKEN,
  MEETING_ASSISTANT_MENTION_TOKEN,
  MEETING_DISPATCH_CONFIRM_THRESHOLD,
  MEETING_EUNUCH_MENTION_TOKEN,
  type MeetingTeamDirectoryEntry,
} from '../../../shared/meetingMentions';
import type { MeetingMentionTarget } from '../../../shared/types/meeting';
import type { MeetingQuoteTarget } from './MeetingMessageList';
import {
  buildTeamColorMap,
  formatEmployeeRuntimeMeta,
  getDeterministicTeamColor,
  mentionTargetKey,
  mentionTargetToken,
  resolveEmployeeMentionDisplayName,
  type MeetingEmployeeWithMeta,
  type MeetingModelOption,
} from './meetingHelpers';

export interface MeetingComposerHandle {
  addMention: (mention: MeetingMentionTarget) => void;
  focus: () => void;
}

export interface MeetingComposerProps {
  employees: readonly MeetingEmployeeWithMeta[];
  teams: readonly MeetingTeamDirectoryEntry[];
  teamFallbackMetaById?: ReadonlyMap<string, string>;
  sending?: boolean;
  /** Optional key used to preserve draft text across tab switches. */
  draftKey?: string;
  /** Available models for the Eunuch (meeting assistant) selector; first item should be global default. */
  modelOptions?: readonly MeetingModelOption[];
  selectedModelId?: string;
  onSelectModel?: (option: MeetingModelOption) => void;
  quotedMessage?: MeetingQuoteTarget | null;
  onClearQuote?: () => void;
  /** Receives the rendered floating composer height so the message list can reserve scroll clearance. */
  onHeightChange?: (height: number) => void;
  onSend: (payload: {
    images?: MeetingImage[];
    clientRequestId: string;
    text: string;
    mentions: MeetingMentionTarget[];
  }) => Promise<boolean | void> | void;
}

const DEFAULT_MODEL_OPTIONS: readonly MeetingModelOption[] = [
  { id: 'global', label: '跟随全局', sub: '跟随全局默认模型', isGlobal: true },
];

// Picker sits 16px above the composer anchor; keep 4px breathing room below the container top.
const MEETING_PICKER_ANCHOR_GAP_PX = 20;

export function resolveMeetingPickerMaxHeightPx(composerTop: number, containerTop: number): number {
  const available = Math.floor(composerTop - containerTop - MEETING_PICKER_ANCHOR_GAP_PX);
  if (!Number.isFinite(available)) return 0;
  return Math.max(0, available);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getTokensForMention(mention: MeetingMentionTarget): string[] {
  if (mention.kind === 'assistant') {
    return [MEETING_EUNUCH_MENTION_TOKEN, MEETING_ASSISTANT_MENTION_TOKEN];
  }
  return [mentionTargetToken(mention)];
}

function textContainsMention(text: string, mention: MeetingMentionTarget): boolean {
  return getTokensForMention(mention).some((token) => text.includes(token));
}

function stripMentionTokensFromText(text: string, mention: MeetingMentionTarget): string {
  let next = text;
  for (const token of getTokensForMention(mention)) {
    const re = new RegExp(`${escapeRegExp(token)}\\s?`, 'g');
    next = next.replace(re, '');
  }
  return next.replace(/[ \t]{2,}/g, ' ').replace(/^\s+/, '');
}

function syncMentionsWithText(
  nextText: string,
  prevMentions: readonly MeetingMentionTarget[],
): MeetingMentionTarget[] {
  const retained = prevMentions.filter((mention) => textContainsMention(nextText, mention));
  const keys = new Set(retained.map(mentionTargetKey));
  const shortcuts = extractTextShortcutMentions(nextText);
  for (const shortcut of shortcuts) {
    const key = mentionTargetKey(shortcut);
    if (!keys.has(key)) {
      retained.push(shortcut);
      keys.add(key);
    }
  }
  return retained;
}

export const MeetingComposer = forwardRef<MeetingComposerHandle, MeetingComposerProps>(
  function MeetingComposer(
    {
      employees,
      teams,
      teamFallbackMetaById,
      sending = false,
      draftKey,
      modelOptions,
      selectedModelId = 'global',
      onSelectModel,
      quotedMessage = null,
      onClearQuote,
      onHeightChange,
      onSend,
    },
    ref,
  ) {
    const initialDraft = draftKey ? draftCache.get(draftKey) : undefined;
    const [text, setText] = useState(initialDraft?.text ?? '');
    const [selectedMentions, setSelectedMentions] = useState<MeetingMentionTarget[]>(
      initialDraft?.mentions ?? [],
    );
    const [pickerOpen, setPickerOpen] = useState(false);
    const [pickerQuery, setPickerQuery] = useState('');
    const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);
    const [pickerFocusCol, setPickerFocusCol] = useState<'teams' | 'members'>('members');
    const [pickerKbdIdx, setPickerKbdIdx] = useState(0);
    const [modelMenuOpen, setModelMenuOpen] = useState(false);
    const [pendingConfirm, setPendingConfirm] = useState<{
      clientRequestId: string;
      text: string;
      mentions: MeetingMentionTarget[];
      targetCount: number;
    } | null>(null);

    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const wrapperRef = useRef<HTMLDivElement | null>(null);
    const innerRef = useRef<HTMLDivElement | null>(null);

    const inputFile = useRef<HTMLInputElement>(null);
    const submitting = useRef(false);
    const { images, setImages, reading, imageError, addFiles, dragHandlers, dragging } =
      useMeetingImages(initialDraft?.images, wrapperRef, sending);

    const resolvedModelOptions = modelOptions && modelOptions.length > 0
      ? modelOptions
      : DEFAULT_MODEL_OPTIONS;
    const currentModel = resolvedModelOptions.find((m) => m.id === selectedModelId)
      ?? resolvedModelOptions[0]!;

    const resetAfterSend = useCallback(() => {
      setText('');
      setImages([]);
      setSelectedMentions([]);
      setPickerOpen(false);
      setPickerQuery('');
      onClearQuote?.();
    }, [onClearQuote, setImages]);

    useLayoutEffect(() => {
      if (draftKey) return draftCache.onSent(draftKey, resetAfterSend);
    }, [draftKey, resetAfterSend]);

    // Commit edits before a pending send can resolve on a remounted tab.
    useLayoutEffect(() => {
      if (!draftKey) return;
      if (text || images.length || selectedMentions.length > 0) {
        draftCache.set(draftKey, { text, mentions: selectedMentions, images });
      } else {
        draftCache.delete(draftKey);
      }
    }, [draftKey, images, selectedMentions, text]);

    const findPopoverBoundary = useCallback((root: HTMLElement): Element | null => {
      // Bound popovers by the MeetingView header bottom (falling back to the view top),
      // so an expanded stage never collapses popover headroom to zero; popovers can float
      // upward over the stage while staying below the header.
      const meetingView = root.closest('[data-testid="meeting-view"]');
      if (meetingView) {
        return meetingView.querySelector('header') ?? meetingView;
      }
      let ancestor: Element | null = root.parentElement;
      while (ancestor) {
        const overflowY = window.getComputedStyle(ancestor).overflowY;
        if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'hidden' || overflowY === 'clip') {
          return ancestor;
        }
        ancestor = ancestor.parentElement;
      }
      return null;
    }, []);

    const syncPopoverAvailableHeight = useCallback(() => {
      const root = wrapperRef.current;
      const inner = innerRef.current;
      if (!root || !inner) return;
      const boundary = findPopoverBoundary(root);
      const boundaryRect = boundary?.getBoundingClientRect();
      const boundaryTop = Math.max(
        0,
        boundary?.tagName === 'HEADER' ? (boundaryRect?.bottom ?? 0) : (boundaryRect?.top ?? 0),
      );
      const composerTop = inner.getBoundingClientRect().top;
      const available = resolveMeetingPickerMaxHeightPx(composerTop, boundaryTop);
      root.style.setProperty('--meeting-picker-max-height', `${available}px`);
    }, [findPopoverBoundary]);

    // Measure the actual floating composer height (multiline input, chips, quote bar)
    // so the message list can reserve exactly enough bottom scroll clearance.
    useEffect(() => {
      const root = wrapperRef.current;
      if (!root || !onHeightChange || typeof ResizeObserver === 'undefined') return;
      const emitHeight = () => {
        const height = root.getBoundingClientRect().height;
        if (!Number.isFinite(height) || height <= 0) return;
        const rounded = Math.ceil(height);
        // Popovers size themselves against the measured composer so a short
        // window or multiline input never pushes their top above the viewport.
        root.style.setProperty('--meeting-composer-height', `${rounded}px`);
        onHeightChange(rounded);
      };
      emitHeight();
      const observer = new ResizeObserver(emitHeight);
      observer.observe(root);
      return () => observer.disconnect();
    }, [onHeightChange]);

    // Recompute popover headroom whenever a popover opens or the composer/container resizes.
    useLayoutEffect(() => {
      if (!pickerOpen && !modelMenuOpen) return;
      const root = wrapperRef.current;
      if (!root) return;
      syncPopoverAvailableHeight();
      window.addEventListener('resize', syncPopoverAvailableHeight);
      let observer: ResizeObserver | undefined;
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(syncPopoverAvailableHeight);
        observer.observe(root);
        const meetingView = root.closest('[data-testid="meeting-view"]');
        if (meetingView) {
          observer.observe(meetingView);
          const header = meetingView.querySelector('header');
          if (header) observer.observe(header);
        } else {
          const boundary = findPopoverBoundary(root);
          if (boundary) observer.observe(boundary);
        }
      }
      return () => {
        window.removeEventListener('resize', syncPopoverAvailableHeight);
        observer?.disconnect();
      };
    }, [findPopoverBoundary, modelMenuOpen, pickerOpen, syncPopoverAvailableHeight]);

    // Close popovers on outside click
    useEffect(() => {
      if (!pickerOpen && !modelMenuOpen) return;
      const handleOutside = (event: MouseEvent) => {
        if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
          setPickerOpen(false);
          setModelMenuOpen(false);
        }
      };
      document.addEventListener('mousedown', handleOutside);
      return () => document.removeEventListener('mousedown', handleOutside);
    }, [modelMenuOpen, pickerOpen]);

    const autoGrow = useCallback(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.style.height = 'auto';
      el.style.height = `${Math.min(120, Math.max(LINE_HEIGHT * CHAT_MIN_LINES, el.scrollHeight))}px`;
    }, []);

    useEffect(() => {
      autoGrow();
    }, [autoGrow, text]);

    const visibleTeams = useMemo(
      () => teams.filter((team) => !team.archived && team.visible !== false),
      [teams],
    );

    const teamColorMap = useMemo(
      () => buildTeamColorMap(visibleTeams),
      [visibleTeams],
    );

    const teamNameMap = useMemo(() => {
      const map = new Map<string, string>();
      for (const team of teams) map.set(team.agentId, team.name);
      return map;
    }, [teams]);

    const activeTeamId = selectedTeamId && visibleTeams.some((t) => t.agentId === selectedTeamId)
      ? selectedTeamId
      : (visibleTeams[0]?.agentId ?? null);

    const employeeCountByTeam = useMemo(() => {
      const counts = new Map<string, number>();
      for (const emp of employees) {
        counts.set(emp.teamAgentId, (counts.get(emp.teamAgentId) ?? 0) + 1);
      }
      return counts;
    }, [employees]);

    const pickerRightEmployees = useMemo(() => {
      const q = pickerQuery.trim().toLocaleLowerCase();
      const visibleIds = new Set(visibleTeams.map((t) => t.agentId));
      const pool = employees.filter((emp) => visibleIds.has(emp.teamAgentId));
      const list = q
        ? pool.filter((emp) => {
            const teamName = teamNameMap.get(emp.teamAgentId) ?? '';
            return (
              emp.name.toLocaleLowerCase().includes(q)
              || (emp.roleTitle?.toLocaleLowerCase().includes(q) ?? false)
              || teamName.toLocaleLowerCase().includes(q)
            );
          })
        : activeTeamId
          ? pool.filter((emp) => emp.teamAgentId === activeTeamId)
          : pool;

      // Sort leaders first, then regular members
      return [...list].sort((a, b) => {
        const aLead = isLeaderEmployee(a) ? 0 : 1;
        const bLead = isLeaderEmployee(b) ? 0 : 1;
        return aLead - bLead;
      });
    }, [activeTeamId, employees, pickerQuery, teamNameMap, visibleTeams]);

    // Stage/roster mousedown closes the popover before click inserts the member.
    const typedTrigger = useRef<{ start: number; end: number } | null>(null);
    const pendingCaret = useRef<number | null>(null);
    useLayoutEffect(() => {
      const caret = pendingCaret.current;
      if (caret === null) return;
      pendingCaret.current = null;
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(caret, caret);
    });

    const addMention = useCallback((mention: MeetingMentionTarget) => {
      if (submitting.current) return;
      const key = mentionTargetKey(mention);
      const token = mentionTargetToken(mention);
      setSelectedMentions((prev) =>
        prev.some((item) => mentionTargetKey(item) === key) ? prev : [...prev, mention],
      );
      const end = textareaRef.current?.selectionStart ?? text.length;
      const trigger = typedTrigger.current;
      typedTrigger.current = null;
      const start = trigger?.end === end && text[trigger.start] === '@' ? trigger.start : end;
      const cleaned = text.slice(0, start) + text.slice(end);
      if (cleaned.includes(token)) {
        setText(cleaned);
        pendingCaret.current = cleaned === text ? null : start;
      } else {
        const { value, caret } = insertMention(text, start, end, token);
        setText(value);
        pendingCaret.current = value === text ? null : caret;
      }
      setPickerOpen(false);
      setPickerQuery('');
      setPickerKbdIdx(0);
      textareaRef.current?.focus();
    }, [text]);

    const removeMention = useCallback((key: string) => {
      setSelectedMentions((prev) => {
        const target = prev.find((item) => mentionTargetKey(item) === key);
        if (target) {
          setText((cur) => stripMentionTokensFromText(cur, target));
        }
        return prev.filter((item) => mentionTargetKey(item) !== key);
      });
      textareaRef.current?.focus();
    }, []);

    const clearAllMentions = useCallback(() => {
      setSelectedMentions((prev) => {
        if (prev.length > 0) {
          setText((cur) => prev.reduce((acc, item) => stripMentionTokensFromText(acc, item), cur));
        }
        return [];
      });
      textareaRef.current?.focus();
    }, []);


    useImperativeHandle(
      ref,
      () => ({
        addMention,
        focus: () => textareaRef.current?.focus(),
      }),
      [addMention],
    );

    const commitSend = useCallback(
      async (payload: { clientRequestId: string; text: string; mentions: MeetingMentionTarget[] }) => {
        if (submitting.current || sending || reading) return;
        const submitted = draftKey ? draftCache.get(draftKey) : undefined;
        submitting.current = true;
        setPendingConfirm(null);
        try {
          if (await onSend({ ...payload, ...(images.length ? { images } : {}) }) === false) return;
          if (draftKey) draftCache.completeSend(draftKey, submitted);
          else resetAfterSend();
        } finally {
          submitting.current = false;
        }
      },
      [draftKey, images, onSend, reading, resetAfterSend, sending],
    );

    const handleSubmit = useCallback(() => {
      const trimmed = text.trim();
      if ((!trimmed && !images.length) || sending || reading || pendingConfirm) return;
      const synced = syncMentionsWithText(trimmed, selectedMentions);
      const composedText = quotedMessage
        ? `> 引用 ${quotedMessage.senderName}：${quotedMessage.preview}\n\n${trimmed}`
        : trimmed;
      const expanded = expandMeetingMentions(synced, employees, visibleTeams);
      const clientRequestId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `meeting-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      if (expanded.targets.length >= MEETING_DISPATCH_CONFIRM_THRESHOLD) {
        setPendingConfirm({
          clientRequestId,
          text: composedText,
          mentions: synced,
          targetCount: expanded.targets.length,
        });
        return;
      }

      void commitSend({
        clientRequestId,
        text: composedText,
        mentions: synced,
      });
    }, [commitSend, employees, images, pendingConfirm, reading, quotedMessage, selectedMentions, sending, text, visibleTeams]);

    const handleChange = useCallback((value: string, caret: number) => {
      setText(value);
      setSelectedMentions((prev) => syncMentionsWithText(value, prev));
      const before = value.slice(0, caret);
      const match = before.match(/@([^\s@]*)$/u);
      // A pasted email is prose, not a query to replace on the next shortcut.
      const email = /[a-z0-9._%+-]@[^\s@]+\.[a-z]{2,}$/iu.test(before);
      typedTrigger.current = match?.index == null || email ? null : { start: match.index, end: caret };
      if (match && !email) {
        const q = match[1] ?? '';
        setPickerOpen(true);
        setPickerQuery(q);
        setPickerFocusCol('members');
        setPickerKbdIdx(0);
      } else {
        setPickerOpen(false);
        setPickerQuery('');
      }
    }, []);

    // Unified dual-column keyboard navigation for @ picker (works from textarea or search input).
    const handlePickerKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>): boolean => {
        if (!pickerOpen || isImeComposingEvent(e) || (e.key === 'Enter' && e.shiftKey)) return false;
        const hasQuery = Boolean(pickerQuery.trim());
        const effectiveCol: 'teams' | 'members' =
          hasQuery || visibleTeams.length === 0 ? 'members' : pickerFocusCol;

        if (e.key === 'Escape') {
          typedTrigger.current = null;
          e.preventDefault();
          setPickerOpen(false);
          return true;
        }

        if (e.key === 'ArrowLeft' && !hasQuery && visibleTeams.length > 0 && effectiveCol === 'members') {
          e.preventDefault();
          setPickerFocusCol('teams');
          return true;
        }

        if (e.key === 'ArrowRight' && effectiveCol === 'teams') {
          e.preventDefault();
          setPickerFocusCol('members');
          setPickerKbdIdx(0);
          return true;
        }

        if (effectiveCol === 'teams' && visibleTeams.length > 0) {
          const curTeamIdx = Math.max(
            0,
            visibleTeams.findIndex((t) => t.agentId === activeTeamId),
          );
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            const nextTeam = visibleTeams[(curTeamIdx + 1) % visibleTeams.length];
            if (nextTeam) {
              setSelectedTeamId(nextTeam.agentId);
              setPickerKbdIdx(0);
            }
            return true;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            const prevTeam = visibleTeams[(curTeamIdx - 1 + visibleTeams.length) % visibleTeams.length];
            if (prevTeam) {
              setSelectedTeamId(prevTeam.agentId);
              setPickerKbdIdx(0);
            }
            return true;
          }
          if (e.key === 'Enter' || e.key === 'Tab') {
            e.preventDefault();
            setPickerFocusCol('members');
            setPickerKbdIdx(0);
            return true;
          }
          return false;
        }

        // Members column navigation
        if (e.key === 'ArrowDown' && pickerRightEmployees.length > 0) {
          e.preventDefault();
          setPickerKbdIdx((prev) => (prev + 1) % pickerRightEmployees.length);
          return true;
        }
        if (e.key === 'ArrowUp' && pickerRightEmployees.length > 0) {
          e.preventDefault();
          setPickerKbdIdx((prev) => (prev - 1 + pickerRightEmployees.length) % pickerRightEmployees.length);
          return true;
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && pickerRightEmployees.length > 0) {
          e.preventDefault();
          const chosen = pickerRightEmployees[pickerKbdIdx] ?? pickerRightEmployees[0];
          if (chosen) {
            const teamName = teamNameMap.get(chosen.teamAgentId);
            addMention({
              kind: 'employee',
              employeeId: chosen.id,
              displayName: resolveEmployeeMentionDisplayName(chosen, teamName, employees),
              teamAgentId: chosen.teamAgentId,
              teamName,
            });
          }
          return true;
        }

        return false;
      },
      [
        activeTeamId,
        addMention,
        employees,
        pickerFocusCol,
        pickerKbdIdx,
        pickerOpen,
        pickerQuery,
        pickerRightEmployees,
        teamNameMap,
        visibleTeams,
      ],
    );

    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (isImeComposingEvent(e.nativeEvent)) return;

        if (handlePickerKeyDown(e)) return;

        // Atomic Backspace deletion for @mention tokens
        if (e.key === 'Backspace') {
          const el = e.currentTarget;
          const pos = el.selectionStart ?? text.length;
          const end = el.selectionEnd ?? text.length;
          if (pos === end && pos > 0) {
            const before = text.slice(0, pos);
            for (const mention of selectedMentions) {
              const tokens = getTokensForMention(mention);
              const matchedToken = tokens.find(
                (tok) => before.endsWith(`${tok} `) || before.endsWith(tok),
              );
              if (matchedToken) {
                e.preventDefault();
                const stripLen = before.endsWith(`${matchedToken} `)
                  ? matchedToken.length + 1
                  : matchedToken.length;
                const nextText = text.slice(0, pos - stripLen) + text.slice(pos);
                setText(nextText);
                setSelectedMentions((prev) => syncMentionsWithText(nextText, prev));
                window.requestAnimationFrame(() => {
                  textareaRef.current?.setSelectionRange(pos - stripLen, pos - stripLen);
                });
                return;
              }
            }
          }
        }

        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          handleSubmit();
        }
      },
      [handlePickerKeyDown, handleSubmit, selectedMentions, text],
    );

    const activeTeam = visibleTeams.find((t) => t.agentId === activeTeamId);
    const effectiveFocusCol: 'teams' | 'members' =
      pickerQuery.trim() || visibleTeams.length === 0 ? 'members' : pickerFocusCol;

    return (
      <div
        ref={wrapperRef}
        {...dragHandlers}
        inert={sending}
        className="pointer-events-none absolute inset-x-0 bottom-0 z-30 flex flex-col items-center px-4 pb-4"
        data-testid="meeting-composer-overlay"
      >
        <div
          className="pointer-events-none absolute inset-x-0 bottom-0 h-32"
          style={{
            background: 'linear-gradient(to bottom, var(--meeting-surface-a0), var(--meeting-surface) 60%)',
          }}
          aria-hidden="true"
          data-testid="meeting-composer-fade"
        />
        <div
          ref={innerRef}
          className="pointer-events-auto relative w-full max-w-5xl"
          data-testid="meeting-composer-inner"
        >
        {/* Two-column Model-Selector-Style @ Member Popover */}
        {pickerOpen && (
          <div
            className="meeting-at-picker"
            data-testid="meeting-mention-picker"
            data-picker-focus-col={effectiveFocusCol}
          >
            <div className="flex items-center gap-2 border-b border-[var(--line)] px-2.5 py-2">
              <input
                type="text"
                value={pickerQuery}
                onChange={(e) => {
                  setPickerQuery(e.target.value);
                  setPickerKbdIdx(0);
                  if (e.target.value.trim()) {
                    setPickerFocusCol('members');
                  }
                }}
                onKeyDown={(e) => {
                  if (isImeComposingEvent(e.nativeEvent)) return;
                  handlePickerKeyDown(e);
                }}
                placeholder="搜索团队或成员...（← 选团队 · → 选成员）"
                aria-label="搜索团队或成员"
                className="flex-1 rounded-md border border-[var(--line)] bg-[var(--paper)] px-2 py-1 text-xs text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                data-testid="meeting-picker-search"
              />
            </div>
            <div className="grid h-56 min-h-0 shrink grid-cols-[152px_1fr]">
              <div
                className="min-h-0 overflow-y-auto border-r border-[var(--line)] bg-[var(--paper-inset)]/40 p-1.5"
                data-testid="meeting-picker-teams-col"
              >
                {visibleTeams.map((team) => {
                  const isActive = team.agentId === activeTeamId && !pickerQuery.trim();
                  const isKbdFocused = isActive && effectiveFocusCol === 'teams';
                  const cnt = employeeCountByTeam.get(team.agentId) ?? 0;
                  return (
                    <button
                      key={team.agentId}
                      type="button"
                      data-testid={`meeting-picker-team-${team.agentId}`}
                      data-kbd-focused={isKbdFocused ? 'true' : undefined}
                      onMouseEnter={() => {
                        if (!pickerQuery.trim() && activeTeamId !== team.agentId) {
                          setSelectedTeamId(team.agentId);
                          setPickerKbdIdx(0);
                        }
                      }}
                      onClick={() => {
                        setPickerQuery('');
                        setSelectedTeamId(team.agentId);
                        setPickerFocusCol('members');
                        setPickerKbdIdx(0);
                      }}
                      className={`flex w-full items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
                        isActive
                          ? 'bg-[var(--accent-warm-subtle)] font-semibold text-[var(--accent)]'
                          : 'text-[var(--ink-secondary)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]'
                      } ${isKbdFocused ? 'ring-1 ring-[var(--accent)]' : ''}`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span
                          className="meeting-team-dot"
                          style={{ backgroundColor: getDeterministicTeamColor(team.agentId, teamColorMap) }}
                          aria-hidden="true"
                        />
                        <span className="truncate">{team.name}</span>
                      </span>
                      <span className="shrink-0 text-xs opacity-70">{cnt}</span>
                    </button>
                  );
                })}
              </div>

              <div
                className="min-h-0 overflow-y-auto p-1.5"
                data-testid="meeting-picker-members-col"
              >
                <div className="px-1.5 pb-1.5 pt-1 text-xs font-semibold text-[var(--ink-muted)]">
                  {pickerQuery.trim() ? '搜索结果' : `${activeTeam?.name ?? ''} · 团队成员`}
                </div>
                {pickerRightEmployees.length > 0 ? (
                  pickerRightEmployees.map((emp, idx) => {
                    const key = `employee:${emp.id}`;
                    const isSel = selectedMentions.some((item) => mentionTargetKey(item) === key);
                    const isKbdFocused = effectiveFocusCol === 'members' && idx === pickerKbdIdx;
                    const isLeader = isLeaderEmployee(emp);
                    const teamName = teamNameMap.get(emp.teamAgentId);
                    const meta = formatEmployeeRuntimeMeta(emp, teamFallbackMetaById?.get(emp.teamAgentId));
                    return (
                      <button
                        key={emp.id}
                        type="button"
                        data-kbd-focused={isKbdFocused ? 'true' : undefined}
                        onClick={() => {
                          if (isSel) {
                            removeMention(key);
                          } else {
                            addMention({
                              kind: 'employee',
                              employeeId: emp.id,
                              displayName: resolveEmployeeMentionDisplayName(emp, teamName, employees),
                              teamAgentId: emp.teamAgentId,
                              teamName,
                            });
                          }
                        }}
                        className={`mb-0.5 flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors ${
                          isSel
                            ? 'border-[var(--accent-warm-muted)] bg-[var(--paper)]'
                            : isKbdFocused
                              ? 'border-[var(--accent-warm-muted)] bg-[var(--paper-inset)]'
                              : 'border-transparent hover:bg-[var(--paper-inset)]'
                        }`}
                        data-testid={`mention-option-employee-${emp.id}`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-semibold text-[var(--ink)]">{emp.name}</span>
                            {isLeader ? (
                              <span className="shrink-0 rounded-full bg-[var(--accent-warm-subtle)] px-1.5 py-0.5 text-xs font-semibold text-[var(--accent)]">
                                大臣 · 负责人
                              </span>
                            ) : emp.roleTitle ? (
                              <span className="shrink-0 text-xs text-[var(--ink-muted)]">{emp.roleTitle}</span>
                            ) : null}
                          </div>
                          {(meta || (pickerQuery.trim() && teamName)) && (
                            <div className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                              {pickerQuery.trim() && teamName ? `${teamName}${meta ? ` · ${meta}` : ''}` : meta}
                            </div>
                          )}
                        </div>
                        {isSel && <CheckIcon className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />}
                      </button>
                    );
                  })
                ) : (
                  <div className="px-2 py-3 text-xs text-[var(--ink-muted)]">无匹配成员</div>
                )}
              </div>
            </div>
          </div>
        )}

        {selectedMentions.length > 0 && (
          <div
            className="mb-2 flex flex-wrap items-center gap-1.5 px-1"
            data-testid="meeting-selected-mentions"
          >
            {selectedMentions.map((mention) => {
              const key = mentionTargetKey(mention);
              const label = mentionTargetToken(mention);
              return (
                <span
                  key={key}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-2.5 py-0.5 text-xs font-semibold text-[var(--accent)]"
                >
                  <span>{label}</span>
                  <button
                    type="button"
                    aria-label={`移除 ${label}`}
                    onClick={() => removeMention(key)}
                    className="opacity-75 hover:opacity-100"
                  >
                    <CloseIcon className="h-3 w-3" />
                  </button>
                </span>
              );
            })}
          </div>
        )}

        {/* Unified Rounded Input Card */}
        <div className="rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-md">
          <div className="relative px-4 pb-1 pt-3.5">
            {quotedMessage && (
              <div
                className="message-quote mb-2.5 flex gap-2.5 bg-transparent text-xs leading-4.5"
                data-testid="meeting-quote-bar"
              >
                <span className="my-0.75 w-0.5 shrink-0 bg-[var(--quote-rule)]" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-[var(--quote-author)]">
                    {quotedMessage.senderName}
                  </span>
                  {quotedMessage.preview && (
                    <span className="line-clamp-2 wrap-anywhere text-[var(--quote-excerpt)]">
                      {quotedMessage.preview}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  aria-label="取消引用"
                  title="取消引用"
                  onClick={() => {
                    onClearQuote?.();
                    textareaRef.current?.focus();
                  }}
                  className="inline-flex h-5 w-5 shrink-0 self-start cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  data-testid="meeting-quote-clear"
                >
                  <CloseIcon className="h-3 w-3" />
                </button>
              </div>
            )}
            {images.length > 0 && (
              <MeetingImages attachments={images.map(imagePreview)} onRemove={id => setImages(prev => prev.filter(img => img.id !== id))} />
            )}
            {imageError && <div role="alert" className="text-xs text-[var(--ink-muted)]">{imageError}</div>}
            {dragging && <div className="text-xs text-[var(--accent)]">松开添加图片</div>}
            <textarea
              onPaste={event => {
                const { items, files } = event.clipboardData;
                const fromItems = Array.from(items ?? []).flatMap(item => {
                  const file = item.kind === 'file' && item.type.startsWith('image/') && item.getAsFile();
                  return file ? [file] : [];
                });
                const pasted = fromItems.length ? fromItems : Array.from(files ?? []).filter(file => file.type.startsWith('image/'));
                if (!pasted.length) return;
                event.preventDefault();
                addFiles(pasted);
              }}
              ref={textareaRef}
              rows={CHAT_MIN_LINES}
              value={text}
              disabled={sending}
              placeholder="输入旨意，或输入 @ 键盘选人..."
              onChange={(e) => handleChange(e.target.value, e.target.selectionStart)}
              onKeyDown={handleKeyDown}
              className="relative block max-h-[120px] w-full resize-none bg-transparent text-base leading-relaxed text-[var(--ink)] outline-none placeholder:text-[var(--ink-muted)]"
              data-testid="meeting-input"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <input hidden multiple type="file" ref={inputFile} accept={ALLOWED_IMAGE_MIME_TYPES.join(',')}
                onChange={event => {
                  addFiles(Array.from(event.target.files ?? []));
                  event.target.value = '';
                }} />
              <button type="button" aria-label="添加图片" disabled={sending || reading}
                className="inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[8px] transition-colors text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]" onClick={() => inputFile.current?.click()}>
                <PlusIcon className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => addMention({ kind: 'all_leaders', displayName: '所有人' })}
                className={`meeting-q-pill meeting-q-pill--primary${
                  selectedMentions.some((m) => m.kind === 'all_leaders') ? ' is-active' : ''
                }`}
                data-testid="mention-option-all"
              >
                {MEETING_ALL_MENTION_TOKEN}
              </button>
              <button
                type="button"
                onClick={() => addMention({ kind: 'assistant', displayName: '公公（会议助理）' })}
                className={`meeting-q-pill${
                  selectedMentions.some((m) => m.kind === 'assistant') ? ' is-active' : ''
                }`}
                data-testid="mention-option-assistant"
              >
                {MEETING_EUNUCH_MENTION_TOKEN}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPickerOpen((prev) => {
                    const next = !prev;
                    if (next) {
                      setPickerFocusCol('members');
                      setPickerKbdIdx(0);
                    }
                    return next;
                  });
                  setModelMenuOpen(false);
                }}
                aria-expanded={pickerOpen}
                aria-label="提及智能体"
                className={`meeting-q-pill${pickerOpen ? ' is-active' : ''}`}
                data-testid="meeting-mention-button"
              >
                @ 成员
              </button>
              <div className="relative inline-flex items-center">
                <button
                  type="button"
                  onClick={() => {
                    setModelMenuOpen((prev) => !prev);
                    setPickerOpen(false);
                  }}
                  aria-expanded={modelMenuOpen}
                  aria-haspopup="listbox"
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--line-strong)] bg-[var(--paper-elevated)] px-2.5 py-1 text-xs font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--paper-inset)]"
                  data-testid="eunuch-model-button"
                >
                  <span>公公模型</span>
                  {currentModel.isGlobal && (
                    <span
                      className="rounded-full bg-[var(--accent-warm-subtle)] px-1.5 py-0.5 text-xs font-semibold text-[var(--accent)]"
                      data-testid="eunuch-model-global-badge"
                    >
                      全局默认
                    </span>
                  )}
                  <span className="max-w-[160px] truncate">{currentModel.label}</span>
                  <ChevronDownIcon className="h-3 w-3 opacity-60" />
                </button>

                {modelMenuOpen && (
                  <div
                    role="listbox"
                    aria-label="公公模型选择"
                    className="meeting-model-menu"
                    data-testid="eunuch-model-menu"
                  >
                    {resolvedModelOptions.map((opt) => {
                      const selected = opt.id === currentModel.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          onClick={() => {
                            setModelMenuOpen(false);
                            onSelectModel?.(opt);
                          }}
                          className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                            selected
                              ? 'bg-[var(--accent-warm-subtle)] font-semibold text-[var(--accent)]'
                              : 'text-[var(--ink)] hover:bg-[var(--paper-inset)]'
                          }`}
                          data-testid={`eunuch-model-option-${opt.id}`}
                        >
                          <span className="truncate">{opt.label}</span>
                          <span className="shrink-0 text-xs font-normal text-[var(--ink-muted)]">{opt.sub}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={clearAllMentions}
                disabled={selectedMentions.length === 0}
                className="meeting-q-pill meeting-q-pill--ghost disabled:opacity-45"
                data-testid="meeting-clear-mentions"
              >
                清空 @
              </button>
            </div>
            <button
              type="button"
              disabled={(!text.trim() && !images.length) || sending || reading}
              onClick={handleSubmit}
              aria-label="发送"
              title="发送"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--ink)] text-[var(--paper-elevated)] transition-opacity hover:opacity-85 disabled:bg-[var(--ink-muted)]/15 disabled:text-[var(--ink-muted)]/60 disabled:hover:opacity-100"
              data-testid="meeting-send-button"
            >
              <ArrowUpIcon className="h-4 w-4" />
            </button>
          </div>
        </div>
        </div>

        {pendingConfirm && (
          <ConfirmDialog
            title="发送确认"
            message={`将向 ${pendingConfirm.targetCount} 位智能体发送消息`}
            confirmText="发送"
            cancelText="取消"
            disableEnterShortcut
            onConfirm={() => {
              void commitSend({
                clientRequestId: pendingConfirm.clientRequestId,
                text: pendingConfirm.text,
                mentions: pendingConfirm.mentions,
              });
            }}
            onCancel={() => setPendingConfirm(null)}
          />
        )}
      </div>
    );
  },
);
