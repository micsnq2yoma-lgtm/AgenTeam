import { useContext, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon } from '@/components/icons';
import Markdown from '@/components/Markdown';
import { AsyncQuestionContext } from '@/context/AsyncQuestionContext';
import {
  asyncQuestionReplyKey,
  extractAsyncQuestionAnswerText,
  sameAsyncQuestionReply,
  type AsyncQuestionReply,
  type AsyncQuestionSet,
} from '../../shared/asyncUserQuestions';

function Question({ reply, question }: { reply: AsyncQuestionReply; question: AsyncQuestionSet['questions'][number] }) {
  const { t } = useTranslation('chat');
  const actions = useContext(AsyncQuestionContext);
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const answered = actions?.answered.some(item => sameAsyncQuestionReply(item, reply)) ?? false;
  const queued = actions?.queued.some(item => sameAsyncQuestionReply(item, reply)) ?? false;
  const disabled = !actions || actions.disabled || answered || queued || submitting;

  const submittedAnswer = answered
    ? extractAsyncQuestionAnswerText(question.title, actions?.answeredContent?.get(asyncQuestionReplyKey(reply)))
    : undefined;
  const matchedOptionIndex = submittedAnswer !== undefined && question.options
    ? question.options.findIndex(option => option.trim() === submittedAnswer)
    : -1;
  const hasCustomSubmittedAnswer = answered && submittedAnswer !== undefined && matchedOptionIndex === -1;

  const send = async (answer: string) => {
    if (disabled || submittingRef.current || !actions) return;
    submittingRef.current = true;
    setSubmitting(true);
    setFailed(false);
    try {
      setFailed(!await actions.onReply(reply, `${question.title}\n\n${answer}`));
    } catch {
      setFailed(true);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const stateAttr = answered ? 'answered' : queued ? 'queued' : submitting ? 'sending' : failed ? 'failed' : 'pending';

  return (
    <fieldset
      data-question-state={stateAttr}
      className={`min-w-0 space-y-3 rounded-xl border p-4 transition-colors ${
        answered
          ? 'border-[var(--success)]/30 bg-[var(--paper-inset)]/60'
          : 'border-[var(--line)] bg-[var(--bg-surface)]'
      }`}
      disabled={disabled}
    >
      <div className="flex items-start justify-between gap-3">
        <div className={`ai-message-content min-w-0 flex-1 ${answered ? 'text-[var(--ink-secondary)]' : 'text-[var(--ink)]'}`}>
          <Markdown>{question.title}</Markdown>
        </div>
        {answered && (
          <span
            role="status"
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--success-bg)] px-2.5 py-0.5 text-xs font-medium text-[var(--success)]"
          >
            <CheckIcon className="size-3" />
            {t('asyncQuestion.answered')}
          </span>
        )}
      </div>

      {answered ? (
        <div className="space-y-2.5">
          {question.options && question.options.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {question.options.map((option, index) => {
                const isSelected = index === matchedOptionIndex;
                return (
                  <button
                    key={index}
                    type="button"
                    disabled
                    aria-pressed={isSelected}
                    data-selected={isSelected ? 'true' : 'false'}
                    className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors disabled:cursor-default ${
                      isSelected
                        ? 'border-[var(--success)]/45 bg-[var(--success-bg)]/80 font-medium text-[var(--success)]'
                        : 'border-[var(--line-subtle)] bg-transparent text-[var(--ink-subtle)] opacity-55'
                    }`}
                  >
                    {isSelected && (
                      <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-[var(--success)] text-[var(--on-success)]">
                        <CheckIcon className="size-2.5" />
                      </span>
                    )}
                    <span>{option}</span>
                  </button>
                );
              })}
            </div>
          )}

          {hasCustomSubmittedAnswer && (
            <div
              data-testid="async-question-submitted-answer"
              className="rounded-lg border border-[var(--success)]/30 bg-[var(--paper-elevated)] px-3 py-2.5"
            >
              <div className="mb-1 flex items-center gap-1.5 text-xs font-medium text-[var(--success)]">
                <CheckIcon className="size-3" />
                <span>{t('asyncQuestion.submittedAnswer')}</span>
              </div>
              <div className="whitespace-pre-wrap break-words text-sm text-[var(--ink)]">
                {submittedAnswer}
              </div>
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            {question.options?.map((option, index) => (
              <button
                key={index}
                type="button"
                onClick={() => void send(option)}
                className="rounded-lg border border-[var(--line)] px-3 py-2 text-left text-sm text-[var(--ink)] hover:bg-[var(--hover-bg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)] disabled:cursor-default disabled:opacity-50"
              >
                {option}
              </button>
            ))}
            <button
              type="button"
              onClick={() => actions?.onCompose(reply, question.title)}
              className="rounded-lg px-3 py-2 text-sm text-[var(--accent)] hover:bg-[var(--hover-bg)] disabled:cursor-default disabled:opacity-50"
            >
              {t('asyncQuestion.compose')}
            </button>
          </div>
          {(queued || submitting || failed) && (
            <div
              role="status"
              className={`text-xs ${failed ? 'text-[var(--error)]' : 'text-[var(--ink-muted)]'}`}
            >
              {queued ? t('asyncQuestion.queued') : submitting ? t('asyncQuestion.sending') : t('asyncQuestion.failed')}
            </div>
          )}
        </>
      )}
    </fieldset>
  );
}

export default function AsyncQuestionCard({ questions }: { questions: AsyncQuestionSet }) {
  return <div className="w-full space-y-3 py-2">
    {questions.questions.map((question, index) => <Question key={`${questions.id}:${index}`} reply={{ questionId: questions.id, questionIndex: index }} question={question} />)}
  </div>;
}

export function AsyncQuestionComposerTarget({ title, onCancel }: { title: string; onCancel: () => void }) {
  const { t } = useTranslation('chat');
  return <div className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs text-[var(--ink-muted)]">
    <span className="min-w-0 flex-1 truncate" title={title}>{t('asyncQuestion.replyingTo', { title })}</span>
    <button type="button" className="shrink-0 text-[var(--accent)]" onClick={onCancel}>{t('asyncQuestion.cancel')}</button>
  </div>;
}
