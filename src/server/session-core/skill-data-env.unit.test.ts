import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SKILL_DATA_DIR_NAME, SKILL_DATA_ROOT_ENV } from '../../shared/skillData';
import {
  getSkillDataRoot,
  installSkillDataRootEnv,
  purgeSkillDataDir,
  skillDataDirExists,
  skillDataDirFor,
} from './skill-data-env';

describe('skill-data-env', () => {
  let scratch = '';
  let root = '';
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'skill-data-env-'));
    root = join(scratch, SKILL_DATA_DIR_NAME);
    mkdirSync(root, { recursive: true });
  });
  afterEach(() => rmSync(scratch, { recursive: true, force: true }));

  it('publishes the per-user root on the Sidecar environment for every runtime', () => {
    const previous = process.env[SKILL_DATA_ROOT_ENV];
    try {
      installSkillDataRootEnv();
      expect(process.env[SKILL_DATA_ROOT_ENV]).toBe(getSkillDataRoot());
      expect(getSkillDataRoot().endsWith(join('.agenteam', SKILL_DATA_DIR_NAME))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env[SKILL_DATA_ROOT_ENV];
      else process.env[SKILL_DATA_ROOT_ENV] = previous;
    }
  });

  it('joins only single safe path segments under the root', () => {
    expect(skillDataDirFor('invoice-reimbursement', root)).toBe(join(root, 'invoice-reimbursement'));
    for (const name of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'c:', ' padded ', 'nul\0byte']) {
      expect(skillDataDirFor(name, root)).toBeNull();
    }
  });

  it('reports existence without following links', async () => {
    const dir = join(root, 'real');
    expect(await skillDataDirExists(dir)).toBe(false);
    mkdirSync(dir);
    expect(await skillDataDirExists(dir)).toBe(true);
  });

  it('deletes a real data folder and is a no-op when it is missing', async () => {
    const dir = join(root, 'skill');
    mkdirSync(dir);
    writeFileSync(join(dir, 'data.json'), '{}');
    expect(await purgeSkillDataDir(dir, root)).toBe(true);
    expect(existsSync(dir)).toBe(false);
    expect(await purgeSkillDataDir(dir, root)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses a symlink so deletion cannot be redirected outside the root', async () => {
    const outside = join(scratch, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    const planted = join(root, 'planted');
    symlinkSync(outside, planted);
    await expect(purgeSkillDataDir(planted, root)).rejects.toThrow('not a real directory');
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
  });
});
