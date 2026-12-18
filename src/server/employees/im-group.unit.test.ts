import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { listEmployees, writeEmployees } from './employee-store';

it('keeps group history without listing auto-promotions alongside a reset WeCom leader', () => {
  const homeDir = mkdtempSync(join(tmpdir(), 'im-group-'));
  try {
    const channel = {
      id: 'ch1', platform: 'openclaw:wecom-openclaw-plugin', enabled: true,
      boundEmployeeId: 'leader', defaultSessionId: 'old',
    };
    const dir = join(homeDir, 'agents', 't', 'channels', 'ch1');
    mkdirSync(dir, { recursive: true });
    const state = {
      activeSessions: [
        { sourceType: 'private', sessionId: 'current' },
        { sourceType: 'group', sessionId: 'g' },
      ],
    };
    writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
    writeFileSync(join(homeDir, 'config.json'), JSON.stringify({ agents: [{ id: 't', channels: [channel] }] }));
    const origin = { kind: 'agent-channel', surface: 'channel_message' };
    const sessions = [
      { id: 'current', source: 'wecom_private', origin },
      { id: 'g', source: 'wecom_group', origin },
      { id: 'explicit', source: 'wecom_group', origin, employeeId: 'explicit' },
      { id: 'manual', source: 'wecom_group', origin: { kind: 'desktop', surface: 'launcher_input' } },
    ];
    writeFileSync(join(homeDir, 'sessions.json'), JSON.stringify(sessions));
    writeEmployees(['leader', 'g', 'explicit', 'manual'].map(id => ({
      id, name: id, teamAgentId: 't', activeSessionId: id === 'leader' ? 'current' : id,
      archivedSessionIds: id === 'leader' ? ['old'] : [], createdAt: 'a', updatedAt: 'b',
    })), { homeDir });
    const bytes = () => ['employees.json', 'sessions.json', 'config.json'].map(file => readFileSync(join(homeDir, file)));
    const before = bytes();
    expect(listEmployees({ teamAgentId: 't' }, { homeDir }).map(e => e.id)).toEqual(['leader', 'explicit', 'manual']);
    expect(bytes()).toEqual(before);
    Reflect.deleteProperty(sessions[1]!, 'source');
    writeFileSync(join(homeDir, 'sessions.json'), JSON.stringify(sessions));
    expect(listEmployees(undefined, { homeDir }).map(e => e.id)).not.toContain('g');
    writeFileSync(join(dir, 'state.json'), '{}');
    expect(listEmployees(undefined, { homeDir }).map(e => e.id)).toContain('g');
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});
