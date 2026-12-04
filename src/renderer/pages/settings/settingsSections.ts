export type SettingsSection =
  | 'general'
  | 'hub-account'
  | 'mail-accounts'
  | 'proxy'
  | 'agent-network'
  | 'external-cli'
  | 'shortcuts'
  | 'providers'
  | 'mcp'
  | 'skills'
  | 'sub-agents'
  | 'plugins'
  | 'usage-stats'
  | 'desktop-pet'
  | 'about'
  | 'developer';

export const VALID_SECTIONS: SettingsSection[] = [
  'general',
  'hub-account',
  'mail-accounts',
  'proxy',
  'agent-network',
  'external-cli',
  'shortcuts',
  'providers',
  'mcp',
  'skills',
  'sub-agents',
  'plugins',
  'usage-stats',
  'desktop-pet',
  'about',
  'developer',
];

export const MYAGENTS_GITHUB_URL = 'https://github.com/micsnq2yoma-lgtm/AgenTeam';
export const MYAGENTS_SOURCE_CODE_URL = MYAGENTS_GITHUB_URL;
export const MYAGENTS_RELEASES_URL = `${MYAGENTS_GITHUB_URL}/releases`;

export const PLAYWRIGHT_DEVICE_PRESETS = [
  'iPhone 15 Pro',
  'iPhone 15',
  'iPhone SE',
  'iPad Pro 11',
  'Pixel 7',
  'Galaxy S23',
];
