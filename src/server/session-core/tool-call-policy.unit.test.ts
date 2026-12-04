import { describe, expect, it } from 'vitest';

import { AGENTEAM_TOOL_CALL_TIMEOUT_MS } from './tool-call-policy';

describe('AGENTEAM_TOOL_CALL_TIMEOUT_MS', () => {
  it('allows AgenTeam-owned tools to run for five minutes', () => {
    expect(AGENTEAM_TOOL_CALL_TIMEOUT_MS).toBe(300_000);
  });
});
