import { describe, expect, it } from 'vitest';

import { ThemeRegistry } from '@/theme';
import { syntheticTheme } from '@/theme/__tests__/syntheticTheme';
import { agenTeamWarmTheme } from '@/theme/themes/agenteam-warm';

import { buildWidgetCssVars } from './widgetCssVars';

describe('Widget Theme projection', () => {
  it('projects a complete synthetic adapter and leaves no synthetic values after switching to default', () => {
    const registry = new ThemeRegistry([agenTeamWarmTheme, syntheticTheme]);

    const syntheticCss = buildWidgetCssVars(registry.resolve(syntheticTheme.id, 'dark', false));
    expect(syntheticCss).toContain('--widget-text: #ffe8ff;');
    expect(syntheticCss).toContain('--widget-radius-card: 9px;');
    expect(syntheticCss).toContain('color-scheme: dark;');

    const defaultCss = buildWidgetCssVars(registry.resolve('agenteam-warm', 'light', true));
    expect(defaultCss).toContain('--widget-text: #2a2723;');
    expect(defaultCss).toContain('--widget-radius-card: 12px;');
    expect(defaultCss).toContain('color-scheme: light;');
    expect(defaultCss).not.toContain('synthetic-');
  });
});
