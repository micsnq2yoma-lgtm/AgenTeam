import type { AskUserQuestion } from "../../shared/types/askUserQuestion";

/**
 * Some runtimes express a single multiple-choice question as TWO fields in the
 * native form protocol: the choice field plus a free-form companion such as
 *
 *   q1        title = <question text>   oneOf = [...]
 *   q1_other  title = "Other"           description = "Optional free-form
 *                                       answer to: <question text>"
 *
 * (Antigravity's `ask_question`, and MCP elicitation forms that reuse the
 * convention.) Rendering both fields as separate steps doubles the page count
 * and strands "Other" on its own page. Pair them back into ONE question with
 * `allowCustom: true` for display; the runtime's decoder still writes the
 * original two protocol fields.
 */
const OTHER_QUESTION_PREFIX = /^\s*Optional\s+free-form\s+answer\s+to\s*:\s*/i;
const OTHER_ID_SUFFIX = "_other";

function normalizedText(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function isFreeFormQuestion(question: AskUserQuestion): boolean {
  return question.options.length === 0 && question.allowCustom !== false;
}

/** A free-form-only field that represents the "Other" half of a paired question. */
export function isPairedOtherQuestion(question: AskUserQuestion): boolean {
  if (!isFreeFormQuestion(question)) return false;
  if (normalizedText(question.header).toLowerCase() === "other") return true;
  if (OTHER_QUESTION_PREFIX.test(question.question)) return true;
  return question.id?.endsWith(OTHER_ID_SUFFIX) ?? false;
}

function findBaseIndex(
  other: AskUserQuestion,
  otherIndex: number,
  questions: AskUserQuestion[],
): number | undefined {
  // Strongest signal: `<baseId>_other` next to a choice-bearing `<baseId>`.
  if (other.id?.endsWith(OTHER_ID_SUFFIX)) {
    const baseId = other.id.slice(0, -OTHER_ID_SUFFIX.length);
    if (baseId) {
      const byId = questions.findIndex(
        (candidate) => candidate.id === baseId && candidate.options.length > 0,
      );
      if (byId >= 0) return byId;
    }
  }
  // Secondary signal: the companion description quotes the base question.
  if (OTHER_QUESTION_PREFIX.test(other.question)) {
    const target = normalizedText(
      other.question.replace(OTHER_QUESTION_PREFIX, ""),
    );
    if (target) {
      for (let index = otherIndex - 1; index >= 0; index -= 1) {
        const candidate = questions[index];
        if (candidate.options.length === 0) continue;
        if (
          normalizedText(candidate.question) === target ||
          normalizedText(candidate.header) === target
        ) {
          return index;
        }
      }
    }
    // Last resort: the nearest preceding choice question. Only trusted because
    // the "Optional free-form answer to:" wording is emitted for that purpose.
    for (let index = otherIndex - 1; index >= 0; index -= 1) {
      if (questions[index].options.length > 0) return index;
    }
  }
  return undefined;
}

export interface MergedAskUserQuestions {
  /** Questions to display: paired Other fields folded into their base. */
  questions: AskUserQuestion[];
  /** Display question id -> upstream free-form field id. */
  otherIdByQuestionId: Map<string, string>;
  /** Upstream free-form field ids that were folded away. */
  mergedOtherIds: Set<string>;
}

/**
 * Fold paired `Other` free-form fields into the question they belong to.
 *
 * Only questions carrying explicit ids can be paired (answers are keyed by id).
 * Every unpaired question is returned untouched.
 */
export function mergePairedOtherQuestions(
  questions: AskUserQuestion[],
): MergedAskUserQuestions {
  const consumed = new Set<number>();
  const otherIdByQuestionId = new Map<string, string>();
  const mergedOtherIds = new Set<string>();

  questions.forEach((question, index) => {
    if (!isPairedOtherQuestion(question)) return;
    if (!question.id) return;
    const baseIndex = findBaseIndex(question, index, questions);
    if (baseIndex === undefined) return;
    const base = questions[baseIndex];
    if (!base.id) return;
    consumed.add(index);
    otherIdByQuestionId.set(base.id, question.id);
    mergedOtherIds.add(question.id);
  });

  const merged = questions
    .filter((_, index) => !consumed.has(index))
    .map((question) =>
      question.id && otherIdByQuestionId.has(question.id)
        ? { ...question, allowCustom: true }
        : question,
    );

  return { questions: merged, otherIdByQuestionId, mergedOtherIds };
}
