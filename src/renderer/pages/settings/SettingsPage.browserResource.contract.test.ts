import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const settingsPageSource = readFileSync(
  resolve(import.meta.dirname, 'SettingsPage.tsx'),
  'utf8',
);
const browserResourceInstallSource = readFileSync(
  resolve(import.meta.dirname, '../../hooks/useBrowserResourceInstall.ts'),
  'utf8',
);

describe('Settings Browser resource projection contract', () => {
  it('observes Rust resource status on the capabilities surface that renders MCP tools', () => {
    expect(settingsPageSource).toContain(
      "enabled: mode === 'capabilities',",
    );
    expect(settingsPageSource).not.toContain(
      "enabled: mode === 'settings',",
    );
    expect(browserResourceInstallSource).toContain("'browser-resource-status'");
    expect(browserResourceInstallSource).toContain("'cmd_browser_resource_status'");
    expect(browserResourceInstallSource).toContain('if (!enabled || !isTauriEnvironment()) return;');
  });

  it('turns the install click into an immediate busy projection', () => {
    const setBusyIndex = browserResourceInstallSource.indexOf('setInstalling(true)');
    const invokeIndex = browserResourceInstallSource.indexOf("await invoke<BrowserResourceStatus>(command)");
    expect(setBusyIndex).toBeGreaterThan(-1);
    expect(invokeIndex).toBeGreaterThan(setBusyIndex);
  });

  it('surfaces localized BROWSER_RESOURCE_* error reasons in the install toast instead of a generic failure', () => {
    expect(settingsPageSource).toContain('extractBrowserResourceErrorCode');
    expect(settingsPageSource).toContain('toolbox.browserResource.errors.');
  });

  it('keeps standard Playwright at two user-facing profile modes', () => {
    expect(settingsPageSource).toContain("mode: StandardPlaywrightProfileMode;");
    expect(settingsPageSource).toContain("mode: 'isolated'");
    expect(settingsPageSource).toContain("mode: 'persistent'");
    expect(settingsPageSource).not.toContain("mode: 'upstream'");
    expect(settingsPageSource).toContain('sm:grid-cols-2');
    expect(settingsPageSource).toContain("toolbox.dialogs.playwright.userDataDirHint");
  });
});
