import { describe, expect, it } from 'vitest';

import {
  getAgenTeamNpmGlobalBinDir,
  getAgenTeamNpmGlobalPrefix,
  scrubAgenTeamNpmPrefixEnv,
} from './npm-prefix-env';

describe('npm prefix env utilities', () => {
  it('builds the AgenTeam npm global prefix and bin dir per platform', () => {
    expect(getAgenTeamNpmGlobalPrefix('/Users/tester', 'darwin')).toBe('/Users/tester/.agenteam/npm-global');
    expect(getAgenTeamNpmGlobalBinDir('/Users/tester', 'darwin')).toBe('/Users/tester/.agenteam/npm-global/bin');

    expect(getAgenTeamNpmGlobalPrefix('C:\\Users\\tester', 'win32')).toMatch(/C:[/\\]Users[/\\]tester[/\\]\.agenteam[/\\]npm-global/);
    expect(getAgenTeamNpmGlobalBinDir('C:\\Users\\tester', 'win32')).toMatch(/C:[/\\]Users[/\\]tester[/\\]\.agenteam[/\\]npm-global/);
  });

  it('scrubs only npm prefix variables that point at the AgenTeam prefix', () => {
    const prefix = '/Users/tester/.agenteam/npm-global';
    const env: NodeJS.ProcessEnv = {
      npm_config_prefix: `${prefix}/`,
      NPM_CONFIG_PREFIX: '/Users/tester/.npm-global',
      PREFIX: prefix,
    };

    scrubAgenTeamNpmPrefixEnv(env, prefix, 'darwin');

    expect(env.npm_config_prefix).toBeUndefined();
    expect(env.NPM_CONFIG_PREFIX).toBe('/Users/tester/.npm-global');
    expect(env.PREFIX).toBeUndefined();
  });
});
