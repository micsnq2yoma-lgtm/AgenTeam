import { useOrganizationGroups } from '../../features/account/ExpiredOrganization';
import { hasExplicitOrgIcon, OrgEmblem } from '../../features/account/OrgEmblem';
import { useAccount } from '../../features/account/useAccount';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../../shared/executionTarget';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';

import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  RefreshIcon,
  SlidersIcon,
} from '@/components/icons';
import { ModalityBadges } from '@/components/ModalityBadges';
import { ModelVendorIcon, resolveModelVendor } from '@/components/ModelVendorIcon';
import RuntimeSelector from '@/components/RuntimeSelector';
import { Popover, type PopoverPlacement } from '@/components/ui/Popover';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { REASONING_EFFORT_DEFAULT } from '../../../shared/reasoningEffort';
import type { RuntimeDetections, RuntimeType } from '../../../shared/types/runtime';

const DEFAULT_VISIBLE_MODEL_LIMIT = 5;
const QUICK_SHORTCUT_COUNT = 4;

const KNOWN_EFFORT_KEYS = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'persistent',
]);

export interface ModelPickerItem {
  id: string;
  name: string;
  groupId: string;
  groupName: string;
  modalities?: readonly string[];
  /** Reasoning effort tiers supported by this model; null/empty collapses the right column. */
  effortChoices?: readonly string[] | null;
  /** Org-gateway policy: completely suppress the reasoning column when inspecting this model. */
  hideReasoningEffort?: boolean;
  defaultReasoningEffort?: string;
  effortDescriptions?: Readonly<Record<string, string>>;
  select: () => void;
}

export interface ModelPickerGroup {
  runtimeOnly?: boolean;
  id: string;
  name: string;
  /** Vendor/runtime hint resolved through ModelVendorIcon (official icons only). */
  iconVendorHint: string;
  iconVendorName?: string;
  /** Shows a warning indicator dot on the left rail icon. */
  hasWarning?: boolean;
  /** Compact inline banner rendered when this group needs immediate attention (e.g. outdated CLI). */
  urgentBanner?: ReactNode;
  /** Group-level inline notice (loading, error, auth_required, protocol_outdated, empty). */
  notice?: ReactNode;
  /** Small status badge next to the provider header kicker. */
  badge?: ReactNode;
  models: ModelPickerItem[];
}

export interface ModelPickerRuntimeControl {
  runtime: RuntimeType;
  runtimeDetections: RuntimeDetections;
  runtimeDetecting?: boolean;
  runtimeDetectionFailed?: boolean;
  onRuntimeDetectAgain?: () => void;
  runtimeLabel?: string;
  savedRuntime?: RuntimeType;
  onRuntimeChange: (runtime: RuntimeType) => void;
}

export interface ModelPickerTopAction {
  label: string;
  icon?: ReactNode;
  selected?: boolean;
  onSelect: () => void;
}

export interface ChatModelPickerPopoverProps {
  open: boolean;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLElement | null>;
  placement?: PopoverPlacement;
  groups: readonly ModelPickerGroup[];
  selectedGroupId?: string;
  selectedModelId?: string;
  reasoningEffort: string;
  onReasoningEffortChange?: (effort: string) => void;
  /** Fallback effort info for the active model when it is not yet present in the loaded catalog. */
  activeEffortChoices?: readonly string[] | null;
  activeDefaultReasoningEffort?: string;
  activeEffortDescriptions?: Readonly<Record<string, string>>;
  activeModelDisplayName?: string;
  /** Optional runtime switcher rendered in the center column header (Launcher). */
  runtimeControl?: ModelPickerRuntimeControl;
  /** Optional single-row top action in the center column header (e.g. "Select automatically" in Settings). */
  topAction?: ModelPickerTopAction;
  /** Show bottom provider-settings icon in left rail (builtin runtime). */
  showProviderSettings?: boolean;
  onOpenProviderSettings?: () => void;
  /** Fallback CTA when zero providers are available. */
  onSetupProvider?: () => void;
  /** Render inline without Popover portal (used by visual preview harness). */
  inlinePreview?: boolean;
}

function modelItemKey(groupId: string, modelId: string): string {
  return `${groupId}::${modelId}`;
}

export function formatReasoningEffortLabel(
  level: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  if (level === REASONING_EFFORT_DEFAULT) {
    return t('input.reasoningDefault');
  }
  const normalized = level.trim().toLowerCase();
  if (KNOWN_EFFORT_KEYS.has(normalized)) {
    return t(`input.reasoningEffortLevels.${normalized}`, { defaultValue: level });
  }
  return level;
}

