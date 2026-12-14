import dingtalkIcon from '@/components/ImSettings/assets/dingtalk.svg';
import feishuIcon from '@/components/ImSettings/assets/feishu.jpeg';
import qqbotIcon from '@/components/ImSettings/assets/qqbot.png';
import telegramIcon from '@/components/ImSettings/assets/telegram.png';
import wecomIcon from '@/components/ImSettings/assets/wecom.jpeg';
import weixinIcon from '@/components/ImSettings/assets/weixin.png';
import figmaIcon from '@/assets/plugin-icons/figma.svg';
import githubIcon from '@/assets/plugin-icons/github.svg';
import playwrightIcon from '@/assets/plugin-icons/playwright.svg';
import {
  AgenTeamBrandMarkIcon,
  AgenTeamMiniStampIcon,
  BookIcon,
  EyeIcon,
  MailIcon,
  MicIcon,
  OfficialBriefGlyphIcon,
  OfficialBrowserGlyphIcon,
  OfficialCuseGlyphIcon,
  OfficialMailGlyphIcon,
  OfficialMediaGlyphIcon,
  OfficialOfficeGlyphIcon,
  PlugIcon,
  PluginIcon,
  TeamIcon,
  TerminalIcon,
} from '@/components/icons';
import {
  BUILTIN_MARKETPLACE_PLUGINS,
  marketplaceMcpServerId,
} from '@/plugin-marketplace/catalog';
import { isLiteraturePluginId } from '../../../shared/literatureConfig';
import {
  AGENTEAM_SYSTEM_PLUGIN_ID,
  OFFICIAL_BROWSER_PLUGIN_ID,
  OFFICIAL_CUSE_PLUGIN_ID,
  OFFICIAL_INDUSTRY_BRIEF_PLUGIN_ID,
  OFFICIAL_MAIL_PLUGIN_ID,
  OFFICIAL_MEDIA_DOWNLOADER_PLUGIN_ID,
  OFFICIAL_OFFICE_PLUGIN_ID,
  OFFICIAL_PLAUD_PLUGIN_ID,
  type PluginStatus,
  type UnifiedPluginView,
} from '../../../shared/unifiedPlugin';

/**
 * Semantic status dot colors strictly aligned with `specs/DESIGN.md` §5.4.
 */
export const PLUGIN_STATUS_DOT_CLASS: Record<PluginStatus, string> = {
  ready: 'bg-[var(--success)]',
  needs_config: 'bg-[var(--warning)]',
  error: 'bg-[var(--error)]',
  disabled: 'bg-[var(--ink-subtle)]',
};

/** Compact status capsule used by the plugin detail drawer header. */
export const PLUGIN_STATUS_PILL_CLASS: Record<PluginStatus, string> = {
  ready: 'bg-[var(--success-bg)] text-[var(--success)]',
  needs_config: 'bg-[var(--warning-bg)] text-[var(--warning)]',
  error: 'bg-[var(--error-bg)] text-[var(--error)]',
  disabled: 'bg-[var(--paper-inset)] text-[var(--ink-muted)]',
};

interface ResolvedBrandLogo {
  url: string;
  fullBleed?: boolean;
}

const MARKETPLACE_LOGO_BY_MCP_ID = new Map<string, string>(
  BUILTIN_MARKETPLACE_PLUGINS.map((plugin) => [
    marketplaceMcpServerId(plugin.name),
    plugin.logoUrl,
  ]),
);

const MARKETPLACE_LOGO_BY_SLUG = new Map<string, string>(
  BUILTIN_MARKETPLACE_PLUGINS.map((plugin) => [
    plugin.name.toLowerCase(),
    plugin.logoUrl,
  ]),
);

