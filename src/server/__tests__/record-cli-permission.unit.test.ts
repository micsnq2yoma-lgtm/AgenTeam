import { describe, expect, it } from 'vitest';

import { isAutoAllowedRecordCliCommand } from '../agent-session';

describe('Record CLI automatic permission', () => {
  it.each([
    'agenteam record list',
    'agenteam record list --kind text --tag meeting-1 --limit 25 --json',
    'agenteam record list --json --kind audio',
    'agenteam thought list --tag legacy --limit 10 --json',
    "agenteam record create 'remember $(literal) and `literal`'",
    "agenteam record create --content 'multi word literal'",
    'agenteam record create --content-file /tmp/record.txt',
    "agenteam thought create 'legacy literal'",
    'agenteam thought create --content-file C:\\Temp\\record.txt',
  ])('allows the bounded literal form: %s', command => {
    expect(isAutoAllowedRecordCliCommand(command)).toBe(true);
  });

  it.each([
    "agenteam record list --query '$(touch /tmp/pwn)'",
    'agenteam record list --kind video',
    'agenteam thought list --kind audio',
    'agenteam record create "$(touch /tmp/pwn)"',
    'agenteam record create --content "$(touch /tmp/pwn)"',
    "agenteam record create 'safe' extra",
    "agenteam record create 'safe'; touch /tmp/pwn",
    "agenteam record create 'safe' && touch /tmp/pwn",
    'agenteam record create --content-file /tmp/record.txt;touch',
    "agenteam record create --content-file '/tmp/record.txt'",
    "agenteam record list\nrm -rf /tmp/pwn",
  ])('requires normal permission handling for: %s', command => {
    expect(isAutoAllowedRecordCliCommand(command)).toBe(false);
  });
});
