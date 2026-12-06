/**
 * SessionTagBadge - Tag badges for session sources (IM, Cron, Background, desktop pet).
 *
 * Connector-tile style: a small elevated tile showing the platform logo (or a
 * product glyph for non-IM sources), named through `title` / `aria-label`, so
 * session rows stay compact and match the connector settings tiles.
 */

import { useTranslation } from 'react-i18next';

import { ClockIcon, LayersIcon, MessageCircleIcon, PawIcon, type AppIconComponent } from '@/components/icons';
import type { SessionTag } from '@/hooks/useTaskCenterData';

/** Glyph + colour for sources without a brand logo. */
const TAG_GLYPHS: Record<SessionTag['type'], { Icon: AppIconComponent; color: string }> = {
    /** IM platform without a known logo */
    im: { Icon: MessageCircleIcon, color: 'text-[var(--success)]' },
    /** Cron/scheduled tasks */
    cron: { Icon: ClockIcon, color: 'text-[var(--accent-warm)]' },
    /** Background completions */
    background: { Icon: LayersIcon, color: 'text-[var(--accent)]' },
    /** Floating ball desktop channel */
    floatingBall: { Icon: PawIcon, color: 'text-[var(--info)]' },
};

export default function SessionTagBadge({ tag }: { tag: SessionTag }) {
    const { t } = useTranslation('app');
    const label = tag.type === 'im' ? tag.platform : t(`sessionTags.${tag.type}`, { defaultValue: tag.type });
    const logo = tag.type === 'im' ? tag.icon : undefined;
    const { Icon, color } = TAG_GLYPHS[tag.type] ?? TAG_GLYPHS.im;

    return (
        <span
            role="img"
            aria-label={label}
            title={label}
            data-session-tag={tag.type}
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] shadow-[0_1px_1.5px_rgba(0,0,0,0.05)]"
        >
            {logo
                ? <img src={logo} alt="" draggable={false} className="h-[13px] w-[13px] rounded-[3px] object-contain" />
                : <Icon size={13} className={color} />}
        </span>
    );
}