function shortModelLabel(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/^(?:Claude|Gemini|DeepSeek|Qwen|Moonshot)\s+/i, '').trim();
  return stripped.length >= 2 ? stripped : trimmed;
}

function detectIsMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPod|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
}

function isSameModelId(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return a === b || a.toLowerCase() === b.toLowerCase();
}

function itemSupportsReasoningEffort(
  item: ModelPickerItem,
  hasEffortHandler: boolean,
): boolean {
  return Boolean(hasEffortHandler && item.effortChoices && item.effortChoices.length > 0);
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function ChatModelPickerContent({
  onClose,
  anchorRef,
  groups: candidates,
  selectedGroupId,
  selectedModelId,
  reasoningEffort,
  onReasoningEffortChange,
  activeEffortChoices,
  activeDefaultReasoningEffort,
  activeEffortDescriptions,
  activeModelDisplayName,
  runtimeControl,
  topAction,
  runtimeMenuOpen,
  onRuntimeMenuOpenChange,
  showProviderSettings = false,
  onOpenProviderSettings,
  onSetupProvider,
  inlinePreview = false,
}: Omit<ChatModelPickerPopoverProps, 'open'> & {
  runtimeMenuOpen: boolean;
  onRuntimeMenuOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation('chat');
  const { status: accountStatus } = useAccount();
  const isMac = useMemo(() => detectIsMac(), []);

  // Keep setup notices in Settings. An existing CLI-only session can still retry discovery.
  const visibleGroups = useMemo(() => candidates.filter(group => group.models.length > 0 ||
    group.id !== ANTIGRAVITY_CLI_PROVIDER_ID || group.runtimeOnly), [candidates]);

  const groups: ModelPickerGroup[] = useOrganizationGroups(visibleGroups, selectedGroupId);
  const [activeTabId, setActiveTabId] = useState<string>(() => {
    if (selectedGroupId && groups.some(g => g.id === selectedGroupId)) return selectedGroupId;
    return groups[0]?.id ?? '';
  });
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    const targetGroup = groups.find(g => g.id === selectedGroupId);
    if (targetGroup && selectedModelId) {
      const idx = targetGroup.models.findIndex(m => isSameModelId(m.id, selectedModelId));
      if (idx >= DEFAULT_VISIBLE_MODEL_LIMIT) {
        initial[targetGroup.id] = true;
      }
    }
    return initial;
  });
  const [stagedKey, setStagedKey] = useState<string | null>(null);
  const [keyboardHighlightKey, setKeyboardHighlightKey] = useState<string | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const rightColumnRef = useRef<HTMLDivElement>(null);
  const centeredOnOpenRef = useRef(false);

  const dismissAndRestoreFocus = useCallback(() => {
    onClose();
    anchorRef.current?.focus({ preventScroll: true });
  }, [anchorRef, onClose]);

  useCloseLayer(() => {
    if (inlinePreview) return false;
    dismissAndRestoreFocus();
    return true;
  }, 260);

  const allItems = useMemo(() => {
    const list: ModelPickerItem[] = [];
    for (const group of groups) {
      for (const item of group.models) {
        list.push(item);
      }
    }
    return list;
  }, [groups]);

  const itemByKey = useMemo(() => {
    const map = new Map<string, ModelPickerItem>();
    for (const item of allItems) {
      map.set(modelItemKey(item.groupId, item.id), item);
    }
    return map;
  }, [allItems]);

  const resolvedTabId = useMemo(() => {
    if (groups.some(g => g.id === activeTabId)) return activeTabId;
    if (selectedGroupId && groups.some(g => g.id === selectedGroupId)) return selectedGroupId;
    return groups[0]?.id ?? '';
  }, [activeTabId, groups, selectedGroupId]);

  const activeGroup = useMemo(
    () => groups.find(g => g.id === resolvedTabId),
    [groups, resolvedTabId],
  );

  const selectedItem = useMemo(() => {
    if (!selectedModelId) return undefined;
    const fromSelectedGroup = selectedGroupId
      ? groups.find(g => g.id === selectedGroupId)?.models.find(m => isSameModelId(m.id, selectedModelId))
      : undefined;
    if (fromSelectedGroup || selectedGroupId?.startsWith('org:')) return fromSelectedGroup;
    return allItems.find(m => isSameModelId(m.id, selectedModelId));
  }, [allItems, groups, selectedGroupId, selectedModelId]);

  const { visibleItems, hiddenCount, isGroupExpanded } = useMemo(() => {
    const groupModels = activeGroup?.models ?? [];
    const selectedIndex = selectedGroupId === activeGroup?.id && selectedModelId
      ? groupModels.findIndex(m => isSameModelId(m.id, selectedModelId))
      : -1;
    const expanded = Boolean(activeGroup && expandedGroups[activeGroup.id]) || selectedIndex >= DEFAULT_VISIBLE_MODEL_LIMIT;
    if (expanded || groupModels.length <= DEFAULT_VISIBLE_MODEL_LIMIT) {
      return { visibleItems: groupModels, hiddenCount: 0, isGroupExpanded: true };
    }
    return {
      visibleItems: groupModels.slice(0, DEFAULT_VISIBLE_MODEL_LIMIT),
      hiddenCount: groupModels.length - DEFAULT_VISIBLE_MODEL_LIMIT,
      isGroupExpanded: false,
    };
  }, [activeGroup, expandedGroups, selectedGroupId, selectedModelId]);

  // Center the selected model row inside the scroll list once on open.
  useLayoutEffect(() => {
    if (centeredOnOpenRef.current) return;
    const list = listRef.current;
    if (!list) return;
    const row = list.querySelector<HTMLElement>('[data-selected-model-row]');
    if (row) {
      list.scrollTop = Math.max(
        0,
        Math.min(
          list.scrollHeight - list.clientHeight,
          row.offsetTop - (list.clientHeight - row.offsetHeight) / 2,
        ),
      );
      centeredOnOpenRef.current = true;
    }
  }, [visibleItems]);

  const commitModelSelect = useCallback((item: ModelPickerItem) => {
    anchorRef.current?.focus({ preventScroll: true });
    item.select();
  }, [anchorRef]);

  const focusRightColumnEffort = useCallback(() => {
    requestAnimationFrame(() => {
      const container = rightColumnRef.current;
      if (!container) return;
      const preferred =
        container.querySelector<HTMLButtonElement>('button[data-effort][aria-pressed="true"]')
        ?? container.querySelector<HTMLButtonElement>('button[data-effort]');
      preferred?.focus({ preventScroll: true });
    });
  }, []);

  const handleModelRowActivate = useCallback((
    item: ModelPickerItem,
    options?: { focusEffortOnStage?: boolean },
  ) => {
    if (itemSupportsReasoningEffort(item, Boolean(onReasoningEffortChange))) {
      const nextKey = modelItemKey(item.groupId, item.id);
      setStagedKey(nextKey);
      setKeyboardHighlightKey(nextKey);
      if (options?.focusEffortOnStage) {
        focusRightColumnEffort();
      }
      return;
    }
    setStagedKey(null);
    commitModelSelect(item);
  }, [commitModelSelect, focusRightColumnEffort, onReasoningEffortChange]);

  // Inspected item driving the right reasoning-effort column: click-locked staged model > active selected model.
  const inspectedItem = useMemo(() => {
    if (stagedKey && itemByKey.has(stagedKey)) return itemByKey.get(stagedKey);
    return selectedItem;
  }, [itemByKey, selectedItem, stagedKey]);

  const isEffortStaged = Boolean(stagedKey && itemByKey.has(stagedKey));

  const inspectedIsCurrentSelected = Boolean(
    inspectedItem
    && selectedItem
    && inspectedItem.groupId === selectedItem.groupId
    && isSameModelId(inspectedItem.id, selectedItem.id),
  );

  const rightEffortChoices = useMemo(() => {
    if (!onReasoningEffortChange) return null;
    if (inspectedItem) {
      if (inspectedItem.effortChoices === null || inspectedItem.effortChoices === undefined) {
        return null;
      }
      if (inspectedItem.effortChoices.length > 0) {
        return inspectedItem.effortChoices;
      }
      return inspectedIsCurrentSelected && reasoningEffort !== REASONING_EFFORT_DEFAULT ? [] : null;
    }
    if (activeEffortChoices === null || activeEffortChoices === undefined) return null;
    if (activeEffortChoices.length > 0) return activeEffortChoices;
    return reasoningEffort !== REASONING_EFFORT_DEFAULT ? [] : null;
  }, [activeEffortChoices, inspectedIsCurrentSelected, inspectedItem, onReasoningEffortChange, reasoningEffort]);

  const rightDefaultEffort = inspectedItem
    ? inspectedItem.defaultReasoningEffort
    : activeDefaultReasoningEffort;

  const rightEffortDescriptions = inspectedItem?.effortDescriptions ?? activeEffortDescriptions;
  const rightModelShortName = shortModelLabel(inspectedItem?.name ?? activeModelDisplayName ?? '');
  const showRightColumn = useMemo(() => {
    if (!onReasoningEffortChange) return false;
    if (inspectedItem?.hideReasoningEffort === true) return false;
    if (allItems.some(item => (item.effortChoices?.length ?? 0) > 0)) return true;
    if (
      selectedItem
      && selectedItem.effortChoices !== null
      && selectedItem.effortChoices !== undefined
      && reasoningEffort !== REASONING_EFFORT_DEFAULT
    ) {
      return true;
    }
    if (activeEffortChoices && activeEffortChoices.length > 0) return true;
    return activeEffortChoices !== null && activeEffortChoices !== undefined && reasoningEffort !== REASONING_EFFORT_DEFAULT;
  }, [activeEffortChoices, allItems, inspectedItem, onReasoningEffortChange, reasoningEffort, selectedItem]);

  const handleRuntimeChange = useCallback((nextRuntime: RuntimeType) => {
    setActiveTabId('');
    setStagedKey(null);
    setKeyboardHighlightKey(null);
    centeredOnOpenRef.current = false;
    runtimeControl?.onRuntimeChange(nextRuntime);
  }, [runtimeControl]);

  const crossGroupUrgentBanners = useMemo(
    () => groups.filter(g => g.urgentBanner && g.id !== resolvedTabId),
    [groups, resolvedTabId],
  );

  // Scoped quick-select hotkeys (Ctrl+1..4 / ⌘1..4) active ONLY while the picker is open.
  useEffect(() => {
    if (inlinePreview || runtimeMenuOpen) return;
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (isImeComposingEvent(event)) return;
      const mod = isMac ? event.metaKey : event.ctrlKey;
      if (mod && !event.shiftKey && !event.altKey && ['1', '2', '3', '4'].includes(event.key)) {
        const index = Number(event.key) - 1;
        const target = visibleItems[index];
        if (target) {
          event.preventDefault();
          event.stopPropagation();
          commitModelSelect(target);
        }
      }
    };
    window.addEventListener('keydown', handleWindowKeyDown, true);
    return () => window.removeEventListener('keydown', handleWindowKeyDown, true);
  }, [commitModelSelect, inlinePreview, isMac, runtimeMenuOpen, visibleItems]);

  const handleContainerKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposingEvent(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (runtimeMenuOpen) {
        onRuntimeMenuOpenChange(false);
        return;
      }
      dismissAndRestoreFocus();
      return;
    }
    if (runtimeMenuOpen) return;

    const targetNode = event.target instanceof HTMLElement ? event.target : null;
    const inRightColumn = Boolean(targetNode && rightColumnRef.current?.contains(targetNode));

    if (inRightColumn) {
      const effortButtons = Array.from(
        rightColumnRef.current?.querySelectorAll<HTMLButtonElement>('button[data-effort]') ?? [],
      );
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (effortButtons.length === 0) return;
        event.preventDefault();
        const currentIdx = effortButtons.findIndex(btn => btn === targetNode);
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const nextIdx = currentIdx < 0
          ? (delta > 0 ? 0 : effortButtons.length - 1)
          : Math.max(0, Math.min(effortButtons.length - 1, currentIdx + delta));
        effortButtons[nextIdx]?.focus({ preventScroll: true });
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        const focusKey = stagedKey
          ?? keyboardHighlightKey
          ?? (selectedItem ? modelItemKey(selectedItem.groupId, selectedItem.id) : null);
        if (focusKey) {
          listRef.current
            ?.querySelector<HTMLButtonElement>(`[data-model-key="${escapeAttrValue(focusKey)}"]`)
            ?.focus({ preventScroll: true });
        }
        return;
      }
      return;
    }

    if (event.key === 'ArrowRight' && rightEffortChoices !== null) {
      event.preventDefault();
      focusRightColumnEffort();
      return;
    }

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (visibleItems.length === 0) return;
      event.preventDefault();
      const currentKey = keyboardHighlightKey
        ?? stagedKey
        ?? (selectedItem ? modelItemKey(selectedItem.groupId, selectedItem.id) : null);
      const currentIdx = currentKey
        ? visibleItems.findIndex(item => modelItemKey(item.groupId, item.id) === currentKey)
        : -1;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const nextIdx = currentIdx < 0
        ? (delta > 0 ? 0 : visibleItems.length - 1)
        : Math.max(0, Math.min(visibleItems.length - 1, currentIdx + delta));
      const nextItem = visibleItems[nextIdx];
      if (nextItem) {
        const nextKey = modelItemKey(nextItem.groupId, nextItem.id);
        setKeyboardHighlightKey(nextKey);
        const btn = listRef.current?.querySelector<HTMLButtonElement>(`[data-model-key="${escapeAttrValue(nextKey)}"]`);
        btn?.focus({ preventScroll: true });
        btn?.scrollIntoView?.({ block: 'nearest' });
      }
      return;
    }
    if (event.key === 'Enter' && keyboardHighlightKey && !(event.target instanceof HTMLButtonElement)) {
      const target = visibleItems.find(item => modelItemKey(item.groupId, item.id) === keyboardHighlightKey);
      if (target) {
        event.preventDefault();
        event.stopPropagation();
        handleModelRowActivate(target, { focusEffortOnStage: true });
      }
    }
  }, [
    dismissAndRestoreFocus,
    focusRightColumnEffort,
    handleModelRowActivate,
    keyboardHighlightKey,
    onRuntimeMenuOpenChange,
    rightEffortChoices,
    runtimeMenuOpen,
    selectedItem,
    stagedKey,
    visibleItems,
  ]);

  const handleEffortClick = useCallback((level: string) => {
    if (!onReasoningEffortChange) return;
    if (inspectedItem && !inspectedIsCurrentSelected) {
      inspectedItem.select();
    }
    setStagedKey(null);
    onReasoningEffortChange(level);
    onClose();
    anchorRef.current?.focus({ preventScroll: true });
  }, [anchorRef, inspectedIsCurrentSelected, inspectedItem, onClose, onReasoningEffortChange]);

  const shortcutPrefix = isMac ? '⌘' : 'Ctrl+';

  const rightColumnNode = showRightColumn ? (
    <div
      ref={rightColumnRef}
      data-reasoning-column
      data-reasoning-state={rightEffortChoices !== null ? 'available' : 'unavailable'}
      data-reasoning-staged={isEffortStaged && rightEffortChoices !== null ? 'true' : undefined}
      className={`flex w-[194px] shrink-0 flex-col transition-colors ${
        isEffortStaged && rightEffortChoices !== null
          ? 'bg-[var(--accent)]/[0.03]'
          : 'bg-[var(--paper-inset)]/25'
      }`}
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--line)] px-3.5">
        <span className="shrink-0 text-xs font-semibold text-[var(--ink-muted)]">
          {t('input.reasoningEffort')}
        </span>
        {rightModelShortName && (
          <span
            className={`min-w-0 truncate text-xs ${
              isEffortStaged && rightEffortChoices !== null
                ? 'font-semibold text-[var(--accent)]'
                : 'font-medium text-[var(--ink-muted)]'
            }`}
          >
            {rightModelShortName}
          </span>
        )}
      </div>

      {rightEffortChoices !== null ? (
        <div
          role="group"
          aria-label={t('input.reasoningEffort')}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2"
        >
          <div className="flex flex-col gap-0.5">
            {[REASONING_EFFORT_DEFAULT, ...rightEffortChoices].map(level => {
              const isDefaultOption = level === REASONING_EFFORT_DEFAULT;
              const isLevelSelected = inspectedIsCurrentSelected || !inspectedItem
                ? reasoningEffort === level
                : isDefaultOption;
              const isModelDefaultTier = !isDefaultOption && rightDefaultEffort === level;
              const description = rightEffortDescriptions?.[level];
              const label = isDefaultOption
                ? t('input.reasoningDefault')
                : formatReasoningEffortLabel(level, t);
              const defaultSubLabel = isDefaultOption && rightDefaultEffort
                ? `(${formatReasoningEffortLabel(rightDefaultEffort, t)})`
                : null;

              return (
                <button
                  key={level}
                  type="button"
                  data-effort={level}
                  aria-pressed={isLevelSelected}
                  title={description || label}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleEffortClick(level);
                  }}
                  className={`flex h-9 w-full items-center justify-between gap-2 rounded-lg px-2.5 text-left text-sm transition-colors ${
                    isLevelSelected
                      ? 'bg-[var(--accent)]/12 font-semibold text-[var(--accent)]'
                      : 'font-medium text-[var(--ink)] hover:bg-[var(--hover-bg)]'
                  }`}
                >
                  <span className="min-w-0 truncate">{label}</span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {defaultSubLabel && (
                      <span className={`text-xs font-normal ${isLevelSelected ? 'text-[var(--accent)]/80' : 'text-[var(--ink-muted)]'}`}>
                        {defaultSubLabel}
                      </span>
                    )}
                    {isModelDefaultTier && !isLevelSelected && (
                      <span className="text-xs font-normal text-[var(--ink-muted)]">
                        {t('input.reasoningDefault')}
                      </span>
                    )}
                    {isLevelSelected && (
                      <CheckIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center p-4 text-center text-xs text-[var(--ink-muted)]">
          {t('input.reasoningUnavailable')}
        </div>
      )}
    </div>
  ) : null;

  const runtimeHeaderNode = runtimeControl ? (
    <div
      role="group"
      aria-label={t('runtime.header')}
      data-runtime-picker-header
      className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--line)] px-2.5"
    >
      <RuntimeSelector
        value={runtimeControl.runtime}
        detections={runtimeControl.runtimeDetections}
        detecting={runtimeControl.runtimeDetecting}
        detectionFailed={runtimeControl.runtimeDetectionFailed}
        valueLabel={runtimeControl.runtimeLabel}
        markedValue={runtimeControl.savedRuntime}
        onChange={handleRuntimeChange}
        open={runtimeMenuOpen}
        onOpenChange={onRuntimeMenuOpenChange}
        variant="picker"
      />
      {runtimeControl.onRuntimeDetectAgain && (
        <button
          type="button"
          aria-label={t('runtime.detectAgain')}
          title={t('runtime.detectAgain')}
          disabled={runtimeControl.runtimeDetecting}
          onClick={(e) => {
            e.stopPropagation();
            runtimeControl.onRuntimeDetectAgain?.();
          }}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RefreshIcon
            aria-hidden="true"
            className={`h-3.5 w-3.5 ${runtimeControl.runtimeDetecting ? 'animate-spin' : ''}`}
          />
        </button>
      )}
    </div>
  ) : null;

  const topActionHeaderNode = !runtimeControl && topAction ? (
    <div
      data-picker-top-action
      className="flex h-11 shrink-0 items-center border-b border-[var(--line)] px-2"
    >
      <button
        type="button"
        aria-current={topAction.selected || undefined}
        onClick={(e) => {
          e.stopPropagation();
          topAction.onSelect();
          dismissAndRestoreFocus();
        }}
        className={`flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-lg px-2 text-left text-sm transition-colors ${
          topAction.selected
            ? 'bg-[var(--hover-bg)] font-semibold text-[var(--ink)]'
            : 'font-medium text-[var(--ink)] hover:bg-[var(--hover-bg)]'
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          {topAction.icon}
          <span className="min-w-0 truncate">{topAction.label}</span>
        </span>
        {topAction.selected && (
          <CheckIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
        )}
      </button>
    </div>
  ) : null;

  const centerHeaderNode = runtimeHeaderNode ?? topActionHeaderNode;

  if (groups.length === 0) {
    return (
      <div
        data-model-picker-panel
        data-right-column={showRightColumn ? 'open' : 'collapsed'}
        className={`flex max-h-[min(372px,calc(100dvh-24px))] max-w-[calc(100vw-16px)] overflow-hidden composer-popover composer-toolbar-menu-enter border bg-[var(--paper-elevated)] text-[var(--ink)] ${
          showRightColumn ? 'w-[454px]' : 'w-[260px]'
        }`}
        onKeyDown={handleContainerKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={`flex min-w-0 flex-1 flex-col ${showRightColumn ? 'border-r border-[var(--line)]' : ''}`}>
          {centerHeaderNode}
          {onSetupProvider && (
            <div data-model-list className="flex min-w-0 flex-1 flex-col p-2">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onClose();
                  onSetupProvider();
                }}
                className="w-full rounded-lg px-3 py-2.5 text-left text-sm font-medium text-[var(--accent)] transition-colors hover:bg-[var(--hover-bg)]"
              >
                {t('input.setupModelProvider')}
              </button>
            </div>
          )}
        </div>
        {rightColumnNode}
      </div>
    );
  }

  return (
    <div
      ref={panelRef}
      data-model-picker-panel
      data-right-column={showRightColumn ? 'open' : 'collapsed'}
      onKeyDown={handleContainerKeyDown}
      onClick={(e) => e.stopPropagation()}
      className={`flex max-h-[min(372px,calc(100dvh-24px))] max-w-[calc(100vw-16px)] overflow-hidden composer-popover composer-toolbar-menu-enter border bg-[var(--paper-elevated)] text-[var(--ink)] ${
        showRightColumn ? 'w-[536px]' : 'w-[342px]'
      }`}
    >
      {/* Left Rail: Official Vendor/Runtime Icons + Provider Settings */}
      <div
        role="toolbar"
        aria-orientation="vertical"
        aria-label={t('input.modelPicker.providersRail')}
        className="flex w-12 shrink-0 flex-col items-center border-r border-[var(--line)] bg-[var(--paper-inset)]/45 py-2"
      >
        <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {groups.map(group => {
            const isTabActive = resolvedTabId === group.id;
            return (
              <div key={group.id} className="relative flex w-full shrink-0 justify-center">
                <button
                  type="button"
                  aria-pressed={isTabActive}
                  aria-label={group.name}
                  title={group.name}
                  onClick={(e) => {
                    e.stopPropagation();
                    setActiveTabId(group.id);
                    setKeyboardHighlightKey(null);
                  }}
                  className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors ${
                    isTabActive
                      ? 'text-[var(--ink)]'
                      : 'opacity-75 hover:bg-[var(--hover-bg)] hover:opacity-100'
                  }`}
                >
                  {group.id.startsWith('org:') ? (() => {
                    const slug = group.id.slice(4);
                    const team = accountStatus?.teams?.find(item => item.slug === slug);
                    const isExpired = accountStatus?.state === 'needsRelogin';
                    const explicitOrgIcon = hasExplicitOrgIcon(
                      team?.iconMode,
                      team?.iconPreset,
                      team?.iconSha256,
                    );
                    const singleModel = group.models.length === 1 ? group.models[0] : undefined;
                    const singleVendor = singleModel
                      ? resolveModelVendor(group.iconVendorHint || singleModel.id, singleModel.name)
                      : 'generic';
                    if (!isExpired && !explicitOrgIcon && singleVendor !== 'generic') {
                      return (
                        <ModelVendorIcon
                          modelId={group.iconVendorHint || singleModel?.id || group.name}
                          modelName={singleModel?.name}
                          className="h-[19px] w-[19px]"
                        />
                      );
                    }
                    return (
                      <OrgEmblem
                        name={team?.name ?? group.name}
                        slug={slug}
                        seed={slug || group.id}
                        teamId={team?.id}
                        iconMode={team?.iconMode}
                        iconPreset={team?.iconPreset}
                        iconSha256={team?.iconSha256}
                        size={20}
                        muted={isExpired}
                      />
                    );
                  })() : (
                    <ModelVendorIcon
                      modelId={group.iconVendorHint || group.iconVendorName || group.name}
                      className="h-[19px] w-[19px]"
                    />
                  )}
                  {group.hasWarning && (
                    <span
                      aria-hidden="true"
                      className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-[var(--warning)] ring-2 ring-[var(--paper-elevated)]"
                    />
                  )}
                </button>
                {isTabActive && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-0 top-1.5 bottom-1.5 w-[2.5px] rounded-l-full bg-[var(--accent)]"
                  />
                )}
              </div>
            );
          })}
        </div>

        {showProviderSettings && onOpenProviderSettings && (
          <div className="mt-1.5 flex w-full shrink-0 justify-center border-t border-[var(--line)] pt-1.5">
            <button
              type="button"
              aria-label={t('input.customModelService')}
              title={t('input.customModelService')}
              onClick={(e) => {
                e.stopPropagation();
                onClose();
                onOpenProviderSettings();
              }}
              className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
            >
              <SlidersIcon className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>

      {/* Center Column: Optional Runtime Switcher / Top Action + Model List */}
      <div className={`flex min-w-0 flex-1 flex-col ${showRightColumn ? 'border-r border-[var(--line)]' : ''}`}>
        {centerHeaderNode}

        <div
          ref={listRef}
          data-model-list
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2 [overflow-anchor:none]"
        >
          {/* Minimal group kicker for provider clarity */}
          {activeGroup && (
            <div className="flex items-center justify-between gap-2 px-2.5 pb-1 pt-0.5">
              <span className="truncate text-xs font-semibold text-[var(--ink-muted)]">
                {activeGroup.name}
              </span>
              {activeGroup.badge}
            </div>
          )}

          {/* Active group runtime/provider notice (loading / error / auth_required / protocol_outdated / empty) */}
          {activeGroup?.notice && (
            <div className="mb-1">{activeGroup.notice}</div>
          )}

          {/* Model rows */}
          <div className="flex flex-col gap-0.5">
            {visibleItems.map((item, index) => {
              const key = modelItemKey(item.groupId, item.id);
              const isSelected = Boolean(
                selectedItem
                && item.groupId === selectedItem.groupId
                && isSameModelId(item.id, selectedItem.id),
              );
              const supportsEffort = itemSupportsReasoningEffort(item, Boolean(onReasoningEffortChange));
              const isStaged = stagedKey === key;
              const isKeyboardHighlighted = keyboardHighlightKey === key;
              const showShortcut = index < QUICK_SHORTCUT_COUNT && !isStaged;

              return (
                <div
                  key={key}
                  className={`flex h-9 items-center gap-1.5 rounded-lg px-2 transition-colors ${
                    isStaged
                      ? 'bg-[var(--accent)]/10 ring-1 ring-inset ring-[var(--accent)]/35'
                      : isSelected || isKeyboardHighlighted
                        ? 'bg-[var(--hover-bg)]'
                        : 'hover:bg-[var(--hover-bg)]'
                  }`}
                >
                  <button
                    type="button"
                    data-model-key={key}
                    data-selected-model-row={isSelected ? '' : undefined}
                    data-staged-model-row={isStaged ? '' : undefined}
                    aria-current={isSelected || undefined}
                    aria-expanded={supportsEffort ? isStaged : undefined}
                    title={item.name}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleModelRowActivate(item, { focusEffortOnStage: e.detail === 0 });
                    }}
                    className={`flex min-w-0 flex-1 items-center gap-2 py-1 text-left text-sm ${
                      isStaged
                        ? 'font-semibold text-[var(--accent)]'
                        : isSelected
                          ? 'font-semibold text-[var(--ink)]'
                          : 'font-medium text-[var(--ink)]'
                    }`}
                  >
                    <ModelVendorIcon
                      modelId={item.id}
                      modelName={item.name}
                      className="h-4 w-4 shrink-0"
                    />
                    <span className="min-w-0 truncate">{item.name}</span>
                    {isSelected && (
                      <CheckIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                    )}
                    {item.modalities && item.modalities.length > 0 && (
                      <ModalityBadges modalities={[...item.modalities]} />
                    )}
                  </button>

                  {isStaged ? (
                    <ChevronRightIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                  ) : showShortcut ? (
                    <kbd
                      aria-hidden="true"
                      className="shrink-0 rounded-md border border-[var(--line)] bg-[var(--paper-inset)] px-1.5 py-0.5 font-mono text-xs font-medium leading-none text-[var(--ink-muted)]"
                    >
                      {`${shortcutPrefix}${index + 1}`}
                    </kbd>
                  ) : supportsEffort ? (
                    <ChevronRightIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]/70" />
                  ) : null}
                </div>
              );
            })}
          </div>

          {/* Expand / collapse secondary models when a provider has > 5 models */}
          {activeGroup && (hiddenCount > 0 || (isGroupExpanded && activeGroup.models.length > DEFAULT_VISIBLE_MODEL_LIMIT)) && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setExpandedGroups(prev => ({ ...prev, [activeGroup.id]: !isGroupExpanded }));
              }}
              className="mt-1 flex h-8 w-full items-center gap-1 rounded-lg px-2.5 text-xs font-semibold text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
            >
              {isGroupExpanded ? (
                <>
                  <span>{t('input.modelPicker.showLess')}</span>
                  <ChevronUpIcon className="h-3 w-3" />
                </>
              ) : (
                <>
                  <span>{t('input.modelPicker.showMore')}</span>
                  <ChevronDownIcon className="h-3 w-3" />
                </>
              )}
            </button>
          )}
        </div>

        {/* Inline urgent banners for other runtimes (e.g. Antigravity protocol_outdated) */}
        {crossGroupUrgentBanners.length > 0 && (
          <div className="shrink-0 border-t border-[var(--line)] px-3 py-1.5">
            {crossGroupUrgentBanners.map(group => (
              <div key={group.id}>{group.urgentBanner}</div>
            ))}
          </div>
        )}
      </div>

      {/* Right Column: Direct Reasoning Effort Picker (auto-collapses when unsupported) */}
      {rightColumnNode}
    </div>
  );
}

