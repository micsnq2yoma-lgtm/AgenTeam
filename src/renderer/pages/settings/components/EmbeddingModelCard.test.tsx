// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PRESET_PROVIDERS } from '@/config/types';
import EmbeddingModelCard from './EmbeddingModelCard';

const mockFetchEmbeddingModels = vi.fn();
const mockTestEmbeddingConnection = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts?.dimension !== undefined ? `${key}:${opts.dimension}` : key,
  }),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

vi.mock('@/config/services/modelDiscoveryService', () => ({
  supportsModelDiscovery: () => true,
  fetchProviderEmbeddingModels: (...args: unknown[]) => mockFetchEmbeddingModels(...args),
}));

vi.mock('@/features/knowledge/knowledgeClient', () => ({
  knowledgeClient: {
    testEmbeddingConnection: (...args: unknown[]) => mockTestEmbeddingConnection(...args),
  },
}));

describe('EmbeddingModelCard (K21-a)', () => {
  const deepseekProvider = PRESET_PROVIDERS.find((p) => p.id === 'deepseek')!;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('discovers embedding models for the saved provider and tests the saved model', async () => {
    mockFetchEmbeddingModels.mockResolvedValue([
      { id: 'deepseek-embed', displayName: 'DeepSeek Embed', category: 'embedding' },
    ]);
    mockTestEmbeddingConnection.mockResolvedValue({
      ok: true,
      dimension: 1536,
      latencyMs: 120,
    });
    const onSave = vi.fn().mockResolvedValue(undefined);

    render(
      <EmbeddingModelCard
        providers={[deepseekProvider]}
        apiKeys={{ 'deepseek': 'sk-test-123' }}
        embeddingModel={{
          enabled: true,
          providerId: 'deepseek',
          model: 'deepseek-embed',
          dimensions: 1536,
        }}
        onSaveEmbeddingModel={onSave}
      />,
    );

    await waitFor(() => {
      expect(mockFetchEmbeddingModels).toHaveBeenCalledTimes(1);
    });
    const testBtn = screen.getByRole('button', { name: 'providers.embedding.testConnection' });
    await waitFor(() => {
      expect((testBtn as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(testBtn);

    await waitFor(() => {
      expect(mockTestEmbeddingConnection).toHaveBeenCalledWith('deepseek', 'deepseek-embed', 1536);
    });
    expect(screen.getByTestId('embedding-test-result').textContent).toContain(
      'providers.embedding.testOk:1536',
    );
  });

  it('starts with no provider selected and does not discover without an API key', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <EmbeddingModelCard providers={[deepseekProvider]} apiKeys={{}} onSaveEmbeddingModel={onSave} />,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockFetchEmbeddingModels).not.toHaveBeenCalled();
  });

  it('shows a discovery failure and maps an insufficient-balance test error', async () => {
    mockFetchEmbeddingModels.mockRejectedValue(new Error('network error'));
    mockTestEmbeddingConnection.mockResolvedValue({
      ok: false,
      latencyMs: 400,
      errorKind: 'insufficient_balance',
      statusCode: 402,
    });
    const onSave = vi.fn().mockResolvedValue(undefined);

    render(
      <EmbeddingModelCard
        providers={[deepseekProvider]}
        apiKeys={{ 'deepseek': 'sk-test-123' }}
        embeddingModel={{
          enabled: true,
          providerId: 'deepseek',
          model: 'deepseek-embed',
          dimensions: 1536,
        }}
        onSaveEmbeddingModel={onSave}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('embedding-discovery-error')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'providers.embedding.testConnection' }));
    await waitFor(() => {
      expect(screen.getByTestId('embedding-test-result').textContent).toContain(
        'providers.embedding.errors.insufficient_balance',
      );
    });
  });
});
