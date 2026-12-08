import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  LITERATURE_CHANNEL_GROUPS,
  isLiteraturePluginId,
  normalizeLiteratureConfig,
} from '../../shared/literatureConfig';
import {
  getLiteratureConfigPath,
  readLiteratureConfig,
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

  it('reads defaults and persists normalized shared config with defaultDiscipline', () => {
    const userDir = mkdtempSync(join(tmpdir(), 'agenteam-literature-cfg-'));
    try {
      const initial = readLiteratureConfig(userDir);
      expect(initial.config).toEqual({ defaultDiscipline: 'all' });
      expect(initial.browserSessionReady).toBe(false);

      mkdirSync(join(userDir, 'browser-profile'), { recursive: true });
      const saved = writeLiteratureConfig(
        {
          email: '  researcher@fudan.edu.cn ',
          defaultDiscipline: 'medicine',
          ncbiApiKey: ' ncbi-secret ',
          institution: {
            ezproxyPrefix: 'https://ezproxy.fudan.edu.cn/login?url=',
            openUrlResolver: '   ',
          },
          tdm: {
            elsevierApiKey: 'els-123',
            wileyTdmToken: '',
            springerApiKey: 'spr-456',
          },
        },
        userDir,
      );

      expect(saved.browserSessionReady).toBe(true);
      expect(saved.config).toEqual({
        email: 'researcher@fudan.edu.cn',
        defaultDiscipline: 'medicine',
        ncbiApiKey: 'ncbi-secret',
        institution: {
          ezproxyPrefix: 'https://ezproxy.fudan.edu.cn/login?url=',
        },
        tdm: {
          elsevierApiKey: 'els-123',
          springerApiKey: 'spr-456',
        },
      });

      const diskPath = getLiteratureConfigPath(userDir);
      expect(existsSync(diskPath)).toBe(true);
      expect(JSON.parse(readFileSync(diskPath, 'utf8'))).toEqual(saved.config);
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
        tdm: { elsevierApiKey: 'els-key' },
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
    expect(byId.get('openreview')?.ok).toBe(false);
    expect(byId.get('institution-proxy')).toMatchObject({ ok: false, configured: false });
    expect(byId.get('elsevier')).toMatchObject({ ok: true, configured: true });
    expect(byId.get('wiley')).toMatchObject({ ok: false, configured: false });
    expect(byId.get('springer')).toMatchObject({ ok: false, configured: false });
  });
});
