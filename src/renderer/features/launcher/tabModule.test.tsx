import { StrictMode, useEffect, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { LauncherTab } from './tabContract';
import { launcherTabModule } from './tabModule';

vi.mock('@/pages/Launcher', () => ({
  default: function LauncherProbe({
    selectedWorkspacePath,
    chatModeNonce,
    onChatModeIntentConsumed,
    knowledgeModeNonce,
    onKnowledgeModeIntentConsumed,
  }: {
    selectedWorkspacePath?: string | null;
    chatModeNonce?: number;
    onChatModeIntentConsumed?: (generation: number) => void;
    knowledgeModeNonce?: number;
    onKnowledgeModeIntentConsumed?: (generation: number) => void;
  }) {
    const [mode, setMode] = useState<'chat' | 'knowledge'>('chat');
    useEffect(() => {
      if (chatModeNonce === undefined) return;
      setMode('chat');
      onChatModeIntentConsumed?.(chatModeNonce);
    }, [chatModeNonce, onChatModeIntentConsumed]);
    useEffect(() => {
      if (knowledgeModeNonce === undefined) return;
      setMode('knowledge');
      onKnowledgeModeIntentConsumed?.(knowledgeModeNonce);
    }, [knowledgeModeNonce, onKnowledgeModeIntentConsumed]);
    return (
      <div>
        <output data-testid="workspace">{selectedWorkspacePath ?? 'none'}</output>
        <output data-testid="mode">{mode}</output>
        <button type="button" onClick={() => setMode('knowledge')}>to-knowledge</button>
      </div>
    );
  },
}));

describe('launcherTabModule (B1-B3)', () => {
  it('B1: reopen keeps existing launcherWorkspacePath and returns the same tab reference when intent has no new fields', () => {
    const existing: LauncherTab = {
      id: 'launcher-1',
      view: 'launcher',
      title: 'New Tab',
      launcherWorkspacePath: '/work/Mino',
    };

    const unchanged = launcherTabModule.open.reopen(existing, { reuseExisting: true });
    expect(unchanged).toBe(existing);
    expect(unchanged.launcherWorkspacePath).toBe('/work/Mino');

    const withSameWorkspace = launcherTabModule.open.reopen(existing, {
      reuseExisting: true,
      workspacePath: '/work/Mino',
    });
    expect(withSameWorkspace).toBe(existing);

    const withNavigationOnly = launcherTabModule.open.reopen(existing, {
      reuseExisting: true,
      navigationIntent: { generation: 2, mode: 'chat' },
    });
    expect(withNavigationOnly).not.toBe(existing);
    expect(withNavigationOnly.launcherWorkspacePath).toBe('/work/Mino');
    expect(withNavigationOnly.navigationIntent).toEqual({ generation: 2, mode: 'chat' });
  });

  it('B3: create writes launcherWorkspacePath and navigationIntent atomically on creation', () => {
    const created = launcherTabModule.open.create(
      {
        reuseExisting: true,
        workspacePath: '/work/AgenTeam',
        navigationIntent: { generation: 1, mode: 'chat' },
      },
      { id: 'launcher-2' },
    );
    expect(created).toEqual({
      id: 'launcher-2',
      view: 'launcher',
      title: 'New Tab',
      launcherWorkspacePath: '/work/AgenTeam',
      launcherMode: 'chat',
      navigationIntent: { generation: 1, mode: 'chat' },
    });
  });

  it('B2: consumes chat-mode navigationIntent by tabId + generation idempotently under StrictMode and supports repeat switches', async () => {
    const Renderer = launcherTabModule.render;
    const consumedCalls: Array<{ tabId: string; generation: number }> = [];

    function Harness() {
      const [tab, setTab] = useState<LauncherTab>(() => ({
        id: 'launcher-1',
        view: 'launcher',
        title: 'New Tab',
        launcherWorkspacePath: '/work/Mino',
      }));
      const [gen, setGen] = useState(0);

      const onNavigationConsumed = (tabId: string, generation: number) => {
        consumedCalls.push({ tabId, generation });
        setTab((current) =>
          current.id === tabId && current.navigationIntent?.generation === generation
            ? { ...current, navigationIntent: undefined }
            : current,
        );
      };

      return (
        <>
          <button
            type="button"
            onClick={() => {
              const nextGen = gen + 1;
              setGen(nextGen);
              setTab((current) =>
                launcherTabModule.open.reopen(current, {
                  reuseExisting: true,
                  workspacePath: '/work/AgenTeam',
                  navigationIntent: { generation: nextGen, mode: 'chat' },
                }),
              );
            }}
          >
            open-project
          </button>
          <output data-testid="intent">{tab.navigationIntent ? String(tab.navigationIntent.generation) : 'none'}</output>
          <Renderer
            tab={tab}
            isActive
            isDeferred={false}
            binding={{
              isStarting: () => false,
              startError: () => null,
              onWorkspaceSelectionChange: vi.fn(),
              onNavigationConsumed,
              onLaunchProject: vi.fn(async () => true),
              onOpenNewAgentPanel: vi.fn(),
            }}
          />
        </>
      );
    }

    render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    );

    await waitFor(() => expect(screen.getByTestId('mode')).toHaveTextContent('chat'));
    fireEvent.click(screen.getByRole('button', { name: 'to-knowledge' }));
    expect(screen.getByTestId('mode')).toHaveTextContent('knowledge');

    fireEvent.click(screen.getByRole('button', { name: 'open-project' }));
    await waitFor(() => expect(screen.getByTestId('mode')).toHaveTextContent('chat'));
    await waitFor(() => expect(screen.getByTestId('intent')).toHaveTextContent('none'));
    expect(screen.getByTestId('workspace')).toHaveTextContent('/work/AgenTeam');

    // User can manually switch back to knowledge after consumption, then trigger again.
    fireEvent.click(screen.getByRole('button', { name: 'to-knowledge' }));
    expect(screen.getByTestId('mode')).toHaveTextContent('knowledge');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open-project' }));
    });
    await waitFor(() => expect(screen.getByTestId('mode')).toHaveTextContent('chat'));
    await waitFor(() => expect(screen.getByTestId('intent')).toHaveTextContent('none'));
    expect(consumedCalls.every((c) => c.tabId === 'launcher-1')).toBe(true);
  });

  it('B4: knowledge-mode navigationIntent focuses knowledge mode and is consumed once', async () => {
    const Renderer = launcherTabModule.render;
    const consumed = vi.fn();
    const tab: LauncherTab = {
      id: 'launcher-1',
      view: 'launcher',
      title: 'New Tab',
      navigationIntent: { generation: 9, mode: 'knowledge' },
    };

    render(
      <Renderer
        tab={tab}
        isActive
        isDeferred={false}
        binding={{
          isStarting: () => false,
          startError: () => null,
          onWorkspaceSelectionChange: vi.fn(),
          onNavigationConsumed: consumed,
          onLaunchProject: vi.fn(async () => true),
          onOpenNewAgentPanel: vi.fn(),
        }}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('mode')).toHaveTextContent('knowledge'));
    expect(consumed).toHaveBeenCalledWith('launcher-1', 9);
  });
});
