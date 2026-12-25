import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/useCloseLayer', () => ({
  useCloseLayer: vi.fn(),
}));

import FirstRunThemeOnboardingModal from './FirstRunThemeOnboardingModal';

describe('FirstRunThemeOnboardingModal (Scheme A)', () => {
  it('defaults to AgenTeam Light + light, collapses Court into Other Themes, and previews live changes', () => {
    const onPreviewChange = vi.fn();
    const onComplete = vi.fn();

    render(
      <FirstRunThemeOnboardingModal
        onPreviewChange={onPreviewChange}
        onComplete={onComplete}
      />,
    );

    // Primary cards visible by default
    const lightCard = screen.getByRole('radio', { name: /AgenTeam Light/i });
    const warmCard = screen.getByRole('radio', { name: /AgenTeam Warm/i });
    expect(lightCard).toHaveAttribute('aria-checked', 'true');
    expect(warmCard).toHaveAttribute('aria-checked', 'false');

    // Light appearance selected by default
    const dayBtn = screen.getByRole('radio', { name: /^(日间|Light)$/i });
    const nightBtn = screen.getByRole('radio', { name: /^(夜间|Dark)$/i });
    expect(dayBtn).toHaveAttribute('aria-checked', 'true');
    expect(nightBtn).toHaveAttribute('aria-checked', 'false');

    // Court is folded inside "其他主题 (1)" by default
    expect(screen.queryByRole('radio', { name: /法庭|Court/i })).toBeNull();
    const otherToggle = screen.getByRole('button', { name: /其他主题|Other themes/i });
    expect(otherToggle).toHaveAttribute('aria-expanded', 'false');

    // Switch to Warm + Dark -> triggers live preview immediately
    fireEvent.click(warmCard);
    expect(onPreviewChange).toHaveBeenLastCalledWith({
      themeId: 'agenteam-warm',
      appearanceMode: 'light',
    });

    fireEvent.click(nightBtn);
    expect(onPreviewChange).toHaveBeenLastCalledWith({
      themeId: 'agenteam-warm',
      appearanceMode: 'dark',
    });

    // Expand Other Themes -> Court becomes selectable
    fireEvent.click(otherToggle);
    expect(otherToggle).toHaveAttribute('aria-expanded', 'true');
    const courtRow = screen.getByRole('radio', { name: /法庭|Court/i });
    fireEvent.click(courtRow);
    expect(courtRow).toHaveAttribute('aria-checked', 'true');
    expect(onPreviewChange).toHaveBeenLastCalledWith({
      themeId: 'court',
      appearanceMode: 'dark',
    });

    // Confirm persists current selection + completed flag
    fireEvent.click(screen.getByRole('button', { name: /开始使用|Get started/i }));
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith({
      themeId: 'court',
      appearanceMode: 'dark',
      themeSelectionExplicit: true,
      themeOnboardingCompleted: true,
    });
  });

  it('persists default AgenTeam Light + light when clicking Skip even after previewing another theme', () => {
    const onPreviewChange = vi.fn();
    const onComplete = vi.fn();

    render(
      <FirstRunThemeOnboardingModal
        onPreviewChange={onPreviewChange}
        onComplete={onComplete}
      />,
    );

    fireEvent.click(screen.getByRole('radio', { name: /AgenTeam Warm/i }));
    fireEvent.click(screen.getByRole('radio', { name: /夜间|Dark/i }));

    fireEvent.click(screen.getByRole('button', { name: /跳过|Skip/i }));
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith({
      themeId: 'agenteam-light',
      appearanceMode: 'light',
      themeSelectionExplicit: true,
      themeOnboardingCompleted: true,
    });
  });

  it('skips with default AgenTeam Light + light when pressing Escape', () => {
    const onPreviewChange = vi.fn();
    const onComplete = vi.fn();

    render(
      <FirstRunThemeOnboardingModal
        onPreviewChange={onPreviewChange}
        onComplete={onComplete}
      />,
    );

    fireEvent.click(screen.getByRole('radio', { name: /AgenTeam Warm/i }));
    fireEvent.keyDown(window, { key: 'Escape' });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith({
      themeId: 'agenteam-light',
      appearanceMode: 'light',
      themeSelectionExplicit: true,
      themeOnboardingCompleted: true,
    });
  });

  it('clears preview override on unmount and resets saving state when onComplete rejects', async () => {
    const onPreviewChange = vi.fn();
    const onPreviewReset = vi.fn();
    const onComplete = vi.fn()
      .mockRejectedValueOnce(new Error('disk busy'))
      .mockResolvedValueOnce(undefined);
    const consoleErr = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const { unmount } = render(
        <FirstRunThemeOnboardingModal
          onPreviewChange={onPreviewChange}
          onPreviewReset={onPreviewReset}
          onComplete={onComplete}
        />,
      );

      const startBtn = screen.getByRole('button', { name: /开始使用|Get started/i });
      fireEvent.click(startBtn);
      // Wait for rejected promise to settle and re-enable button
      await vi.waitFor(() => {
        expect(startBtn).not.toBeDisabled();
      });

      // Retry succeeds
      fireEvent.click(startBtn);
      await vi.waitFor(() => {
        expect(onComplete).toHaveBeenCalledTimes(2);
      });

      unmount();
      expect(onPreviewReset).toHaveBeenCalledTimes(1);
    } finally {
      consoleErr.mockRestore();
    }
  });
});
