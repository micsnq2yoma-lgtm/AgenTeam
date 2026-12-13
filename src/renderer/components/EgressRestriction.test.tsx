import { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { EgressRestrictionGate, EgressRestrictionSettings } from './EgressRestriction';

const native = vi.hoisted(() => ({
  invoke: vi.fn(),
  changed: undefined as undefined | (() => Promise<void>),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));
vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: async (_event: string, onChange: () => Promise<void>) => { native.changed = onChange; },
}));

const disabled = { enabled: false, expectedIp: '', observedIp: null, state: 'disabled' };
const mismatched = { enabled: true, expectedIp: '203.0.113.9', observedIp: '198.51.100.7', state: 'mismatch' };
const matched = { ...mismatched, observedIp: mismatched.expectedIp, state: 'matched' };
const suspect = { ...matched, state: 'suspect' };

beforeEach(async () => {
  native.invoke.mockReset();
  native.changed = undefined;
  await i18n.changeLanguage('en-US');
});
afterEach(cleanup);

describe('egress restriction window admission', () => {
  it('keeps business content unmounted through cold start, mismatch and a failed status read', async () => {
    let status = mismatched;
    native.invoke.mockImplementation(async () => status);
    render(<EgressRestrictionGate>Workspace</EgressRestrictionGate>);
    expect(screen.queryByText('Workspace')).toBeNull();
    await screen.findByRole('heading', { name: 'AgenTeam is locked' });
    expect(screen.getByRole('status').textContent).toContain('198.51.100.7');
    expect(screen.getByLabelText('Allowed public IP')).toHaveProperty('value', '203.0.113.9');
    status = matched;
    await act(async () => native.changed?.());
    expect(screen.getByText('Workspace')).toBeDefined();
    native.invoke.mockRejectedValue(new Error('IPC unavailable'));
    await act(async () => native.changed?.());
    expect(screen.queryByText('Workspace')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('status could not be read');
    native.invoke.mockResolvedValue(disabled);
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await screen.findByText('Workspace');
  });

  it('applies a typed target with the proxy off and supports disable from a mismatch', async () => {
    let current: typeof disabled | typeof mismatched = disabled;
    native.invoke.mockImplementation(async (command, args) => {
      if (command === 'cmd_set_egress_restriction') current = args.enabled ? mismatched : disabled;
      return current;
    });
    render(<EgressRestrictionGate>Workspace<EgressRestrictionSettings /></EgressRestrictionGate>);
    const input = await screen.findByRole('textbox', { name: 'Allowed public IP' });
    fireEvent.click(screen.getByRole('switch'));
    expect(screen.getByRole('alert').textContent).toContain('single public IPv4 or IPv6');
    fireEvent.change(input, { target: { value: ' 203.0.113.9 ' } });
    fireEvent.click(screen.getByRole('switch'));
    await screen.findByRole('heading', { name: 'AgenTeam is locked' });
    expect(native.invoke).toHaveBeenCalledWith('cmd_set_egress_restriction', { enabled: true, expectedIp: '203.0.113.9' });
    fireEvent.click(screen.getByRole('switch'));
    await screen.findByText('Workspace');
    expect(native.invoke).toHaveBeenCalledWith('cmd_set_egress_restriction', { enabled: false, expectedIp: '203.0.113.9' });
  });

  it('keeps a recovery-only window in recovery while the native shell is restarting', async () => {
    native.invoke.mockResolvedValue(matched);
    render(<EgressRestrictionGate recoveryOnly>Workspace</EgressRestrictionGate>);
    await screen.findByRole('heading', { name: 'Reopening AgenTeam…' });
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

  it('keeps the editor draft during polling and reports native validation and probe failures', async () => {
    const noExit = { ...mismatched, state: 'unavailable', observedIp: null };
    native.invoke.mockImplementation(async command => {
      if (command === 'cmd_set_egress_restriction') throw 'invalid_expected_ip';
      return noExit;
    });
    render(<EgressRestrictionGate>Workspace</EgressRestrictionGate>);
    const input = await screen.findByRole('textbox', { name: 'Allowed public IP' });
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(native.invoke).toHaveBeenCalledWith('cmd_recheck_egress_restriction'));
    expect(screen.getByRole('status').textContent).toContain('could not be verified');
    fireEvent.change(input, { target: { value: 'invalid.test' } });
    await act(async () => native.changed?.());
    expect(input).toHaveProperty('value', 'invalid.test');
    fireEvent.click(screen.getByRole('button', { name: 'Save and check' }));
    expect((await screen.findByRole('alert')).textContent).toContain('single public IPv4 or IPv6');
  });

  it('shows the model verification hint only inside the settings card and not on the lock recovery view', async () => {
    await i18n.changeLanguage('zh-CN');
    const hintText = '限制模式下，官方 API 密钥会逐次请求核验出口；订阅、外部 CLI 和第三方服务在每轮对话开始前核验出口。出口变化后 AgenTeam 会立即锁定并停止模型进程。';

    let status: typeof mismatched | typeof matched = mismatched;
    native.invoke.mockImplementation(async () => status);
    render(<EgressRestrictionGate>Workspace<EgressRestrictionSettings /></EgressRestrictionGate>);

    await screen.findByRole('heading', { name: 'AgenTeam 已锁定' });
    expect(screen.queryByText(hintText)).toBeNull();

    status = matched;
    await act(async () => native.changed?.());
    await screen.findByText('Workspace');
    expect(screen.getAllByText(hintText)).toHaveLength(1);
  });

  it('keeps business content mounted without losing drafts during suspect recheck and locks on mismatch', async () => {
    let mounts = 0;
    function DraftEditor() {
      const [draft, setDraft] = useState('');
      useEffect(() => {
        mounts += 1;
      }, []);
      return (
        <input
          aria-label="Draft composer"
          value={draft}
          onChange={event => setDraft(event.target.value)}
        />
      );
    }

    let status: typeof matched | typeof suspect | typeof mismatched = matched;
    native.invoke.mockImplementation(async () => status);
    render(<EgressRestrictionGate><DraftEditor /></EgressRestrictionGate>);

    const editor = await screen.findByLabelText('Draft composer');
    fireEvent.change(editor, { target: { value: 'unsent draft text' } });
    expect(mounts).toBe(1);

    status = suspect;
    await act(async () => native.changed?.());
    expect(screen.getByRole('status').textContent).toContain('Rechecking public IP');
    expect(screen.getByLabelText('Draft composer')).toHaveProperty('value', 'unsent draft text');
    expect(mounts).toBe(1);

    status = matched;
    await act(async () => native.changed?.());
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByLabelText('Draft composer')).toHaveProperty('value', 'unsent draft text');
    expect(mounts).toBe(1);

    status = mismatched;
    await act(async () => native.changed?.());
    expect(screen.queryByLabelText('Draft composer')).toBeNull();
    await screen.findByRole('heading', { name: 'AgenTeam is locked' });
  });

  it('does not mount business content in recovery-only mode during suspect state', async () => {
    native.invoke.mockResolvedValue(suspect);
    render(<EgressRestrictionGate recoveryOnly>Workspace</EgressRestrictionGate>);
    await screen.findByRole('heading', { name: 'AgenTeam is locked' });
    expect(screen.queryByText('Workspace')).toBeNull();
  });
});
