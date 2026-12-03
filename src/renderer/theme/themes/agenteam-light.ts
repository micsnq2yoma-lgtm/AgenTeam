import stylesheetText from './agenteam-light.css?inline';
import type { PresetThemeManifest } from './preset-theme';

export const agenTeamLightThemeManifest = {
  id: 'agenteam-light',
  displayName: 'AgenTeam Light',
  description: 'Claude-inspired surfaces with neutral-black primary buttons',
  stylesheetText,
} satisfies PresetThemeManifest;
