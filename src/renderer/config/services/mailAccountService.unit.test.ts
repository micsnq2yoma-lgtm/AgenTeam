import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { authorizeMailTask, prepareMailTaskAuthorization } from './mailAccountService';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

describe('desktop mail consent IPC', () => {
  it('forwards the challenge and requires an explicit attachment opt-in', async () => {
    await prepareMailTaskAuthorization('scheduled');
    expect(invoke).toHaveBeenCalledWith('cmd_mail_prepare_task_authorization', { taskId: 'scheduled' });
    await authorizeMailTask('scheduled', 'issued');
    expect(invoke).toHaveBeenCalledWith('cmd_mail_authorize_task', {
      taskId: 'scheduled', confirmationNonce: 'issued', allowSafeAttachments: false,
    });
    await authorizeMailTask('scheduled', 'new', true);
    expect(invoke).toHaveBeenLastCalledWith('cmd_mail_authorize_task', {
      taskId: 'scheduled', confirmationNonce: 'new', allowSafeAttachments: true,
    });
  });
});
