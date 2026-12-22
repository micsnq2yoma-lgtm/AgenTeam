import { expect, it, vi } from 'vitest';
import { matterArtifact } from './matterClient';
import type { MatterRecord } from '../../shared/types/matter';

const { ipc, send } = vi.hoisted(() => ({ ipc: vi.fn(), send: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc }));
vi.mock('@/api/apiFetch', () => ({ apiFetch: send }));

it('dispatches only host-selected rework and reports rejected delivery', async () => {
  const row = { id: 'm', revision: 2 } as MatterRecord;
  const payload = { comments: [{ body: 'revise' }], sha256: 'hash', version: 1 };
  ipc.mockResolvedValue({ dispatch: { toSessionId: 'owner', messageId: 'request', payload } });
  send.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, delivered: true }) });
  await matterArtifact(row, { op: 'rework' }, 'edit');
  expect(send).toHaveBeenCalledWith('/api/admin/session/send', expect.objectContaining({
    body: JSON.stringify({ matterDecision: true, toSessionId: 'owner', messageId: 'request',
      replyBack: false, prompt: 'edit\n' + JSON.stringify(payload) }),
  }));
  send.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, delivered: false }) });
  await expect(matterArtifact(row, { op: 'rework' }, 'edit')).rejects.toThrow('Missing receipt');
});
