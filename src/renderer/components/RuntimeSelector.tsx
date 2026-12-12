// RuntimeSelector — dropdown to switch between Agent Runtime types (v0.1.59)
// Used by the Launcher and Agent settings; a Chat Session's Runtime is read-only.

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  HelpIcon,
  SettingsIcon,
} from '@/components/icons';
import { useTranslation } from 'react-i18next';

import { Popover } from '@/components/ui/Popover';
import Tip from '@/components/Tip';
import { RUNTIME_PRESENTATION } from '@/components/runtimePresentation';
import RuntimeIcon from '@/components/RuntimeIcon';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { ANTIGRAVITY_INSTALL_DOCS_URL } from '@/utils/antigravityCatalog';
import { openExternal } from '@/utils/openExternal';
import type { RuntimeType, RuntimeDetections } from '../../shared/types/runtime';
import {
  AGENT_RUNTIME_DISTRIBUTION_POLICY,
  isRuntimeAllowedByDistribution,
  type AgentRuntimeDistributionPolicy,
} from '../../shared/integrated-runtimes/distribution-policy';

// Runtime types that have backend implementations (not just type definitions)
const IMPLEMENTED_RUNTIMES = new Set<RuntimeType>(['builtin', 'claude-code', 'codex', 'antigravity']);

export const CODEX_CLI_INSTALL_DOCS_URL = 'https://developers.openai.com/codex/cli/';
export const CLAUDE_CODE_INSTALL_DOCS_URL = 'https://docs.anthropic.com/en/docs/claude-code/overview';

const EXTERNAL_CLI_INSTALL_GUIDES: Partial<
  Record<RuntimeType, { url: string; labelKey: string }>
> = {
  antigravity: {
    url: ANTIGRAVITY_INSTALL_DOCS_URL,
    labelKey: 'runtime.agyInstallGuide',
  },
  codex: {
    url: CODEX_CLI_INSTALL_DOCS_URL,
    labelKey: 'runtime.codexInstallGuide',
  },
  'claude-code': {
    url: CLAUDE_CODE_INSTALL_DOCS_URL,
    labelKey: 'runtime.claudeCodeInstallGuide',
  },
};

// ─── Runtime display metadata ───

const RUNTIME_OPTIONS: {
  type: RuntimeType;
  name: string;
  shortName: string;
  group: 'integrated' | 'external';
}[] = (
  [
    ['builtin', 'integrated'],
    ['claude-code', 'external'],
    ['antigravity', 'external'],
    ['codex', 'external'],
  ] as const
).map(([type, group]) => ({
  type,
  name: RUNTIME_PRESENTATION[type].name,
  shortName: RUNTIME_PRESENTATION[type].shortName ?? RUNTIME_PRESENTATION[type].name,
  group,
}));

function RuntimeGroupHeading({ group }: { group: 'integrated' | 'external' }) {
  const { t } = useTranslation('chat');
  const label = t(group === 'integrated' ? 'runtime.integrated' : 'runtime.externalCli');
  const description = t(group === 'integrated' ? 'runtime.integratedHelp' : 'runtime.externalCliHelp');

  return (
    <div className="flex items-center gap-1.5 px-3 pb-1.5 pt-2 text-xs font-medium text-[var(--ink-muted)]">
      <span>{label}</span>
      <Tip label={description} wrap>
        <button
          type="button"
          aria-label={`${label}: ${description}`}
          className="inline-flex h-4 w-4 items-center justify-center rounded-full text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]"
        >
          <HelpIcon className="h-3 w-3" aria-hidden="true" />
        </button>
      </Tip>
    </div>
  );
}

// ─── Component ───

interface RuntimeSelectorProps {
  value: RuntimeType;
  detections: RuntimeDetections;
  detecting?: boolean;
  detectionFailed?: boolean;
  onDetectAgain?: () => void;
  onChange: (runtime: RuntimeType) => void;
  /** Overrides the shown name when the same runtime type has another owner (Managed Codex under the Codex type). */
  valueLabel?: string;
  /** Which row of the menu is marked as chosen. Defaults to `value`. The launcher passes the SAVED runtime here
   *  while `value` shows who really executes: a Managed Codex model under a DSH preference shows Codex on the
   *  button, but the menu must keep marking DSH, not the external Codex CLI row that shares the 'codex' type. */
  markedValue?: RuntimeType;
  variant?: 'launcher' | 'panel' | 'picker';
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onOpenSettings?: () => void;
  disabled?: boolean;
  disabledReason?: string;
  onDisabledClick?: () => void;
  distributionPolicy?: AgentRuntimeDistributionPolicy;
  integratedOnly?: boolean;
}

