/**
 * Built-in plugin marketplace catalog.
 *
 * Source data lives next to this file in the Codex plugin layout:
 *   .agents/plugins/marketplace.json          — marketplace index
 *   plugins/<name>/.codex-plugin/plugin.json  — manifest + `interface` metadata
 *   plugins/<name>/.mcp.json                  — remote MCP declaration
 *   plugins/<name>/assets/logo.*              — brand logo (Lobe Icons, MIT)
 *
 * The first batch is connector-only (remote MCP + OAuth, no skills). Installing
 * one does NOT write a Claude plugin directory: the SDK cannot run the MCP
 * OAuth flow for a plugin's own `.mcp.json`, so the connection is projected
 * into AgenTeam's MCP config (`mcpServers`, owner: config.json writers) where
 * `mcp-oauth` authorizes it and injects the token at session start. See
 * specs/handoff/connector_catalog/PROPOSAL.md §7.
 *
 * Imports are explicit (not import.meta.glob) so the bundle content is
 * reviewable; `catalog.test.ts` asserts this list matches the data on disk.
 */

import type { McpServerDefinition } from '../../shared/config-types';

import marketplaceJson from './.agents/plugins/marketplace.json';

import airtableManifest from './plugins/airtable/.codex-plugin/plugin.json';
import airtableMcp from './plugins/airtable/.mcp.json';
import airtableLogo from './plugins/airtable/assets/logo.svg';
import atlassianManifest from './plugins/atlassian/.codex-plugin/plugin.json';
import atlassianMcp from './plugins/atlassian/.mcp.json';
import atlassianLogo from './plugins/atlassian/assets/logo.svg';
import cloudflareManifest from './plugins/cloudflare/.codex-plugin/plugin.json';
import cloudflareMcp from './plugins/cloudflare/.mcp.json';
import cloudflareLogo from './plugins/cloudflare/assets/logo.svg';
import googleCalendarManifest from './plugins/google-calendar/.codex-plugin/plugin.json';
import googleCalendarMcp from './plugins/google-calendar/.mcp.json';
import googleCalendarLogo from './plugins/google-calendar/assets/logo.svg';
import googleDriveManifest from './plugins/google-drive/.codex-plugin/plugin.json';
import googleDriveMcp from './plugins/google-drive/.mcp.json';
import googleDriveLogo from './plugins/google-drive/assets/logo.svg';
import googleGmailManifest from './plugins/google-gmail/.codex-plugin/plugin.json';
import googleGmailMcp from './plugins/google-gmail/.mcp.json';
import googleGmailLogo from './plugins/google-gmail/assets/logo.svg';
import slackManifest from './plugins/slack/.codex-plugin/plugin.json';
import slackMcp from './plugins/slack/.mcp.json';
import slackLogo from './plugins/slack/assets/logo.svg';
import linearManifest from './plugins/linear/.codex-plugin/plugin.json';
import linearMcp from './plugins/linear/.mcp.json';
import linearLogo from './plugins/linear/assets/logo.svg';
import miroManifest from './plugins/miro/.codex-plugin/plugin.json';
import miroMcp from './plugins/miro/.mcp.json';
import miroLogo from './plugins/miro/assets/logo.svg';
import notionManifest from './plugins/notion/.codex-plugin/plugin.json';
import notionMcp from './plugins/notion/.mcp.json';
import notionLogo from './plugins/notion/assets/logo.svg';
import sentryManifest from './plugins/sentry/.codex-plugin/plugin.json';
import sentryMcp from './plugins/sentry/.mcp.json';
import sentryLogo from './plugins/sentry/assets/logo.svg';
import supabaseManifest from './plugins/supabase/.codex-plugin/plugin.json';
import supabaseMcp from './plugins/supabase/.mcp.json';
import supabaseLogo from './plugins/supabase/assets/logo.svg';
import tavilyManifest from './plugins/tavily/.codex-plugin/plugin.json';
import tavilyMcp from './plugins/tavily/.mcp.json';
import tavilyLogo from './plugins/tavily/assets/logo.png';
import todoistManifest from './plugins/todoist/.codex-plugin/plugin.json';
import todoistMcp from './plugins/todoist/.mcp.json';
import todoistLogo from './plugins/todoist/assets/logo.svg';

