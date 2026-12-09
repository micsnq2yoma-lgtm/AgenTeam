import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig } from '../../../../shared/types/agent';
import { DEFAULT_MEMORY_AUTO_UPDATE_CONFIG, type MemoryAutoUpdateConfig } from '../../../../shared/types/im';
import { patchAgentConfig } from '@/config/services/agentConfigService';
import AgentMemoryUpdateSection from './AgentMemoryUpdateSection';

vi.mock('@/config/services/agentConfigService', () => ({ patchAgentConfig: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }));

function renderSection(memoryAutoUpdate?: MemoryAutoUpdateConfig) {
  const agent: AgentConfig = {
    id: 'agent-memory',
    name: 'Agent',
    enabled: true,
    channels: [],
    memoryAutoUpdate,
  };
  render(<AgentMemoryUpdateSection agent={agent} workspacePath="/workspace" onAgentChanged={vi.fn()} />);
}

describe('AgentMemoryUpdateSection threshold', () => {
  beforeEach(() => {
    vi.mocked(patchAgentConfig).mockReset();
    vi.mocked(patchAgentConfig).mockResolvedValue(undefined);
  });

  it('shows the minimum five queries for an older config without a saved threshold', () => {
    renderSection({ enabled: true } as MemoryAutoUpdateConfig);
    fireEvent.click(screen.getByRole('button', { name: '更多设置' }));

    expect(screen.getByRole('spinbutton')).toHaveValue(5);
    expect(screen.getByRole('spinbutton')).toHaveAttribute('min', '5');
    expect(patchAgentConfig).not.toHaveBeenCalled();
  });

  it('enables memory updates with threshold five and the existing 24-hour interval', async () => {
    renderSection();
    fireEvent.click(screen.getByRole('switch'));

    await waitFor(() => expect(patchAgentConfig).toHaveBeenCalledWith('agent-memory', {
      memoryAutoUpdate: expect.objectContaining({ enabled: true, queryThreshold: 5, intervalHours: 24 }),
    }, { memoryAutoUpdateReconcileFailure: 'throw' }));
  });

  it.each([5, 9])('preserves a saved threshold of %i when changing another setting', async (queryThreshold) => {
    renderSection({ ...DEFAULT_MEMORY_AUTO_UPDATE_CONFIG, queryThreshold });
    fireEvent.click(screen.getByRole('button', { name: '更多设置' }));
    expect(screen.getByRole('spinbutton')).toHaveValue(queryThreshold);
    expect(patchAgentConfig).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '48 小时' }));
    await waitFor(() => expect(patchAgentConfig).toHaveBeenCalledWith('agent-memory', {
      memoryAutoUpdate: expect.objectContaining({ queryThreshold, intervalHours: 48 }),
    }, { memoryAutoUpdateReconcileFailure: 'throw' }));
  });

  it('allows saving five new queries while rejecting below the minimum', async () => {
    renderSection({ ...DEFAULT_MEMORY_AUTO_UPDATE_CONFIG, queryThreshold: 5 });
    fireEvent.click(screen.getByRole('button', { name: '更多设置' }));
    const threshold = screen.getByRole('spinbutton');
    for (const rejected of ['0', '4']) {
      fireEvent.change(threshold, { target: { value: rejected } });
      expect(patchAgentConfig).not.toHaveBeenCalled();
    }

    fireEvent.change(threshold, { target: { value: '6' } });
    await waitFor(() => expect(patchAgentConfig).toHaveBeenCalledWith('agent-memory', {
      memoryAutoUpdate: expect.objectContaining({ queryThreshold: 6, intervalHours: 24 }),
    }, { memoryAutoUpdateReconcileFailure: 'throw' }));
  });
});
