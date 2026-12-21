import type { SessionEngine } from '../session-engine/types';
import type { AskUserQuestion, AskUserQuestionAnswers } from '../../shared/types/askUserQuestion';
import type { MatterRecord } from '../../shared/types/matter';
import { runE3MatterDecisionHook } from './e3-host-hook';

type Interaction = {
  requestId?: string;
  sessionId?: string;
  blocksRoot?: boolean;
  questions?: AskUserQuestion[];
  toolName?: string;
};

function singleQuestion(data: Interaction) {
  const q = data.questions?.[0];
  return data.questions?.length === 1 && q && !q.isSecret && !q.multiSelect ? q : null;
}

export function matterAnswers(data: Interaction, text: string): AskUserQuestionAnswers | null {
  const q = singleQuestion(data);
  if (!q || !text.trim()) return null;
  const selected = q.options?.some(option => option.label === text);
  if (!selected && q.allowCustom === false) return null;
  return { [q.id ?? '0']: selected ? { selected: [text] } : { selected: [], custom: text } };
}

export function pendingInteraction(engine: SessionEngine, type: string, id: string) {
  const snapshot = engine.getStreamReplaySnapshot({ includeHistory: false });
  return snapshot.pendingInteractiveRequests.find(row => row.type === type
    && (row.data as Interaction)?.requestId === id)?.data as Interaction | undefined;
}

export async function respondMatterQuestion(engine: SessionEngine, payload: {
  requestId: string; sessionId?: string; sourceTurnId?: string; sourceGeneration?: number; matterAnswer?: string;
}) {
  const data = pendingInteraction(engine, 'ask-user-question:request', payload.requestId);
  if (!data || !payload.sessionId || engine.getCurrentSessionContext().sessionId !== payload.sessionId
    || (data.sessionId && data.sessionId !== payload.sessionId)
    || !payload.sourceTurnId || payload.sourceTurnId !== engine.getExecutionTurnId()
    || payload.sourceGeneration !== Number(process.env.AGENTEAM_SIDECAR_GENERATION)) return 410;
  const answers = matterAnswers(data, payload.matterAnswer ?? '');
  if (!answers) return 409;
  return await engine.respondAskUserQuestion(payload.requestId, answers) ? 200 : 410;
}

// One delayed check per request. Never retain prompts, tool inputs or credentials in the timer.
export function observeMatterBlock(getEngine: () => SessionEngine, type: string, payload: unknown) {
  const requestId = (payload as Interaction)?.requestId;
  if (!requestId || (payload as Interaction).blocksRoot === false) return;
  const engine = getEngine();
  const origin = engine.getCurrentTurnOrigin?.();
  if (origin !== 'desktop' && origin !== 'im_private') return;
  const sessionId = engine.getCurrentSessionContext().sessionId;
  const turnId = engine.getExecutionTurnId();
  const generation = Number(process.env.AGENTEAM_SIDECAR_GENERATION);
  const matterGrant = engine.getActiveMatterGrant?.();
  if (!sessionId || !turnId || !Number.isSafeInteger(generation) || generation <= 0
    || (origin === 'im_private' && !matterGrant)) return;

  const current = () => {
    const live = getEngine();
    if (live.getCurrentTurnOrigin?.() !== origin || live.getExecutionTurnId() !== turnId
      || live.getCurrentSessionContext().sessionId !== sessionId || !live.getLiveSessionState().waitingForUser
      || live.getActiveMatterGrant?.() !== matterGrant) return;
    const data = pendingInteraction(live, type, requestId);
    if (data?.blocksRoot === false || (data?.sessionId && data.sessionId !== sessionId)) return;
    return data;
  };
  const check = async () => {
    if (!current()) return;
    const { handleMatter } = await import('../admin-api');
    const result = await handleMatter('list', {});
    if (!result.success || !Array.isArray(result.data)) return;
    const linked = (result.data as MatterRecord[]).filter(row => row.status === 'in_progress'
      && row.confidenceTier === 'confirmed' && row.sourceAnchor.sessionId === sessionId
      && row.sourceAnchor.channelKind === origin);
    const data = current();
    if (linked.length !== 1 || !data) return;
    const question = type === 'ask-user-question:request' ? singleQuestion(data) : null;
    await runE3MatterDecisionHook({
      channelKind: origin, matterGrant, sessionId, turnId, generation, requestId,
      activeMatterId: linked[0].id, activeMatterRevision: linked[0].revision,
      blockReason: 'turn_stalled_unresolved', requiresChat: !question,
      prompt: question?.question ?? data.toolName ?? '请回原会话处理',
      options: question?.options?.map(option => option.label),
    }, handleMatter);
  };
  setTimeout(() => { void check().catch(() => undefined); }, 60_000).unref();
}