/** Prefix of the AgenTeam MCP server id a marketplace connector installs as. */
export const MARKETPLACE_MCP_ID_PREFIX = 'plugin-';

export interface MarketplaceLocalizedText {
  shortDescription: string;
  longDescription: string;
  defaultPrompt: string[];
}

export interface MarketplacePlugin {
  name: string;
  version: string;
  displayName: string;
  developerName: string;
  category: string;
  brandColor?: string;
  logoUrl: string;
  websiteUrl?: string;
  privacyPolicyUrl?: string;
  termsOfServiceUrl?: string;
  docsUrl?: string;
  /** English text (Codex standard fields) plus optional localizations. */
  text: Record<'en' | string, MarketplaceLocalizedText>;
  installation: 'AVAILABLE' | 'NOT_AVAILABLE';
  authentication: 'ON_INSTALL' | 'ON_USE' | 'NONE';
  mcp: { key: string; type: 'http'; url: string };
  /**
   * Set when the provider offers no dynamic client registration (Google, Slack):
   * the user creates their own OAuth app and enters its Client ID / Secret.
   * See specs/handoff/connector_catalog/PROPOSAL.md §10.
   */
  ownOAuthApp?: OwnOAuthAppSpec;
}

export interface OwnOAuthAppSpec {
  /** Provider console where the user creates the OAuth app. */
  consoleUrl: string;
  /** Loopback port the redirect URI is registered with (providers match it exactly). */
  callbackPort: number;
  clientSecretRequired: boolean;
  /** Default, least-privilege scopes; the user may edit them in the wizard. */
  scopes: string[];
}

export function ownOAuthRedirectUri(spec: Pick<OwnOAuthAppSpec, 'callbackPort'>): string {
  return `http://127.0.0.1:${spec.callbackPort}/callback`;
}

function parseOwnOAuthApp(raw: unknown, where: string): OwnOAuthAppSpec | undefined {
  if (raw === undefined) return undefined;
  const o = asRecord(raw, `${where} ownOAuthApp`);
  const consoleUrl = str(o, 'consoleURL', `${where} ownOAuthApp`);
  assertSafeRemoteMcpUrl(consoleUrl, `${where} ownOAuthApp.consoleURL`);
  const port = o.callbackPort;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new MarketplaceCatalogError(`${where}: ownOAuthApp.callbackPort must be an integer in 1024-65535`);
  }
  const scopes = strList(o, 'scopes');
  if (scopes.length === 0) throw new MarketplaceCatalogError(`${where}: ownOAuthApp.scopes must not be empty`);
  return { consoleUrl, callbackPort: port, clientSecretRequired: o.clientSecretRequired !== false, scopes };
}

interface RawSource {
  manifest: unknown;
  mcp: unknown;
  logoUrl: string;
}

const RAW_SOURCES: Record<string, RawSource> = {
  airtable: { manifest: airtableManifest, mcp: airtableMcp, logoUrl: airtableLogo },
  atlassian: { manifest: atlassianManifest, mcp: atlassianMcp, logoUrl: atlassianLogo },
  cloudflare: { manifest: cloudflareManifest, mcp: cloudflareMcp, logoUrl: cloudflareLogo },
  'google-calendar': { manifest: googleCalendarManifest, mcp: googleCalendarMcp, logoUrl: googleCalendarLogo },
  'google-drive': { manifest: googleDriveManifest, mcp: googleDriveMcp, logoUrl: googleDriveLogo },
  'google-gmail': { manifest: googleGmailManifest, mcp: googleGmailMcp, logoUrl: googleGmailLogo },
  'slack': { manifest: slackManifest, mcp: slackMcp, logoUrl: slackLogo },
  linear: { manifest: linearManifest, mcp: linearMcp, logoUrl: linearLogo },
  miro: { manifest: miroManifest, mcp: miroMcp, logoUrl: miroLogo },
  notion: { manifest: notionManifest, mcp: notionMcp, logoUrl: notionLogo },
  sentry: { manifest: sentryManifest, mcp: sentryMcp, logoUrl: sentryLogo },
  supabase: { manifest: supabaseManifest, mcp: supabaseMcp, logoUrl: supabaseLogo },
  tavily: { manifest: tavilyManifest, mcp: tavilyMcp, logoUrl: tavilyLogo },
  todoist: { manifest: todoistManifest, mcp: todoistMcp, logoUrl: todoistLogo },
};

