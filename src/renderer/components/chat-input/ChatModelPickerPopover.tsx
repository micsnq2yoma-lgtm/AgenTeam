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
  ChevronUpIcon,
  CloseIcon,
  SearchIcon,
  SlidersIcon,
  StarIcon,
} from '@/components/icons';
import { ModalityBadges } from '@/components/ModalityBadges';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import { Popover } from '@/components/ui/Popover';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { REASONING_EFFORT_DEFAULT } from '../../../shared/reasoningEffort';

export const FAVORITE_MODELS_STORAGE_KEY = 'agenteam:favorite-models:v1';
const FAVORITES_TAB_ID = '__favorites__';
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
]);

export interface ModelPickerItem {
  id: string;
  name: string;
  groupId: string;
  groupName: string;
  modalities?: readonly string[];
  /** Reasoning effort tiers supported by this model; null/empty collapses the right column. */
  effortChoices?: readonly string[] | null;
  defaultReasoningEffort?: string;
  effortDescriptions?: Readonly<Record<string, string>>;
  select: () => void;
}

export interface ModelPickerGroup {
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

export interface ChatModelPickerPopoverProps {
  open: boolean;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLElement | null>;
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
  /** Show bottom provider-settings icon in left rail (builtin runtime). */
  showProviderSettings?: boolean;
  onOpenProviderSettings?: () => void;
  /** Fallback CTA when zero providers are available. */
  onSetupProvider?: () => void;
  /** Optional initial view tab override (used by tests / visual preview). */
  initialTab?: 'favorites' | string;
  /** Render inline without Popover portal (used by visual preview harness). */
  inlinePreview?: boolean;
}

export function favoriteModelKey(groupId: string, modelId: string): string {
  return `${groupId}::${modelId}`;
}

export function loadFavoriteModelKeys(): string[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(FAVORITE_MODELS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.includes('::'));
  } catch {
    return [];
  }
}

