import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import agenteamMark from '@/assets/brand/agenteam-mark.svg';
import { CheckIcon, ChevronDownIcon, MoonIcon, SunIcon } from '@/components/icons';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { themeRegistry, type AppearanceMode, type ThemeId, type ThemeSelection } from '@/theme';
import { Z_CLASS, Z_LAYER } from '@/utils/zLayers';
import { FIRST_RUN_APPEARANCE_MODE, FIRST_RUN_THEME_ID } from '../../shared/themeOnboarding';

export interface FirstRunThemeOnboardingResult {
  themeId: ThemeId;
  appearanceMode: AppearanceMode;
  themeSelectionExplicit: true;
  themeOnboardingCompleted: true;
}

export interface FirstRunThemeOnboardingModalProps {
  initialThemeId?: ThemeId;
  initialAppearanceMode?: 'light' | 'dark';
  onPreviewChange: (selection: ThemeSelection) => void;
  onPreviewReset?: () => void;
  onComplete: (result: FirstRunThemeOnboardingResult) => void | Promise<void>;
}

interface MiniPreviewPalette {
  canvas: string;
  sidebar: string;
  border: string;
  bar: string;
  bubble: string;
  line: string;
  accent: string;
}

const PRIMARY_THEME_IDS = ['agenteam-light', 'agenteam-warm'] as const;

function getMiniPreviewPalette(themeId: ThemeId, scheme: 'light' | 'dark'): MiniPreviewPalette {
  if (themeId === 'agenteam-warm') {
    return scheme === 'dark'
      ? {
          canvas: '#1e1c19',
          sidebar: '#151311',
          border: 'rgb(240 232 222 / 0.12)',
          bar: 'rgb(240 232 222 / 0.16)',
          bubble: '#120f0d',
          line: 'rgb(240 232 222 / 0.24)',
          accent: '#d97757',
        }
      : {
          canvas: '#faf9f6',
          sidebar: '#f3efe8',
          border: 'rgb(42 37 33 / 0.12)',
          bar: 'rgb(42 37 33 / 0.16)',
          bubble: '#2a2521',
          line: 'rgb(42 37 33 / 0.22)',
          accent: '#c6613f',
        };
  }
  if (themeId === 'court') {
    return scheme === 'dark'
      ? {
          canvas: '#1f1f1f',
          sidebar: '#090b10',
          border: 'rgb(106 141 216 / 0.24)',
          bar: 'rgb(242 242 242 / 0.18)',
          bubble: '#f2f2f2',
          line: 'rgb(106 141 216 / 0.45)',
          accent: '#6a8dd8',
        }
      : {
          canvas: '#ffffff',
          sidebar: '#f3f5fb',
          border: 'rgb(18 43 104 / 0.16)',
          bar: 'rgb(18 43 104 / 0.18)',
          bubble: '#000000',
          line: 'rgb(18 43 104 / 0.30)',
          accent: '#122b68',
        };
  }
  // AgenTeam Light (default)
  return scheme === 'dark'
    ? {
        canvas: '#191919',
        sidebar: '#1f1f1f',
        border: 'rgb(255 255 255 / 0.12)',
        bar: 'rgb(255 255 255 / 0.18)',
        bubble: '#2b2b2d',
        line: 'rgb(255 255 255 / 0.24)',
        accent: '#d97757',
      }
    : {
        canvas: '#ffffff',
        sidebar: '#fafafa',
        border: 'rgb(0 0 0 / 0.10)',
        bar: 'rgb(0 0 0 / 0.14)',
        bubble: '#f2f2f2',
        line: 'rgb(0 0 0 / 0.22)',
        accent: '#c6613f',
      };
}

