import { useTranslation } from 'react-i18next';
import { CheckIcon, HelpBubbleIcon, XCircleIcon } from '@/components/icons';
import type { ToolUseSimple } from '@/types/chat';
import type { AskUserQuestion } from '../../../shared/types/askUserQuestion';

export type AskUserQuestionToolStatus = 'answered' | 'pending' | 'cancelled';

export interface ParsedAskUserQuestionItem {
  key: string;
  header?: string;
  question: string;
  options: string[];
  multiSelect: boolean;
  selectedOptions: string[];
  customAnswer?: string;
}

export interface ParsedAskUserQuestionToolState {
  status: AskUserQuestionToolStatus;
  items: ParsedAskUserQuestionItem[];
  rawFallback?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseQuestions(input: unknown): AskUserQuestion[] {
  if (!isRecord(input) || !Array.isArray(input.questions)) return [];
  const parsed: AskUserQuestion[] = [];
  for (const raw of input.questions) {
    if (!isRecord(raw) || typeof raw.question !== 'string' || !raw.question.trim()) continue;
    const rawOptions = Array.isArray(raw.options) ? raw.options : [];
    const options = rawOptions
      .filter((opt): opt is Record<string, unknown> => isRecord(opt) && typeof opt.label === 'string')
      .map(opt => ({
        label: opt.label as string,
        description: typeof opt.description === 'string' ? opt.description : '',
      }));
    parsed.push({
      id: typeof raw.id === 'string' ? raw.id : undefined,
      question: raw.question,
      header: typeof raw.header === 'string' ? raw.header : '',
      options,
      multiSelect: raw.multiSelect === true,
    });
  }
  return parsed;
}

function unescapeQuoted(value: string): string {
  return value.replace(/\\(["\\])/g, '$1');
}

function parseQuotedAnswerPairs(resultText: string): Record<string, string> {
  const answers: Record<string, string> = {};
  // Matches SDK format: `"Question text"="Answer text"` (separated by `, ` or newlines)
  const pairRegex = /"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"/g;
  let match: RegExpExecArray | null;
  while ((match = pairRegex.exec(resultText)) !== null) {
    const key = unescapeQuoted(match[1]);
    const val = unescapeQuoted(match[2]);
    if (key) answers[key] = val;
  }
  return answers;
}

function normalizeAnswerValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (Array.isArray(value)) {
    const joined = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).join(', ');
    return joined || undefined;
  }
  if (isRecord(value)) {
    if (Array.isArray(value.answers)) return normalizeAnswerValue(value.answers);
    const parts: string[] = [];
    if (Array.isArray(value.selected)) {
      parts.push(...value.selected.filter((item): item is string => typeof item === 'string' && item.trim().length > 0));
    }
    if (typeof value.custom === 'string' && value.custom.trim()) {
      parts.push(value.custom.trim());
    }
    return parts.length > 0 ? parts.join(', ') : undefined;
  }
  return undefined;
}

function parseResultAnswers(result: string | undefined): Record<string, string> {
  if (!result || !result.trim()) return {};
  const trimmed = result.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        const source = isRecord(parsed.answers) ? parsed.answers : parsed;
        const answers: Record<string, string> = {};
        for (const [k, v] of Object.entries(source)) {
          const normalized = normalizeAnswerValue(v);
          if (normalized !== undefined) answers[k] = normalized;
        }
        if (Object.keys(answers).length > 0) return answers;
      }
    } catch {
      // Fall through to text parser
    }
  }
  return parseQuotedAnswerPairs(trimmed);
}

function isCancelledOrUnansweredResult(result: string | undefined): boolean {
  if (!result) return false;
  const lower = result.toLowerCase();
  return (
    lower.includes('did not answer') ||
    lower.includes('user cancelled') ||
    lower.includes('user canceled') ||
    lower.includes('user declined') ||
    lower.includes('question cancelled') ||
    lower.includes('question canceled')
  );
}

/**
 * Split a comma-joined answer string against known option labels (which may
 * themselves contain commas) so multi-select options and free-text answers are
 * separated cleanly.
 */
