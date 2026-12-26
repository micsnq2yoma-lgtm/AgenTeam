import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { RETIRED_SYSTEM_SKILLS } from '../../shared/systemSkills';
import {
  cleanupLegacySkillsAndWorkspaces,
  LEGACY_ATMER_TEMPLATE_SKILL_DIGESTS,
  matchesUnmodifiedLegacyTemplateSkill,
} from './cleanup-legacy-skills';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const LEGACY_APPLE_NOTES_SKILL_MD = [
  '---',
  'name: apple-notes',
  'description: Manage Apple Notes via the `memo` CLI on macOS (create, view, edit, delete, search, move, and export notes). Use when a user asks to add a note, list notes, search notes, or manage note folders.',
  '---',
  '',
  '# Apple Notes CLI',
  '',
  'Use `memo notes` to manage Apple Notes directly from the terminal. Create, view, edit, delete, search, move notes between folders, and export to HTML/Markdown.',
  '',
  'Setup',
  '',
  '- Install (Homebrew): `brew tap antoniorodr/memo && brew install antoniorodr/memo/memo`',
  '- Manual (pip): `pip install .` (after cloning the repo)',
  '- macOS-only; if prompted, grant Automation access to Notes.app.',
  '',
  'View Notes',
  '',
  '- List all notes: `memo notes`',
  '- Filter by folder: `memo notes -f "Folder Name"`',
  '- Search notes (fuzzy): `memo notes -s "query"`',
  '',
  'Create Notes',
  '',
  '- Add a new note: `memo notes -a`',
  '  - Opens an interactive editor to compose the note.',
  '- Quick add with title: `memo notes -a "Note Title"`',
  '',
  'Edit Notes',
  '',
  '- Edit existing note: `memo notes -e`',
  '  - Interactive selection of note to edit.',
  '',
  'Delete Notes',
  '',
  '- Delete a note: `memo notes -d`',
  '  - Interactive selection of note to delete.',
  '',
  'Move Notes',
  '',
  '- Move note to folder: `memo notes -m`',
  '  - Interactive selection of note and destination folder.',
  '',
  'Export Notes',
  '',
  '- Export to HTML/Markdown: `memo notes -ex`',
  '  - Exports selected note; uses Mistune for markdown processing.',
  '',
  'Limitations',
  '',
  '- Cannot edit notes containing images or attachments.',
  '- Interactive prompts may require terminal access.',
  '',
  'Notes',
  '',
  '- macOS-only.',
  '- Requires Apple Notes.app to be accessible.',
  '- For automation, grant permissions in System Settings > Privacy & Security > Automation.',
  '',
].join('\n');

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('cleanupLegacySkillsAndWorkspaces', () => {
  it('purges retired skills, cleans stale junctions, removes only unmodified template copies, refreshes hatch-pet, and renames diagnostic project', () => {
    const root = makeTempDir('agenteam-legacy-cleanup-');
    const agenteamDir = join(root, '.agenteam');
    const userSkillsDir = join(agenteamDir, 'skills');
    const bundledSkillsDir = join(root, 'bundled-skills');
    const workspaceA = join(root, 'workspace-a');
    const workspaceB = join(root, 'workspace-b');
    const externalSkill = join(root, 'external-custom-skill');
    const isWin = process.platform === 'win32';
    const linkType = isWin ? 'junction' : 'dir';

    mkdirSync(userSkillsDir, { recursive: true });
    mkdirSync(join(bundledSkillsDir, 'hatch-pet'), { recursive: true });
    mkdirSync(join(workspaceA, '.claude', 'skills'), { recursive: true });
    mkdirSync(join(workspaceB, '.claude', 'skills'), { recursive: true });
    mkdirSync(externalSkill, { recursive: true });
    writeFileSync(join(externalSkill, 'SKILL.md'), '---\nname: external\n---\n', 'utf-8');

    // 1. Seed retired global skills + one active global skill + one user skill with similar name.
    const retiredCli = RETIRED_SYSTEM_SKILLS[3];
    const retiredDocs = RETIRED_SYSTEM_SKILLS[5];
    for (const retired of [retiredCli, retiredDocs]) {
      mkdirSync(join(userSkillsDir, retired), { recursive: true });
      writeFileSync(join(userSkillsDir, retired, 'SKILL.md'), 'legacy', 'utf-8');
    }
    const userCustomSimilar = `${retiredCli}-helper`;
    mkdirSync(join(userSkillsDir, userCustomSimilar), { recursive: true });
    writeFileSync(join(userSkillsDir, userCustomSimilar, 'SKILL.md'), 'user owned', 'utf-8');

    mkdirSync(join(userSkillsDir, 'agenteam-cli'), { recursive: true });
    writeFileSync(join(userSkillsDir, 'agenteam-cli', 'SKILL.md'), 'active', 'utf-8');

    // Legacy hatch-pet + updated bundled hatch-pet
    mkdirSync(join(userSkillsDir, 'hatch-pet'), { recursive: true });
    const legacyBrandPrefix = ['My', 'Agents'].join('');
    writeFileSync(
      join(userSkillsDir, 'hatch-pet', 'SKILL.md'),
      `---\nname: hatch-pet\ndescription: Create ${legacyBrandPrefix}/Codex-compatible pets.\n---\n`,
      'utf-8',
    );
    writeFileSync(
      join(bundledSkillsDir, 'hatch-pet', 'SKILL.md'),
      '---\nname: hatch-pet\ndescription: Create AgenTeam/Codex-compatible pets.\n---\n',
      'utf-8',
    );

    // 2. Bloated skills-config.json
    writeFileSync(
      join(agenteamDir, 'skills-config.json'),
      JSON.stringify({
        seeded: [retiredCli, retiredCli, retiredDocs, 'hatch-pet', 'hatch-pet'],
        disabled: [retiredCli, 'hatch-pet', 'agenteam-cli'],
        generation: 4,
      }),
      'utf-8',
    );

    // 3. Projects.json with legacy internal diagnostic project + both workspaces
    writeFileSync(
      join(agenteamDir, 'projects.json'),
      JSON.stringify([
        {
          id: 'diag',
          name: `${legacyBrandPrefix} 诊断`,
          displayName: `${legacyBrandPrefix} 诊断`,
          path: agenteamDir,
          internal: true,
        },
        {
          id: 'ws-a',
          name: 'Workspace A',
          path: workspaceA,
        },
        {
          id: 'ws-b',
          name: 'Workspace B',
          path: workspaceB,
        },
      ]),
      'utf-8',
    );

    // 4. Managed symlinks/junctions in workspaceA:
    //    - retired link -> removed
    //    - active global link -> preserved
    //    - foreign symlink outside userSkillsDir -> preserved
    symlinkSync(
      join(userSkillsDir, retiredCli),
      join(workspaceA, '.claude', 'skills', retiredCli),
      linkType,
    );
    symlinkSync(
      join(userSkillsDir, 'agenteam-cli'),
      join(workspaceA, '.claude', 'skills', 'agenteam-cli'),
      linkType,
    );
    symlinkSync(
      externalSkill,
      join(workspaceA, '.claude', 'skills', 'external-custom-skill'),
      linkType,
    );

    // 5. Template skill copies:
    //    - workspaceA/apple-notes: exact unmodified template (even with CRLF) -> removed
    //    - workspaceB/apple-notes: modified by user -> 100% preserved
    //    - workspaceB/peekaboo: unmodified SKILL.md + extra user note file -> 100% preserved
    const unmodifiedDir = join(workspaceA, '.claude', 'skills', 'apple-notes');
    mkdirSync(unmodifiedDir, { recursive: true });
    writeFileSync(
      join(unmodifiedDir, 'SKILL.md'),
      LEGACY_APPLE_NOTES_SKILL_MD.replace(/\n/g, '\r\n'),
      'utf-8',
    );
    expect(matchesUnmodifiedLegacyTemplateSkill(unmodifiedDir, 'apple-notes')).toBe(true);

    const modifiedDir = join(workspaceB, '.claude', 'skills', 'apple-notes');
    mkdirSync(modifiedDir, { recursive: true });
    writeFileSync(
      join(modifiedDir, 'SKILL.md'),
      `${LEGACY_APPLE_NOTES_SKILL_MD}\n# User customization\n`,
      'utf-8',
    );
    expect(matchesUnmodifiedLegacyTemplateSkill(modifiedDir, 'apple-notes')).toBe(false);

    const extraFileDir = join(workspaceB, '.claude', 'skills', 'apple-reminders');
    mkdirSync(extraFileDir, { recursive: true });
    writeFileSync(join(extraFileDir, 'SKILL.md'), 'custom reminders', 'utf-8');
    writeFileSync(join(extraFileDir, 'notes.txt'), 'keep me', 'utf-8');

    const result = cleanupLegacySkillsAndWorkspaces({
      agenteamDir,
      bundledSkillsDir,
    });

    // Global retired removed; user-owned similar folder preserved
    expect(result.removedGlobalRetiredSkills).toEqual([retiredCli, retiredDocs]);
    expect(existsSync(join(userSkillsDir, retiredCli))).toBe(false);
    expect(existsSync(join(userSkillsDir, retiredDocs))).toBe(false);
    expect(existsSync(join(userSkillsDir, userCustomSimilar, 'SKILL.md'))).toBe(true);

    // skills-config.json sanitized
    expect(result.skillsConfigSanitized).toBe(true);
    const cleanedConfig = JSON.parse(readFileSync(join(agenteamDir, 'skills-config.json'), 'utf-8')) as {
      seeded: string[];
      disabled: string[];
    };
    expect(cleanedConfig.seeded).toEqual(['hatch-pet']);
    expect(cleanedConfig.disabled).toEqual(['hatch-pet']);

    // Workspace junctions cleaned selectively
    expect(result.removedWorkspaceRetiredLinks).toEqual([
      { workspacePath: resolve(workspaceA), skillName: retiredCli },
    ]);
    expect(existsSync(join(workspaceA, '.claude', 'skills', retiredCli))).toBe(false);
    expect(existsSync(join(workspaceA, '.claude', 'skills', 'agenteam-cli'))).toBe(true);
    expect(existsSync(join(workspaceA, '.claude', 'skills', 'external-custom-skill'))).toBe(true);

    // SHA-256 template copy cleanup protects modified user copies
    expect(result.removedUnmodifiedTemplateSkills).toEqual([
      { workspacePath: resolve(workspaceA), skillName: 'apple-notes' },
    ]);
    expect(existsSync(unmodifiedDir)).toBe(false);
    expect(existsSync(join(modifiedDir, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(extraFileDir, 'notes.txt'))).toBe(true);
    expect(result.preservedModifiedTemplateSkills).toEqual(
      expect.arrayContaining([
        { workspacePath: resolve(workspaceB), skillName: 'apple-notes' },
        { workspacePath: resolve(workspaceB), skillName: 'apple-reminders' },
      ]),
    );

    // hatch-pet refreshed & internal diagnostic project renamed
    expect(result.refreshedHatchPet).toBe(true);
    expect(readFileSync(join(userSkillsDir, 'hatch-pet', 'SKILL.md'), 'utf-8')).toContain(
      'AgenTeam/Codex-compatible',
    );
    expect(result.renamedDiagnosticProjects).toBe(1);
    const updatedProjects = JSON.parse(readFileSync(join(agenteamDir, 'projects.json'), 'utf-8')) as Array<{
      id: string;
      name: string;
      displayName?: string;
    }>;
    expect(updatedProjects[0]).toMatchObject({
      id: 'diag',
      name: 'AgenTeam 诊断',
      displayName: 'AgenTeam 诊断',
    });

    // Second run is idempotent
    const second = cleanupLegacySkillsAndWorkspaces({
      agenteamDir,
      bundledSkillsDir,
    });
    expect(second.removedGlobalRetiredSkills).toEqual([]);
    expect(second.skillsConfigSanitized).toBe(false);
    expect(second.removedWorkspaceRetiredLinks).toEqual([]);
    expect(second.removedUnmodifiedTemplateSkills).toEqual([]);
    expect(second.refreshedHatchPet).toBe(false);
    expect(second.renamedDiagnosticProjects).toBe(0);
  });

  it('tracks digests for all 6 historical atmer template skills and preserves compatibility guard files', () => {
    expect(Object.keys(LEGACY_ATMER_TEMPLATE_SKILL_DIGESTS).sort()).toEqual([
      'apple-notes',
      'apple-reminders',
      'bird',
      'github',
      'peekaboo',
      'remotion-best-practices',
    ]);

    // Compatibility redlines must remain intact in the repository.
    const repoRoot = process.cwd();
    const redlineFiles = [
      'src/server/inbox/session-event.ts',
      'src/shared/systemReminder.ts',
      'src/renderer/utils/appResourceProtocol.ts',
      'src-tauri/src/attachment_protocol.rs',
      'src-tauri/src/workspace_files/legacy_files_dir.rs',
      'src-tauri/src/cuse_skill.rs',
      'THIRD_PARTY_NOTICES.md',
    ];
    for (const relPath of redlineFiles) {
      expect(existsSync(join(repoRoot, relPath)), `${relPath} must be preserved`).toBe(true);
    }
  });
});
