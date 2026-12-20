import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ORG_LLM_PLACEHOLDER_API_KEY } from '../../shared/config-types';
import { resolveProviderEnv } from './admin-config';

const scratchDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const scratch of scratchDirs.splice(0)) {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** Simulate Rust's `org:<slug>` provider projection under an isolated HOME. */
function writeOrgProvider(member = true): void {
  const home = mkdtempSync(join(tmpdir(), 'agenteam-org-llm-'));
  scratchDirs.push(home);
  const hub = join(home, '.agenteam', 'hub');
  mkdirSync(hub, { recursive: true });
  writeFileSync(join(hub, 'account.json'), JSON.stringify({
    state: 'signedIn', teams: [{ id: 'id', slug: member ? 'eentmzk' : 'beta' }],
  }));
  const providers = join(home, '.agenteam', 'providers');
  mkdirSync(providers, { recursive: true });
  writeFileSync(
    join(providers, 'org-llm__eentmzk.json'),
    JSON.stringify({
      id: 'org:eentmzk',
      name: 'EENT 麻醉科',
      vendor: 'DeepSeek',
      cloudProvider: '组织',
      type: 'api',
      primaryModel: 'deepseek-chat',
      isBuiltin: false,
      config: { baseUrl: 'http://127.0.0.1:1/api/hub/llm/eentmzk' },
      authType: 'api_key',
      apiProtocol: 'anthropic',
      models: [
        { model: 'deepseek-chat', modelName: 'DeepSeek Chat', modelSeries: 'deepseek' },
      ],
      managedBy: 'hub-org-llm',
      orgSlug: 'eentmzk',
    }),
  );
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
}

describe('organization model provider resolution', () => {
  it('resolves without a user API key and targets the live management port', () => {
    writeOrgProvider();
    vi.stubEnv('AGENTEAM_MANAGEMENT_PORT', '43210');

    const env = resolveProviderEnv('org:eentmzk');

    expect(env).toMatchObject({
      providerId: 'org:eentmzk',
      providerName: 'EENT 麻醉科',
      baseUrl: 'http://127.0.0.1:43210/api/hub/llm/eentmzk',
      apiKey: ORG_LLM_PLACEHOLDER_API_KEY,
      authType: 'api_key',
      apiProtocol: 'anthropic',
      orgSlug: 'eentmzk',
    });
  });

  it('rejects a stale model projection after leaving its organization', () => {
    writeOrgProvider(false);
    expect(resolveProviderEnv('org:eentmzk')).toBeUndefined();
  });

  it('never resolves an org provider with an unsafe slug', () => {
    expect(resolveProviderEnv('org:../escape')).toBeUndefined();
  });
});
