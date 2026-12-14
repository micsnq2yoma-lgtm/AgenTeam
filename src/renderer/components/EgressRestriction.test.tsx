import { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { CUSTOM_EVENTS } from '../../shared/constants';
import {
  EgressRestrictionGate,
  EgressRestrictionSettings,
  useEgressRestrictionEnabled,
  useEgressSendBlocked,
} from './EgressRestriction';

const native = vi.hoisted(() => ({
  invoke: vi.fn(),
  changed: undefined as undefined | (() => Promise<void>),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));
vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: async (_event: string, onChange: () => Promise<void>) => { native.changed = onChange; },
}));

const disabled = { enabled: false, expectedIp: '', observedIp: null, state: 'disabled' };
const checking = { enabled: true, expectedIp: '203.0.113.9', observedIp: null, state: 'checking' };
const mismatched = { enabled: true, expectedIp: '203.0.113.9', observedIp: '198.51.100.7', state: 'mismatch' };
const unavailable = { enabled: true, expectedIp: '203.0.113.9', observedIp: null, state: 'unavailable' };
const matched = { ...mismatched, observedIp: mismatched.expectedIp, state: 'matched' };
const suspect = { ...matched, state: 'suspect' };

beforeEach(async () => {
  native.invoke.mockReset();
  native.changed = undefined;
  await i18n.changeLanguage('en-US');
});
afterEach(cleanup);

describe('useEgressRestrictionEnabled fail-closed behavior', () => {
  it('returns true when rendered outside a RestrictionContext provider', () => {
    function Probe() {
      const enabled = useEgressRestrictionEnabled();
      return <span data-testid="restricted">{String(enabled)}</span>;
    }
    render(<Probe />);
    expect(screen.getByTestId('restricted').textContent).toBe('true');
  });
});

