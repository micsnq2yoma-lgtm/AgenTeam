import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ChatTab } from './tabContract';
import type { ChatRenderBinding } from './tabModule';

vi.mock('@/context/TabProvider', () => ({
  default: function TabProviderProbe({ children }: { children: React.ReactNode }) {
    return <div data-testid="live-tab-provider">{children}</div>;
  },
}));
vi.mock('@/pages/Chat', () => ({ default: () => <div data-testid="live-chat" /> }));
vi.mock('./ReadOnlySessionHistory', async (importOriginal) => ({
  ...await importOriginal<typeof import('./ReadOnlySessionHistory')>(),
  default: function ReadOnlyProbe({ sessionId, onNewSession }: { sessionId: string; onNewSession: () => void }) {
    return <button type="button" data-testid="read-only" onClick={onNewSession}>{sessionId}</button>;
  },
}));

import { chatTabModule } from './tabModule';

const tab: ChatTab = {
  id: 'tab-1',
  view: 'chat',
  title: 'Old DSH chat',
  agentDir: '/work/project',
  sessionId: 'retired-dsh',
  sidecarConfigDisposition: 'pending',
};

function binding(startupError: string | null, onNewSession = vi.fn(async () => true)) {
  return { startupError: () => startupError, onNewSession } as unknown as ChatRenderBinding;
}

describe('chatTabModule refused Runtime routing', () => {
  it('shows read-only history without mounting the live Chat for an incompatible binding', () => {
    const onNewSession = vi.fn(async () => true);
    const Renderer = chatTabModule.render;
    render(<Renderer tab={tab} isActive isDeferred={false} binding={binding(
      'RUNTIME_BINDING_INCOMPATIBLE: Integrated DSH has been retired.', onNewSession,
    )} />);

    expect(screen.getByTestId('read-only')).toHaveTextContent('retired-dsh');
    expect(screen.queryByTestId('live-tab-provider')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('read-only'));
    expect(onNewSession).toHaveBeenCalledWith('tab-1', 'retired-dsh');
  });

  it('keeps the live Chat for ordinary startup failures', () => {
    const Renderer = chatTabModule.render;
    render(<Renderer tab={tab} isActive isDeferred binding={binding('Sidecar failed to start')} />);

    expect(screen.getByTestId('live-tab-provider')).toBeInTheDocument();
    expect(screen.queryByTestId('read-only')).not.toBeInTheDocument();
  });
});
