import {
  BookIcon,
  CapabilitiesIcon,
  DocumentIcon,
  DownloadIcon,
  EyeIcon,
  GlobeIcon,
  HeartIcon,
  MailIcon,
  MicIcon,
  MonitorIcon,
  PlugIcon,
  PluginIcon,
  TerminalIcon,
} from '@/components/icons';
import {
  BUILTIN_MARKETPLACE_PLUGINS,
  marketplaceMcpServerId,
} from '@/plugin-marketplace/catalog';
import {
  AGENTEAM_SYSTEM_PLUGIN_ID,
  OFFICIAL_BROWSER_PLUGIN_ID,
  OFFICIAL_CUSE_PLUGIN_ID,
  OFFICIAL_DESKTOP_PET_PLUGIN_ID,
  OFFICIAL_MAIL_PLUGIN_ID,
  OFFICIAL_MEDIA_DOWNLOADER_PLUGIN_ID,
  OFFICIAL_OFFICE_PLUGIN_ID,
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

export const PLUGIN_STATUS_TEXT_CLASS: Record<PluginStatus, string> = {
  ready: 'text-[var(--success)]',
  needs_config: 'text-[var(--warning)]',
  error: 'text-[var(--error)]',
  disabled: 'text-[var(--ink-muted)]',
};

const MARKETPLACE_LOGO_BY_MCP_ID = new Map<string, string>(
  BUILTIN_MARKETPLACE_PLUGINS.map((plugin) => [
    marketplaceMcpServerId(plugin.name),
    plugin.logoUrl,
  ]),
);

function findMarketplaceLogo(plugin: Pick<UnifiedPluginView, 'id' | 'capabilities'>): string | null {
  if (plugin.id.startsWith('mcp:')) {
    const logo = MARKETPLACE_LOGO_BY_MCP_ID.get(plugin.id.slice('mcp:'.length));
    if (logo) return logo;
  }
  for (const mcpId of plugin.capabilities.mcpServers) {
    const logo = MARKETPLACE_LOGO_BY_MCP_ID.get(mcpId);
    if (logo) return logo;
  }
  return null;
}

/**
 * Marketplace-aligned rounded icon tile (`h-9 w-9 rounded-lg` on cards,
 * `h-12 w-12 rounded-xl` in detail drawer) matching `PluginMarketplaceSection`.
 */
export function PluginAvatar({
  plugin,
  size = 'sm',
}: {
  plugin: Pick<UnifiedPluginView, 'id' | 'origin' | 'capabilities' | 'developerMeta'>;
  size?: 'sm' | 'lg';
}) {
  const logoUrl = findMarketplaceLogo(plugin);
  const box = size === 'lg' ? 'h-12 w-12 rounded-xl p-2' : 'h-9 w-9 rounded-lg p-1.5';
  const iconSize = size === 'lg' ? 'h-6 w-6' : 'h-4 w-4';

  if (logoUrl) {
    return (
      <span className={`flex shrink-0 items-center justify-center bg-white ring-1 ring-black/5 ${box}`}>
        <img src={logoUrl} alt="" className="h-full w-full object-contain" draggable={false} />
      </span>
    );
  }

  let Icon = PluginIcon;
  let accent = 'text-[var(--accent-warm)]';
  if (plugin.id === AGENTEAM_SYSTEM_PLUGIN_ID) {
    Icon = CapabilitiesIcon;
    accent = 'text-[var(--accent)]';
  } else if (plugin.id === OFFICIAL_BROWSER_PLUGIN_ID) {
    Icon = GlobeIcon;
    accent = 'text-[var(--accent)]';
  } else if (plugin.id === OFFICIAL_MAIL_PLUGIN_ID) {
    Icon = MailIcon;
    accent = 'text-[var(--accent)]';
  } else if (plugin.id === OFFICIAL_CUSE_PLUGIN_ID) {
    Icon = MonitorIcon;
    accent = 'text-[var(--accent)]';
  } else if (plugin.id === OFFICIAL_OFFICE_PLUGIN_ID) {
    Icon = DocumentIcon;
    accent = 'text-[var(--accent-warm)]';
  } else if (plugin.id === OFFICIAL_MEDIA_DOWNLOADER_PLUGIN_ID) {
    Icon = DownloadIcon;
    accent = 'text-[var(--accent-warm)]';
  } else if (plugin.id === OFFICIAL_DESKTOP_PET_PLUGIN_ID) {
    Icon = HeartIcon;
    accent = 'text-[var(--accent-warm)]';
  } else if (plugin.developerMeta?.wrapperKind === 'mcp-service') {
    Icon = PlugIcon;
    accent = 'text-[var(--ink-secondary)]';
  } else if (plugin.developerMeta?.wrapperKind === 'cli-tool') {
    Icon = TerminalIcon;
    accent = 'text-[var(--ink-secondary)]';
  }

  return (
    <span
      className={`flex shrink-0 items-center justify-center bg-[var(--paper-inset)] ${accent} ${box}`}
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
