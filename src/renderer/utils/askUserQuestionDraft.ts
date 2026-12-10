/**
 * Per-request drafts for the AskUserQuestion card.
 *
 * Switching tabs/sessions unmounts the card, so selections and free text held
 * in component state used to vanish when the user came back to the same
 * pending question. Drafts live at module scope keyed by requestId and are
 * cleared when the question is submitted, cancelled, or expires.
 *
 * Bounded LRU: at most MAX_QUESTION_DRAFTS entries survive.
 */
export interface AskUserQuestionDraft {
  currentIndex: number;
  answers: Record<number, string[]>;
  customInputs: Record<number, string>;
}

export const MAX_QUESTION_DRAFTS = 20;

const drafts = new Map<string, AskUserQuestionDraft>();

function cloneDraft(draft: AskUserQuestionDraft): AskUserQuestionDraft {
  return {
    currentIndex: draft.currentIndex,
    answers: Object.fromEntries(
      Object.entries(draft.answers).map(([key, value]) => [Number(key), [...value]]),
    ),
    customInputs: { ...draft.customInputs },
  };
}

/** Read (and refresh) the draft for a request, if one exists. */
export function readAskUserQuestionDraft(
  requestId: string,
): AskUserQuestionDraft | undefined {
  const draft = drafts.get(requestId);
  if (!draft) return undefined;
  // Refresh insertion order so the LRU keeps active drafts.
  drafts.delete(requestId);
  drafts.set(requestId, draft);
  return cloneDraft(draft);
}

/** Persist a draft, evicting the least recently used one past the cap. */
export function saveAskUserQuestionDraft(
  requestId: string,
  draft: AskUserQuestionDraft,
): void {
  if (!requestId) return;
  drafts.delete(requestId);
  drafts.set(requestId, cloneDraft(draft));
  while (drafts.size > MAX_QUESTION_DRAFTS) {
    const oldest = drafts.keys().next().value;
    if (oldest === undefined) break;
    drafts.delete(oldest);
  }
}

/** Drop a request's draft after it is submitted, cancelled, or expires. */
export function clearAskUserQuestionDraft(requestId: string): void {
  if (requestId) drafts.delete(requestId);
}

/** Test hook. */
export function resetAskUserQuestionDraftsForTests(): void {
  drafts.clear();
}
