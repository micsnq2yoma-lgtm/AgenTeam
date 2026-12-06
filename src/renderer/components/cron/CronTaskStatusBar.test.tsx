import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import CronTaskStatusBar from './CronTaskStatusBar';

describe('CronTaskStatusBar', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US');
  });

  it('renders only Cron-owned schedule state', () => {
    render(
      <CronTaskStatusBar mode="draft" intervalMinutes={5} />,
    );
    expect(screen.getByText('Scheduled mode')).toBeInTheDocument();
    expect(screen.queryByText('Goal Mode')).not.toBeInTheDocument();
    expect(screen.getByText('Run every 5 minutes')).toBeInTheDocument();
  });

  it('uses the global --status-running token for the executing pulse dot', () => {
    const { container } = render(
      <CronTaskStatusBar mode="executing" intervalMinutes={5} executionNumber={2} />,
    );
    const indicator = container.querySelector('[data-cron-running-indicator]');
    expect(indicator).not.toBeNull();
    const layers = indicator?.querySelectorAll('span') ?? [];
    expect(layers).toHaveLength(2);
    for (const layer of layers) {
      expect(layer).toHaveClass('bg-[var(--status-running)]');
      expect(layer).not.toHaveClass('bg-[var(--heartbeat)]');
    }
  });
});
