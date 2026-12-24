import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { themeRegistry } from '@/theme';

import { ThemePresetSelect } from './ThemePresetSelect';

describe('ThemePresetSelect', () => {
  it.each(['agenteam-default', 'default', 'default-black', 'sage'])('shows Warm and exactly three options for %s', value => {
    render(<ThemePresetSelect value={value} onPersistTheme={vi.fn()} onPersistError={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: 'AgenTeam Warm' });
    fireEvent.click(trigger);
    expect(screen.getAllByRole('button').filter(button => button !== trigger).map(button => button.textContent))
      .toEqual(['AgenTeam Warm', 'AgenTeam Light', '法庭']);
  });

  it('renders every accepted Theme in one flat list and persists only the selected Theme ID', async () => {
    const onPersistTheme = vi.fn().mockResolvedValue(undefined);
    render(
      <ThemePresetSelect
        value="agenteam-warm"
        onPersistTheme={onPersistTheme}
        onPersistError={vi.fn()}
      />,
    );

    const trigger = screen.getByRole('button', { name: /AgenTeam Warm/ });
    fireEvent.click(trigger);
    const warmOption = screen.getAllByRole('button', { name: 'AgenTeam Warm' })
      .find(candidate => candidate !== trigger);
    expect(warmOption).toBeDefined();
    const lightOption = screen.getByRole('button', { name: 'AgenTeam Light' });
    const swatches = lightOption.querySelector('span[aria-hidden="true"]');
    expect(swatches?.children[0]).toHaveStyle({ backgroundColor: '#191919' });
    expect(swatches?.children[1]).toHaveStyle({ backgroundColor: '#ba5b3c' });
    expect(screen.getByRole('button', { name: '法庭' })).toBeInTheDocument();
    for (const removedName of ['AgenTeam Classic', 'AgenTeam Classic2', 'Sage', 'Claude', 'Absolutely', 'Linear', 'Proof', 'Codex', 'Raycast']) {
      expect(screen.queryByRole('button', { name: removedName })).not.toBeInTheDocument();
    }
    expect(screen.queryByText('基准')).not.toBeInTheDocument();
    expect(screen.queryByText('社区 · PR #441')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(themeRegistry.getProductionIds().length + 1);

    const swatchGroup = warmOption?.querySelector('span[aria-hidden="true"]');
    expect(swatchGroup).not.toBeNull();
    expect(swatchGroup?.children).toHaveLength(2);
    expect(swatchGroup?.children[0]).toHaveStyle({ backgroundColor: '#191919' });
    const label = within(warmOption!).getByText('AgenTeam Warm');
    const indicator = warmOption?.querySelector('[data-selected-indicator]');
    expect(indicator).not.toBeNull();
    expect(label.compareDocumentPosition(indicator!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(indicator!.compareDocumentPosition(swatchGroup!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '法庭' }));
    });
    expect(onPersistTheme).toHaveBeenCalledWith('court');
  });

  it('does not display an optimistic value and reports persistence failures', async () => {
    const failure = new Error('disk unavailable');
    const onPersistError = vi.fn();
    render(
      <ThemePresetSelect
        value="agenteam-default"
        onPersistTheme={vi.fn().mockRejectedValue(failure)}
        onPersistError={onPersistError}
      />,
    );

    const trigger = screen.getByRole('button', { name: /AgenTeam Warm/ });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'AgenTeam Light' }));

    expect(trigger).toHaveTextContent('AgenTeam Warm');
    await waitFor(() => expect(onPersistError).toHaveBeenCalledWith(failure));
    expect(trigger).toHaveTextContent('AgenTeam Warm');
  });
});
