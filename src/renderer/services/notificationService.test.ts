import { expect, it, vi } from 'vitest';

import { invoke } from '@tauri-apps/api/core';
import { notifyAskUserQuestion, notifyPermissionRequest, notifyPlanModeRequest, setWindowVisible } from './notificationService';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('../utils/browserMock', () => ({ isTauriEnvironment: () => true }));

it('keeps distinct concurrent requests and drops replay of the same event', () => {
    setWindowVisible(false);
    const request = { sessionId: 'a', requestId: '1' };
    notifyPermissionRequest('read', request);
    notifyPermissionRequest('read', request);
    notifyPermissionRequest('read', { ...request, requestId: '2' });
    notifyAskUserQuestion(request);
    notifyPlanModeRequest(request);
    notifyAskUserQuestion({ ...request, sessionId: 'b' });
    expect(invoke).toHaveBeenCalledTimes(5);
});