export function saveFavoriteModelKeys(keys: readonly string[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(FAVORITE_MODELS_STORAGE_KEY, JSON.stringify(keys));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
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

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function ChatModelPickerContent({
  onClose,
  anchorRef,
  groups,
  selectedGroupId,
  selectedModelId,
  reasoningEffort,
  onReasoningEffortChange,
  activeEffortChoices,
  activeDefaultReasoningEffort,
  activeEffortDescriptions,
  activeModelDisplayName,
  showProviderSettings = false,
  onOpenProviderSettings,
  onSetupProvider,
  initialTab,
  inlinePreview = false,
}: Omit<ChatModelPickerPopoverProps, 'open'>) {
  const { t } = useTranslation('chat');
  const isMac = useMemo(() => detectIsMac(), []);

  const [favoriteKeys, setFavoriteKeys] = useState<string[]>(() => loadFavoriteModelKeys());
  const [activeTabId, setActiveTabId] = useState<string>(() => {
    if (initialTab === 'favorites') return FAVORITES_TAB_ID;
    if (initialTab && groups.some(g => g.id === initialTab)) return initialTab;
    if (selectedGroupId && groups.some(g => g.id === selectedGroupId)) return selectedGroupId;
    return groups[0]?.id ?? FAVORITES_TAB_ID;
  });
  const [searchQuery, setSearchQuery] = useState('');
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
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [keyboardHighlightKey, setKeyboardHighlightKey] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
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
      map.set(favoriteModelKey(item.groupId, item.id), item);
    }
    return map;
  }, [allItems]);

  const favoriteKeySet = useMemo(() => new Set(favoriteKeys), [favoriteKeys]);

  const resolvedTabId = useMemo(() => {
    if (activeTabId === FAVORITES_TAB_ID) return FAVORITES_TAB_ID;
    if (groups.some(g => g.id === activeTabId)) return activeTabId;
    if (selectedGroupId && groups.some(g => g.id === selectedGroupId)) return selectedGroupId;
    return groups[0]?.id ?? FAVORITES_TAB_ID;
  }, [activeTabId, groups, selectedGroupId]);

  const activeGroup = useMemo(
    () => (resolvedTabId === FAVORITES_TAB_ID ? undefined : groups.find(g => g.id === resolvedTabId)),
    [groups, resolvedTabId],
  );

  const selectedItem = useMemo(() => {
    if (!selectedModelId) return undefined;
    const fromSelectedGroup = selectedGroupId
      ? groups.find(g => g.id === selectedGroupId)?.models.find(m => isSameModelId(m.id, selectedModelId))
      : undefined;
    if (fromSelectedGroup) return fromSelectedGroup;
    return allItems.find(m => isSameModelId(m.id, selectedModelId));
  }, [allItems, groups, selectedGroupId, selectedModelId]);

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const isSearching = trimmedQuery.length > 0;

  const favoriteItems = useMemo(() => {
    const resolved: ModelPickerItem[] = [];
    for (const key of favoriteKeys) {
      const item = itemByKey.get(key);
      if (item) resolved.push(item);
    }
    return resolved;
  }, [favoriteKeys, itemByKey]);

  const { visibleItems, hiddenCount, isGroupExpanded } = useMemo(() => {
    if (isSearching) {
      const matched = allItems.filter(item =>
        item.name.toLowerCase().includes(trimmedQuery)
        || item.id.toLowerCase().includes(trimmedQuery)
        || item.groupName.toLowerCase().includes(trimmedQuery),
      );
      return { visibleItems: matched, hiddenCount: 0, isGroupExpanded: true };
    }
    if (resolvedTabId === FAVORITES_TAB_ID) {
      return { visibleItems: favoriteItems, hiddenCount: 0, isGroupExpanded: true };
    }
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
  }, [activeGroup, allItems, expandedGroups, favoriteItems, isSearching, resolvedTabId, selectedGroupId, selectedModelId, trimmedQuery]);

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

  const toggleFavorite = useCallback((groupId: string, modelId: string) => {
    const key = favoriteModelKey(groupId, modelId);
    setFavoriteKeys(prev => {
      const exists = prev.includes(key);
      const next = exists ? prev.filter(k => k !== key) : [...prev, key];
      saveFavoriteModelKeys(next);
      return next;
    });
  }, []);

  const commitModelSelect = useCallback((item: ModelPickerItem) => {
    anchorRef.current?.focus({ preventScroll: true });
    item.select();
  }, [anchorRef]);

  // Inspected item driving the right reasoning-effort column: hover > keyboard highlight > selected.
  const inspectedItem = useMemo(() => {
    if (hoveredKey && itemByKey.has(hoveredKey)) return itemByKey.get(hoveredKey);
    if (keyboardHighlightKey && itemByKey.has(keyboardHighlightKey)) return itemByKey.get(keyboardHighlightKey);
    return selectedItem;
  }, [hoveredKey, itemByKey, keyboardHighlightKey, selectedItem]);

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
  const showRightColumn = rightEffortChoices !== null;

  const crossGroupUrgentBanners = useMemo(
    () => groups.filter(g => g.urgentBanner && (isSearching || g.id !== resolvedTabId)),
    [groups, isSearching, resolvedTabId],
  );

  // Scoped quick-select hotkeys (Ctrl+1..4 / ⌘1..4) active ONLY while the picker is open.
  useEffect(() => {
    if (inlinePreview) return;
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
  }, [commitModelSelect, inlinePreview, isMac, visibleItems]);

  const handleContainerKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposingEvent(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (searchQuery) {
        setSearchQuery('');
        searchInputRef.current?.focus();
      } else {
        dismissAndRestoreFocus();
      }
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (visibleItems.length === 0) return;
      event.preventDefault();
      const currentKey = keyboardHighlightKey ?? (selectedItem ? favoriteModelKey(selectedItem.groupId, selectedItem.id) : null);
      const currentIdx = currentKey
        ? visibleItems.findIndex(item => favoriteModelKey(item.groupId, item.id) === currentKey)
        : -1;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const nextIdx = currentIdx < 0
        ? (delta > 0 ? 0 : visibleItems.length - 1)
        : Math.max(0, Math.min(visibleItems.length - 1, currentIdx + delta));
      const nextItem = visibleItems[nextIdx];
      if (nextItem) {
        const nextKey = favoriteModelKey(nextItem.groupId, nextItem.id);
        setKeyboardHighlightKey(nextKey);
        setHoveredKey(null);
        const btn = listRef.current?.querySelector<HTMLButtonElement>(`[data-model-key="${escapeAttrValue(nextKey)}"]`);
        btn?.scrollIntoView?.({ block: 'nearest' });
      }
      return;
    }
    if (event.key === 'Enter' && document.activeElement === searchInputRef.current) {
      const targetKey = keyboardHighlightKey;
      const target = (targetKey && visibleItems.find(item => favoriteModelKey(item.groupId, item.id) === targetKey))
        ?? visibleItems[0];
      if (target) {
        event.preventDefault();
        event.stopPropagation();
        commitModelSelect(target);
      }
    }
  }, [commitModelSelect, dismissAndRestoreFocus, keyboardHighlightKey, searchQuery, selectedItem, visibleItems]);

  const handleEffortClick = useCallback((level: string) => {
    if (!onReasoningEffortChange) return;
    if (inspectedItem && !inspectedIsCurrentSelected) {
      inspectedItem.select();
    }
    onReasoningEffortChange(level);
    onClose();
    anchorRef.current?.focus({ preventScroll: true });
  }, [anchorRef, inspectedIsCurrentSelected, inspectedItem, onClose, onReasoningEffortChange]);

  const shortcutPrefix = isMac ? '⌘' : 'Ctrl+';

  const rightColumnNode = showRightColumn && rightEffortChoices !== null ? (
    <div
      data-reasoning-column
      className="flex w-[194px] shrink-0 flex-col bg-[var(--paper-inset)]/25"
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--line)] px-3.5">
        <span className="shrink-0 text-xs font-semibold text-[var(--ink-muted)]">
          {t('input.reasoningEffort')}
        </span>
        {rightModelShortName && (
          <span className="min-w-0 truncate text-xs font-medium text-[var(--ink-subtle)]">
            {rightModelShortName}
          </span>
        )}
      </div>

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
                    <span className={`text-xs font-normal ${isLevelSelected ? 'text-[var(--accent)]/80' : 'text-[var(--ink-subtle)]'}`}>
                      {defaultSubLabel}
                    </span>
                  )}
                  {isModelDefaultTier && !isLevelSelected && (
                    <span className="text-xs font-normal text-[var(--ink-subtle)]">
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
    </div>
  ) : null;

  if (groups.length === 0) {
    return (
      <div
        data-model-picker-panel
        data-right-column={showRightColumn ? 'open' : 'collapsed'}
        className={`flex max-h-[min(372px,calc(100dvh-24px))] max-w-[calc(100vw-16px)] overflow-hidden rounded-2xl border border-[var(--line-strong)] bg-[var(--paper-elevated)] text-[var(--ink)] shadow-xl ${
          showRightColumn ? 'w-[454px]' : 'w-[260px]'
        }`}
        onKeyDown={handleContainerKeyDown}
        onClick={(e) => e.stopPropagation()}
      >
        <div data-model-list className={`flex min-w-0 flex-1 flex-col p-2 ${showRightColumn ? 'border-r border-[var(--line)]' : ''}`}>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
              onSetupProvider?.();
            }}
            className="w-full rounded-lg px-3 py-2.5 text-left text-sm font-medium text-[var(--accent)] transition-colors hover:bg-[var(--hover-bg)]"
          >
            {t('input.setupModelProvider')}
          </button>
        </div>
        {rightColumnNode}
      </div>
    );
  }

  return (
    <div
      data-model-picker-panel
      data-right-column={showRightColumn ? 'open' : 'collapsed'}
      onKeyDown={handleContainerKeyDown}
      onClick={(e) => e.stopPropagation()}
      className={`flex max-h-[min(372px,calc(100dvh-24px))] max-w-[calc(100vw-16px)] overflow-hidden rounded-2xl border border-[var(--line-strong)] bg-[var(--paper-elevated)] text-[var(--ink)] shadow-xl transition-[width] duration-150 ease-out motion-reduce:transition-none ${
        showRightColumn ? 'w-[536px]' : 'w-[342px]'
      }`}
    >
      {/* Left Rail: Favorites + Official Vendor/Runtime Icons + Provider Settings */}
      <div
        role="toolbar"
        aria-orientation="vertical"
        aria-label={t('input.modelPicker.providersRail')}
        className="flex w-12 shrink-0 flex-col items-center border-r border-[var(--line)] bg-[var(--paper-inset)]/45 py-2"
      >
        <div className="relative flex w-full shrink-0 justify-center">
          <button
            type="button"
            aria-pressed={!isSearching && resolvedTabId === FAVORITES_TAB_ID}
            aria-label={t('input.modelPicker.favorites')}
            title={t('input.modelPicker.favorites')}
            onClick={(e) => {
              e.stopPropagation();
              setSearchQuery('');
              setActiveTabId(FAVORITES_TAB_ID);
              setHoveredKey(null);
              setKeyboardHighlightKey(null);
            }}
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors ${
              !isSearching && resolvedTabId === FAVORITES_TAB_ID
                ? 'text-[var(--accent)]'
                : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
            }`}
          >
            <StarIcon
              className="h-4 w-4"
              fill={!isSearching && resolvedTabId === FAVORITES_TAB_ID ? 'currentColor' : 'none'}
            />
          </button>
          {!isSearching && resolvedTabId === FAVORITES_TAB_ID && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute right-0 top-1.5 bottom-1.5 w-[2.5px] rounded-l-full bg-[var(--accent)]"
            />
          )}
        </div>

        <div aria-hidden="true" className="my-1.5 h-px w-[22px] shrink-0 bg-[var(--line-strong)]" />

        <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {groups.map(group => {
            const isTabActive = !isSearching && resolvedTabId === group.id;
            return (
              <div key={group.id} className="relative flex w-full shrink-0 justify-center">
                <button
                  type="button"
                  aria-pressed={isTabActive}
                  aria-label={group.name}
                  title={group.name}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSearchQuery('');
                    setActiveTabId(group.id);
                    setHoveredKey(null);
                    setKeyboardHighlightKey(null);
                  }}
                  className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors ${
                    isTabActive
                      ? 'text-[var(--ink)]'
                      : 'opacity-75 hover:bg-[var(--hover-bg)] hover:opacity-100'
                  }`}
                >
                  <ModelVendorIcon
                    modelId={group.iconVendorHint}
                    modelName={group.iconVendorName ?? group.name}
                    className="h-[19px] w-[19px]"
                  />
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

      {/* Center Column: Global Search + Model List */}
      <div className={`flex min-w-0 flex-1 flex-col ${showRightColumn ? 'border-r border-[var(--line)]' : ''}`}>
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--line)] px-3.5">
          <SearchIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
          <input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setKeyboardHighlightKey(null);
            }}
            placeholder={
              resolvedTabId === FAVORITES_TAB_ID
                ? t('input.modelPicker.searchAllPlaceholder')
                : t('input.modelPicker.searchPlaceholder')
            }
            aria-label={t('input.modelPicker.searchPlaceholder')}
            className="min-w-0 flex-1 bg-transparent text-sm text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:outline-none [&::-webkit-search-cancel-button]:hidden"
          />
          {searchQuery && (
            <button
              type="button"
              aria-label={t('input.modelPicker.clearSearch')}
              onClick={(e) => {
                e.stopPropagation();
                setSearchQuery('');
                searchInputRef.current?.focus();
              }}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--ink-subtle)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
            >
              <CloseIcon className="h-3 w-3" />
            </button>
          )}
        </div>

        <div
          ref={listRef}
          data-model-list
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2 [overflow-anchor:none]"
          onMouseLeave={() => setHoveredKey(null)}
        >
          {/* Minimal group kicker for provider clarity */}
          {!isSearching && activeGroup && (
            <div className="flex items-center justify-between gap-2 px-2.5 pb-1 pt-0.5">
              <span className="truncate text-xs font-semibold text-[var(--ink-subtle)]">
                {activeGroup.name}
              </span>
              {activeGroup.badge}
            </div>
          )}

          {/* Active group runtime/provider notice (loading / error / auth_required / protocol_outdated / empty) */}
          {!isSearching && activeGroup?.notice && (
            <div className="mb-1">{activeGroup.notice}</div>
          )}

          {/* Model rows */}
          <div className="flex flex-col gap-0.5">
            {visibleItems.map((item, index) => {
              const key = favoriteModelKey(item.groupId, item.id);
              const isSelected = Boolean(
                selectedItem
                && item.groupId === selectedItem.groupId
                && isSameModelId(item.id, selectedItem.id),
              );
              const isHighlighted = hoveredKey === key || keyboardHighlightKey === key;
              const isFavorite = favoriteKeySet.has(key);
              const showShortcut = index < QUICK_SHORTCUT_COUNT;
              const showGroupHint = isSearching && groups.length > 1;

              return (
                <div
                  key={key}
                  onMouseEnter={() => {
                    setHoveredKey(key);
                    setKeyboardHighlightKey(null);
                  }}
                  className={`group/mrow flex h-9 items-center gap-1 rounded-lg px-2 transition-colors ${
                    isSelected || isHighlighted
                      ? 'bg-[var(--hover-bg)]'
                      : 'hover:bg-[var(--hover-bg)]'
                  }`}
                >
                  <button
                    type="button"
                    data-model-key={key}
                    data-selected-model-row={isSelected ? '' : undefined}
                    aria-current={isSelected || undefined}
                    title={item.name}
                    onClick={(e) => {
                      e.stopPropagation();
                      commitModelSelect(item);
                    }}
                    className={`flex min-w-0 flex-1 items-center gap-2 py-1 text-left text-sm ${
                      isSelected ? 'font-semibold text-[var(--ink)]' : 'font-medium text-[var(--ink)]'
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

                  {showGroupHint && (
                    <span className="max-w-[72px] shrink-0 truncate text-xs text-[var(--ink-subtle)]">
                      {item.groupName}
                    </span>
                  )}

                  <button
                    type="button"
                    aria-label={isFavorite ? t('input.modelPicker.unpinFavorite') : t('input.modelPicker.pinFavorite')}
                    aria-pressed={isFavorite}
                    title={isFavorite ? t('input.modelPicker.unpinFavorite') : t('input.modelPicker.pinFavorite')}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleFavorite(item.groupId, item.id);
                    }}
                    className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-opacity ${
                      isFavorite
                        ? 'text-[#D98A2B] opacity-100'
                        : 'text-[var(--ink-subtle)] opacity-0 hover:text-[var(--ink)] focus:opacity-100 group-hover/mrow:opacity-100'
                    }`}
                  >
                    <StarIcon className="h-3.5 w-3.5" fill={isFavorite ? 'currentColor' : 'none'} />
                  </button>

                  {showShortcut && (
                    <kbd
                      aria-hidden="true"
                      className="shrink-0 rounded-md border border-[var(--line)] bg-[var(--paper-inset)] px-1.5 py-0.5 font-mono text-xs font-medium leading-none text-[var(--ink-muted)]"
                    >
                      {`${shortcutPrefix}${index + 1}`}
                    </kbd>
                  )}
                </div>
              );
            })}
          </div>

          {/* Empty states */}
          {isSearching && visibleItems.length === 0 && (
            <div className="px-2.5 py-6 text-center text-xs text-[var(--ink-muted)]">
              {t('input.modelPicker.noMatches')}
            </div>
          )}

          {!isSearching && resolvedTabId === FAVORITES_TAB_ID && visibleItems.length === 0 && (
            <div className="px-2.5 py-6 text-center text-xs text-[var(--ink-muted)]">
              {t('input.modelPicker.favoritesEmpty')}
            </div>
          )}

          {/* Expand / collapse secondary models when a provider has > 5 models */}
          {!isSearching && activeGroup && (hiddenCount > 0 || (isGroupExpanded && activeGroup.models.length > DEFAULT_VISIBLE_MODEL_LIMIT)) && (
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
  const { open, onClose, anchorRef, inlinePreview = false } = props;
  const dismissAndRestoreFocus = useCallback(() => {
    onClose();
    anchorRef.current?.focus({ preventScroll: true });
  }, [anchorRef, onClose]);

  if (!open) return null;

  if (inlinePreview) {
    return <ChatModelPickerContent {...props} />;
  }

  return (
    <Popover
      open={open}
      onClose={dismissAndRestoreFocus}
      anchorRef={anchorRef}
      placement="top-end"
      offset={8}
      maxHeight="min(384px, calc(100dvh - 24px))"
      closeOnEscape={false}
      unstyled
    >
      <ChatModelPickerContent {...props} />
    </Popover>
  );
}

export default ChatModelPickerPopover;