export default memo(function RuntimeSelector({
  value,
  detections,
  detecting = false,
  detectionFailed = false,
  onDetectAgain,
  onChange,
  valueLabel,
  markedValue,
  variant = 'launcher',
  open: controlledOpen,
  onOpenChange,
  onOpenSettings,
  disabled = false,
  disabledReason,
  onDisabledClick,
  distributionPolicy = AGENT_RUNTIME_DISTRIBUTION_POLICY,
  integratedOnly = false,
}: RuntimeSelectorProps) {
  const { t } = useTranslation('chat');
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  useEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  }, [onOpenChange]);

  const setOpenState = useCallback((next: boolean) => {
    if (controlledOpen === undefined) {
      setUncontrolledOpen(next);
    }
    onOpenChangeRef.current?.(next);
  }, [controlledOpen]);

  useEffect(() => {
    if (!disabled || !open) return;
    const timer = window.setTimeout(() => setOpenState(false), 0);
    return () => window.clearTimeout(timer);
  }, [disabled, open, setOpenState]);

  const menuOpen = open && !disabled;
  const isPickerVariant = variant === 'picker';
  const popoverZIndex = isPickerVariant ? 270 : 260;

  // Register with close layer system so Cmd+W dismisses dropdown before closing outer layers/Tab
  useCloseLayer(() => {
    if (menuOpen) { setOpenState(false); return true; }
    return false;
  }, menuOpen ? (isPickerVariant ? popoverZIndex : 10) : -1);

  const handleSelect = useCallback((type: RuntimeType) => {
    if (disabled) return;
    const detection = detections[type];
    if (!detection?.installed) return; // Can't select uninstalled runtime
    setOpenState(false);
    onChange(type);
  }, [detections, onChange, disabled, setOpenState]);

  const availableOptions = RUNTIME_OPTIONS.filter(option =>
    (!integratedOnly || option.group === 'integrated') &&
    isRuntimeAllowedByDistribution(distributionPolicy, option.type),
  );
  const currentOption = availableOptions.find(o => o.type === value) ?? availableOptions[0];
  if (!currentOption) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-disabled={disabled}
        aria-expanded={menuOpen}
        onClick={(event) => {
          if (variant === 'launcher' || isPickerVariant) event.stopPropagation();
          if (disabled) {
            onDisabledClick?.();
            return;
          }
          setOpenState(!menuOpen);
        }}
        className={`${variant === 'panel'
          ? 'flex w-full min-w-0 items-center justify-between gap-3 rounded-lg border border-[var(--line)] px-3 py-2 text-sm text-[var(--ink)] [--runtime-icon-surface:var(--paper-elevated)]'
          : isPickerVariant
            ? 'inline-flex h-8 min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-2 text-left text-sm font-medium text-[var(--ink)] [--runtime-icon-surface:var(--paper-elevated)]'
            // Launcher toolbar control: borderless ghost pill aligned with +, Permission, Tools, and Model.
            // No chevron — the whole name is the click target that opens the list.
            : 'inline-flex h-[30px] min-w-0 items-center gap-1.5 rounded-[8px] px-2 text-sm font-medium text-[var(--ink)] [--runtime-icon-surface:var(--paper-elevated)]'
        } transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${disabled
          ? 'cursor-not-allowed opacity-50'
          : menuOpen
            ? 'bg-[var(--hover-bg)] text-[var(--ink)] [--runtime-icon-surface:var(--hover-bg)]'
            : `${variant === 'panel' ? 'bg-transparent ' : ''}hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] hover:[--runtime-icon-surface:var(--hover-bg)]`
        }`}
        title={disabled ? disabledReason : `Runtime: ${valueLabel ?? currentOption.name}`}
      >
        <span className={`flex min-w-0 items-center ${variant === 'panel' ? 'gap-3' : 'gap-1.5'}`}>
          <RuntimeIcon type={value} size={16} />
          <span className="truncate">{valueLabel ?? (variant === 'panel' ? currentOption.name : currentOption.shortName)}</span>
        </span>
        {variant === 'panel' && (
          <ChevronUpIcon className={`h-3 w-3 shrink-0 text-[var(--ink-muted)] transition-transform ${menuOpen ? '' : 'rotate-180'}`} />
        )}
        {isPickerVariant && (
          <ChevronDownIcon className={`h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] transition-transform ${menuOpen ? 'rotate-180' : ''}`} />
        )}
      </button>
      <Popover
        open={menuOpen}
        onClose={() => setOpenState(false)}
        anchorRef={triggerRef}
        placement={isPickerVariant ? 'bottom-start' : 'top-start'}
        zIndex={popoverZIndex}
        maxHeight="min(540px, 75dvh)"
        className="w-88 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl py-2"
      >
        <div data-runtime-selector-menu>
        <div
          className="flex items-center justify-between gap-2 px-3 pb-1 pt-1"
          onClick={(event) => { if (isPickerVariant) event.stopPropagation(); }}
        >
          <span className="text-xs font-semibold text-[var(--ink-muted)]">{t('runtime.header')}</span>
          {onOpenSettings && (
            <button
              type="button"
              onClick={(event) => { event.stopPropagation(); setOpenState(false); onOpenSettings(); }}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
            >
              <SettingsIcon className="h-3 w-3" />
              {t('runtime.settings')}
            </button>
          )}
        </div>
        {availableOptions.map((opt, index) => {
          const detection = detections[opt.type];
          const installed = opt.type === 'builtin' || (detection?.installed && detection.reason !== 'protocol-mismatch' && IMPLEMENTED_RUNTIMES.has(opt.type));
          const selected = opt.type === (markedValue ?? value);
          const installGuide = !installed && !detecting && !detectionFailed
            ? EXTERNAL_CLI_INSTALL_GUIDES[opt.type]
            : undefined;
          const groupStart = index === 0 || availableOptions[index - 1].group !== opt.group;
          return (
            <div key={opt.type}>
              {groupStart && (
                <>
                  {index > 0 && <div className="mx-3 my-2 h-px bg-[var(--line-subtle)]" />}
                  <RuntimeGroupHeading group={opt.group} />
                </>
              )}
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  if (installed) handleSelect(opt.type);
                }}
                disabled={!installed}
                aria-pressed={selected}
                title={opt.name}
                className={`flex w-full items-center gap-3 px-3 py-3 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent)] ${selected && installed
                  ? 'bg-[var(--accent-warm-subtle)] [--runtime-icon-surface:var(--accent-warm-subtle)]'
                  : '[--runtime-icon-surface:var(--paper-elevated)]'
                } ${installed
                  ? selected ? '' : 'hover:bg-[var(--hover-bg)] hover:[--runtime-icon-surface:var(--hover-bg)]'
                  : 'cursor-not-allowed opacity-40'
                }`}
              >
                <span className="flex w-9 shrink-0 items-center">
                  <RuntimeIcon type={opt.type} size={20} />
                </span>
                <span className={`min-w-0 flex-1 truncate text-sm font-medium ${selected ? 'text-[var(--accent)]' : 'text-[var(--ink)]'}`}>
                  {opt.name}
                </span>
                {installed ? (
                  <CheckIcon className={`h-3.5 w-3.5 shrink-0 text-[var(--accent)] ${selected ? '' : 'invisible'}`} aria-hidden="true" />
                ) : (
                  <span className="shrink-0 text-xs text-[var(--ink-subtle)]">
                    {detecting ? t('runtime.detecting') : detectionFailed ? t('runtime.detectFailed') : opt.type === 'antigravity' ? t(detection?.installed ? 'runtime.upgradeAgy' : 'runtime.installAgy') : detection?.installed && !IMPLEMENTED_RUNTIMES.has(opt.type)
                      ? t('runtime.comingSoon')
                      : t('runtime.notInstalled')}
                  </span>
                )}
              </button>
              {installGuide && (
                <button
                  type="button"
                  className="ml-[60px] mb-1 rounded px-1.5 py-0.5 text-xs text-[var(--accent)] hover:underline"
                  onClick={(event) => {
                    event.stopPropagation();
                    void openExternal(installGuide.url);
                  }}
                >
                  {t(installGuide.labelKey)}
                </button>
              )}
            </div>
          );
        })}
        {onDetectAgain && !integratedOnly && (
          <div className="mx-3 mt-1 border-t border-[var(--line-subtle)] pt-1">
            <button type="button" className="rounded px-1.5 py-1 text-xs font-medium text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] disabled:opacity-50" onClick={onDetectAgain} disabled={detecting}>
              {t('runtime.detectAgain')}
            </button>
          </div>
        )}
        </div>
      </Popover>
    </>
  );
});
