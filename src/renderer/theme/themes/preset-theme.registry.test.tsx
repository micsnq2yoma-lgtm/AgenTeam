import { TextEncoder as NodeTextEncoder } from 'node:util';
import { describe, expect, it, vi } from 'vitest';

import { ThemeRegistry } from '../registry';
import { courtThemeManifest } from './court';
import { agenTeamLightThemeManifest } from './agenteam-light';
import { agenTeamWarmThemeManifest } from './agenteam-warm';
import { createPresetTheme } from './preset-theme';

const manifests = [
  agenTeamLightThemeManifest,
  courtThemeManifest,
] as const;

describe('production-minified preset Theme Registry', () => {
  it('registers and resolves the complete catalog after Vite CSS serialization', async () => {
    // JSDOM installs cross-realm binary constructors that violate esbuild's
    // startup invariant. Use the matching Node pair only at the production-
    // serialization boundary exercised by this test.
    vi.stubGlobal('TextEncoder', NodeTextEncoder);
    vi.stubGlobal('Uint8Array', new NodeTextEncoder().encode('').constructor);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { transformWithEsbuild } = await import('vite');
      const factories = await Promise.all(manifests.map(async manifest => {
        const { code: stylesheetText } = await transformWithEsbuild(
          manifest.stylesheetText,
          `${manifest.id}.css`,
          { loader: 'css', minify: true },
        );
        return {
          id: manifest.id,
          create: () => createPresetTheme({ ...manifest, stylesheetText }),
        };
      }));
      const { code: stylesheetText } = await transformWithEsbuild(
        agenTeamWarmThemeManifest.stylesheetText,
        'agenteam-warm.css',
        { loader: 'css', minify: true },
      );
      const warm = createPresetTheme({ ...agenTeamWarmThemeManifest, stylesheetText });
      const registry = new ThemeRegistry(
        [warm],
        factories,
        [agenTeamLightThemeManifest.id, warm.id, courtThemeManifest.id],
      );
      expect(registry.getProductionIds()).toEqual(['agenteam-light', 'agenteam-warm', 'court']);
      for (const manifest of [warm, ...manifests]) {
        expect(registry.resolve(manifest.id, 'light', false).themeId).toBe(manifest.id);
        expect(registry.resolve(manifest.id, 'dark', false).themeId).toBe(manifest.id);
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
