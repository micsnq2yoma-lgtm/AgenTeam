import { describe, expect, it } from 'vitest';

import type { AppConfig } from '../types';
import { migrateModelCatalogRefreshField } from './appConfigService';

const asConfig = (value: Record<string, unknown>) => value as unknown as AppConfig;

describe('appConfigService modelCatalogRefresh migration', () => {
  it('carries an explicit legacy opt-out into the renamed key', () => {
    const migrated = migrateModelCatalogRefreshField(asConfig({ liteLLMModelDataRefresh: false })) as unknown as Record<string, unknown>;
    expect(migrated.modelCatalogRefresh).toBe(false);
    expect('liteLLMModelDataRefresh' in migrated).toBe(false);
  });

  it('keeps an existing new value and drops the stale legacy key', () => {
    const migrated = migrateModelCatalogRefreshField(
      asConfig({ modelCatalogRefresh: true, liteLLMModelDataRefresh: false }),
    ) as unknown as Record<string, unknown>;
    expect(migrated.modelCatalogRefresh).toBe(true);
    expect('liteLLMModelDataRefresh' in migrated).toBe(false);
  });

  it('is stateless: repeated loads of the un-healed disk shape migrate every time', () => {
    for (let i = 0; i < 2; i += 1) {
      const migrated = migrateModelCatalogRefreshField(asConfig({ liteLLMModelDataRefresh: false }));
      expect(migrated.modelCatalogRefresh).toBe(false);
    }
  });

  it('leaves the default untouched when neither key is set', () => {
    const migrated = migrateModelCatalogRefreshField(asConfig({ theme: 'dark' }));
    expect(migrated.modelCatalogRefresh).toBeUndefined();
  });
});
