import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { Z_LAYER } from '@/utils/zLayers';

const root = resolve(import.meta.dirname, '../../../..');

function source(relativePath: string): string {
  return readFileSync(resolve(root, relativePath), 'utf8');
}

describe('plugin drawer floating-layer contract', () => {
  it('keeps the shared ladder ordered drawer < dialog < popover < confirm < toast', () => {
    expect(Z_LAYER.pluginDrawer).toBeLessThan(Z_LAYER.settingsDialog);
    expect(Z_LAYER.settingsDialog).toBeLessThan(Z_LAYER.popover);
    expect(Z_LAYER.popover).toBeLessThan(Z_LAYER.confirmDialog);
    expect(Z_LAYER.confirmDialog).toBeLessThan(Z_LAYER.toast);
  });

  it('portals every config dialog reachable from the drawer to the app root', () => {
    const settings = source('src/renderer/pages/settings/SettingsPage.tsx');
    const overlayTags = settings.match(/<OverlayBackdrop[\s\S]*?>/g) ?? [];
    const configDialogs = overlayTags.filter((tag) =>
      tag.includes('Z_CLASS.settingsDialog'),
    );

    // vision / builtin MCP / gemini image / playwright / edge TTS / custom MCP
    expect(configDialogs.length).toBeGreaterThanOrEqual(6);
    for (const tag of configDialogs) {
      expect(tag).toContain('portal');
    }
  });

  it('pins the drawer and its dialogs to the shared ladder', () => {
    const drawer = source(
      'src/renderer/features/plugins/PluginDetailDrawer.tsx',
    );
    expect(drawer).toContain('Z_CLASS.pluginDrawer');
    expect(drawer).toContain('Z_LAYER.pluginDrawer');

    const settings = source('src/renderer/pages/settings/SettingsPage.tsx');
    expect(settings).toContain('Z_LAYER.settingsDialog');
  });

  it('keeps OverlayBackdrop portaling opt-in so inactive tabs cannot leak overlays', () => {
    const backdrop = source('src/renderer/components/OverlayBackdrop.tsx');
    expect(backdrop).toMatch(/portal = false/);
    expect(backdrop).toContain('createPortal(backdrop, document.body)');
  });
});
