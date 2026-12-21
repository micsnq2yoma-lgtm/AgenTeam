import { expect, it, vi } from 'vitest';
import type { SessionEngine } from '../session-engine/types';
import { matterAnswers, respondMatterQuestion } from './runtime';
import { questionAnswersAsText } from '../../shared/types/askUserQuestion';

it.each(['native-key', undefined])('uses the live question key %s and structured option/custom fields', id => {
  const data = { requestId: 'req', questions: [{ id, question: 'Choose', header: '', multiSelect: false, options: [{ label: 'yes', description: '' }] }] };
  const key = id ?? '0';
  expect(matterAnswers(data, 'yes')).toEqual({ [key]: { selected: ['yes'] } });
  expect(questionAnswersAsText(matterAnswers(data, 'other')!)).toEqual({ [key]: 'other' });
  expect(matterAnswers({ ...data, questions: [...data.questions, ...data.questions] }, 'yes')).toBeNull();
});

it.each(['native-id', undefined])('dispatches the original request to the owning engine for %s', async id => {
  vi.stubEnv('AGENTEAM_SIDECAR_GENERATION', '7');
  const respond = vi.fn().mockResolvedValue(true);
  const engine = {
    getCurrentSessionContext: () => ({ sessionId: 's' }),
    getExecutionTurnId: () => 'turn-live',
    getStreamReplaySnapshot: () => ({ pendingInteractiveRequests: [{
      type: 'ask-user-question:request', data: { requestId: 'q', questions: [{ id, options: [{ label: 'yes' }] }] },
    }] }),
    respondAskUserQuestion: respond,
  } as unknown as SessionEngine;
  const { decision } = await import('../../shared/fixtures/matter-e3.json');
  const payload = { ...decision, sessionId: decision.sourceSessionId, matterAnswer: 'yes' };
  try {
    expect(await respondMatterQuestion(engine, { ...payload, sourceGeneration: 8 })).toBe(410);
    expect(await respondMatterQuestion(engine, { ...payload, sourceTurnId: 'other' })).toBe(410);
    expect(await respondMatterQuestion(engine, payload)).toBe(200);
    expect(respond).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith('q', { [id ?? '0']: { selected: ['yes'] } });
  } finally {
    vi.unstubAllEnvs();
  }
});
