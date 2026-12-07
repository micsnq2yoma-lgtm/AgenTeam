import {
  BanIcon,
  CheckIcon,
  ClipboardListIcon,
  HandIcon,
  ShieldCheckIcon,
  WrenchIcon,
  ZapIcon,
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
      return <ClipboardListIcon aria-hidden="true" className={className} strokeWidth={1.75} />;
    case 'ask':
      return <HandIcon aria-hidden="true" className={className} strokeWidth={1.75} />;
    case 'auto':
      return <ShieldCheckIcon aria-hidden="true" className={className} strokeWidth={1.75} />;
    case 'full_access':
      return <ZapIcon aria-hidden="true" className={className} strokeWidth={1.75} />;
    case 'dontAsk':
      return <BanIcon aria-hidden="true" className={className} strokeWidth={1.75} />;
    case 'custom':
      return <WrenchIcon aria-hidden="true" className={className} strokeWidth={1.75} />;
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
      <div className="py-1">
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
              className={`flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors ${
                selected ? 'bg-[var(--accent)]/10' : 'hover:bg-[var(--hover-bg)]'
              }`}
            >
              <span
                data-permission-mode-icon-tray={selected ? 'selected' : 'default'}
                className={`flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md transition-colors ${
                  selected
                    ? 'bg-[var(--paper-elevated)] text-[var(--accent)]'
                    : 'bg-[var(--paper)] text-[var(--ink-muted)]'
                }`}
              >
                <PermissionModeIcon
                  value={item.value}
                  runtime={runtime}
                  fallback={item.icon}
                  className="h-3.5 w-3.5 shrink-0"
                />
              </span>
              <span className="min-w-0 flex-1">
                <span className={`block truncate text-sm font-medium ${
                  selected ? 'text-[var(--accent)]' : 'text-[var(--ink)]'
                }`}>
                  {item.label}
                </span>
                <span className="mt-0.5 block text-xs text-[var(--ink-muted)]">{item.description}</span>
              </span>
              {selected && (
                <CheckIcon
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]"
                />
              )}
            </button>
          );
        })}
      </div>
    </>
  );
}
