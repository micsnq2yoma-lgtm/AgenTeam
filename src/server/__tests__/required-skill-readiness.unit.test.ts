import { afterEach, describe, expect, it, vi } from 'vitest';

import { requireCurrentBuiltinSkill } from '../agent-session';
import { setQuerySession, setSdkControlReady } from '../builtin-session/lifecycle';

afterEach(() => {
  setQuerySession(null);
  setSdkControlReady(false);
});

describe('required builtin Skill readiness', () => {
  it('waits for cold Query initialization before checking the native Skill registry', async () => {
    let finishInitialization!: () => void;
    const initialization = new Promise<void>(resolve => { finishInitialization = resolve; });
    const query = {
      initializationResult: vi.fn(() => initialization),
      reloadSkills: vi.fn(async () => ({ skills: [{ name: 'agenteam-task-alignment' }] })),
    };
    setQuerySession(query as never);

    const readiness = requireCurrentBuiltinSkill('agenteam-task-alignment');
    await Promise.resolve();
    expect(query.reloadSkills).not.toHaveBeenCalled();

    finishInitialization();
    await expect(readiness).resolves.toBeUndefined();
    expect(query.reloadSkills).toHaveBeenCalledOnce();
  });

  it('rejects only the dependent operation when the native registry omits the Skill', async () => {
    const query = {
      initializationResult: vi.fn(async () => ({})),
      reloadSkills: vi.fn(async () => ({ skills: [] })),
    };
    setQuerySession(query as never);
    setSdkControlReady(true);

    await expect(requireCurrentBuiltinSkill('agenteam-task-alignment')).rejects.toThrow(
      'builtin Runtime did not load required system skill agenteam-task-alignment',
    );
  });

  it('rejects plugin-prefixed names because required system skills must load under their exact canonical name', async () => {
    const query = {
      initializationResult: vi.fn(async () => ({})),
      reloadSkills: vi.fn(async () => ({
        skills: [
          { name: 'agenteam-runtime-projection:agenteam-task-alignment' },
          { name: 'agenteam-runtime-projection:agenteam-memory-update' },
        ],
      })),
    };
    setQuerySession(query as never);
    setSdkControlReady(true);

    await expect(requireCurrentBuiltinSkill('agenteam-task-alignment')).rejects.toThrow(
      'builtin Runtime did not load required system skill agenteam-task-alignment',
    );
    await expect(requireCurrentBuiltinSkill('agenteam-memory-update')).rejects.toThrow(
      'builtin Runtime did not load required system skill agenteam-memory-update',
    );
  });

  it('accepts canonical skill names loaded from the private claude-project projection', async () => {
    const query = {
      initializationResult: vi.fn(async () => ({})),
      reloadSkills: vi.fn(async () => ({
        skills: [
          { name: 'agenteam-task-alignment' },
          { name: 'agenteam-memory-update' },
        ],
      })),
    };
    setQuerySession(query as never);
    setSdkControlReady(true);

    await expect(requireCurrentBuiltinSkill('agenteam-task-alignment')).resolves.toBeUndefined();
    await expect(requireCurrentBuiltinSkill('agenteam-memory-update')).resolves.toBeUndefined();
  });
});
