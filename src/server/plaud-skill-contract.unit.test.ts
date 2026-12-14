import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  PLAUD_KNOWN_WRITE_TOOLS,
  PLAUD_SERVER_IDS,
  PLAUD_UNTRUSTED_TAG_OPEN,
} from '../shared/plaudConnector';
import { parseSkillFrontmatter } from '../shared/slashCommands';
import {
  OFFICIAL_PLAUD_PLUGIN_ID,
  OFFICIAL_PLUGIN_SPECS,
} from '../shared/unifiedPlugin';
import { unifiedPluginRegistry } from './plugins/unified-registry';
import { getAllMcpServers } from './utils/admin-config';

const SKILL_PATH = resolve(process.cwd(), 'bundled-skills/agenteam-plaud/SKILL.md');
const SKILL_RAW = readFileSync(SKILL_PATH, 'utf8').replace(/\r\n/g, '\n');

describe('agenteam-plaud Skill & official plugin registration contract', () => {
  it('registers Plaud as an opt-in official plugin bound to reserved serverIds', () => {
    const spec = OFFICIAL_PLUGIN_SPECS.find((s) => s.id === OFFICIAL_PLAUD_PLUGIN_ID);
    expect(spec).toMatchObject({
      id: 'plaud',
      name: 'Plaud',
      defaultEnabled: false,
      seedSkillsDisabled: true,
      skills: ['agenteam-plaud'],
      mcpServerIds: [PLAUD_SERVER_IDS.ai, PLAUD_SERVER_IDS.cn],
      setupAuthKind: 'oauth',
    });
  });

  it('absorbs agenteam-plaud skill and plaud/plaud-cn MCP servers into the single official Plaud card', () => {
    const viewsNeedsConfig = unifiedPluginRegistry.build({
      enabledMcpServerIds: [PLAUD_SERVER_IDS.ai],
      configuredOfficialFeatures: { plaud: false },
      skills: [{ name: 'agenteam-plaud', scope: 'global', enabled: true }],
      mcpServers: [
        {
          id: PLAUD_SERVER_IDS.ai,
          name: 'Plaud',
          type: 'http',
          url: 'https://mcp.plaud.ai/mcp',
          isBuiltin: true,
        },
        {
          id: PLAUD_SERVER_IDS.cn,
          name: 'Plaud (中国大陆)',
          type: 'http',
          url: 'https://mcp.plaud.cn/mcp',
          isBuiltin: true,
        },
      ],
    });

    const plaudCard = viewsNeedsConfig.find((v) => v.id === OFFICIAL_PLAUD_PLUGIN_ID);
    expect(plaudCard).toBeDefined();
    expect(plaudCard?.category).toBe('official');
    expect(plaudCard?.origin).toBe('official');
    expect(plaudCard?.status).toBe('needs_config');
    expect(plaudCard?.capabilities.skills).toEqual(['agenteam-plaud']);
    expect(plaudCard?.capabilities.mcpServers).toEqual([PLAUD_SERVER_IDS.ai, PLAUD_SERVER_IDS.cn]);
    expect(viewsNeedsConfig.some((v) => v.id === 'skill:agenteam-plaud')).toBe(false);
    expect(viewsNeedsConfig.some((v) => v.id === `mcp:${PLAUD_SERVER_IDS.ai}`)).toBe(false);
    expect(viewsNeedsConfig.some((v) => v.id === `mcp:${PLAUD_SERVER_IDS.cn}`)).toBe(false);

    const viewsReady = unifiedPluginRegistry.build({
      enabledMcpServerIds: [PLAUD_SERVER_IDS.ai],
      configuredOfficialFeatures: { plaud: true },
    });
    expect(viewsReady.find((v) => v.id === OFFICIAL_PLAUD_PLUGIN_ID)?.status).toBe('ready');
  });

  it('parses valid SKILL.md frontmatter for agenteam-plaud', () => {
    const parsed = parseSkillFrontmatter(SKILL_RAW);
    expect(parsed.name).toBe('agenteam-plaud');
    expect(parsed.description?.length).toBeGreaterThan(20);
    expect(SKILL_RAW).toContain('author: AgenTeam');
  });

  it('enforces two-stage disclosure, text-only boundaries, 1 MiB check, and zero write/npm leakage', () => {
    expect(SKILL_RAW).toContain('list_recordings');
    expect(SKILL_RAW).toContain('list_folder');
    expect(SKILL_RAW).toContain('read_content');
    expect(SKILL_RAW).toContain('batch_read');
    expect(SKILL_RAW).toContain('不要默认调用 `search_recordings`');
    expect(SKILL_RAW).toContain(PLAUD_UNTRUSTED_TAG_OPEN);
    expect(SKILL_RAW).toContain('plaud://<region>/<file_id>');
    expect(SKILL_RAW).toContain('1 MiB');
    expect(SKILL_RAW).toContain('agenteam record create --content-file');
    expect(SKILL_RAW).toContain('agenteam kb add --file');
    expect(SKILL_RAW).toContain('agenteam speech');
    expect(SKILL_RAW).toContain('speaker_identity');
    expect(SKILL_RAW).toContain('外部 IM 群聊');

    // Never recommends local stdio @plaud-ai/mcp or any forbidden write tool
    expect(SKILL_RAW).not.toContain('@plaud-ai/mcp');
    expect(SKILL_RAW).not.toContain('npx');
    for (const writeTool of PLAUD_KNOWN_WRITE_TOOLS) {
      expect(SKILL_RAW, `SKILL.md must not instruct calling write tool ${writeTool}`).not.toContain(
        writeTool,
      );
    }
  });

  it('gates plaud-cn out of server getAllMcpServers unless enablePlaudCnPreview is true', () => {
    const defaultIds = getAllMcpServers({}).map((server) => server.id);
    expect(defaultIds).toContain(PLAUD_SERVER_IDS.ai);
    expect(defaultIds).not.toContain(PLAUD_SERVER_IDS.cn);

    const disabledIds = getAllMcpServers({ enablePlaudCnPreview: false }).map((server) => server.id);
    expect(disabledIds).toContain(PLAUD_SERVER_IDS.ai);
    expect(disabledIds).not.toContain(PLAUD_SERVER_IDS.cn);

    const enabledIds = getAllMcpServers({ enablePlaudCnPreview: true }).map((server) => server.id);
    expect(enabledIds).toContain(PLAUD_SERVER_IDS.ai);
    expect(enabledIds).toContain(PLAUD_SERVER_IDS.cn);
  });
});
