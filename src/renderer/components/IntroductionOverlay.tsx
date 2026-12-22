/**
 * IntroductionOverlay — Empty-chat welcome hero & custom INTRODUCTION.md surface.
 *
 * When a workspace has no custom INTRODUCTION.md (or still carries the legacy
 * "小 T" / bundled default placeholder), renders the centered animated official
 * AgenTeam brand mark, warm team/agent identity kicker, scenario-aware greeting,
 * single-line subtitle, and three borderless quick-start prompts that fill and
 * focus the chat composer on click.
 *
 * When the user has explicitly customized INTRODUCTION.md in Team Settings,
 * keeps the centered animated brand mark + identity kicker and renders the
 * custom Markdown gracefully underneath.
 */
import { memo, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import AnimatedBrandMark from '@/components/AnimatedBrandMark';
import {
  ArrowUpRightIcon,
  WELCOME_GLYPHS,
  type AppIconComponent,
} from '@/components/icons';
import Markdown from '@/components/Markdown';
import {
  isLegacyDefaultIntroduction,
  resolveWelcomeScenario,
  type WelcomeScenario,
} from '@/hooks/useIntroductionContent';

export interface IntroductionOverlayProps {
  content?: string | null;
  teamName?: string | null;
  employeeName?: string | null;
  templateId?: string | null;
  onSelectPrompt?: (prompt: string) => void;
}

interface StarterSpec {
  icon: AppIconComponent;
  tone: 'warm' | 'neutral';
  key: string;
}

const SCENARIO_STARTERS: Record<WelcomeScenario, readonly [StarterSpec, StarterSpec, StarterSpec]> = {
  'project-execution': [
    { icon: WELCOME_GLYPHS.layers, tone: 'warm', key: 'welcome.projectExecution.starter1' },
    { icon: WELCOME_GLYPHS.globe, tone: 'neutral', key: 'welcome.projectExecution.starter2' },
    { icon: WELCOME_GLYPHS.userPlus, tone: 'neutral', key: 'welcome.projectExecution.starter3' },
  ],
  advisory: [
    { icon: WELCOME_GLYPHS.shieldCheck, tone: 'warm', key: 'welcome.advisory.starter1' },
    { icon: WELCOME_GLYPHS.layers, tone: 'neutral', key: 'welcome.advisory.starter2' },
    { icon: WELCOME_GLYPHS.globe, tone: 'neutral', key: 'welcome.advisory.starter3' },
  ],
  general: [
    { icon: WELCOME_GLYPHS.globe, tone: 'warm', key: 'welcome.general.starter1' },
    { icon: WELCOME_GLYPHS.userPlus, tone: 'neutral', key: 'welcome.general.starter2' },
    { icon: WELCOME_GLYPHS.layers, tone: 'neutral', key: 'welcome.general.starter3' },
  ],
};

const SCENARIO_COPY_PREFIX: Record<WelcomeScenario, string> = {
  'project-execution': 'welcome.projectExecution',
  advisory: 'welcome.advisory',
  general: 'welcome.general',
};

function formatHeroKicker(teamName?: string | null, employeeName?: string | null): string {
  const cleanTeam = teamName?.trim() || '';
  const cleanEmployee = employeeName?.trim() || '';
  if (cleanTeam && cleanEmployee && cleanTeam !== cleanEmployee) {
    return `${cleanTeam} · ${cleanEmployee}`;
  }
  return cleanTeam || cleanEmployee || 'AgenTeam';
}

const IntroductionOverlay = memo(function IntroductionOverlay({
  content,
  teamName,
  employeeName,
  templateId,
  onSelectPrompt,
}: IntroductionOverlayProps) {
  const { t } = useTranslation('chat');
  const [visible, setVisible] = useState(false);

  // Trigger enter animation on mount
  useEffect(() => {
    const raf = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  const useCustomMarkdown = useMemo(
    () => Boolean(content?.trim()) && !isLegacyDefaultIntroduction(content),
    [content],
  );

  const scenario = useMemo(
    () => resolveWelcomeScenario({ templateId, teamName, employeeName }),
    [templateId, teamName, employeeName],
  );

  const kicker = useMemo(
    () => formatHeroKicker(teamName, employeeName),
    [teamName, employeeName],
  );

  const copyPrefix = SCENARIO_COPY_PREFIX[scenario];
  const starters = SCENARIO_STARTERS[scenario];

  return (
    <div
      className={`absolute inset-0 z-[5] overflow-y-auto transition-all duration-300 ease-out ${
        visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-2'
      }`}
      data-testid="introduction-overlay"
      data-welcome-mode={useCustomMarkdown ? 'custom-markdown' : scenario}
    >
      <div
        className={
          useCustomMarkdown
            ? 'mx-auto flex min-h-full w-full max-w-3xl flex-col px-8 pt-10 pb-40'
            : 'mx-auto flex min-h-full w-full max-w-[580px] flex-col justify-center px-6 pt-8 pb-36'
        }
      >
        {/* Centered animated official brand mark + team/agent identity */}
        <div className="mb-8 flex flex-col items-center text-center">
          <AnimatedBrandMark className="mb-3.5" />
          <div
            className="text-sm font-semibold tracking-wide text-[var(--accent-warm)]"
            data-testid="welcome-hero-kicker"
          >
            {kicker}
          </div>
        </div>

        {useCustomMarkdown && content ? (
          <div className="introduction-content" data-testid="welcome-custom-markdown">
            <Markdown raw>{content}</Markdown>
          </div>
        ) : (
          <div className="w-full" data-testid="welcome-hero-body">
            <h1 className="mb-2.5 text-2xl font-semibold tracking-tight text-[var(--ink)]">
              {t(`${copyPrefix}.greeting`)}
            </h1>
            <p className="mb-6 text-sm leading-relaxed text-[var(--ink-muted)] sm:whitespace-nowrap">
              {t(`${copyPrefix}.subtitle`)}
            </p>
            <div className="flex flex-col items-start gap-2">
              {starters.map((starter) => {
                const Icon = starter.icon;
                const promptText = t(starter.key);
                const badgeClass = starter.tone === 'warm'
                  ? 'bg-[var(--accent-warm-subtle)] text-[var(--accent-warm)]'
                  : 'bg-[var(--paper-inset)] text-[var(--ink-muted)]';
                return (
                  <button
                    key={starter.key}
                    type="button"
                    onClick={() => onSelectPrompt?.(promptText)}
                    className="group inline-flex w-fit max-w-full cursor-pointer items-center gap-2.5 rounded-xl py-1.5 pr-3 pl-0 text-left text-sm text-[var(--ink)] transition-all duration-150 hover:bg-[var(--paper-inset)] hover:pl-2"
                  >
                    <span
                      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${badgeClass}`}
                    >
                      <Icon size={14} />
                    </span>
                    <span className="truncate">{promptText}</span>
                    <ArrowUpRightIcon
                      size={13}
                      className="shrink-0 text-[var(--ink-subtle)] transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--ink-muted)]"
                    />
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
});

export default IntroductionOverlay;
