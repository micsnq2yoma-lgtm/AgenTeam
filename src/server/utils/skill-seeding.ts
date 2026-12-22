import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, cpSync, existsSync, lstatSync, readdirSync, unlinkSync } from 'fs';
import { join } from 'path';

import {
  isLegacyBundledSeedSkipName,
  sanitizeSkillsConfigLists,
} from '../../shared/systemSkills';
import { ensureDirSync } from './fs-utils';

export interface SeedSkillsConfig {
  seeded: string[];
  disabled: string[];
  generation: number;
}

export interface SeedBundledSkillsParams {
  bundledDir: string | null;
  userSkillsDir: string;
  readConfig: () => SeedSkillsConfig;
  writeConfig: (config: SeedSkillsConfig) => void;
  isSystemSkill: (name: string) => boolean;
  /**
   * Skills that must start disabled the first time this install sees them
   * (opt-in official plugins whose only switch is the global Skill list).
   * `seeded` records that the default was applied, so a later user enable is
   * never reverted.
   */
  defaultDisabledSkills?: readonly string[];
}

export interface SeedBundledSkillsResult {
  seeded: string[];
  skippedRetired: string[];
  configSanitized: boolean;
  changed: boolean;
}

/**
 * Seed bundled utility skills to `<userSkillsDir>` on first launch while:
 * 1. Deduplicating and stripping retired entries from `skills-config.json`.
 * 2. Skipping Rust-owned system skills and retired legacy `myagents-*` folders
 *    (even if an older Windows overlay installer left them in `bundled-skills/`).
 * 3. Never pushing duplicate entries into `config.seeded`.
 */
export function seedBundledSkillsAt(params: SeedBundledSkillsParams): SeedBundledSkillsResult {
  const { bundledDir, userSkillsDir, readConfig, writeConfig, isSystemSkill } = params;
  const result: SeedBundledSkillsResult = {
    seeded: [],
    skippedRetired: [],
    configSanitized: false,
    changed: false,
  };

  const config = readConfig();
  const sanitized = sanitizeSkillsConfigLists(config);
  if (sanitized.changed) {
    config.seeded = sanitized.seeded;
    config.disabled = sanitized.disabled;
    result.configSanitized = true;
    result.changed = true;
  }

  // download-anything is Rust-owned and was never individually seeded.
  const upgrading = config.seeded.length > 0 || config.disabled.length > 0 || config.generation > 0;
  for (const name of params.defaultDisabledSkills ?? []) {
    if (config.seeded.includes(name)) continue;
    config.seeded.push(name);
    const preserve = (name === 'download-anything' || name === 'officecli')
      && (upgrading || (name === 'officecli' && existsSync(join(userSkillsDir, name))));
    if (!preserve && !config.disabled.includes(name)) config.disabled.push(name);
    result.changed = true;
  }

  if (!bundledDir || !existsSync(bundledDir)) {
    if (result.changed) {
      writeConfig(config);
    }
    return result;
  }

  ensureDirSync(userSkillsDir);

  const bundledFolders = readdirSync(bundledDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));

  const seededSet = new Set(config.seeded);

  for (const folder of bundledFolders) {
    if (isSystemSkill(folder)) {
      // Owned by Rust version gate — skip silently.
      continue;
    }
    if (isLegacyBundledSeedSkipName(folder)) {
      // Retired system skill or leftover legacy bundled folder — never re-seed.
      result.skippedRetired.push(folder);
      continue;
    }

    const dst = join(userSkillsDir, folder);

    let dstLstat: ReturnType<typeof lstatSync> | null = null;
    try {
      dstLstat = lstatSync(dst);
    } catch {
      // dst doesn't exist — fall through to seed path
    }
    const dstExists = existsSync(dst); // follows symlinks
    const isBrokenSymlink = dstLstat?.isSymbolicLink() && !dstExists;

    if (isBrokenSymlink) {
      try {
        unlinkSync(dst);
        console.warn(
          `[seed] Removed broken symlink at ${dst} so the bundled skill can seed`,
        );
      } catch (err) {
        console.warn(
          `[seed] Failed to remove broken symlink ${dst}, skipping:`,
          err,
        );
        continue;
      }
    }

    // Re-seed if marked as seeded but directory was deleted (or was a broken symlink we just cleared)
    if (folder === 'officecli' && dstLstat?.isDirectory() && seededSet.has(folder)) {
      const file = join(dst, 'SKILL.md');
      const tmp = join(dst, randomUUID() + '.tmp');
      try {
        // Only replace the exact pre-102 instructions, never user edits or links.
        if (lstatSync(file).isFile() && createHash('sha256')
          .update(readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).digest('hex')
          === 'c950d285ce60021712b4753fb2d9f592308d5622bab776229061dfecb1ce55d4') {
          cpSync(join(bundledDir, folder, 'SKILL.md'), tmp);
          renameSync(tmp, file);
        }
      } catch (err) {
        if (existsSync(tmp)) unlinkSync(tmp);
        console.warn('[seed] Could not refresh Office instructions', err);
      }
    }
    if (seededSet.has(folder) && dstExists) continue;

    const src = join(bundledDir, folder);
    if (!existsSync(join(src, 'SKILL.md'))) {
      console.warn(
        `[seed] Bundled skill incomplete (no SKILL.md), skipping: ${folder}`,
      );
      continue;
    }

    // Skip if destination already exists (don't overwrite user's custom content)
    if (dstExists) {
      if (!seededSet.has(folder)) {
        seededSet.add(folder);
        config.seeded.push(folder);
        result.changed = true;
      }
      console.log(`[seed] Skipped existing folder: ${folder}`);
      continue;
    }

    try {
      cpSync(src, dst, { recursive: true });
      console.log(`[seed] Seeded skill: ${folder}`);
      result.seeded.push(folder);
    } catch (err) {
      console.warn(`[seed] Failed to seed skill ${folder}:`, err);
      continue;
    }

    if (!seededSet.has(folder)) {
      seededSet.add(folder);
      config.seeded.push(folder);
    }
    result.changed = true;
  }

  if (result.changed) {
    writeConfig(config);
  }
  return result;
}
