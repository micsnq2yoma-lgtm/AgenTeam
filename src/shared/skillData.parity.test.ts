import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { SKILL_DATA_DIR_NAME, SKILL_DATA_ROOT_ENV } from './skillData';

// The Rust integrated terminal injects the same variable as the Sidecar; keep
// the two literal copies identical (pit_of_success: one decision table, parity
// tests across languages).
describe('skill data root parity', () => {
  it('matches the Rust terminal injection', () => {
    const terminal = readFileSync(join(process.cwd(), 'src-tauri/src/terminal.rs'), 'utf8');
    expect(terminal).toContain(`const SKILL_DATA_ROOT_ENV: &str = "${SKILL_DATA_ROOT_ENV}";`);
    expect(terminal).toContain(`const SKILL_DATA_DIR_NAME: &str = "${SKILL_DATA_DIR_NAME}";`);
    expect(terminal).toContain('cmd.env(SKILL_DATA_ROOT_ENV, root);');
  });
});
