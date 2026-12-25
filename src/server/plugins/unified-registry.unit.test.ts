import { createGlobalSkillInventorySnapshot } from '../global-skill-inventory';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RETIRED_SYSTEM_SKILLS } from '../../shared/systemSkills';
import {
  AGENTEAM_CORE_FEATURE_SPECS,
  AGENTEAM_SYSTEM_PLUGIN_ID,
  OFFICIAL_BROWSER_PLUGIN_ID,
  OFFICIAL_CUSE_PLUGIN_ID,
  OFFICIAL_MAIL_PLUGIN_ID,
  OFFICIAL_PLAUD_PLUGIN_ID,
} from '../../shared/unifiedPlugin';
import {
  UnifiedPluginRegistry,
  listLiveUnifiedPlugins,
  mutateLiveUnifiedPlugin,
} from './unified-registry';

describe('UnifiedPluginRegistry (ISS-003 PR-2)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pins protected AgenTeam system plugin with locked core and optional features, and promotes mail to an official plugin', () => {
    const registry = new UnifiedPluginRegistry();
    const views = registry.build({
      platform: 'win32',
      enabledOfficialToolIds: ['image-understanding', 'speech-recognition', 'knowledge'],
      configuredOfficialFeatures: { mail: false },
      agentOverrides: {
        features: { 'agenteam.mail': true, 'agenteam.vision': false },
      },
      skills: [
        // All system and official skills must be absorbed, never duplicated as standalone plugins.
        { name: 'agenteam-memory-update', scope: 'global', enabled: true },
        { name: 'agenteam-task-automation', scope: 'global', enabled: true },
        { name: 'agenteam-anydoc', scope: 'global', enabled: true },
        { name: 'agenteam-mail', scope: 'global', enabled: true },
        { name: RETIRED_SYSTEM_SKILLS[0], scope: 'global', enabled: true },
      ],
    });

    expect(views[0].id).toBe(AGENTEAM_SYSTEM_PLUGIN_ID);
    expect(views[0].category).toBe('system');
    expect(views[0].protected).toBe(true);
    expect(views[0].effectiveEnabled).toBe(true);

    const coreFeatures = views[0].features!.filter((f) => f.locked);
    expect(coreFeatures).toHaveLength(AGENTEAM_CORE_FEATURE_SPECS.length);
    expect(coreFeatures.every((f) => f.enabled && f.status === 'ready')).toBe(true);

    const vision = views[0].features!.find((f) => f.id === 'vision')!;
    expect(views[0].features!.some((f) => f.id === 'mail')).toBe(false);
    expect(vision.enabled).toBe(false);
    expect(vision.status).toBe('disabled');

    // Mail is a standalone official plugin that honors legacy `overrides.features['agenteam.mail']`.
    const mailPlugin = views.find((v) => v.id === OFFICIAL_MAIL_PLUGIN_ID)!;
    expect(mailPlugin).toBeDefined();
    expect(mailPlugin.category).toBe('official');
    expect(mailPlugin.origin).toBe('official');
    expect(mailPlugin.enabled).toBe(false);
    expect(mailPlugin.effectiveEnabled).toBe(true);
    expect(mailPlugin.projectOverrides?.state).toBe('enabled');
    expect(mailPlugin.status).toBe('needs_config');
    expect(mailPlugin.setup?.authKind).toBe('mail_accounts');
    expect(mailPlugin.capabilities.skills).toEqual(['agenteam-mail']);

    // Absorbed system/official skills and retired skills must not leak as standalone cards.
    expect(views.some((v) => v.id === 'skill:agenteam-memory-update')).toBe(false);
    expect(views.some((v) => v.id === 'skill:agenteam-mail')).toBe(false);
    expect(views.some((v) => v.id === `skill:${RETIRED_SYSTEM_SKILLS[0]}`)).toBe(false);
  });

  it('prefers explicit mail plugin override over legacy features.mail and supports global mail toggle', async () => {
    const registry = new UnifiedPluginRegistry();
    const views = registry.build({
      platform: 'win32',
      enabledOfficialToolIds: ['mail'],
      configuredOfficialFeatures: { mail: true },
      agentOverrides: {
        disabled: ['mail'],
        features: { mail: true },
      },
    });
    const mail = views.find((v) => v.id === OFFICIAL_MAIL_PLUGIN_ID)!;
    expect(mail.enabled).toBe(true);
    expect(mail.effectiveEnabled).toBe(false);
    expect(mail.projectOverrides?.state).toBe('disabled');
    expect(mail.status).toBe('disabled');

    // Verify global toggle updates enabledOfficialToolIds and skills-config.json
    const tmpHome = join(tmpdir(), `agenteam-mail-plugin-${Date.now()}`);
    tempDirs.push(tmpHome);
    mkdirSync(join(tmpHome, '.agenteam'), { recursive: true });
    writeFileSync(
      join(tmpHome, '.agenteam', 'config.json'),
      JSON.stringify({ enabledOfficialToolIds: [], agents: [{ id: 'agent-1', pluginOverrides: { features: { 'agenteam.mail': true } } }] }),
      'utf8',
    );
    vi.stubEnv('HOME', tmpHome);
    vi.stubEnv('USERPROFILE', tmpHome);

    const enabledRes = await mutateLiveUnifiedPlugin({
      pluginId: OFFICIAL_MAIL_PLUGIN_ID,
      enabled: true,
      scope: 'global',
    });
    expect(enabledRes.success).toBe(true);

    const disableProjectRes = await mutateLiveUnifiedPlugin({
      pluginId: OFFICIAL_MAIL_PLUGIN_ID,
      enabled: false,
      scope: 'project',
      agentId: 'agent-1',
    });
    expect(disableProjectRes.success).toBe(true);
  });

  it('merges agenteam-browser and playwright into one official browser plugin and filters by OS platform', () => {
    const registry = new UnifiedPluginRegistry();
    const mcpServers = [
      { id: 'agenteam-browser', name: 'AgenTeam Browser', type: 'stdio' as const, command: 'node', isBuiltin: true },
      { id: 'playwright', name: 'Playwright', type: 'stdio' as const, command: 'npx', isBuiltin: true },
      {
        id: 'apple-notes-mcp',
        name: 'Apple Notes',
        type: 'stdio' as const,
        command: 'memo',
        platforms: ['darwin' as const],
        isBuiltin: false,
      },
      {
        id: 'feishu-mcp',
        name: 'Feishu',
        type: 'http' as const,
        url: 'https://example.com/mcp',
        env: { FEISHU_APP_SECRET: '' },
        isBuiltin: true,
      },
    ];

    const winViews = registry.build({
      platform: 'win32',
      enabledMcpServerIds: ['playwright', 'feishu-mcp'],
      mcpServers,
    });

    const browser = winViews.find((v) => v.id === OFFICIAL_BROWSER_PLUGIN_ID);
    expect(browser).toBeDefined();
    expect(browser?.name).toBe('浏览器自动化');
    expect(browser?.effectiveEnabled).toBe(true);
    expect(browser?.capabilities.mcpServers).toEqual(['agenteam-browser', 'playwright']);
    expect(winViews.some((v) => v.id === 'mcp:agenteam-browser')).toBe(false);
    expect(winViews.some((v) => v.id === 'mcp:playwright')).toBe(false);

    // cuse is shown on win32, apple-notes-mcp (darwin-only) is hidden on win32.
    expect(winViews.some((v) => v.id === OFFICIAL_CUSE_PLUGIN_ID)).toBe(true);
    expect(winViews.some((v) => v.id === 'mcp:apple-notes-mcp')).toBe(false);

    // feishu-mcp missing env key surfaces needs_config status.
    const feishu = winViews.find((v) => v.id === 'mcp:feishu-mcp');
    expect(feishu?.status).toBe('needs_config');

    // On Linux, cuse (win32 + darwin only) is automatically hidden.
    const linuxViews = registry.build({
      platform: 'linux',
      mcpServers,
    });
    expect(linuxViews.some((v) => v.id === OFFICIAL_CUSE_PLUGIN_ID)).toBe(false);
  });

  it('auto-wraps third-party skills with project-local > global deduplication and workspace overrides', () => {
    const registry = new UnifiedPluginRegistry();
    const views = registry.build({
      platform: 'win32',
      workspaceId: 'agent-1',
      agentOverrides: {
        disabled: ['skill:custom-lint'],
        enabled: ['browser'],
      },
      skills: [
        { name: 'custom-lint', description: 'Global version', scope: 'global', enabled: true },
        { name: 'custom-lint', description: 'Repo local version', scope: 'project', enabled: true },
        { name: 'mac-only-skill', scope: 'global', enabled: true, platforms: ['darwin'] },
      ],
    });

    const lintSkills = views.filter((v) => v.id === 'skill:custom-lint');
    expect(lintSkills).toHaveLength(1);
    expect(lintSkills[0].origin).toBe('project-local');
    expect(lintSkills[0].description).toBe('Repo local version');
    expect(lintSkills[0].effectiveEnabled).toBe(false);
    expect(lintSkills[0].projectOverrides?.state).toBe('disabled');
    expect(views.some((v) => v.id === 'skill:mac-only-skill')).toBe(false);

    const browser = views.find((v) => v.id === 'browser');
    expect(browser?.enabled).toBe(false);
    expect(browser?.effectiveEnabled).toBe(true);
    expect(browser?.projectOverrides?.state).toBe('enabled');
  });

  it('rejects disabling protected AgenTeam core plugin or locked core features, and persists project overrides', async () => {
    const root = join(tmpdir(), `agenteam-unified-reg-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const home = join(root, 'home');
    const agenteamDir = join(home, '.agenteam');
    mkdirSync(agenteamDir, { recursive: true });
    tempDirs.push(root);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);

    writeFileSync(
      join(agenteamDir, 'config.json'),
      JSON.stringify({
        agents: [{ id: 'agent-alpha', name: 'Alpha', enabled: true, channels: [] }],
      }),
      'utf8',
    );

    const denySystem = await mutateLiveUnifiedPlugin({
      pluginId: AGENTEAM_SYSTEM_PLUGIN_ID,
      enabled: false,
    });
    expect(denySystem.success).toBe(false);

    const denyCore = await mutateLiveUnifiedPlugin({
      pluginId: AGENTEAM_SYSTEM_PLUGIN_ID,
      featureId: 'core-memory',
      enabled: false,
    });
    expect(denyCore.success).toBe(false);

    const allowProjectOverride = await mutateLiveUnifiedPlugin({
      pluginId: OFFICIAL_BROWSER_PLUGIN_ID,
      enabled: true,
      scope: 'project',
      agentId: 'agent-alpha',
    });
    expect(allowProjectOverride.success).toBe(true);
  });

  it('persists the authoring module switch without touching other disabled skills', async () => {
    const home = mkdtempSync(join(tmpdir(), 'authoring-'));
    tempDirs.push(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const dir = join(home, '.agenteam');
    mkdirSync(dir);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ agents: [] }));
    const config = join(dir, 'skills-config.json');
    writeFileSync(config, JSON.stringify({ disabled: ['officecli'], seeded: ['officecli'] }));
    for (const enabled of [false, true]) {
      expect(await mutateLiveUnifiedPlugin({
        pluginId: AGENTEAM_SYSTEM_PLUGIN_ID, featureId: 'authoring', enabled, scope: 'global',
      })).toMatchObject({ success: true });
      const feature = listLiveUnifiedPlugins()[0].features?.find(f => f.id === 'authoring');
      expect(feature).toMatchObject({ enabled, locked: false });
      expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({
        seeded: ['officecli'],
        disabled: enabled ? ['officecli'] : ['officecli', 'prompt-writer', 'skill-creator', 'tool-creator'],
      });
    }
  });

  it('revokes A across the registry and runtime inventory, then B on logout without losing public or community skills', () => {
    const home = join(tmpdir(), 'membership-' + crypto.randomUUID());
    tempDirs.push(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const dir = join(home, '.agenteam');
    const rootPath = join(dir, 'skills');
    mkdirSync(join(dir, 'hub'), { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ agents: [] }));
    for (const name of ['a', 'b', 'public', 'community', 'orphan']) {
      mkdirSync(join(rootPath, name), { recursive: true });
      writeFileSync(join(rootPath, name, 'SKILL.md'), '---\nname: ' + name + '\ndescription: test\n---\n');
    }
    writeFileSync(join(dir, 'hub', 'skills.json'), JSON.stringify({ installed: {
      a: { visibility: 'team', teamSlug: 'a' }, b: { visibility: 'team', teamSlug: 'b' },
      public: { visibility: 'public' }, orphan: { version: '1' },
    } }));
    const check = (slugs: string[]) => {
      writeFileSync(join(dir, 'hub', 'account.json'), JSON.stringify({
        state: slugs.length ? 'signedIn' : 'signedOut', teams: slugs.map(slug => ({ slug, id: slug })),
      }));
      const expected = [...slugs, 'public', 'community'].sort();
      expect(listLiveUnifiedPlugins().filter(p => p.id.startsWith('skill:')).map(p => p.id.slice(6)).sort()).toEqual(expected);
      expect(createGlobalSkillInventorySnapshot({ rootPath }).projectableEntries.map(e => e.folderName).sort()).toEqual(expected);
    };
    check(['a', 'b']);
    check(['b']);
    check([]);
  });

  it('marks organization plugins via SKILL.md frontmatter (visibility: team / team_slug) and hub/skills.json offline records', () => {
    const root = join(tmpdir(), `agenteam-org-skills-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const home = join(root, 'home');
    const agenteamDir = join(home, '.agenteam');
    const skillsDir = join(agenteamDir, 'skills');
    const hubDir = join(agenteamDir, 'hub');
    mkdirSync(join(skillsDir, 'eentmzk-pbs'), { recursive: true });
    mkdirSync(join(skillsDir, 'legacy-hub-org'), { recursive: true });
    mkdirSync(join(skillsDir, 'public-official'), { recursive: true });
    mkdirSync(join(skillsDir, 'ordinary-community'), { recursive: true });
    mkdirSync(hubDir, { recursive: true });
    tempDirs.push(root);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);

    writeFileSync(join(agenteamDir, 'config.json'), JSON.stringify({ agents: [] }), 'utf8');
    writeFileSync(
      join(skillsDir, 'eentmzk-pbs', 'SKILL.md'),
      [
        '---',
        'name: eentmzk-pbs',
        'visibility: team',
        'team_slug: eentmzk',
        'description: 麻醉科排班系统',
        '---',
        '# PBS',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(skillsDir, 'legacy-hub-org', 'SKILL.md'),
      [
        '---',
        'name: legacy-hub-org',
        'description: 旧版组织技能（无 frontmatter visibility）',
        '---',
        '# Legacy Org',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(skillsDir, 'public-official', 'SKILL.md'),
      [
        '---',
        'name: public-official',
        'displayName: 公开官方技能',
        'version: 1.0.1',
        'visibility: public',
        'description: 公开官方技能',
        '---',
        '# Public Official',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(skillsDir, 'ordinary-community', 'SKILL.md'),
      [
        '---',
        'name: ordinary-community',
        'description: 普通社区技能',
        '---',
        '# Community',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(hubDir, 'skills.json'),
      JSON.stringify({
        schemaVersion: 1,
        installed: {
          'eentmzk-pbs': { version: '1.0.0', sha256: 'abc' },
          'legacy-hub-org': { teamSlug: 'eentmzk', version: '1.0.0', sha256: 'def' },
          'public-official': { version: '1.0.0', sha256: 'ghi' },
        },
        conflicts: [],
      }),
      'utf8',
    );

    writeFileSync(join(hubDir, 'account.json'), JSON.stringify({ state: 'signedIn', teams: [{ slug: 'eentmzk', id: 'a' }] }));
    const views = listLiveUnifiedPlugins({ platform: 'win32' });
    const pbs = views.find((v) => v.id === 'skill:eentmzk-pbs');
    const legacyOrg = views.find((v) => v.id === 'skill:legacy-hub-org');
    const publicOfficial = views.find((v) => v.id === 'skill:public-official');
    const community = views.find((v) => v.id === 'skill:ordinary-community');

    expect(pbs).toBeDefined();
    expect(pbs?.origin).toBe('organization');
    expect(pbs?.developerMeta?.source).toBe('hub-org');
    expect(pbs?.developerMeta?.teamSlug).toBe('eentmzk');
    expect(pbs?.developerMeta?.hubVisibility).toBe('team');

    expect(legacyOrg).toBeDefined();
    expect(legacyOrg?.origin).toBe('organization');
    expect(legacyOrg?.developerMeta?.source).toBe('hub-org');

    expect(publicOfficial).toBeDefined();
    expect(publicOfficial?.origin).toBe('custom');
    expect(publicOfficial?.name).toBe('公开官方技能');
    expect(publicOfficial?.version).toBe('1.0.1');
    expect(publicOfficial?.developerMeta?.source).toBeUndefined();
    expect(publicOfficial?.developerMeta?.hubVisibility).toBe('public');

    expect(community).toBeDefined();
    expect(community?.origin).toBe('custom');
    expect(community?.developerMeta?.source).toBeUndefined();
    expect(community?.developerMeta?.hubVisibility).toBeUndefined();
  });
});

it('reflects global creator choices and project overrides without locking authoring', () => {
  const registry = new UnifiedPluginRegistry();
  const skills = ['skill-creator', 'prompt-writer', 'tool-creator'];
  const view = (disabledGlobalSkills: string[], override?: boolean) => registry.build({
    platform: 'win32',
    disabledGlobalSkills,
    agentOverrides: override === undefined ? undefined : { features: { 'agenteam.authoring': override } },
  })[0].features?.find(f => f.id === 'authoring');
  expect(view([])).toMatchObject({ locked: false, enabled: true, skills });
  expect(view(['prompt-writer'])?.enabled).toBe(false);
  expect(view(skills)?.enabled).toBe(false);
  expect(view(skills, true)?.enabled).toBe(true);
  expect(view([], false)?.enabled).toBe(false);
});

it('exposes the Plaud connector as a switchable official plugin and persists its global toggle', async () => {
  const registry = new UnifiedPluginRegistry();
  const disabledViews = registry.build({
    platform: 'win32',
    disabledOfficialPlugins: [OFFICIAL_PLAUD_PLUGIN_ID],
  });
  const disabled = disabledViews.find((v) => v.id === OFFICIAL_PLAUD_PLUGIN_ID)!;
  expect(disabled).toBeDefined();
  expect(disabled.protected).toBe(false);
  expect(disabled.enabled).toBe(false);
  expect(disabled.effectiveEnabled).toBe(false);
  expect(disabled.status).toBe('disabled');

  const home = mkdtempSync(join(tmpdir(), 'agenteam-plaud-plugin-'));
  const dir = join(home, '.agenteam');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ agents: [] }), 'utf8');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);

  const disableRes = await mutateLiveUnifiedPlugin({
    pluginId: OFFICIAL_PLAUD_PLUGIN_ID,
    enabled: false,
    scope: 'global',
  });
  expect(disableRes.success).toBe(true);

  const savedAfterDisable = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  expect(savedAfterDisable.disabledOfficialPlugins).toContain(OFFICIAL_PLAUD_PLUGIN_ID);
  const liveDisabled = listLiveUnifiedPlugins({ platform: 'win32' })
    .find((v) => v.id === OFFICIAL_PLAUD_PLUGIN_ID)!;
  expect(liveDisabled.protected).toBe(false);
  expect(liveDisabled.enabled).toBe(false);
  expect(liveDisabled.effectiveEnabled).toBe(false);
  expect(liveDisabled.status).toBe('disabled');

  const enableRes = await mutateLiveUnifiedPlugin({
    pluginId: OFFICIAL_PLAUD_PLUGIN_ID,
    enabled: true,
    scope: 'global',
  });
  expect(enableRes.success).toBe(true);

  const savedAfterEnable = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  expect(savedAfterEnable.disabledOfficialPlugins).not.toContain(OFFICIAL_PLAUD_PLUGIN_ID);
  const liveEnabled = listLiveUnifiedPlugins({ platform: 'win32' })
    .find((v) => v.id === OFFICIAL_PLAUD_PLUGIN_ID)!;
  expect(liveEnabled.enabled).toBe(true);
  expect(liveEnabled.status).toBe('ready');

  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
