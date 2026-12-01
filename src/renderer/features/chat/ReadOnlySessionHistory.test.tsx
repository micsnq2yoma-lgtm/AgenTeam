import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ToastProvider } from '@/components/Toast';

const mocks = vi.hoisted(() => ({
  getSessionDetails: vi.fn(),
  exportSessionAsMarkdown: vi.fn(),
}));

vi.mock('@/api/sessionClient', () => ({ getSessionDetails: mocks.getSessionDetails }));
vi.mock('@/utils/sessionExport', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/sessionExport')>(),
  exportSessionAsMarkdown: mocks.exportSessionAsMarkdown,
}));

import ReadOnlySessionHistory from './ReadOnlySessionHistory';
import { isIncompatibleRuntimeBindingError } from './runtimeBindingRefusal';

function renderHistory(onNewSession = vi.fn()) {
  render(
    <ToastProvider>
      <ReadOnlySessionHistory sessionId="retired-dsh" onNewSession={onNewSession} />
    </ToastProvider>,
  );
  return onNewSession;
}

describe('ReadOnlySessionHistory', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en-US');
  });

  it('recognizes only the Rust refusal for an incompatible frozen Runtime', () => {
    expect(isIncompatibleRuntimeBindingError(
      'RUNTIME_BINDING_INCOMPATIBLE: Integrated DSH has been retired.',
    )).toBe(true);
    expect(isIncompatibleRuntimeBindingError('Sidecar failed to start')).toBe(false);
    expect(isIncompatibleRuntimeBindingError(null)).toBe(false);
  });

  it('shows the persisted transcript read-only and offers a new conversation', async () => {
    mocks.getSessionDetails.mockResolvedValue({
      id: 'retired-dsh',
      messages: [
        { id: 'u1', role: 'user', content: 'What is the plan?', timestamp: '2026-08-01T00:00:00.000Z' },
        {
          id: 'a1',
          role: 'assistant',
          content: JSON.stringify([{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'Ship the retirement.' }]),
          timestamp: '2026-08-01T00:00:01.000Z',
        },
      ],
    });
    const onNewSession = renderHistory();

    expect(await screen.findByText('What is the plan?')).toBeInTheDocument();
    expect(screen.getByText('Ship the retirement.')).toBeInTheDocument();
    expect(screen.queryByText('hidden')).not.toBeInTheDocument();
    expect(mocks.getSessionDetails).toHaveBeenCalledWith('retired-dsh');
    // Read-only: there is no composer to send into this Session.
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    expect(onNewSession).toHaveBeenCalledOnce();
  });

  it('exports the history through the shared Markdown export', async () => {
    mocks.getSessionDetails.mockResolvedValue({
      id: 'retired-dsh',
      messages: [{ id: 'u1', role: 'user', content: 'hello', timestamp: '2026-08-01T00:00:00.000Z' }],
    });
    mocks.exportSessionAsMarkdown.mockResolvedValue({ ok: true, message: 'Saved' });
    renderHistory();

    const exportButton = await screen.findByRole('button', { name: 'Export as Markdown' });
    await waitFor(() => expect(exportButton).toBeEnabled());
    fireEvent.click(exportButton);
    await waitFor(() => expect(mocks.exportSessionAsMarkdown).toHaveBeenCalledWith('retired-dsh'));
  });

  it('reports a history that cannot be read instead of an empty conversation', async () => {
    mocks.getSessionDetails.mockResolvedValue(null);
    renderHistory();

    expect(await screen.findByText('The history could not be loaded.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export as Markdown' })).toBeDisabled();
  });
});
