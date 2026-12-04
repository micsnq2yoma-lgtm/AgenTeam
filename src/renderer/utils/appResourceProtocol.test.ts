import { afterEach, describe, expect, it, vi } from 'vitest';

import { canonicalizeAppResourceUrl, resolveAppResourceUrl } from './appResourceProtocol';

function setNavigator(platform: string, userAgent: string) {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('agenteam-resource protocol projection', () => {
  it('emits the canonical scheme on macOS and Linux', () => {
    setNavigator('MacIntel', 'Mozilla/5.0 (Macintosh)');
    expect(resolveAppResourceUrl('/attachment/s/file.png')).toBe(
      'agenteam-resource://attachment/s/file.png',
    );
  });

  it('emits the WebView2 custom-protocol host on Windows', () => {
    setNavigator('Win32', 'Mozilla/5.0 (Windows NT 10.0)');
    expect(resolveAppResourceUrl('/tool-attachment/s/t/file.png')).toBe(
      'http://agenteam-resource.localhost/tool-attachment/s/t/file.png',
    );
  });

  it('rewrites every pre-rename resource authority through the platform projection', () => {
    setNavigator('MacIntel', 'Mozilla/5.0 (Macintosh)');
    for (const legacy of [
      'myagents://attachment/s/file.png',
      'myagents-resource://attachment/s/file.png',
      'http://myagents-resource.localhost/attachment/s/file.png',
      'http://myagents.localhost/attachment/s/file.png',
    ]) {
      expect(canonicalizeAppResourceUrl(legacy)).toBe('agenteam-resource://attachment/s/file.png');
    }
    expect(canonicalizeAppResourceUrl('myagents-resource://tool-attachment/s/t/file.png')).toBe(
      'agenteam-resource://tool-attachment/s/t/file.png',
    );
    expect(canonicalizeAppResourceUrl('agenteam://open/v1/spaces/a/issues/b')).toBe(
      'agenteam://open/v1/spaces/a/issues/b',
    );
  });

  it('projects stored macOS URLs onto the Windows host', () => {
    setNavigator('Win32', 'Mozilla/5.0 (Windows NT 10.0)');
    expect(canonicalizeAppResourceUrl('myagents-resource://attachment/s/file.png')).toBe(
      'http://agenteam-resource.localhost/attachment/s/file.png',
    );
  });
});
