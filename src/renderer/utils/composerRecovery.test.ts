import { describe, expect, it, vi } from 'vitest';
import type { QueuedMessageInfo } from '@/types/queue';
import { cancelAndRestoreQueuedMessage, shouldRollbackRewind } from './composerRecovery';
import { shouldRestoreFailedDraftToComposer } from './dispatchFailedRecovery';

const image = { id: 'mine', preview: 'local', file: new File([], 'mine.png') };
const reply = { questionId: 'q', questionIndex: 0 };
const draft = { sessionId: 's', title: 'Where?', reply };
const queued: QueuedMessageInfo = {
  queueId: 'id', timestamp: 1, text: 'Where?\n\nBeach', asyncQuestionReply: reply,
  images: [{ id: 'queued', name: 'q.png', preview: 'data:image/png;base64,AA==' }],
  agentMentions: [{
    agent: {
      selector: 'agent', name: 'Agent', isLocal: true, deviceId: null, deviceName: null,
      platform: null, description: null, source: null,
    },
    authGeneration: 1, principalId: null, networkId: null,
  }],
  primaryContext: { kind: 'provider-handoff', input: { previousSessionId: 'old', visibleUserMessage: 'hello' } },
};

function setup(text = '', images: typeof image[] = []) {
  const input = {
    getCurrentValue: vi.fn(() => text), getImages: () => images,
    setValue: vi.fn(), setImages: vi.fn(),
  };
  const args = {
    queueId: queued.queueId, queuedMsg: queued, cancelledSessionId: 's',
    sourceContents: [[{ type: 'text', asyncQuestions: { id: 'q', questions: [{ title: 'Where?', options: null }] } }]],
    cancelQueuedMessage: vi.fn<(id: string) => Promise<string | null>>().mockResolvedValue(queued.text),
    sessionIdRef: { current: 's' }, chatInputRef: { current: input },
    setQuestionDraft: vi.fn(), captureQuestionDraft: vi.fn((): typeof draft | null => null),
  };
  function expectPreserved() {
    expect(args.cancelQueuedMessage).toHaveBeenCalledWith('id');
    expect(input.setValue).not.toHaveBeenCalled();
    expect(input.setImages).not.toHaveBeenCalled();
    expect(args.setQuestionDraft).not.toHaveBeenCalled();
  }
  return { args, input, expectPreserved };
}

describe('queue cancellation', () => {
  it('cancels a plain message while preserving typed text', async () => {
    const { args, expectPreserved } = setup('mine');
    args.queuedMsg = { queueId: 'id', timestamp: 1, text: 'plain' };
    args.cancelQueuedMessage.mockResolvedValue('plain');
    await cancelAndRestoreQueuedMessage(args);
    expectPreserved();
  });
  it('preserves an attachment-only draft', async () => {
    const { args, expectPreserved } = setup('', [image]);
    await cancelAndRestoreQueuedMessage(args);
    expectPreserved();
  });
  it('does not inject a queued answer or image into typed text', async () => {
    const { args, expectPreserved } = setup('mine');
    await cancelAndRestoreQueuedMessage(args);
    expectPreserved();
  });
  it('reads text after cancellation resolves', async () => {
    const { args, input, expectPreserved } = setup();
    const pending = cancelAndRestoreQueuedMessage(args);
    input.getCurrentValue.mockReturnValue('new');
    await pending;
    expectPreserved();
  });
  it('preserves a newly selected question even without text', async () => {
    const { args, expectPreserved } = setup();
    const pending = cancelAndRestoreQueuedMessage(args);
    args.captureQuestionDraft.mockReturnValue(draft);
    await pending;
    expectPreserved();
  });
  it('does not restore into another session', async () => {
    const { args, expectPreserved } = setup();
    const pending = cancelAndRestoreQueuedMessage(args);
    args.sessionIdRef.current = 'other';
    await pending;
    expectPreserved();
  });
  it('leaves the composer alone for stale or rejected cancellations', async () => {
    const { args, expectPreserved } = setup();
    args.cancelQueuedMessage.mockResolvedValue(null);
    await cancelAndRestoreQueuedMessage(args);
    expectPreserved();
  });
  it.each(['', ' \t '])('restores the complete answer into %j', async text => {
    const { args, input } = setup(text);
    await cancelAndRestoreQueuedMessage(args);
    expect(input.setValue).toHaveBeenCalledWith('Beach', {
      agentMentions: queued.agentMentions, primaryContext: queued.primaryContext,
    });
    expect(input.setImages).toHaveBeenCalledWith([expect.objectContaining(queued.images![0])]);
    expect(args.setQuestionDraft).toHaveBeenCalledWith(draft);
  });
});

it('keeps a question-only draft on dispatch failure', () => {
  expect(shouldRestoreFailedDraftToComposer('', 0, true)).toBe(false);
});

it('rolls back only an unchanged optimistic rewind', () => {
  expect(shouldRollbackRewind('old', 'old', [image], [image], true)).toBe(true);
  expect(shouldRollbackRewind('edit', 'old', [], [], true)).toBe(false);
  expect(shouldRollbackRewind('old', 'old', [{ ...image, id: 'new' }], [image], true)).toBe(false);
  expect(shouldRollbackRewind('old', 'old', [], [], false)).toBe(false);
});
