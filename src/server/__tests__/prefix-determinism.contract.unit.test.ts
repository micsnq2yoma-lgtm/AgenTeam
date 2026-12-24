import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as root from '../utils/data-root';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { expect, it, vi } from 'vitest';
import { translateMessages } from '../openai-bridge/translate/messages';
import type { AnthropicMessage } from '../openai-bridge/types/anthropic';
import { buildSystemPromptAppend } from '../system-prompt';
import { buildUserToolsSectionText, getUserToolsPromptSection } from '../utils/cli-tools-registry';
import { CLI_TOOL_PROMPT_MAX_TOOLS } from '../../shared/types/cliTools';
import { projectManagedCodexMcpLaunchConfig } from '../runtimes/managed-codex/extensions/mcp-launch-projection';

const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));

it('keeps old tool calls byte-identical when thinking starts later', () => {
  const call: AnthropicMessage = {
    role: 'assistant', content: [{ type: 'tool_use', name: 'read', id: 'one', input: {} }],
  };
  const before = translateMessages(undefined, [call]);
  const after = translateMessages(undefined, [
    call,
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'one', content: 'ok' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'new' }, { type: 'text', text: 'ok' }] },
    { role: 'user', content: 'again' },
    { role: 'assistant', content: [{ type: 'tool_use', name: 'read', id: 'two', input: {} }] },
  ]);
  expect(before[0]).not.toHaveProperty('reasoning_content');
  expect(after[2]).toHaveProperty('reasoning_content', 'new');
  expect(after.at(-1)).toHaveProperty('reasoning_content', '');
  expect(translateMessages(undefined, [call], true)[0]).toHaveProperty('reasoning_content', '');
  expect(bytes(after[0])).toEqual(bytes(before[0]));
});

it('rebuilds the same system bytes and reflects identity and revocation immediately', () => {
  const prompt = (names: string[], runtime: 'codex' | 'builtin' = 'builtin') =>
    Buffer.from(buildSystemPromptAppend({ type: 'desktop' }, {
      runtime, knowledgeLibraries: names.map(name => ({ name })),
    }));
  const first = prompt(['z-private', 'alpha']);
  expect(first.includes('z-private')).toBe(true);
  expect(prompt(['alpha']).includes('z-private')).toBe(false);
  expect(prompt(['z-private', 'alpha'], 'codex')).not.toEqual(first);
  expect(prompt(['alpha', 'z-private'])).toEqual(first);
});

it('keeps CLI priority at the cutoff and stabilizes only the visible set', () => {
  const tools = Array.from({ length: CLI_TOOL_PROMPT_MAX_TOOLS }, (_, i) => ({
    name: 'visible-' + i, description: 'test',
  }));
  const render = (items: typeof tools) => Buffer.from(buildUserToolsSectionText([
    ...items, { name: 'aaa-hidden', description: 'excluded' },
  ]));
  const first = render(tools);
  expect(first.includes('aaa-hidden')).toBe(false);
  expect(first.includes('visible-0')).toBe(true);
  expect(render([...tools].reverse())).toEqual(first);
});

it('stabilizes managed MCP launch bytes and drops revoked servers', () => {
  const launch = (ids: string[]) => projectManagedCodexMcpLaunchConfig(
    ids.map(id => ({ id, name: id, isBuiltin: false, type: 'stdio', command: 'node', args: [id + '.js'] })), {},
  ).args;
  const first = bytes(launch(['zulu', 'alpha']));
  expect(first.includes('zulu.js')).toBe(true);
  expect(bytes(launch(['alpha'])).includes('zulu.js')).toBe(false);
  expect(bytes(launch(['alpha', 'zulu']))).toEqual(first);
});

it('limits model-visible bundled descriptions to 120 Unicode code points', () => {
  let total = 0;
  for (const dir of readdirSync('bundled-skills', { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const source = readFileSync('bundled-skills/' + dir.name + '/SKILL.md', 'utf8');
    const meta = load(source.split(/^---\s*$/m)[1]) as Record<string, unknown>;
    if (meta['disable-model-invocation'] === true || meta.disableModelInvocation === true) continue;
    const description = (meta.description as string).trim();
    total += Buffer.byteLength(description);
    expect.soft([...description].length, dir.name).toBeLessThanOrEqual(120);
  }
  expect(total).toBeGreaterThan(0);
});

it('sees a cross-process CLI revocation even with identical size and mtime', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-prefix-'));
  const stub = vi.spyOn(root, 'resolveAgenteamDataDir').mockReturnValue(dir);
  try {
    mkdirSync(join(dir, 'tools'));
    const path = join(dir, 'tools', 'registry.json');
    const write = (enabled: boolean) => {
      const tools = ['first', 'other'].map((name, i) => ({
        name, description: name, dir, entryPath: name, enabled: i === 0 ? enabled : !enabled,
      }));
      writeFileSync(path, JSON.stringify({ tools }));
      utimesSync(path, 1700000000, 1700000000);
    };
    write(true);
    expect(getUserToolsPromptSection()).toContain('## first');
    write(false);
    expect(getUserToolsPromptSection()).not.toContain('## first');
    expect(getUserToolsPromptSection()).toContain('## other');
  } finally {
    stub.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