function resolveSelectedAndCustom(
  rawAnswer: string | undefined,
  optionLabels: string[],
  multiSelect: boolean,
): { selectedOptions: string[]; customAnswer?: string } {
  if (!rawAnswer || !rawAnswer.trim()) return { selectedOptions: [] };
  const trimmed = rawAnswer.trim();

  // Direct exact match against a single option label
  const exactMatch = optionLabels.find(label => label.trim() === trimmed);
  if (exactMatch) {
    return { selectedOptions: [exactMatch] };
  }

  if (multiSelect && optionLabels.length > 0) {
    // Greedily consume matching option labels from the front (handles option labels with commas)
    let remaining = trimmed;
    const selected: string[] = [];
    const customParts: string[] = [];
    const sortedLabels = [...optionLabels].sort((a, b) => b.length - a.length);

    while (remaining.length > 0) {
      const matched = sortedLabels.find(label => {
        if (!remaining.startsWith(label)) return false;
        const nextChar = remaining[label.length];
        return nextChar === undefined || nextChar === ',';
      });
      if (matched) {
        selected.push(matched);
        remaining = remaining.slice(matched.length).replace(/^\s*,\s*/, '');
      } else {
        const commaIdx = remaining.indexOf(',');
        if (commaIdx === -1) {
          customParts.push(remaining.trim());
          remaining = '';
        } else {
          customParts.push(remaining.slice(0, commaIdx).trim());
          remaining = remaining.slice(commaIdx + 1).trim();
        }
      }
    }
    const custom = customParts.filter(Boolean).join(', ') || undefined;
    return { selectedOptions: selected, customAnswer: custom };
  }

  return { selectedOptions: [], customAnswer: trimmed };
}

export function parseAskUserQuestionToolState(tool: ToolUseSimple): ParsedAskUserQuestionToolState {
  const input = isRecord(tool.parsedInput) ? tool.parsedInput : undefined;
  const questions = parseQuestions(input);

  const inputAnswers: Record<string, string> = {};
  if (input && isRecord(input.answers)) {
    for (const [k, v] of Object.entries(input.answers)) {
      const normalized = normalizeAnswerValue(v);
      if (normalized !== undefined) inputAnswers[k] = normalized;
    }
  }
  const resultAnswers = parseResultAnswers(tool.result);
  const mergedAnswers: Record<string, string> = { ...inputAnswers, ...resultAnswers };

  const hasResult = tool.result !== undefined;
  const cancelled =
    Boolean(tool.isError || tool.isFailed || tool.isStopped) ||
    isCancelledOrUnansweredResult(tool.result);

  let status: AskUserQuestionToolStatus;
  if (cancelled) {
    status = 'cancelled';
  } else if (hasResult || Object.keys(mergedAnswers).length > 0) {
    status = 'answered';
  } else {
    status = 'pending';
  }

  const items: ParsedAskUserQuestionItem[] = questions.map((q, idx) => {
    const rawAnswer =
      status === 'answered'
        ? (mergedAnswers[q.question] ??
            (q.id ? mergedAnswers[q.id] : undefined) ??
            mergedAnswers[String(idx)] ??
            (q.header ? mergedAnswers[q.header] : undefined))
        : undefined;
    const optionLabels = q.options.map(option => option.label);
    const { selectedOptions, customAnswer } = resolveSelectedAndCustom(
      rawAnswer,
      optionLabels,
      q.multiSelect,
    );
    return {
      key: q.id ?? `${idx}:${q.question}`,
      header: q.header || undefined,
      question: q.question,
      options: optionLabels,
      multiSelect: q.multiSelect,
      selectedOptions,
      customAnswer,
    };
  });

  const hasAnyStructuredAnswer = items.some(
    item => item.selectedOptions.length > 0 || Boolean(item.customAnswer),
  );
  const rawFallback =
    status === 'answered' && !hasAnyStructuredAnswer && tool.result?.trim()
      ? tool.result.trim()
      : undefined;

  return { status, items, rawFallback };
}

export function getAskUserQuestionSummaryAnswer(tool: ToolUseSimple): string | null {
  const parsed = parseAskUserQuestionToolState(tool);
  if (parsed.status !== 'answered') return null;
  for (const item of parsed.items) {
    const parts = [...item.selectedOptions, ...(item.customAnswer ? [item.customAnswer] : [])];
    if (parts.length > 0) return parts.join(' / ');
  }
  return null;
}

