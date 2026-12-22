import stylesheetText from './agenteam-light.css?inline';
import type { PresetThemeManifest } from './preset-theme';

export const agenTeamLightThemeManifest = {
  id: 'agenteam-light',
  displayName: 'AgenTeam Light',
  description: 'Neutral surfaces with terracotta actions and blue controls',
  stylesheetText,
} satisfies PresetThemeManifest;