function ThemeMiniThumbnail({
  themeId,
  scheme,
}: {
  themeId: ThemeId;
  scheme: 'light' | 'dark';
}) {
  const palette = getMiniPreviewPalette(themeId, scheme);
  return (
    <div
      aria-hidden="true"
      className="grid h-24 w-full grid-cols-[28%_1fr] overflow-hidden rounded-lg border transition-colors"
      style={{ backgroundColor: palette.canvas, borderColor: palette.border }}
    >
      <div
        className="flex flex-col gap-1.5 border-r p-2"
        style={{ backgroundColor: palette.sidebar, borderColor: palette.border }}
      >
        <div className="h-1.5 w-3/4 rounded-full" style={{ backgroundColor: palette.line }} />
        <div className="h-1.5 w-full rounded-full" style={{ backgroundColor: palette.bar }} />
        <div className="h-1.5 w-2/3 rounded-full" style={{ backgroundColor: palette.bar }} />
      </div>
      <div className="flex flex-col justify-between p-2.5">
        <div className="flex flex-col gap-1.5">
          <div
            className="ml-auto h-3.5 w-1/2 rounded-md border"
            style={{ backgroundColor: palette.bubble, borderColor: palette.border }}
          />
          <div className="h-1.5 w-4/5 rounded-full" style={{ backgroundColor: palette.line }} />
          <div className="h-1.5 w-3/5 rounded-full" style={{ backgroundColor: palette.bar }} />
        </div>
        <div
          className="flex items-center justify-end rounded-md border px-1.5 py-1"
          style={{ borderColor: palette.border }}
        >
          <div className="h-2 w-2 rounded-xs" style={{ backgroundColor: palette.accent }} />
        </div>
      </div>
    </div>
  );
}

function CompactThemeSwatch({
  themeId,
  scheme,
}: {
  themeId: ThemeId;
  scheme: 'light' | 'dark';
}) {
  const palette = getMiniPreviewPalette(themeId, scheme);
  return (
    <span
      aria-hidden="true"
      className="grid h-6 w-8 shrink-0 grid-cols-[36%_1fr] overflow-hidden rounded border"
      style={{ backgroundColor: palette.canvas, borderColor: palette.border }}
    >
      <span style={{ backgroundColor: palette.sidebar }} />
      <span className="flex items-center justify-center">
        <span className="h-2 w-2 rounded-full" style={{ backgroundColor: palette.accent }} />
      </span>
    </span>
  );
}