describe('egress restriction non-modal top banner and send gating (ISS-021 4A)', () => {
  it('renders amber top banner during checking/suspect while keeping workspace mounted and drafts intact', async () => {
    let mounts = 0;
    function DraftEditor() {
      const [draft, setDraft] = useState('');
      const sendBlocked = useEgressSendBlocked();
      useEffect(() => {
        mounts += 1;
      }, []);
      return (
        <div>
          <p>Loaded chat history</p>
          <input
            aria-label="Draft composer"
            value={draft}
            onChange={event => setDraft(event.target.value)}
          />
          <button type="button" disabled={sendBlocked}>Send</button>
        </div>
      );
    }

    let status: typeof matched | typeof checking | typeof suspect = checking;
    native.invoke.mockImplementation(async () => status);
    const { container } = render(<EgressRestrictionGate><DraftEditor /></EgressRestrictionGate>);

    await waitFor(() => {
      const banner = container.querySelector('[data-egress-banner="warning"]');
      expect(banner).not.toBeNull();
    });
    expect(screen.getByText('Loaded chat history')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    const editor = screen.getByLabelText('Draft composer');
    fireEvent.change(editor, { target: { value: 'unsent draft text' } });
    expect(mounts).toBe(1);

    status = suspect;
    await act(async () => native.changed?.());
    expect(container.querySelector('[data-egress-banner="warning"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByLabelText('Draft composer')).toHaveProperty('value', 'unsent draft text');
    expect(mounts).toBe(1);

    status = matched;
    await act(async () => native.changed?.());
    expect(container.querySelector('[data-egress-banner]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled();
    expect(screen.getByLabelText('Draft composer')).toHaveProperty('value', 'unsent draft text');
    expect(mounts).toBe(1);
  });

  it('renders red top banner with Retry and Network settings actions on mismatch/unavailable while keeping workspace readable', async () => {
    let status: typeof mismatched | typeof unavailable | typeof matched = mismatched;
    native.invoke.mockImplementation(async () => status);

    const openSettingsSpy = vi.fn();
    window.addEventListener(CUSTOM_EVENTS.OPEN_SETTINGS, openSettingsSpy as EventListener);

    try {
      function SendProbe() {
        const sendBlocked = useEgressSendBlocked();
        return (
          <div>
            <span>History paragraph</span>
            <button type="button" disabled={sendBlocked}>Send now</button>
          </div>
        );
      }

      const { container } = render(<EgressRestrictionGate><SendProbe /></EgressRestrictionGate>);

      await waitFor(() => {
        expect(container.querySelector('[data-egress-banner="error"]')).not.toBeNull();
      });
      const banner = container.querySelector('[data-egress-banner="error"]') as HTMLElement;
      expect(banner.textContent).toContain('198.51.100.7');
      expect(screen.getByText('History paragraph')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send now' })).toBeDisabled();

      // Click Retry -> invokes cmd_recheck_egress_restriction
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(native.invoke).toHaveBeenCalledWith('cmd_recheck_egress_restriction'));

      // Click Network settings -> dispatches OPEN_SETTINGS { section: 'proxy' }
      fireEvent.click(screen.getByRole('button', { name: 'Network settings' }));
      expect(openSettingsSpy).toHaveBeenCalledTimes(1);
      const evt = openSettingsSpy.mock.calls[0][0] as CustomEvent<{ section?: string }>;
      expect(evt.detail?.section).toBe('proxy');

      // Transition to unavailable keeps red banner & workspace mounted
      status = unavailable;
      await act(async () => native.changed?.());
      expect(container.querySelector('[data-egress-banner="error"]')).not.toBeNull();
      expect(screen.getByText('History paragraph')).toBeInTheDocument();

      // Transition to matched clears banner and re-enables send
      status = matched;
      await act(async () => native.changed?.());
      expect(container.querySelector('[data-egress-banner]')).toBeNull();
      expect(screen.getByRole('button', { name: 'Send now' })).not.toBeDisabled();
    } finally {
      window.removeEventListener(CUSTOM_EVENTS.OPEN_SETTINGS, openSettingsSpy as EventListener);
    }
  });

  it('allows toggling restriction inside settings while workspace stays mounted', async () => {
    let current: typeof disabled | typeof mismatched = disabled;
    native.invoke.mockImplementation(async (command, args) => {
      if (command === 'cmd_set_egress_restriction') current = args.enabled ? mismatched : disabled;
      return current;
    });
    const { container } = render(<EgressRestrictionGate>Workspace<EgressRestrictionSettings /></EgressRestrictionGate>);
    const input = await screen.findByRole('textbox', { name: 'Allowed public IP' });
    fireEvent.click(screen.getByRole('switch'));
    expect(screen.getByRole('alert').textContent).toContain('single public IPv4 or IPv6');
    fireEvent.change(input, { target: { value: ' 203.0.113.9 ' } });
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(container.querySelector('[data-egress-banner="error"]')).not.toBeNull());
    expect(screen.getByText('Workspace')).toBeInTheDocument();
    expect(native.invoke).toHaveBeenCalledWith('cmd_set_egress_restriction', { enabled: true, expectedIp: '203.0.113.9' });
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(container.querySelector('[data-egress-banner]')).toBeNull());
    expect(native.invoke).toHaveBeenCalledWith('cmd_set_egress_restriction', { enabled: false, expectedIp: '203.0.113.9' });
  });

  it('keeps a recovery-only window in recovery while the native shell is restarting', async () => {
    native.invoke.mockResolvedValue(matched);
    render(<EgressRestrictionGate recoveryOnly>Workspace</EgressRestrictionGate>);
    await screen.findByRole('heading', { name: 'Reopening AgenTeam…' });
    expect(screen.queryByText('Workspace')).toBeNull();
  });

  it('does not mount business content in recovery-only mode during suspect state', async () => {
    native.invoke.mockResolvedValue(suspect);
    render(<EgressRestrictionGate recoveryOnly>Workspace</EgressRestrictionGate>);
    await screen.findByRole('heading', { name: 'AgenTeam is locked' });
    expect(screen.queryByText('Workspace')).toBeNull();
  });

  it('ignores a late allowed snapshot after a newer lock reaches an auxiliary window', async () => {
    let finishInitialRead!: (status: typeof matched) => void;
    native.invoke.mockImplementationOnce(() => new Promise(resolve => { finishInitialRead = resolve; }))
      .mockResolvedValue(mismatched);
    render(<EgressRestrictionGate auxiliary>Companion</EgressRestrictionGate>);
    await waitFor(() => expect(native.invoke).toHaveBeenCalled());
    await act(async () => native.changed?.());
    await act(async () => finishInitialRead(matched));
    expect(screen.queryByText('Companion')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
