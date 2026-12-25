import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  LITERATURE_CHANNEL_GROUPS,
  isLiteraturePluginId,
  normalizeLiteratureConfig,
  recognizeLiteratureLibraryDomain,
} from '../../shared/literatureConfig';
import {
  getLiteratureConfigPath,
  readLiteratureConfig,
  readLiteratureConfigInternal,
  testLiteratureConnectivity,
  writeLiteratureConfig,
} from './literature-config';

describe('literature plugin config & connectivity', () => {
  it('matches official, plugin, and skill literature plugin IDs', () => {
    expect(isLiteraturePluginId('literature')).toBe(true);
    expect(isLiteraturePluginId('plugin:literature')).toBe(true);
    expect(isLiteraturePluginId('skill:literature')).toBe(true);
    expect(isLiteraturePluginId('mail')).toBe(false);
  });

  it('A2/A3: redacts plaintext secrets on read/write, preserves omitted secrets on partial update, and requires non-empty browser profile', () => {
    const userDir = mkdtempSync(join(tmpdir(), 'agenteam-literature-cfg-'));
    try {
      const initial = readLiteratureConfig(userDir);
      expect(initial.config).toEqual({ defaultDiscipline: 'all' });
      expect(initial.browserSessionReady).toBe(false);
      expect(initial.secrets).toEqual({
        ncbiApiKey: { configured: false },
        openAlexApiKey: { configured: false },
        elsevierApiKey: { configured: false },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: false },
      });

      // A2: an empty browser-profile folder alone must NOT count as logged-in.
      const profileDir = join(userDir, 'browser-profile');
      mkdirSync(profileDir, { recursive: true });
      expect(readLiteratureConfig(userDir).browserSessionReady).toBe(false);

      // Populated profile artifacts mark session ready.
      writeFileSync(join(profileDir, 'Cookies'), 'session-data', 'utf8');

      const saved = writeLiteratureConfig(
        {
          email: '  researcher@fudan.edu.cn ',
          defaultDiscipline: 'medicine',
          ncbiApiKey: ' ncbi-secret-1234 ',
          openAlexApiKey: ' oa-key-5678 ',
          institution: {
            ezproxyPrefix: 'https://ezproxy.fudan.edu.cn/login?url=',
            openUrlResolver: '   ',
          },
          tdm: {
            elsevierApiKey: 'els-secret-4321',
            wileyTdmToken: '',
            springerApiKey: 'spr-secret-9876',
          },
        },
        userDir,
      );

      expect(saved.browserSessionReady).toBe(true);
      // A3: transport response never contains plaintext secrets.
      expect(saved.config).toEqual({
        email: 'researcher@fudan.edu.cn',
        defaultDiscipline: 'medicine',
        institution: {
          ezproxyPrefix: 'https://ezproxy.fudan.edu.cn/login?url=',
        },
      });
      expect(JSON.stringify(saved)).not.toContain('ncbi-secret-1234');
      expect(JSON.stringify(saved)).not.toContain('els-secret-4321');
      expect(JSON.stringify(saved)).not.toContain('spr-secret-9876');
      expect(JSON.stringify(saved)).not.toContain('oa-key-5678');

      expect(saved.secrets).toEqual({
        ncbiApiKey: { configured: true, last4: '1234' },
        openAlexApiKey: { configured: true, last4: '5678' },
        elsevierApiKey: { configured: true, last4: '4321' },
        wileyTdmToken: { configured: false },
        springerApiKey: { configured: true, last4: '9876' },
      });

      // Internal host reader & disk store still hold the full values for proxy use.
      const diskPath = getLiteratureConfigPath(userDir);
      expect(existsSync(diskPath)).toBe(true);
      expect(JSON.parse(readFileSync(diskPath, 'utf8'))).toEqual(
        readLiteratureConfigInternal(userDir).config,
      );
      expect(readLiteratureConfigInternal(userDir).config.tdm?.elsevierApiKey).toBe('els-secret-4321');

      // Partial update omitting secret fields preserves existing stored secrets,
      // while explicit clearSecrets removes only the named secret.
      const partial = writeLiteratureConfig(
        {
          email: 'updated@fudan.edu.cn',
          defaultDiscipline: 'cs',
          clearSecrets: ['springerApiKey'],
        },
        userDir,
      );
      expect(partial.secrets.elsevierApiKey).toEqual({ configured: true, last4: '4321' });
      expect(partial.secrets.ncbiApiKey).toEqual({ configured: true, last4: '1234' });
      expect(partial.secrets.springerApiKey).toEqual({ configured: false });
      expect(normalizeLiteratureConfig({ defaultDiscipline: 'invalid' }).defaultDiscipline).toBe('all');
    } finally {
      rmSync(userDir, { recursive: true, force: true });
    }
  });

  it('probes channels grouped by discipline and marks unconfigured TDM/proxy as inactive', async () => {
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('openreview.net')) {
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    const result = await testLiteratureConnectivity(
      {
        email: 'user@fudan.edu.cn',
        defaultDiscipline: 'cs',
        tdm: { elsevierApiKey: 'els-key-12345' },
      },
      { fetchImpl: mockFetch },
    );

    expect(LITERATURE_CHANNEL_GROUPS.map((g) => g.id)).toEqual([
      'general',
      'medicine',
      'cs',
      'institution_tdm',
    ]);
    const byId = new Map(result.channels.map((ch) => [ch.id, ch]));
    expect(byId.get('openalex')?.ok).toBe(true);
    expect(byId.get('pubmed')?.ok).toBe(true);
    expect(byId.get('unpaywall')).toMatchObject({ ok: true, configured: true });
    expect(byId.get('openreview')?.ok).toBe(false);
    expect(byId.get('institution-proxy')).toMatchObject({ ok: false, configured: false });
    expect(byId.get('elsevier')).toMatchObject({ ok: true, configured: true });
    expect(byId.get('wiley')).toMatchObject({ ok: false, configured: false });
    expect(byId.get('springer')).toMatchObject({ ok: false, configured: false });
  });

  it('A4/A11/A14: treats 401/403/404 as non-ok, omits fake unpaywall email, and probes OpenAlex by DOI', async () => {
    const requestedUrls: string[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('api.elsevier.com')) return new Response(null, { status: 401 });
      if (url.includes('api.wiley.com')) return new Response(null, { status: 403 });
      if (url.includes('api.springernature.com')) return new Response(null, { status: 404 });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    const result = await testLiteratureConnectivity(
      {
        defaultDiscipline: 'all',
        tdm: {
          elsevierApiKey: 'bad-els-key-9999',
          wileyTdmToken: 'bad-wiley-tok-8888',
          springerApiKey: 'bad-spr-key-7777',
        },
      },
      { fetchImpl: mockFetch },
    );

    const byId = new Map(result.channels.map((ch) => [ch.id, ch]));
    expect(byId.get('elsevier')).toMatchObject({ ok: false, statusCode: 401, errorKind: 'invalid_key' });
    expect(byId.get('wiley')).toMatchObject({ ok: false, statusCode: 403, errorKind: 'invalid_key' });
    expect(byId.get('springer')).toMatchObject({ ok: false, statusCode: 404, errorKind: 'unreachable' });
    // A11: Unpaywall must NOT be probed with fake user@agenteam.local when no email is set
    expect(requestedUrls.some((u) => u.includes('agenteam.local'))).toBe(false);
    expect(byId.get('unpaywall')).toMatchObject({ ok: false, configured: false, errorKind: 'unconfigured' });
    // A14: OpenAlex probe uses free DOI single-work lookup, not quota-burning search
    const openAlexUrl = requestedUrls.find((u) => u.includes('api.openalex.org')) ?? '';
    expect(openAlexUrl).toContain('/works/https://doi.org/');
  });

  it('recognizes EZProxy domains from a single library URL and clears browser-profile on clearInstitutionSession', () => {
    expect(
      recognizeLiteratureLibraryDomain(
        'https://www-nature-com.ezproxy.lib.pku.edu.cn/articles/s41591-024-02901-4',
      ),
    ).toEqual({
      domain: 'ezproxy.lib.pku.edu.cn',
      ezproxyPrefix: 'https://ezproxy.lib.pku.edu.cn/login?url=',
    });
    expect(recognizeLiteratureLibraryDomain('javascript:alert(1)')).toBeNull();

    const tmpUserDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-clear-'));
    try {
      const profileDir = join(tmpUserDir, 'plugins', 'literature', 'browser-profile');
      mkdirSync(profileDir, { recursive: true });
      writeFileSync(join(profileDir, 'Cookies'), 'session-data', 'utf8');

      const before = readLiteratureConfig(tmpUserDir);
      expect(before.browserSessionReady).toBe(true);

      const after = writeLiteratureConfig(
        {
          institution: {
            schoolName: '北京大学',
            ezproxyPrefix: 'https://ezproxy.lib.pku.edu.cn/login?url=',
          },
          clearInstitutionSession: true,
        },
        tmpUserDir,
      );
      expect(after.browserSessionReady).toBe(false);
      expect(after.config.institution?.schoolName).toBe('北京大学');
    } finally {
      rmSync(tmpUserDir, { recursive: true, force: true });
    }
  });
});
