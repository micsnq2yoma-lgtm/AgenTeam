import { expect, it } from 'vitest';
import { recoveryAnchor } from './recovery';
import type { SessionData } from '@/api/sessionClient';

it('rejects group history and only imports an actual desktop message', () => {
  const row = { id: 's', title: 'not a quote', messages: [
    { role: 'user', content: 'original', id: 'm', turnId: 't' },
  ] } as SessionData;
  expect(recoveryAnchor(row)).toMatchObject({ messageId: 'm', turnId: 't', quote: 'original' });
  expect(recoveryAnchor({ ...row, messages: [] })).toBeNull();
  expect(recoveryAnchor({ ...row, source: 'wechat_group' })).toBeNull();
  expect(recoveryAnchor({ ...row, origin: { kind: 'agent-channel', surface: 'channel_message', imGroup: true } } as SessionData)).toBeNull();
});
