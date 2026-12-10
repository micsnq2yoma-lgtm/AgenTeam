import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

const mocks = vi.hoisted(() => ({ getSessionDetails: vi.fn() }));
vi.mock('@/api/sessionClient', () => ({ getSessionDetails: mocks.getSessionDetails }));

import ContinuationSegments, { continuationSegmentLabel } from './ContinuationSegments';

const at = '2026-12-10T00:00:00.000Z';
const msg = (id: string, role: 'user' | 'assistant', content: string) => ({ id, role, content, timestamp: at });

describe('ContinuationSegments', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('en-US');
  });

  it('labels a segment by what the user picked', () => {
    expect(continuationSegmentLabel({ runtime: 'codex', model: 'gpt-5' })).toBe('OpenAI Codex CLI · gpt-5');
    expect(continuationSegmentLabel({ runtime: 'builtin', model: 'claude-sonnet' })).toBe('claude-sonnet');
  });

  it('renders earlier segments oldest first with dividers, read-only', async () => {
    mocks.getSessionDetails.mockImplementation(async (id: string) => ({
      b: { id: 'b', runtime: 'claude-code', model: 'sonnet', continuationOf: { sessionId: 'a', at },
        messages: [msg('b1', 'user', '<system-reminder>\nhidden\n</system-reminder>\nsecond question'), msg('b2', 'assistant', 'second answer')] },
      a: { id: 'a', runtime: 'builtin', model: 'opus', messages: [msg('a1', 'user', 'first question')] },
    } as Record<string, unknown>)[id] ?? null);

    render(<ContinuationSegments continuationOf={{ sessionId: 'b', at }} currentLabel="Codex · gpt-5" />);

    expect(await screen.findByText('second answer')).toBeTruthy();
    expect(screen.getByText('second question')).toBeTruthy();
    expect(screen.queryByText(/hidden/)).toBeNull();
    expect(screen.getByText('Switched to Codex · gpt-5')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /retry|rewind|edit/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Show earlier' }));
    expect(await screen.findByText('first question')).toBeTruthy();
    const dividers = [...document.querySelectorAll('[data-continuation-divider]')].map((el) => el.textContent);
    expect(dividers).toEqual(['Switched to Claude Code CLI · sonnet', 'Switched to Codex · gpt-5']);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Show earlier' })).toBeNull());
  });

  it('marks a deleted earlier segment', async () => {
    mocks.getSessionDetails.mockResolvedValue(null);
    render(<ContinuationSegments continuationOf={{ sessionId: 'gone', at }} currentLabel="Codex" />);
    expect(await screen.findByText('Earlier part deleted')).toBeTruthy();
  });
});
