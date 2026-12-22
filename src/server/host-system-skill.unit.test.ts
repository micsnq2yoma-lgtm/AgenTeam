import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { TASK_ALIGNMENT_SKILL_REQUIREMENT } from '../shared/systemSkills';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { formatAntigravitySkillsIndex } from './runtimes/workspace-instructions';
import { resolveBundledSkillsDir } from './utils/runtime';
import { requireCurrentBuiltinSkill } from './agent-session';
import { setQuerySession, setSdkControlReady } from './builtin-session/lifecycle';
import { requireCurrentExternalSkill } from './runtimes/external-session';
import { loadHostSystemSkill, withHostSkill } from './host-system-skill';

vi.mock('./utils/runtime', async importOriginal => ({
  ...await importOriginal<typeof import('./utils/runtime')>(),
  resolveBundledSkillsDir: vi.fn(),
}));
const root = mkdtempSync(join(tmpdir(), 'host-system-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

it.each(['agenteam-knowledge-curator', 'agenteam-memory-gardener', 'agenteam-memory-molt',
  'agenteam-memory-update', 'agenteam-proactive', 'agenteam-task-alignment', 'agenteam-user-profile'] as const)(
  'admits hidden %s only on an explicit host turn', async name => {
    vi.mocked(resolveBundledSkillsDir).mockReturnValue(root);
    const dir = join(root, name);
    mkdirSync(dir);
    const skillMdPath = join(dir, 'SKILL.md');
    writeFileSync(skillMdPath, `---\nname: ${name}\ndisable-model-invocation: true\n---\nprivate ${name}`);
    const query = { reloadSkills: vi.fn(async () => ({ skills: [] })) };
    setQuerySession(query as never);
    setSdkControlReady(true);
    try {
      const builtin = await requireCurrentBuiltinSkill(name);
      const external = await requireCurrentExternalSkill(name);
      expect(builtin).toContain(`private ${name}`);
      expect(external).toBe(builtin);
      expect(withHostSkill('task', external)).toContain(`private ${name}`);
      expect(withHostSkill('ordinary')).toBe('ordinary');
      expect(query.reloadSkills).not.toHaveBeenCalled();
    } finally {
      setQuerySession(null);
      setSdkControlReady(false);
    }
    expect(loadHostSystemSkill(undefined)).toBeUndefined();
    expect(formatAntigravitySkillsIndex([{ name, skillMdPath, disableModelInvocation: true }])).toBe('');
    writeFileSync(skillMdPath, '---\nname: impostor\ndisable-model-invocation: true\n---\nfake');
    expect(() => loadHostSystemSkill(name)).toThrow();
  },
);

it.each(['agenteam-knowledge-curator', 'agenteam-memory-gardener', 'agenteam-memory-molt', 'agenteam-memory-update', 'agenteam-proactive', 'agenteam-task-alignment', 'agenteam-user-profile'] as const)('admits shipped %s only through explicit host loading', name => {
  vi.mocked(resolveBundledSkillsDir).mockReturnValue(join(process.cwd(), 'bundled-skills'));
  expect(loadHostSystemSkill(name === 'agenteam-task-alignment' ? TASK_ALIGNMENT_SKILL_REQUIREMENT : name))
    .toContain(`Use the bundled ${name} skill for this turn only`);
  expect(loadHostSystemSkill()).toBeUndefined();
});