const COMMUNITY_BRAND_LOGO_MATCHERS: ReadonlyArray<{
  pattern: RegExp;
  logo: ResolvedBrandLogo;
}> = [
  { pattern: /(^|[-_:/\s])github($|[-_:/\s])/i, logo: { url: githubIcon } },
  { pattern: /(^|[-_:/\s])playwright($|[-_:/\s])/i, logo: { url: playwrightIcon } },
  { pattern: /(^|[-_:/\s])figma($|[-_:/\s])/i, logo: { url: figmaIcon } },
  { pattern: /(^|[-_:/\s])(feishu|lark)($|[-_:/\s])|飞书/i, logo: { url: feishuIcon, fullBleed: true } },
  { pattern: /(^|[-_:/\s])(wecom|qiwei)($|[-_:/\s])|企业微信/i, logo: { url: wecomIcon, fullBleed: true } },
  { pattern: /(^|[-_:/\s])(weixin|wechat)($|[-_:/\s])|微信/i, logo: { url: weixinIcon, fullBleed: true } },
  { pattern: /(^|[-_:/\s])dingtalk($|[-_:/\s])|钉钉/i, logo: { url: dingtalkIcon, fullBleed: true } },
  { pattern: /(^|[-_:/\s])telegram($|[-_:/\s])/i, logo: { url: telegramIcon, fullBleed: true } },
  { pattern: /(^|[-_:/\s])qqbot($|[-_:/\s])/i, logo: { url: qqbotIcon, fullBleed: true } },
  { pattern: /(^|[-_:/\s])gmail($|[-_:/\s])/i, logo: { url: MARKETPLACE_LOGO_BY_SLUG.get('google-gmail') ?? '' } },
  { pattern: /(^|[-_:/\s])google[-_\s]?drive($|[-_:/\s])/i, logo: { url: MARKETPLACE_LOGO_BY_SLUG.get('google-drive') ?? '' } },
  { pattern: /(^|[-_:/\s])google[-_\s]?calendar($|[-_:/\s])/i, logo: { url: MARKETPLACE_LOGO_BY_SLUG.get('google-calendar') ?? '' } },
];

export function resolveCommunityBrandLogo(
  plugin: Pick<UnifiedPluginView, 'id' | 'capabilities'> & { name?: string },
): ResolvedBrandLogo | null {
  if (plugin.id.startsWith('mcp:')) {
    const mcpKey = plugin.id.slice('mcp:'.length);
    const logo = MARKETPLACE_LOGO_BY_MCP_ID.get(mcpKey);
    if (logo) return { url: logo };
  }
  for (const mcpId of plugin.capabilities.mcpServers) {
    const logo = MARKETPLACE_LOGO_BY_MCP_ID.get(mcpId);
    if (logo) return { url: logo };
  }
  const normalizedId = plugin.id.toLowerCase().replace(/^mcp:plugin-/, '').replace(/^mcp:/, '');
  const slugLogo = MARKETPLACE_LOGO_BY_SLUG.get(normalizedId);
  if (slugLogo) return { url: slugLogo };

  const candidates = [plugin.id, plugin.name ?? '', ...plugin.capabilities.mcpServers].filter(Boolean);
  for (const text of candidates) {
    for (const [slug, url] of MARKETPLACE_LOGO_BY_SLUG.entries()) {
      if (new RegExp(`(^|[-_:/\\s])${slug}($|[-_:/\\s])`, 'i').test(text)) {
        return { url };
      }
    }
    for (const matcher of COMMUNITY_BRAND_LOGO_MATCHERS) {
      if (matcher.logo.url && matcher.pattern.test(text)) {
        return matcher.logo;
      }
    }
  }
  return null;
}

/**
 * Scheme 1 AgenTeam Official Plugin Icon Language ("Family Stamp Corner Badge"):
 * - Warm porcelain gradient tile with soft terracotta border (light & dark themes)
 * - `agenteam` core renders the official 3-node AgenTeam brand mark centered
 * - Standalone official plugins render a crisp two-tone capability glyph centered
 *   plus a circular micro AgenTeam 3-node family stamp in the bottom-right corner.
 */
