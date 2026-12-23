import {
  BanIcon,
  CheckIcon,
  ClipboardListIcon,
  HandIcon,
  ShieldCheckIcon,
  WrenchIcon,
  InfinityIcon,
} from '@/components/icons';
import {
  executorForPermissionRuntime,
  tryNativeToCanonicalPermissionMode,
  type CanonicalPermissionMode,
} from '../../shared/canonicalPermission';
import type { RuntimeType } from '../../shared/types/runtime';

export interface PermissionModeMenuItem {
  value: string;
  label: string;
  description: string;
  icon?: string;
}

export type PermissionModeIconKind = CanonicalPermissionMode | 'dontAsk' | 'custom';

const FALLBACK_PERMISSION_MODE_ICON_KINDS: Partial<Record<string, PermissionModeIconKind>> = {
  plan: 'plan',
  suggest: 'plan',
  ask: 'ask',
  'accept-edits': 'ask',
  'auto-edit': 'ask',
  acceptEdits: 'ask',
  default: 'ask',
  'approval-required': 'ask',
  manual: 'ask',
  auto: 'auto',
  smartAuto: 'auto',
  'full-auto': 'auto',
  'workspace-autonomous': 'auto',
  full_access: 'full_access',
  'dangerously-skip-permissions': 'full_access',
  'no-restrictions': 'full_access',
  bypassPermissions: 'full_access',
  fullAgency: 'full_access',
  'full-autonomous': 'full_access',
  dontAsk: 'dontAsk',
  custom: 'custom',
};

export function resolvePermissionModeIconKind(
  value: string | undefined,
  runtime?: RuntimeType,
): PermissionModeIconKind | undefined {
  if (!value) return undefined;
  if (value === 'dontAsk') return 'dontAsk';
  if (value === 'custom') return 'custom';
  if (runtime) {
    const canonical = tryNativeToCanonicalPermissionMode(
      executorForPermissionRuntime(runtime),
      value,
    );
    if (canonical) return canonical;
  }
  return FALLBACK_PERMISSION_MODE_ICON_KINDS[value];
}

export function PermissionModeIcon({
  value,
  runtime,
  fallback,
  className,
}: {
  value: string | undefined;
  runtime?: RuntimeType;
  fallback?: string;
  className: string;
}) {
  switch (resolvePermissionModeIconKind(value, runtime)) {
    case 'plan':
      return <ClipboardListIcon aria-hidden="true" className={className} />;
    case 'ask':
      return <HandIcon aria-hidden="true" className={className} />;
    case 'auto':
      return <ShieldCheckIcon aria-hidden="true" className={className} />;
    case 'full_access':
      return <InfinityIcon aria-hidden="true" className={className} />;
    case 'dontAsk':
      return <BanIcon aria-hidden="true" className={className} />;
    case 'custom':
      return <WrenchIcon aria-hidden="true" className={className} />;
    default:
      return fallback ? <span>{fallback}</span> : null;
  }
}

export function PermissionModeMenuContent({
  items,
  selectedValue,
  runtime,
  onSelect,
  header,
  headerAction,
}: {
  items: readonly PermissionModeMenuItem[];
  selectedValue: string | undefined;
  runtime?: RuntimeType;
  onSelect: (value: string) => void;
  header: string;
  headerAction?: { label: string; onClick: () => void };
}) {
  return (
    <>
      <div className="flex items-center justify-between border-b border-[var(--line)] px-3 py-2">
        <span className="text-xs font-medium text-[var(--ink-muted)]">{header}</span>
        {headerAction && (
          <button
            type="button"
            title={headerAction.label}
            aria-label={headerAction.label}
            onClick={(event) => {
              event.stopPropagation();
              headerAction.onClick();
            }}
            className="text-xs font-medium text-[var(--accent)] transition-colors hover:text-[var(--accent-warm-hover)]"
          >
            {headerAction.label}
          </button>
        )}
      </div>
      <div className="space-y-0.5 px-2 py-1">
        {items.map(item => {
          const selected = selectedValue === item.value;
          return (
            <button
              key={item.value}
              type="button"
              aria-current={selected ? 'true' : undefined}
              onClick={(event) => {
                event.stopPropagation();
                onSelect(item.value);
              }}
              className={`flex w-full items-center gap-[11px] rounded-[10px] px-2 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40 ${
                selected ? 'bg-[var(--accent)]/10' : 'hover:bg-[var(--hover-bg)]'
              }`}
            >
              <span
                data-permission-mode-icon-tray={selected ? 'selected' : 'default'}
                className={`flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[10px] transition-colors ${
                  selected
                    ? 'bg-[var(--accent)] text-[var(--on-accent)] shadow-[var(--theme-shadow-sm)]'
                    : 'bg-[color-mix(in_srgb,var(--paper-inset)_45%,var(--paper-elevated))] text-[var(--ink-secondary)]'
                }`}
              >
                <PermissionModeIcon
                  value={item.value}
                  runtime={runtime}
                  fallback={item.icon}
                  className="h-[18px] w-[18px] shrink-0"
                />
              </span>
              <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
                <span className={`block truncate text-sm font-semibold leading-tight ${
                  selected ? 'text-[var(--accent)]' : 'text-[var(--ink)]'
                }`}>
                  {item.label}
                </span>
                <span className="block truncate whitespace-nowrap text-xs leading-tight text-[var(--ink-muted)]">
                  {item.description}
                </span>
              </span>
              {selected && (
                <CheckIcon
                  aria-hidden="true"
                  className="h-4 w-4 shrink-0 text-[var(--accent)]"
                />
              )}
            </button>
          );
        })}
      </div>
    </>
  );
}
