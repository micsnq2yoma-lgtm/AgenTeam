import './agenteam-warm.css';
import { createPresetTheme } from './preset-theme';
import stylesheetText from './agenteam-warm.css?inline';
import type { PresetThemeManifest } from './preset-theme';

export const agenTeamWarmThemeManifest = {
  id: 'agenteam-warm',
  displayName: 'AgenTeam Warm',
  description: 'Warm ivory surfaces with ink message bubbles',
  stylesheetText,
} satisfies PresetThemeManifest;

export const agenTeamWarmTheme = createPresetTheme(agenTeamWarmThemeManifest);
