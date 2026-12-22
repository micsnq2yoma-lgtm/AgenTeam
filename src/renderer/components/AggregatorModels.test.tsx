import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { i18n } from '@/i18n';
import { DEFAULT_CONFIG, PRESET_PROVIDERS, mergePresetCustomModels, type AppConfig } from '@/config/types';
import ModelManagementPanel from './ModelManagementPanel';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/hooks/useCloseLayer', () => ({ useCloseLayer: vi.fn() }));
vi.mock('@/config/configService', () => ({
  atomicModifyConfig: async (update: (c: AppConfig) => AppConfig) => (disk = update(disk)),
  rebuildAndPersistAvailableProviders: async () => undefined,
}));

let disk: AppConfig;
function Panel({ id }: { id: string }) {
  const [config, setConfig] = useState(disk);
  const preset = PRESET_PROVIDERS.find(p => p.id === id)!;
  const [provider] = mergePresetCustomModels([preset], config.presetCustomModels, config.presetRemovedModels, config);
  return <ModelManagementPanel provider={provider} apiKey={undefined} config={config} onClose={vi.fn()}
    onSetPrimaryModel={vi.fn()} onSaveCustomModels={vi.fn()} onRefresh={async () => setConfig(disk)} />;
}

beforeEach(async () => {
  disk = DEFAULT_CONFIG;
  localStorage.clear();
  vi.mocked(invoke).mockReset();
  await i18n.changeLanguage('en-US');
});

it.each(['zenmux', 'openrouter'])('loads and refreshes %s until edited', async id => {
  const catalog = (name: string) => ({ [id]: { models: { ['google/' + name]: { name, tool_call: true } } } });
  vi.mocked(invoke).mockResolvedValueOnce(catalog('First')).mockResolvedValueOnce(catalog('Second'))
    .mockResolvedValue(catalog('Third'));
  render(<Panel id={id} />);
  const refresh = () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(disk.aggregatorDefaults?.[id]?.[0].model).toBe('google/First'));
  expect(await screen.findByText('First')).toBeInTheDocument();
  refresh();
  expect(await screen.findByText('Second')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Remove model Second' }));
  await waitFor(() => expect(disk.presetRemovedModels?.[id]).toEqual(['google/Second']));
  refresh();
  expect(await screen.findByText('Third')).toBeInTheDocument();
  expect(disk.aggregatorDefaults?.[id]?.[0].model).toBe('google/Second');
});

it('allows manual input offline', async () => {
  vi.mocked(invoke).mockRejectedValue(new Error('offline'));
  render(<Panel id="zenmux" />);
  const input = screen.getByPlaceholderText('Enter a model ID, press Enter to configure and add');
  fireEvent.change(input, { target: { value: 'test/manual' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
  await waitFor(() => expect(disk.presetCustomModels?.zenmux?.[0].model).toBe('test/manual'));
});

it('keeps manual entries and a saved primary, including after an offline refresh', async () => {
  disk = { ...disk, presetCustomModels: { openrouter: [{ model: 'user/custom', modelName: 'Personal' }] },
    providerPrimaryModels: { openrouter: 'google/previous' } };
  vi.mocked(invoke).mockResolvedValueOnce({ openrouter: { models: { 'google/new': { name: 'Newest' } } } })
    .mockRejectedValue(new Error('offline'));
  render(<Panel id="openrouter" />);
  expect(await screen.findByText('Newest')).toBeInTheDocument();
  expect(screen.getByText('Personal')).toBeInTheDocument();
  expect(screen.getByText('google/previous')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());
  expect(screen.getByText('Newest')).toBeInTheDocument();
  expect(disk.aggregatorDefaults?.openrouter).toBeUndefined();
  expect(disk.providerPrimaryModels?.openrouter).toBe('google/previous');
  fireEvent.click(screen.getByRole('button', { name: 'Add recommended models' }));
  await waitFor(() => expect(disk.aggregatorDefaults?.openrouter?.[0].model).toBe('google/new'));
  expect(disk.presetCustomModels?.openrouter?.[0].model).toBe('user/custom');
  expect(disk.providerPrimaryModels?.openrouter).toBe('google/previous');
  expect(invoke).toHaveBeenCalledWith('cmd_fetch_provider_models', expect.objectContaining({
    url: 'https://models.dev/api.json', authHeaderValue: null,
  }));
});

it('does not resurrect a deleted manual primary on the next refresh', async () => {
  disk = { ...disk, presetCustomModels: { zenmux: [{ model: 'google/custom', modelName: 'Personal' }] },
    providerPrimaryModels: { zenmux: 'google/custom' } };
  vi.mocked(invoke).mockResolvedValue({ zenmux: { models: { 'google/custom': { name: 'Personal' } } } });
  render(<Panel id="zenmux" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove model Personal' }));
  await waitFor(() => expect(disk.presetRemovedModels?.zenmux).toEqual(['google/custom']));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());
  expect(screen.queryByRole('button', { name: 'Remove model Personal' })).toBeNull();
});
