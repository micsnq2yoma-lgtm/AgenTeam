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

  it('preserves attachment-only queued messages with image and non-image refs', async () => {
    const queue = await loadFreshQueueOwner();
    const withAttachments: SessionMessage = {
      ...userMessage(''),
      attachments: [
        { id: 'img-1', name: 'shot.png', mimeType: 'image/png', path: 'attachments/shot.png' },
        { id: 'doc-1', name: 'notes.pdf', mimeType: 'application/pdf', path: 'attachments/notes.pdf' },
      ],
    };
    queue.enqueueExternalMessageOperation({
      text: '',
      queueId: 'xq-att',
      userMessage: withAttachments,
      images: [{ kind: 'attachment_ref', id: 'img-1', name: 'shot.png', mimeType: 'image/png', relativePath: 'attachments/shot.png', sizeBytes: 512 }],
      context,
      runtimeConfig,
    });
    expect(queue.getExternalQueuedWorkSnapshot()).toEqual([{
      queueId: 'xq-att',
      runtimeQueue: 'external',
      preview: 'shot.png, notes.pdf',
      payload: {
        text: '',
        attachments: [
          {
            id: 'img-1',
            name: 'shot.png',
            mimeType: 'image/png',
            sizeBytes: 512,
            relativePath: 'attachments/shot.png',
            isImage: true,
          },
          {
            id: 'doc-1',
            name: 'notes.pdf',
            mimeType: 'application/pdf',
            relativePath: 'attachments/notes.pdf',
            isImage: false,
          },
        ],
      },
    }]);
  });
});
