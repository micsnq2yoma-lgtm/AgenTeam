import { useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertIcon } from '@/components/icons';
import { Popover } from '@/components/ui/Popover';
import { useCloseLayer } from '@/hooks/useCloseLayer';

export type ProviderCardStatusTone = 'success' | 'running' | 'warning' | 'error' | 'idle';

const STATUS_DOT_CLASS: Record<ProviderCardStatusTone, string> = {
  success: 'bg-[var(--success)]',
  running: 'bg-[var(--status-running)]',
  warning: 'bg-[var(--warning)]',
  error: 'bg-[var(--error)]',
  idle: 'bg-[var(--ink-subtle)]',
};

/**
 * Unified grid layout across all 3 provider groups (Subscriptions & CLI,
 * Organization Models, API Providers). Uses `auto-fill` (never `auto-fit`) so
 * single trailing cards keep standard column width, and `items-stretch` with
 * fixed `--provider-card-h` so every card has identical height.
 */
export const PROVIDER_CARD_GRID_CLASS =
  'grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,290px),1fr))] items-stretch gap-3';

/** Standard 32x32 (`size-8`) icon button inside provider card header/footer. */
export const PROVIDER_CARD_ICON_BTN_CLASS =
  'flex size-8 shrink-0 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:cursor-wait disabled:opacity-50';

/** Unified `h-8 text-sm font-medium` primary action button for card footer. */
export const PROVIDER_CARD_PRIMARY_BTN_CLASS =
  'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-[var(--button-primary-bg)] px-3 text-sm font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:cursor-wait disabled:opacity-60';

/** Unified `h-8 text-sm font-medium` secondary action button for card footer. */
export const PROVIDER_CARD_SECONDARY_BTN_CLASS =
  'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 text-sm font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:cursor-wait disabled:opacity-60';

/** Normalize legacy full-width subscription parentheses to half-width (`Name (订阅)`). */
export function normalizeProviderDisplayName(name: string): string {
  return name.replace(/\s*（订阅）/g, ' (订阅)');
}

interface ProviderErrorDetailButtonProps {
  summary: string;
  detail?: string;
  label?: string;
}

/**
 * Compact `size-8` error-detail trigger that reveals full diagnostic text inside
 * the shared portaled `Popover` so multi-line errors never expand card height.
 */
export function ProviderErrorDetailButton({
  summary,
  detail,
  label,
}: ProviderErrorDetailButtonProps) {
  const { t } = useTranslation('settings');
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const contentId = useId();

  useCloseLayer(() => {
    if (!open) return false;
    setOpen(false);
    return true;
  }, 260);

  const buttonLabel = label ?? t('providers.verify.errorDetails');
  const detailText = detail && detail !== summary ? detail : undefined;

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-label={buttonLabel}
        aria-expanded={open}
        aria-controls={open ? contentId : undefined}
        title={buttonLabel}
        className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-[var(--error-bg)] text-[var(--error)] transition-colors hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-border)]"
      >
        <AlertIcon className="h-4 w-4" aria-hidden="true" />
      </button>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        placement="bottom-end"
        className="w-80 max-w-[min(22rem,calc(100vw-1rem))] p-3"
      >
        <div id={contentId} className="space-y-1.5">
          <p className="text-xs font-medium text-[var(--error)]">{summary}</p>
          {detailText && (
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-[var(--paper-inset)] p-2 font-mono text-xs text-[var(--ink-secondary)]">
              {detailText}
            </pre>
          )}
        </div>
      </Popover>
    </>
  );
}

