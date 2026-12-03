import type { SessionDeleteFailureReason, SessionOwnerBlocker } from '@/api/tauriClient';

export function isSessionOwnerBlocker(reason: SessionDeleteFailureReason): reason is SessionOwnerBlocker {
    return ['channel', 'task', 'goal', 'active', 'companion', 'tab'].includes(reason);
}
