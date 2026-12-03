import { describe, expect, it } from 'vitest';

import { ThemeRegistry } from '@/theme';
import { syntheticTheme } from '@/theme/__tests__/syntheticTheme';
import { agenTeamDefaultTheme } from '@/theme/themes/agenteam-default';

import { buildWidgetCssVars } from './widgetCssVars';

describe('Widget Theme projection', () => {
  it('projects a complete synthetic adapter and leaves no synthetic values after switching to default', () => {
    const registry = new ThemeRegistry([agenTeamDefaultTheme, syntheticTheme]);

    const syntheticCss = buildWidgetCssVars(registry.resolve(syntheticTheme.id, 'dark', false));
    expect(syntheticCss).toContain('--widget-text: #ffe8ff;');
    expect(syntheticCss).toContain('--widget-radius-card: 9px;');
    expect(syntheticCss).toContain('color-scheme: dark;');

    const defaultCss = buildWidgetCssVars(registry.resolve('agenteam-default', 'light', true));
    expect(defaultCss).toContain('--widget-text: #1c1612;');
    expect(defaultCss).toContain('--widget-radius-card: 12px;');
    expect(defaultCss).toContain('color-scheme: light;');
    expect(defaultCss).not.toContain('synthetic-');
  });
});