export default function AskUserQuestionTool({ tool }: { tool: ToolUseSimple }) {
  const { t } = useTranslation('chat');
  const { status, items, rawFallback } = parseAskUserQuestionToolState(tool);

  const isAnswered = status === 'answered';
  const isCancelled = status === 'cancelled';

  return (
    <div
      data-question-tool-state={status}
      className={`space-y-3 rounded-xl border p-3.5 ${
        isAnswered
          ? 'border-[var(--success)]/30 bg-[var(--paper-inset)]/60'
          : isCancelled
            ? 'border-[var(--line)] bg-[var(--paper-inset)]/40'
            : 'border-[var(--line)] bg-[var(--paper-elevated)]'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-medium text-[var(--ink-secondary)]">
          <HelpBubbleIcon className="size-3.5 text-[var(--accent)]" />
          <span>{t('shell.askQuestion.cardTitle')}</span>
        </div>
        {isAnswered ? (
          <span
            role="status"
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--success-bg)] px-2.5 py-0.5 text-xs font-medium text-[var(--success)]"
          >
            <CheckIcon className="size-3" />
            {t('shell.askQuestion.answeredBadge')}
          </span>
        ) : isCancelled ? (
          <span
            role="status"
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--paper-inset)] px-2.5 py-0.5 text-xs font-medium text-[var(--ink-muted)]"
          >
            <XCircleIcon className="size-3" />
            {t('shell.askQuestion.cancelledBadge')}
          </span>
        ) : (
          <span
            role="status"
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent)]/12 px-2.5 py-0.5 text-xs font-medium text-[var(--accent)]"
          >
            {t('shell.askQuestion.pendingBadge')}
          </span>
        )}
      </div>

      {items.length > 0 && (
        <div className="space-y-2.5">
          {items.map((item, idx) => (
            <div
              key={item.key}
              className="space-y-2 rounded-lg border border-[var(--line-subtle)] bg-[var(--paper-elevated)]/80 px-3 py-2.5"
            >
              <div className="flex items-start gap-2">
                {item.header && (
                  <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
                    {item.header}
                  </span>
                )}
                <div className="min-w-0 flex-1 text-sm font-medium text-[var(--ink)]">
                  {items.length > 1 ? `${idx + 1}. ${item.question}` : item.question}
                </div>
              </div>

              {item.options.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {item.options.map(option => {
                    const isSelected = isAnswered && item.selectedOptions.includes(option);
                    return (
                      <span
                        key={option}
                        data-selected={isSelected ? 'true' : 'false'}
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs ${
                          isSelected
                            ? 'border-[var(--success)]/45 bg-[var(--success-bg)]/80 font-medium text-[var(--success)]'
                            : isAnswered
                              ? 'border-[var(--line-subtle)] bg-transparent text-[var(--ink-subtle)] opacity-55'
                              : 'border-[var(--line-subtle)] bg-[var(--paper)] text-[var(--ink-secondary)]'
                        }`}
                      >
                        {isSelected && <CheckIcon className="size-3 shrink-0" />}
                        <span>{option}</span>
                      </span>
                    );
                  })}
                </div>
              )}

              {isAnswered && item.customAnswer && (
                <div className="rounded-md border border-[var(--success)]/30 bg-[var(--paper)] px-2.5 py-2">
                  <div className="mb-0.5 flex items-center gap-1 text-xs font-medium text-[var(--success)]">
                    <CheckIcon className="size-3" />
                    <span>{t('shell.askQuestion.submittedAnswer')}</span>
                  </div>
                  <div className="whitespace-pre-wrap break-words text-sm text-[var(--ink)]">
                    {item.customAnswer}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {rawFallback && (
        <div className="whitespace-pre-wrap break-words rounded-lg border border-[var(--success)]/25 bg-[var(--paper-elevated)] px-3 py-2 text-sm text-[var(--ink)]">
          {rawFallback}
        </div>
      )}

      {isCancelled && tool.result && (
        <div className="whitespace-pre-wrap break-words text-xs text-[var(--ink-muted)]">
          {tool.result}
        </div>
      )}
    </div>
  );
}