export function OfficialPluginIcon({
  pluginId,
  size = 'sm',
}: {
  pluginId: string;
  size?: 'xs' | 'sm' | 'lg';
}) {
  const isCore = pluginId === AGENTEAM_SYSTEM_PLUGIN_ID;
  const isPlaudTextTile = pluginId === OFFICIAL_PLAUD_PLUGIN_ID;
  const tileClass = size === 'lg'
    ? 'h-12 w-12 rounded-xl'
    : size === 'xs'
      ? 'h-7 w-7 rounded-[8px]'
      : 'h-[38px] w-[38px] rounded-[10px]';
  const glyphClass = size === 'lg'
    ? 'h-6 w-6'
    : size === 'xs'
      ? 'h-[17px] w-[17px]'
      : 'h-[19px] w-[19px]';
  const markClass = size === 'lg'
    ? 'h-7 w-7'
    : size === 'xs'
      ? 'h-4 w-4'
      : 'h-[21px] w-[21px]';
  const stampWrapClass = size === 'lg'
    ? '-bottom-1 -right-1 h-[18px] w-[18px]'
    : size === 'xs'
      ? '-bottom-[3px] -right-[3px] h-[13px] w-[13px]'
      : '-bottom-[3px] -right-[3px] h-4 w-4';
  const stampIconClass = size === 'lg'
    ? 'h-[11px] w-[11px]'
    : size === 'xs'
      ? 'h-[8px] w-[8px]'
      : 'h-[9.5px] w-[9.5px]';

  let Glyph = PluginIcon;
  let fallbackColor = 'text-[#C26D3A] dark:text-[#E3876A]';
  if (pluginId === OFFICIAL_MAIL_PLUGIN_ID) {
    Glyph = OfficialMailGlyphIcon;
    fallbackColor = '';
  } else if (pluginId === OFFICIAL_BROWSER_PLUGIN_ID) {
    Glyph = OfficialBrowserGlyphIcon;
    fallbackColor = '';
  } else if (pluginId === OFFICIAL_CUSE_PLUGIN_ID) {
    Glyph = OfficialCuseGlyphIcon;
    fallbackColor = '';
  } else if (pluginId === OFFICIAL_OFFICE_PLUGIN_ID) {
    Glyph = OfficialOfficeGlyphIcon;
    fallbackColor = '';
  } else if (pluginId === OFFICIAL_MEDIA_DOWNLOADER_PLUGIN_ID) {
    Glyph = OfficialMediaGlyphIcon;
    fallbackColor = '';
  } else if (pluginId === OFFICIAL_INDUSTRY_BRIEF_PLUGIN_ID) {
    Glyph = OfficialBriefGlyphIcon;
    fallbackColor = '';
  } else if (isLiteraturePluginId(pluginId)) {
    Glyph = BookIcon;
  }

  return (
    <span
      data-official-plugin-icon={pluginId}
      aria-hidden="true"
      className={`relative flex shrink-0 items-center justify-center border border-[#C26D3A]/25 bg-gradient-to-br from-[#FFFDF9] to-[#F4E6DA] shadow-[0_2px_5px_rgba(28,22,18,0.05),inset_0_1px_0_rgba(255,255,255,0.9)] dark:border-[#E3876A]/30 dark:from-[#2C231D] dark:to-[#1E1713] dark:shadow-[0_2px_6px_rgba(0,0,0,0.3)] ${tileClass}`}
    >
      {isCore ? (
        <AgenTeamBrandMarkIcon className={markClass} />
      ) : (
        <>
          {isPlaudTextTile ? (
            <span
              data-plaud-text-tile="PL"
              className={`font-semibold tracking-tight text-[#C26D3A] dark:text-[#E3876A] ${
                size === 'lg' ? 'text-base' : size === 'xs' ? 'text-xs' : 'text-sm'
              }`}
            >
              PL
            </span>
          ) : (
            <Glyph className={`${glyphClass}${fallbackColor ? ` ${fallbackColor}` : ''}`} />
          )}
          <span
            data-official-stamp=""
            className={`absolute flex items-center justify-center rounded-full border-[1.5px] border-[#C26D3A]/30 bg-[#FFFCF8] shadow-[0_1px_3px_rgba(28,22,18,0.14)] dark:border-[#E3876A]/40 dark:bg-[#231C18] ${stampWrapClass}`}
          >
            <AgenTeamMiniStampIcon className={stampIconClass} />
          </span>
        </>
      )}
    </span>
  );
}