export interface ProviderCardShellProps {
  /** Official vendor mark rendered in the 36x36 header icon box. */
  icon: ReactNode;
  /** Semantic status dot tone in top-right header (no duplicate status text in header). */
  statusTone: ProviderCardStatusTone;
  /** Accessible label & tooltip for the status dot. */
  statusLabel: string;
  /** Optional `data-org-quota-state` attribute attached to the status dot. */
  statusDotOrgQuotaState?: 'available' | 'exhausted';
  /** Optional `size-8` icon tool buttons rendered to the right of the status dot. */
  headerActions?: ReactNode;
  /** Single-line 18px (`text-lg font-semibold`) card title. */
  title: string;
  /** At most 1 compact single-line badge next to the title. */
  badge?: ReactNode;
  /** Single-line comma-joined model preview text (empty renders `emptyModelsText`). */
  modelsSummary: string;
  /** Full model list shown on hover `title` (defaults to `modelsSummary`). */
  modelsTitle?: string;
  /** Fallback text when `modelsSummary` is empty. */
  emptyModelsText?: string;
  /** Model count for the static `tabular-nums` right badge (hidden when 0). */
  modelCount?: number;
  /** Formatted label for `modelCount` (e.g. `11 模型`). */
  modelCountLabel?: string;
  /** Fixed single-line `h-8` footer content pushed to bottom via `mt-auto`. */
  footer: ReactNode;
  /** `data-provider-card` attribute for DOM selectors & tests. */
  dataProviderCard?: string;
  /** `data-org-llm-provider` attribute for organization model cards. */
  dataOrgLlmProvider?: string;
}

/**
 * Single authoritative 4-slot skeleton for all 6 provider card categories.
 *
 * Guarantees identical height (`h-[var(--provider-card-h)]`) across font-size
 * tiers, `rounded-lg` border radius, zero `justify-between` on root, zero
 * multi-line wrapping inside slots, and consistent horizontal baselines.
 */
export function ProviderCardShell({
  icon,
  statusTone,
  statusLabel,
  statusDotOrgQuotaState,
  headerActions,
  title,
  badge,
  modelsSummary,
  modelsTitle,
  emptyModelsText,
  modelCount = 0,
  modelCountLabel,
  footer,
  dataProviderCard,
  dataOrgLlmProvider,
}: ProviderCardShellProps) {
  const { t } = useTranslation('settings');
  const resolvedModelsText = modelsSummary.trim() || emptyModelsText || t('providers.noModels');
  const resolvedModelsTitle = modelsTitle?.trim() || resolvedModelsText;

  return (
    <div
      data-provider-card={dataProviderCard}
      data-org-llm-provider={dataOrgLlmProvider}
      className="group flex h-[var(--provider-card-h)] min-w-0 flex-col rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] p-4 transition-colors hover:border-[var(--line-strong)]"
    >
      {/* Slot 1: Header — brand icon + semantic status dot + size-8 tool actions */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--paper)]">
          {icon}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <span
            role="img"
            aria-label={statusLabel}
            title={statusLabel}
            data-org-quota-state={statusDotOrgQuotaState}
            className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT_CLASS[statusTone]}`}
          />
          {headerActions}
        </div>
      </div>

      {/* Slot 2: Title — 18px single-line heading + at most 1 compact pill */}
      <div className="mt-3 flex min-w-0 shrink-0 items-center gap-1.5">
        <h3
          className="min-w-0 truncate text-lg font-semibold leading-snug text-[var(--ink)]"
          title={title}
        >
          {title}
        </h3>
        {badge && (
          <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs font-medium leading-none text-[var(--ink-muted)]">
            {badge}
          </span>
        )}
      </div>

      {/* Slot 3: Models — single-line comma preview with hover title + static count badge */}
      <div className="mt-1 flex min-w-0 shrink-0 items-center justify-between gap-2">
        <p
          className="min-w-0 flex-1 truncate text-xs text-[var(--ink-secondary)]"
          title={resolvedModelsTitle}
        >
          {resolvedModelsText}
        </p>
        {modelCount > 0 && modelCountLabel && (
          <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs tabular-nums leading-none text-[var(--ink-muted)]">
            {modelCountLabel}
          </span>
        )}
      </div>

      {/* Slot 4: Footer — single-line h-8 bar anchored via mt-auto (no divider line) */}
      <div className="mt-auto flex h-8 min-w-0 shrink-0 items-center justify-between gap-2">
        {footer}
      </div>
    </div>
  );
}
