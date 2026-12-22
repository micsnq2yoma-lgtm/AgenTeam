import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFullSkillContent } from '../shared/slashCommands';
import {
  assertKnownProductSystemSkillRequirement,
  type RequiredSystemSkill,
  type SystemSkillAdmissionRequirement,
} from '../shared/systemSkills';
import { contentSha256 } from './utils/fs-content-cache';
import { resolveBundledSkillsDir } from './utils/runtime';

const internal = new Set<RequiredSystemSkill>([
  'agenteam-knowledge-curator', 'agenteam-memory-gardener', 'agenteam-memory-molt',
  'agenteam-memory-update', 'agenteam-proactive', 'agenteam-task-alignment', 'agenteam-user-profile',
]);

/** Explicit host requirements only. Never expand a workspace winner or a name from message text.
 * Keep native readiness mandatory until the shipped skill actually becomes manual-only. */
export function loadHostSystemSkill(requirement?: SystemSkillAdmissionRequirement): string | undefined {
  if (!requirement) return;
  const product = typeof requirement === 'string' ? undefined : assertKnownProductSystemSkillRequirement(requirement);
  const name = typeof requirement === 'string' ? requirement : requirement.name;
  if (!internal.has(name)) return;
  const root = resolveBundledSkillsDir();
  if (!root) throw new Error('Bundled system skills unavailable');
  const dir = join(root, name);
  const path = join(dir, 'SKILL.md');
  if (!lstatSync(root).isDirectory() || !lstatSync(dir).isDirectory() || !lstatSync(path).isFile()) {
    throw new Error(`Invalid bundled skill path: ${name}`);
  }
  const content = readFileSync(path, 'utf8');
  const { frontmatter, body } = parseFullSkillContent(content);
  if (frontmatter.name !== name || !body.trim()) throw new Error(`Invalid bundled skill: ${name}`);
  if (!frontmatter['disable-model-invocation']) return;
  if (product && contentSha256(content) !== product.contentSha256) throw new Error('Product skill bundle mismatch');
  return `<system-reminder>Use the bundled ${name} skill for this turn only. Base directory: ${dir}\n${body}\n</system-reminder>`;
}

export function withHostSkill(text: string, instructions?: string): string {
  return instructions ? `${text}\n\n${instructions}` : text;
}
