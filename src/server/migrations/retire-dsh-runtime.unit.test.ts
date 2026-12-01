import { describe, expect, it } from 'vitest';

import type { AgentConfigSlim } from '../utils/admin-config';
import { retireDshForAgent } from './retire-dsh-runtime';

const agent = (fields: Record<string, unknown>): AgentConfigSlim => ({ name: 'Agent', enabled: true, ...fields } as AgentConfigSlim);

describe('retire DSH runtime config', () => {
  it('moves a DSH preference and its DSH-only settings to the builtin SDK', () => {
    expect(retireDshForAgent(agent({
      id: 'a',
      runtime: 'dsh',
      runtimePreference: { family: 'integrated', id: 'dsh' },
      runtimeConfig: { source: 'integrated', model: 'deepseek-v4' },
      providerId: 'deepseek',
    }))).toEqual({
      name: 'Agent',
      enabled: true,
      id: 'a',
      runtime: 'builtin',
      runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' },
      providerId: 'deepseek',
    });
  });

  it('migrates IM channel overrides that pinned DSH', () => {
    const migrated = retireDshForAgent(agent({
      id: 'a',
      runtimePreference: { family: 'external', id: 'codex' },
      channels: [
        { id: 'tg', overrides: { runtimePreference: { family: 'integrated', id: 'dsh' } } },
        { id: 'lark', overrides: { model: 'x' } },
      ],
    }));
    expect(migrated).toMatchObject({
      runtimePreference: { family: 'external', id: 'codex' },
      channels: [
        { id: 'tg', overrides: { runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' } } },
        { id: 'lark', overrides: { model: 'x' } },
      ],
    });
  });

  it('leaves Agents without DSH untouched so a second run writes nothing', () => {
    expect(retireDshForAgent(agent({ id: 'a', runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' } }))).toBeNull();
    expect(retireDshForAgent(agent({ id: 'b', runtime: 'codex', runtimeConfig: { source: 'managed-provider' } }))).toBeNull();
  });
});
