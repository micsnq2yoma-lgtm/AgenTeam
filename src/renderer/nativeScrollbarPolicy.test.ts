import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../..');

function source(relativePath: string): string {
  return readFileSync(resolve(root, relativePath), 'utf8');
}

describe('native scrollbar policy', () => {
  it('leaves scrollbar appearance and input states to the native WebView', () => {
    const entry = source('src/renderer/main.tsx');
    const styles = source('src/renderer/index.css');

    expect(existsSync(resolve(root, 'src/renderer/utils/overlayScrollbarActivity.ts'))).toBe(false);
    expect(entry).not.toContain('installOverlayScrollbarActivity');
    expect(entry).not.toContain('installPlatformClass');
    expect(styles).not.toContain('scrollbar-width: thin');
    expect(styles).not.toContain('scrollbar-color:');
    expect(styles).not.toContain('agenteam-scrollbar-active');
  });

  it('keeps native theme projection and stable classic-scrollbar fallbacks', () => {
    expect(source('src/renderer/theme/ThemeRuntime.tsx')).toContain(
      'root.style.colorScheme = resolvedTheme.resolvedColorScheme',
    );

    for (const scrollOwner of [
      'src/renderer/components/global-sidebar/GlobalSidebar.tsx',
      // MessageList tests both gutters on the rendered Virtuoso scroller.
      'src/renderer/components/workspace-tree/WorkspaceTreeViewport.tsx',
      'src/renderer/components/AgentCapabilitiesPanel.tsx',
    ]) {
      expect(source(scrollOwner), scrollOwner).toMatch(/scrollbarGutter:\s*['"]stable['"]/);
    }
  });
});