export function ChatModelPickerPopover(props: ChatModelPickerPopoverProps) {
  const { open, onClose, anchorRef, placement = 'top-end', inlinePreview = false } = props;
  const [runtimeMenuOpen, setRuntimeMenuOpen] = useState(false);
  const dismissAndRestoreFocus = useCallback(() => {
    setRuntimeMenuOpen(false);
    onClose();
    anchorRef.current?.focus({ preventScroll: true });
  }, [anchorRef, onClose]);

  if (!open) return null;

  if (inlinePreview) {
    return (
      <ChatModelPickerContent
        {...props}
        runtimeMenuOpen={runtimeMenuOpen}
        onRuntimeMenuOpenChange={setRuntimeMenuOpen}
      />
    );
  }

  return (
    <Popover
      open={open}
      onClose={dismissAndRestoreFocus}
      anchorRef={anchorRef}
      placement={placement}
      offset={8}
      maxHeight="min(384px, calc(100dvh - 24px))"
      closeOnEscape={!runtimeMenuOpen}
      unstyled
    >
      <ChatModelPickerContent
        {...props}
        runtimeMenuOpen={runtimeMenuOpen}
        onRuntimeMenuOpenChange={setRuntimeMenuOpen}
      />
    </Popover>
  );
}

export default ChatModelPickerPopover;