/**
 * Unified rounded icon tile (`38×38` on Scheme B compact cards, `48×48` in detail drawer):
 * - Official & core plugins, and public official Hub Skills, use the Scheme 1
 *   AgenTeam Family Stamp icon language
 * - Community plugins resolve official brand logos (marketplace + common community brands)
 * - Unmatched custom plugins fall back cleanly to semantic capability icons.
 */
export function PluginAvatar({
  plugin,
  size = 'sm',
}: {
  plugin: Pick<UnifiedPluginView, 'id' | 'origin' | 'capabilities' | 'developerMeta'> & {
    name?: string;
  };
  size?: 'xs' | 'sm' | 'lg';
}) {
  const isPublicOfficialHubPlugin =
    plugin.developerMeta?.hubVisibility === 'public' || isLiteraturePluginId(plugin.id);
  if (
    plugin.origin === 'system-core'
    || plugin.origin === 'official'
    || plugin.id === AGENTEAM_SYSTEM_PLUGIN_ID
    || isPublicOfficialHubPlugin
  ) {
    return <OfficialPluginIcon pluginId={plugin.id} size={size} />;
  }

  const brandLogo = resolveCommunityBrandLogo(plugin);
  const box = size === 'lg'
    ? 'h-12 w-12 rounded-xl'
    : size === 'xs'
      ? 'h-7 w-7 rounded-[8px]'
      : 'h-[38px] w-[38px] rounded-[10px]';
  const pad = size === 'lg' ? 'p-2' : size === 'xs' ? 'p-1' : 'p-1.5';
  const iconSize = size === 'lg' ? 'h-6 w-6' : size === 'xs' ? 'h-[17px] w-[17px]' : 'h-[18px] w-[18px]';

  if (brandLogo) {
    return (
      <span
        data-community-brand-logo=""
        className={`flex shrink-0 items-center justify-center overflow-hidden bg-white ring-1 ring-black/8 dark:ring-white/10 ${box} ${
          brandLogo.fullBleed ? '' : pad
        }`}
      >
        <img
          src={brandLogo.url}
          alt=""
          className={`h-full w-full ${brandLogo.fullBleed ? 'object-cover' : 'object-contain'}`}
          draggable={false}
        />
      </span>
    );
  }

  let Icon = PluginIcon;
  let accent = 'text-[var(--accent-warm)]';
  if (plugin.origin === 'organization') {
    Icon = TeamIcon;
    accent = 'text-[var(--accent-cool)]';
  } else if (plugin.developerMeta?.wrapperKind === 'mcp-service') {
    Icon = PlugIcon;
    accent = 'text-[var(--ink-secondary)]';
  } else if (plugin.developerMeta?.wrapperKind === 'cli-tool') {
    Icon = TerminalIcon;
    accent = 'text-[var(--ink-secondary)]';
  }

  return (
    <span
      className={`flex shrink-0 items-center justify-center border border-[var(--line)] bg-[var(--paper-inset)] ${accent} ${box} ${pad}`}
      aria-hidden="true"
    >
      <Icon className={iconSize} />
    </span>
  );
}

export function FeatureIcon({ featureId, className = 'h-4 w-4' }: { featureId: string; className?: string }) {
  if (featureId === 'vision') return <EyeIcon className={className} />;
  if (featureId === 'speech') return <MicIcon className={className} />;
  if (featureId === 'knowledge') return <BookIcon className={className} />;
  if (featureId === 'mail') return <MailIcon className={className} />;
  return <PluginIcon className={className} />;
}

export function PluginSwitch({
  checked,
  disabled = false,
  ariaLabel,
  title,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  ariaLabel: string;
  title?: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      title={title}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onChange(!checked);
      }}
      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
        checked ? 'bg-[var(--accent)]' : 'bg-[var(--line-strong)]'
      } ${disabled ? 'cursor-not-allowed opacity-50' : ''}`}
    >
      <span
        className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-[var(--toggle-thumb)] shadow-sm ring-0 transition-transform ${
          checked ? 'translate-x-4' : 'translate-x-0.5'
        }`}
      />
    </button>
  );
}
