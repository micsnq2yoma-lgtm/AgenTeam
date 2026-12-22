import stylesheetText from './court.css?inline';
import type { PresetThemeManifest } from './preset-theme';

export const courtThemeManifest = {
  id: 'court',
  displayName: '法庭',
  description: 'Courtroom indigo with crisp archival paper surfaces',
  stylesheetText,
} satisfies PresetThemeManifest;
