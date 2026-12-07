/**
 * SessionTagBadge - Tag badges for session sources (IM, Cron, Background, desktop pet).
 *
 * Connector-tile style: a small elevated tile showing the platform logo (or a
 * product glyph for non-IM sources), named through `title` / `aria-label`, so
 * session rows stay compact and match the connector settings tiles. An IM
 * channel whose delivery needs attention (e.g. WeChat context_token quota
 * exhausted) keeps its logo, gains a warning outline and corner dot, and
 * explains the fix in its name.
 */

import { useTranslation } from 'react-i18next';

import {
    BackgroundCompleteIcon,
    BackgroundProgressIcon,
    ClockIcon,
    MessageCircleIcon,
    PawIcon,
    type AppIconComponent,
} from '@/components/icons';
import type { BackgroundTagStatus, SessionTag } from '@/hooks/useTaskCenterData';

type StandardTagType = Exclude<SessionTag['type'], 'background'>;

/** Glyph + colour for non-background sources without a brand logo. */
const TAG_GLYPHS: Record<StandardTagType, { Icon: AppIconComponent; color: string }> = {
    /** IM platform without a known logo */
    im: { Icon: MessageCircleIcon, color: 'text-[var(--success)]' },
    /** Cron/scheduled tasks */
    cron: { Icon: ClockIcon, color: 'text-[var(--accent-warm)]' },
    /** Floating ball desktop channel */
    floatingBall: { Icon: PawIcon, color: 'text-[var(--info)]' },
};

export default function SessionTagBadge({ tag }: { tag: SessionTag }) {
    const { t } = useTranslation('app');
    const isImWarning = tag.type === 'im' && tag.warning === true;
    const backgroundStatus: BackgroundTagStatus | undefined = tag.type === 'background'
        ? (tag.status ?? 'running')
        : undefined;
    const label = tag.type === 'im'
        ? tag.platform
        : tag.type === 'background'
            ? backgroundStatus === 'completed'
                ? t('sessionTags.backgroundCompleted', { defaultValue: '后台已完成' })
                : t('sessionTags.backgroundRunning', { defaultValue: '后台运行中' })
            : t(`sessionTags.${tag.type}`, { defaultValue: tag.type });
    const name = isImWarning
        ? `${label} · ${t('sessionTags.imQuotaWarning', { defaultValue: '微信推送额度已耗尽，请在微信发任意消息续期' })}`
        : label;
    const logo = tag.type === 'im' ? tag.icon : undefined;
    const standardGlyph = tag.type === 'background' ? null : (TAG_GLYPHS[tag.type] ?? TAG_GLYPHS.im);

    return (
        <span
            role="img"
            aria-label={name}
            title={name}
            data-session-tag={tag.type}
            data-session-tag-status={backgroundStatus}
            data-session-tag-warning={isImWarning ? 'true' : undefined}
            className={`relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md border bg-[var(--paper-elevated)] shadow-[0_1px_1.5px_rgba(0,0,0,0.05)] ${
                isImWarning ? 'border-[var(--warning)]' : 'border-[var(--line)]'
            }`}
        >
            {logo ? (
                <img src={logo} alt="" draggable={false} className="h-[13px] w-[13px] rounded-[3px] object-contain" />
            ) : tag.type === 'background' ? (
                backgroundStatus === 'completed'
                    ? <BackgroundCompleteIcon size={14} />
                    : <BackgroundProgressIcon size={14} className="animate-spin motion-reduce:animate-none" />
            ) : standardGlyph ? (
                <standardGlyph.Icon size={13} className={standardGlyph.color} />
            ) : null}
            {isImWarning && (
                <span
                    aria-hidden="true"
                    className="absolute -right-1 -top-1 h-2 w-2 rounded-full border border-[var(--paper-elevated)] bg-[var(--warning)]"
                />
            )}
        </span>
    );
}