export default function FirstRunThemeOnboardingModal({
  initialThemeId = FIRST_RUN_THEME_ID,
  initialAppearanceMode = FIRST_RUN_APPEARANCE_MODE === 'dark' ? 'dark' : 'light',
  onPreviewChange,
  onPreviewReset,
  onComplete,
}: FirstRunThemeOnboardingModalProps) {
  const { t } = useTranslation('app');
  const [selectedThemeId, setSelectedThemeId] = useState<ThemeId>(initialThemeId);
  const [selectedScheme, setSelectedScheme] = useState<'light' | 'dark'>(initialAppearanceMode);
  const [otherExpanded, setOtherExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const onPreviewResetRef = useRef(onPreviewReset);
  useEffect(() => {
    onPreviewResetRef.current = onPreviewReset;
  }, [onPreviewReset]);
  useEffect(() => () => {
    onPreviewResetRef.current?.();
  }, []);

  const allThemes = useMemo(() => themeRegistry.getAcceptedDefinitions(), []);
  const primaryThemes = useMemo(
    () => PRIMARY_THEME_IDS
      .map((id) => allThemes.find((item) => item.id === id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item)),
    [allThemes],
  );
  const otherThemes = useMemo(
    () => allThemes.filter((item) => !(PRIMARY_THEME_IDS as readonly string[]).includes(item.id)),
    [allThemes],
  );

  const selectedOtherTheme = useMemo(
    () => otherThemes.find((item) => item.id === selectedThemeId) ?? null,
    [otherThemes, selectedThemeId],
  );

  const handleSelectTheme = useCallback((themeId: ThemeId) => {
    setSelectedThemeId(themeId);
    onPreviewChange({ themeId, appearanceMode: selectedScheme });
  }, [onPreviewChange, selectedScheme]);

  const handleSelectScheme = useCallback((scheme: 'light' | 'dark') => {
    setSelectedScheme(scheme);
    onPreviewChange({ themeId: selectedThemeId, appearanceMode: scheme });
  }, [onPreviewChange, selectedThemeId]);

  const submitResult = useCallback((result: FirstRunThemeOnboardingResult, logContext: string) => {
    if (saving) return;
    setSaving(true);
    try {
      void Promise.resolve(onComplete(result))
        .catch((error) => {
          console.error(`[FirstRunThemeOnboarding] Failed to ${logContext}:`, error);
        })
        .finally(() => {
          setSaving(false);
        });
    } catch (error) {
      console.error(`[FirstRunThemeOnboarding] Failed to ${logContext}:`, error);
      setSaving(false);
    }
  }, [onComplete, saving]);

  const handleConfirm = useCallback(() => {
    submitResult({
      themeId: selectedThemeId,
      appearanceMode: selectedScheme,
      themeSelectionExplicit: true,
      themeOnboardingCompleted: true,
    }, 'save theme selection');
  }, [selectedScheme, selectedThemeId, submitResult]);

  const handleSkip = useCallback(() => {
    submitResult({
      themeId: FIRST_RUN_THEME_ID,
      appearanceMode: FIRST_RUN_APPEARANCE_MODE,
      themeSelectionExplicit: true,
      themeOnboardingCompleted: true,
    }, 'persist skipped theme default');
  }, [submitResult]);

  useCloseLayer(() => {
    handleSkip();
    return true;
  }, Z_LAYER.themeOnboarding);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        handleSkip();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handleSkip]);

  const getThemeSubtitle = (themeId: ThemeId, fallback: string) => {
    if (themeId === 'agenteam-light') return t('themeOnboarding.lightDesc');
    if (themeId === 'agenteam-warm') return t('themeOnboarding.warmDesc');
    if (themeId === 'court') return t('themeOnboarding.courtDesc');
    return fallback;
  };

  const getThemeLabel = (themeId: ThemeId, fallback: string) => {
    if (themeId === 'court') return t('themeOnboarding.courtName');
    return fallback;
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="first-run-theme-onboarding-title"
      data-testid="first-run-theme-onboarding-modal"
      className={`fixed inset-0 ${Z_CLASS.themeOnboarding} flex items-center justify-center bg-black/30 p-6 backdrop-blur-xs dark:bg-black/55`}
    >
      <div className="w-full max-w-[580px] rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)]/95 p-6 text-[var(--ink)] shadow-2xl backdrop-blur-md">
        {/* Header */}
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <img
              src={agenteamMark}
              alt="AgenTeam"
              draggable={false}
              className="h-9 w-9 shrink-0 rounded-lg object-contain"
            />
            <div>
              <h2
                id="first-run-theme-onboarding-title"
                className="text-lg font-semibold leading-snug text-[var(--ink)]"
              >
                {t('themeOnboarding.title')}
              </h2>
              <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                {t('themeOnboarding.subtitle')}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={handleSkip}
            className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50"
          >
            {t('themeOnboarding.skip')}
          </button>
        </div>

        {/* Primary Theme Cards (Light & Warm) */}
        <div
          role="radiogroup"
          aria-label={t('themeOnboarding.primaryThemesAria')}
          className="mt-5 grid grid-cols-2 gap-3"
        >
          {primaryThemes.map((theme) => {
            const isSelected = selectedThemeId === theme.id;
            const isDefault = theme.id === FIRST_RUN_THEME_ID;
            return (
              <button
                key={theme.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                onClick={() => handleSelectTheme(theme.id)}
                className={`group flex flex-col rounded-xl border p-3 text-left transition-all ${
                  isSelected
                    ? 'border-[var(--control-accent)] bg-[var(--accent-warm-subtle)] ring-1 ring-[var(--control-accent)]/30'
                    : 'border-[var(--line)] bg-[var(--paper)] hover:border-[var(--line-strong)] hover:bg-[var(--hover-bg)]'
                }`}
              >
                <ThemeMiniThumbnail themeId={theme.id} scheme={selectedScheme} />
                <div className="mt-2.5 flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-sm font-semibold text-[var(--ink)]">
                      {theme.displayName}
                    </span>
                    {isDefault && (
                      <span className="shrink-0 rounded bg-[var(--accent-warm-subtle)] px-1.5 py-0.5 text-xs font-medium text-[var(--accent-text)]">
                        {t('themeOnboarding.defaultBadge')}
                      </span>
                    )}
                  </div>
                  <span
                    aria-hidden="true"
                    className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
                      isSelected
                        ? 'border-[var(--control-accent)] bg-[var(--control-accent)] text-[var(--on-control-accent)]'
                        : 'border-[var(--line-strong)] bg-transparent'
                    }`}
                  >
                    {isSelected && <CheckIcon size={11} />}
                  </span>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-[var(--ink-muted)]">
                  {getThemeSubtitle(theme.id, theme.description)}
                </p>
              </button>
            );
          })}
        </div>

        {/* Light / Dark Appearance Toggle Row */}
        <div className="mt-4 flex items-center justify-between gap-4 rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3.5 py-2.5">
          <div className="min-w-0">
            <div className="text-sm font-medium text-[var(--ink)]">
              {t('themeOnboarding.appearanceTitle')}
            </div>
            <div className="text-xs text-[var(--ink-muted)]">
              {t('themeOnboarding.appearanceSubtitle')}
            </div>
          </div>
          <div
            role="radiogroup"
            aria-label={t('themeOnboarding.appearanceTitle')}
            className="inline-flex shrink-0 items-center rounded-lg border border-[var(--line)] bg-[var(--paper-inset)] p-0.5"
          >
            {([
              { id: 'light' as const, label: t('themeOnboarding.day'), Icon: SunIcon },
              { id: 'dark' as const, label: t('themeOnboarding.night'), Icon: MoonIcon },
            ]).map(({ id, label, Icon }) => {
              const active = selectedScheme === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => handleSelectScheme(id)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    active
                      ? 'bg-[var(--control-accent)] text-[var(--on-control-accent)] shadow-xs'
                      : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                  }`}
                >
                  <Icon size={14} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Collapsible Other Themes Section */}
        {otherThemes.length > 0 && (
          <div className="mt-3 rounded-xl border border-[var(--line)] bg-[var(--paper)]">
            <button
              type="button"
              aria-expanded={otherExpanded}
              onClick={() => setOtherExpanded((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink)]"
            >
              <span className="truncate">
                {selectedOtherTheme
                  ? t('themeOnboarding.otherThemesSelected', {
                      count: otherThemes.length,
                      name: getThemeLabel(selectedOtherTheme.id, selectedOtherTheme.displayName),
                    })
                  : t('themeOnboarding.otherThemes', { count: otherThemes.length })}
              </span>
              <ChevronDownIcon
                size={14}
                className={`shrink-0 text-[var(--ink-muted)] transition-transform ${
                  otherExpanded ? 'rotate-180' : ''
                }`}
              />
            </button>

            {otherExpanded && (
              <div
                role="radiogroup"
                aria-label={t('themeOnboarding.otherThemes', { count: otherThemes.length })}
                className="border-t border-[var(--line)] p-2"
              >
                {otherThemes.map((theme) => {
                  const isSelected = selectedThemeId === theme.id;
                  return (
                    <button
                      key={theme.id}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      onClick={() => handleSelectTheme(theme.id)}
                      className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors ${
                        isSelected
                          ? 'bg-[var(--accent-warm-subtle)] ring-1 ring-[var(--control-accent)]/40'
                          : 'hover:bg-[var(--hover-bg)]'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <CompactThemeSwatch themeId={theme.id} scheme={selectedScheme} />
                        <div className="min-w-0">
                          <div className="truncate text-xs font-semibold text-[var(--ink)]">
                            {getThemeLabel(theme.id, theme.displayName)}
                          </div>
                          <div className="truncate text-xs text-[var(--ink-muted)]">
                            {getThemeSubtitle(theme.id, theme.description)}
                          </div>
                        </div>
                      </div>
                      <span
                        aria-hidden="true"
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
                          isSelected
                            ? 'border-[var(--control-accent)] bg-[var(--control-accent)] text-[var(--on-control-accent)]'
                            : 'border-[var(--line-strong)] bg-transparent'
                        }`}
                      >
                        {isSelected && <CheckIcon size={11} />}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Footer */}
        <div className="mt-5 flex items-center justify-between gap-4">
          <span className="text-xs text-[var(--ink-muted)]">
            {t('themeOnboarding.footerHint')}
          </span>
          <button
            type="button"
            disabled={saving}
            onClick={handleConfirm}
            className="shrink-0 rounded-lg bg-[var(--control-accent)] px-4 py-2 text-sm font-medium text-[var(--on-control-accent)] transition-colors hover:bg-[var(--control-accent-hover)] disabled:opacity-50"
          >
            {t('themeOnboarding.start')}
          </button>
        </div>
      </div>
    </div>
  );
}