export class MarketplaceCatalogError extends Error {}

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MarketplaceCatalogError(`${where}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function str(obj: Record<string, unknown>, key: string, where: string): string {
  const v = obj[key];
  if (typeof v !== 'string' || !v.trim()) {
    throw new MarketplaceCatalogError(`${where}: "${key}" must be a non-empty string`);
  }
  return v;
}

function optStr(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === 'string' && v.trim() ? v : undefined;
}

function strList(obj: Record<string, unknown>, key: string): string[] {
  const v = obj[key];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Remote MCP URLs must be plain https without embedded credentials or query
 * secrets: the catalog is shipped in the app bundle and anything here is
 * public. Rejecting userinfo/query keeps a pasted token from ever shipping.
 */
export function assertSafeRemoteMcpUrl(raw: string, where: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new MarketplaceCatalogError(`${where}: invalid MCP url`);
  }
  if (url.protocol !== 'https:') {
    throw new MarketplaceCatalogError(`${where}: MCP url must use https`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new MarketplaceCatalogError(`${where}: MCP url must not carry credentials, query or fragment`);
  }
}

/** Parse one plugin's Codex-format files into a catalog entry. */
export function parseMarketplacePlugin(
  entryValue: unknown,
  source: RawSource | undefined,
): MarketplacePlugin {
  const entry = asRecord(entryValue, 'marketplace entry');
  const name = str(entry, 'name', 'marketplace entry');
  const where = `plugin "${name}"`;
  if (!NAME_RE.test(name)) throw new MarketplaceCatalogError(`${where}: invalid name`);
  if (!source) throw new MarketplaceCatalogError(`${where}: no bundled files`);

  const src = asRecord(entry.source, `${where} source`);
  if (src.source !== 'local' || src.path !== `./plugins/${name}`) {
    throw new MarketplaceCatalogError(`${where}: source must be local ./plugins/${name}`);
  }
  const policy = asRecord(entry.policy, `${where} policy`);
  const installation = policy.installation === 'NOT_AVAILABLE' ? 'NOT_AVAILABLE' : 'AVAILABLE';
  const authentication = policy.authentication === 'ON_USE' || policy.authentication === 'NONE'
    ? policy.authentication
    : 'ON_INSTALL';

  const manifest = asRecord(source.manifest, `${where} plugin.json`);
  if (manifest.name !== name) {
    throw new MarketplaceCatalogError(`${where}: plugin.json name mismatch`);
  }
  const ui = asRecord(manifest.interface, `${where} interface`);
  const text: MarketplacePlugin['text'] = {
    en: {
      shortDescription: str(ui, 'shortDescription', where),
      longDescription: str(ui, 'longDescription', where),
      defaultPrompt: strList(ui, 'defaultPrompt'),
    },
  };
  const localizations = ui.localizations;
  if (localizations && typeof localizations === 'object') {
    for (const [locale, value] of Object.entries(localizations as Record<string, unknown>)) {
      const loc = asRecord(value, `${where} localization ${locale}`);
      text[locale] = {
        shortDescription: optStr(loc, 'shortDescription') ?? text.en.shortDescription,
        longDescription: optStr(loc, 'longDescription') ?? text.en.longDescription,
        defaultPrompt: strList(loc, 'defaultPrompt').length ? strList(loc, 'defaultPrompt') : text.en.defaultPrompt,
      };
    }
  }

  const mcpServers = asRecord(asRecord(source.mcp, `${where} .mcp.json`).mcpServers, `${where} mcpServers`);
  const keys = Object.keys(mcpServers);
  if (keys.length !== 1) {
    throw new MarketplaceCatalogError(`${where}: connector plugins declare exactly one MCP server`);
  }
  const server = asRecord(mcpServers[keys[0]], `${where} mcp server`);
  if (server.type !== 'http') {
    throw new MarketplaceCatalogError(`${where}: only http MCP servers are supported`);
  }
  if (server.headers !== undefined || server.env !== undefined) {
    throw new MarketplaceCatalogError(`${where}: bundled MCP must not declare headers or env`);
  }
  const url = str(server, 'url', where);
  assertSafeRemoteMcpUrl(url, where);

  const extension = manifest['x-agenteam'] && typeof manifest['x-agenteam'] === 'object'
    ? manifest['x-agenteam'] as Record<string, unknown>
    : {};

  return {
    name,
    version: optStr(manifest, 'version') ?? '0.0.0',
    displayName: str(ui, 'displayName', where),
    developerName: str(ui, 'developerName', where),
    category: optStr(entry, 'category') ?? optStr(ui, 'category') ?? 'Other',
    brandColor: optStr(ui, 'brandColor'),
    logoUrl: source.logoUrl,
    websiteUrl: optStr(ui, 'websiteURL'),
    privacyPolicyUrl: optStr(ui, 'privacyPolicyURL'),
    termsOfServiceUrl: optStr(ui, 'termsOfServiceURL'),
    docsUrl: optStr(extension, 'docsURL'),
    text,
    installation,
    authentication,
    mcp: { key: keys[0], type: 'http', url },
    ownOAuthApp: parseOwnOAuthApp(extension.ownOAuthApp, where),
  };
}

export function parseMarketplace(
  marketplace: unknown,
  sources: Record<string, RawSource>,
): MarketplacePlugin[] {
  const root = asRecord(marketplace, 'marketplace.json');
  const entries = root.plugins;
  if (!Array.isArray(entries)) throw new MarketplaceCatalogError('marketplace.json: plugins must be an array');
  const seen = new Set<string>();
  return entries.map(entry => {
    const name = asRecord(entry, 'marketplace entry').name;
    const plugin = parseMarketplacePlugin(entry, typeof name === 'string' ? sources[name] : undefined);
    if (seen.has(plugin.name)) throw new MarketplaceCatalogError(`duplicate plugin "${plugin.name}"`);
    seen.add(plugin.name);
    return plugin;
  });
}

export const BUILTIN_MARKETPLACE_PLUGINS: readonly MarketplacePlugin[] = parseMarketplace(
  marketplaceJson,
  RAW_SOURCES,
);

/** Names wired into RAW_SOURCES — exported for the data/disk parity test. */
export const BUILTIN_MARKETPLACE_SOURCE_NAMES: readonly string[] = Object.keys(RAW_SOURCES);

export function marketplaceMcpServerId(pluginName: string): string {
  return `${MARKETPLACE_MCP_ID_PREFIX}${pluginName}`;
}

/** Localized text with English fallback. `language` is an i18next code. */
export function marketplaceText(plugin: MarketplacePlugin, language: string): MarketplaceLocalizedText {
  return plugin.text[language] ?? plugin.text[language.split('-')[0]] ?? plugin.text.en;
}

/**
 * The AgenTeam MCP server a marketplace connector projects into. Plain remote
 * http definition: no headers, no env — the OAuth token is held by mcp-oauth
 * and injected at session start, never written into config.json.
 */
export function toMcpServerDefinition(plugin: MarketplacePlugin, language: string): McpServerDefinition {
  return {
    id: marketplaceMcpServerId(plugin.name),
    name: plugin.displayName,
    description: marketplaceText(plugin, language).shortDescription,
    type: 'http',
    url: plugin.mcp.url,
    isBuiltin: false,
    isFree: true,
    websiteUrl: plugin.websiteUrl,
    marketplacePlugin: plugin.name,
  };
}
