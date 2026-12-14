import { beforeEach, describe, expect, it } from 'vitest';
import { NO_CHANNEL_DELIVERY } from '../session-core/channel-delivery';
import {
  beginPromotedItem,
  getBuiltinQueuedWorkSnapshot,
  pushMessage,
  pushPendingMidTurn,
  pushTurnBoundary,
  resetQueueForTest,
} from './queue';
import type { MessageQueueItem } from './types';

function queueItem(
  id: string,
  text: string,
  surfacedUserMessageId?: string,
  attachments?: MessageQueueItem['attachments'],
): MessageQueueItem {
  return {
    id,
    message: { role: 'user', content: [{ type: 'text', text }] },
    messageText: text,
    wasQueued: true,
    resolve: () => undefined,
    channelDelivery: NO_CHANNEL_DELIVERY,
    ...(attachments ? { attachments } : {}),
    ...(surfacedUserMessageId ? { surfacedUserMessageId } : {}),
  };
}

describe('getBuiltinQueuedWorkSnapshot', () => {
  beforeEach(() => resetQueueForTest());

  it('captures full payloads and stable queue ids from every builtin pending queue', () => {
    pushMessage(queueItem('q-msg', 'full message text that exceeds preview', 'surfaced-duplicate'));
    pushMessage(queueItem('q-visible', 'first visible pending prompt'));
    const source = queueItem('q-source', 'mid text');
    pushPendingMidTurn({
      queueId: 'q-mid',
      userMessage: { id: 'u-mid', role: 'user', content: 'mid text', timestamp: '2026-12-14T00:00:00Z' } as never,
      sourceItem: source,
    });
    pushTurnBoundary({ queueId: 'q-boundary', ready: true, messageText: 'boundary raw text', sourceItem: source });

    expect(getBuiltinQueuedWorkSnapshot()).toEqual([
      { queueId: 'q-visible', runtimeQueue: 'builtin', preview: 'first visible pending prompt', payload: { text: 'first visible pending prompt' } },
      { queueId: 'q-mid', runtimeQueue: 'builtin', preview: 'mid text', payload: { text: 'mid text' } },
      { queueId: 'q-boundary', runtimeQueue: 'builtin', preview: 'boundary raw text', payload: { text: 'boundary raw text' } },
    ]);
  });

  it('preserves attachment-only queued messages and full attachment refs', () => {
    pushMessage(queueItem('q-att', '', undefined, [{
      id: 'att-1',
      name: 'diagram.png',
      size: 2048,
      mimeType: 'image/png',
      relativePath: 'attachments/diagram.png',
      isImage: true,
    }]));

    expect(getBuiltinQueuedWorkSnapshot()).toEqual([{
      queueId: 'q-att',
      runtimeQueue: 'builtin',
      preview: 'diagram.png',
      payload: {
        text: '',
        attachments: [{
          id: 'att-1',
          name: 'diagram.png',
          mimeType: 'image/png',
          sizeBytes: 2048,
          relativePath: 'attachments/diagram.png',
          isImage: true,
        }],
      },
    }]);
  });

  it('keeps promoted in-flight items in the snapshot until the running turn takes over', () => {
    beginPromotedItem(queueItem('q-promoted', 'promoted prompt'));

    expect(getBuiltinQueuedWorkSnapshot()).toEqual([{
      queueId: 'q-promoted',
      runtimeQueue: 'builtin',
      preview: 'promoted prompt',
      payload: { text: 'promoted prompt' },
    }]);
  });
});
