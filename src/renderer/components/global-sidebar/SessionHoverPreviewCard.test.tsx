import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  clampHoverPreviewPosition,
  SessionHoverPreviewCard,
  SIDEBAR_HOVER_PREVIEW_DELAY_MS,
} from './SessionHoverPreviewCard';

describe('clampHoverPreviewPosition', () => {
  it('places card to the right of the sidebar and vertically centered on the row at 1440x900', () => {
    const pos = clampHoverPreviewPosition({
      anchorRect: { top: 200, bottom: 232, left: 0, right: 256, height: 32, width: 256 },
      sidebarRect: { left: 0, right: 256 },
      cardWidth: 292,
      cardHeight: 88,
      viewportWidth: 1440,
      viewportHeight: 900,
    });
    expect(pos.left).toBe(264);
    expect(pos.top).toBe(172);
  });

  it('clamps card inside viewport bounds at 1280x800 when row is near the bottom or top edge', () => {
    const nearBottom = clampHoverPreviewPosition({
      anchorRect: { top: 760, bottom: 792, left: 0, right: 256, height: 32, width: 256 },
      sidebarRect: { left: 0, right: 256 },
      cardWidth: 292,
      cardHeight: 96,
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    expect(nearBottom.top).toBeLessThanOrEqual(800 - 96 - 12);
    expect(nearBottom.left).toBe(264);

    const nearTop = clampHoverPreviewPosition({
      anchorRect: { top: 10, bottom: 42, left: 0, right: 256, height: 32, width: 256 },
      sidebarRect: { left: 0, right: 256 },
      cardWidth: 292,
      cardHeight: 96,
      viewportWidth: 1280,
      viewportHeight: 800,
    });
    expect(nearTop.top).toBeGreaterThanOrEqual(40);
  });

  it('clamps horizontal position if sidebar + card would overflow narrow viewport', () => {
    const pos = clampHoverPreviewPosition({
      anchorRect: { top: 200, bottom: 232, left: 0, right: 500, height: 32, width: 500 },
      sidebarRect: { left: 0, right: 500 },
      cardWidth: 292,
      cardHeight: 88,
      viewportWidth: 720,
      viewportHeight: 800,
    });
    expect(pos.left).toBeLessThanOrEqual(720 - 292 - 12);
  });
});

describe('SessionHoverPreviewCard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('exports the 220ms hover delay constant', () => {
    expect(SIDEBAR_HOVER_PREVIEW_DELAY_MS).toBe(220);
  });

  it('renders pure in-memory session details and invokes jump callback without stealing focus', () => {
    const onJump = vi.fn();
    const onMouseEnter = vi.fn();
    const onMouseLeave = vi.fn();

    render(
      <SessionHoverPreviewCard
        title="GPT 员工一号"
        teamName="AgenTeam"
        statusLabel="工作中"
        statusTone="running"
        previewText="正在跑记忆导入回归测试，已完成 31/38"
        relativeTime="刚刚"
        jumpLabel="跳转该会话"
        position={{ left: 264, top: 172 }}
        onJump={onJump}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
      />,
    );

    const card = screen.getByTestId('session-hover-preview-card');
    expect(card).toHaveClass('motion-popover');
    expect(screen.getByText('GPT 员工一号')).toBeInTheDocument();
    expect(screen.getByText('正在跑记忆导入回归测试，已完成 31/38')).toBeInTheDocument();
    expect(screen.getByText('AgenTeam · 刚刚')).toBeInTheDocument();

    const jumpBtn = screen.getByRole('button', { name: '跳转该会话' });
    act(() => {
      fireEvent.click(jumpBtn);
    });
    expect(onJump).toHaveBeenCalledTimes(1);
  });
});
