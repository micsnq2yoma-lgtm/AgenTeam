import { describe, expect, it } from 'vitest';

import {
  isPluginSupportedOnPlatform,
  parseSkillPlatformsFromContent,
} from './unifiedPlugin';

describe('skill platform metadata', () => {
  it('parses the inline platforms list shared by the Hub and runtime allowlist', () => {
    const content = '---\nname: mac-helper\ndescription: macOS only\nplatforms: [darwin]\n---\nBody\n';
    expect(parseSkillPlatformsFromContent(content)).toEqual(['darwin']);

    expect(parseSkillPlatformsFromContent(
      '---\nplatforms: [ \'win32\', "linux", freebsd, ]\n---\n',
    )).toEqual(['win32', 'linux']);
    expect(parseSkillPlatformsFromContent('---\nname: all\n---\n')).toBeUndefined();
    expect(parseSkillPlatformsFromContent('---\nplatforms: []\n---\n')).toBeUndefined();
    expect(parseSkillPlatformsFromContent('no frontmatter')).toBeUndefined();
  });

  it('treats missing or empty platform metadata as all platforms', () => {
    expect(isPluginSupportedOnPlatform(undefined, 'linux')).toBe(true);
    expect(isPluginSupportedOnPlatform([], 'win32')).toBe(true);
    expect(isPluginSupportedOnPlatform(['darwin'], 'darwin')).toBe(true);
    expect(isPluginSupportedOnPlatform(['darwin'], 'win32')).toBe(false);
  });
});
