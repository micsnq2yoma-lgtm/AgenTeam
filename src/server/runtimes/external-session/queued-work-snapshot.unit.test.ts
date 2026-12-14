import { describe, expect, it, vi } from 'vitest';
import { NO_CHANNEL_DELIVERY } from '../../session-core/channel-delivery';
import type { ExternalRuntimeConfigSnapshot } from '../types';
import type { ExternalSendContext } from './types';
import type { SessionMessage } from '../../types/session';

async function loadFreshQueueOwner() {
  vi.resetModules();
  return await import('./operation-queue');
}

const context: ExternalSendContext = {
  sessionId: 'session-1',
  workspacePath: '/workspace',
  scenario: { type: 'desktop' },
  channelDelivery: NO_CHANNEL_DELIVERY,
};
const runtimeConfig: ExternalRuntimeConfigSnapshot = { model: 'model-a', permissionMode: 'default' };
let seq = 0;
function userMessage(text: string): SessionMessage {
  return { id: `user-${seq++}`, role: 'user', content: text, timestamp: '2026-12-14T00:00:00.000Z' };
}

describe('getExternalQueuedWorkSnapshot', () => {
  it('captures full queued message text and queue ids in order', async () => {
    const queue = await loadFreshQueueOwner();
    queue.enqueueExternalMessageOperation({
      text: 'full external queued text one', queueId: 'xq-one', userMessage: userMessage('full external queued text one'), context, runtimeConfig,
    });
    queue.enqueueExternalMessageOperation({
      text: 'full external queued text two', queueId: 'xq-two', userMessage: userMessage('full external queued text two'), context, runtimeConfig,
    });
    expect(queue.getExternalQueuedWorkSnapshot()).toEqual([
      { queueId: 'xq-one', runtimeQueue: 'external', preview: 'full external queued text one', payload: { text: 'full external queued text one' } },
      { queueId: 'xq-two', runtimeQueue: 'external', preview: 'full external queued text two', payload: { text: 'full external queued text two' } },
    ]);
  });
});
