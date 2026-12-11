import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import Markdown from '@/components/Markdown';
import { getSessionDetails, type SessionMetadata } from '@/api/sessionClient';
import { extractAssistantText } from '@/utils/sessionExport';
import { parseLeadingSystemReminder } from '../../../shared/systemReminder';
import {
  MAX_CONTINUATION_SEGMENTS,
  type SessionContinuationOf,
} from '../../../shared/sessionContinuation';
import { RUNTIME_DISPLAY_NAMES, type RuntimeType } from '../../../shared/types/runtime';

interface SegmentMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
}

interface Segment {
  id: string;
  label: string;
  messages: SegmentMessage[];
  continuationOf?: SessionContinuationOf;
}

type LoadState = 'loading' | 'idle' | 'missing' | 'failed';

/** "Codex · gpt-5" — what the user picked for that segment. */
export function continuationSegmentLabel(
  meta: Pick<SessionMetadata, 'runtime' | 'model'> | null | undefined,
): string {
  const runtime = (meta?.runtime ?? 'builtin') as RuntimeType;
  const model = meta?.model?.trim();
  if (runtime === 'builtin') return model || RUNTIME_DISPLAY_NAMES.builtin;
  const name = RUNTIME_DISPLAY_NAMES[runtime] ?? runtime;
  return model ? `${name} · ${model}` : name;
}

function visibleMessages(messages: readonly { id: string; role: string; content: string }[]): SegmentMessage[] {
  const out: SegmentMessage[] = [];
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const text = message.role === 'assistant'
      ? extractAssistantText(message.content)
      : parseLeadingSystemReminder(message.content).visibleText || (
        parseLeadingSystemReminder(message.content).hasReminder ? '' : message.content
      );
    if (text.trim()) out.push({ id: message.id, role: message.role, text });
  }
  return out;
}

function Divider({ label }: { label: string }) {
  return (
    <div className="my-4 flex items-center gap-3 text-xs text-[var(--ink-muted)]" data-continuation-divider="">
      <span className="h-px flex-1 bg-[var(--line)]" />
      <span>{label}</span>
      <span className="h-px flex-1 bg-[var(--line)]" />
    </div>
  );
}

/**
 * Earlier segments of a cross-Runtime continuation chain, read-only, above
 * the live transcript. Predecessors have no Session Sidecar here, so their
 * persisted transcript is read through the Global Sidecar. Nothing is written.
 */
function ContinuationSegments({
  continuationOf,
  currentLabel,
}: {
  continuationOf: SessionContinuationOf;
  currentLabel: string;
}) {
  const { t } = useTranslation('chat');
  const [segments, setSegments] = useState<Segment[]>([]);
  const [state, setState] = useState<LoadState>('loading');
  const generationRef = useRef(0);

  // Resolves in a callback so state only changes when the external read settles.
  const loadSegment = useCallback((sessionId: string, generation: number) => {
    void getSessionDetails(sessionId).then(
      (data) => {
        if (generation !== generationRef.current) return;
        if (!data) {
          setState('missing');
          return;
        }
        setSegments((prev) => [
          ...prev,
          {
            id: data.id,
            label: continuationSegmentLabel(data),
            messages: visibleMessages(data.messages),
            continuationOf: data.continuationOf,
          },
        ]);
        setState('idle');
      },
      () => {
        if (generation === generationRef.current) setState('failed');
      },
    );
  }, []);

  useEffect(() => {
    // Parent keys this component by the chain predecessor, so state starts fresh.
    loadSegment(continuationOf.sessionId, ++generationRef.current);
  }, [continuationOf.sessionId, loadSegment]);

  const oldest = segments[segments.length - 1];
  const canLoadEarlier =
    state === 'idle' &&
    !!oldest?.continuationOf &&
    segments.length < MAX_CONTINUATION_SEGMENTS &&
    !segments.some((segment) => segment.id === oldest.continuationOf?.sessionId);

  // Oldest first; each segment is followed by the divider naming what came next.
  const ordered = [...segments].reverse();
  return (
    <div className="pt-4" data-continuation-segments="">
      {canLoadEarlier && (
        <div className="mb-2 flex justify-center">
          <button
            type="button"
            onClick={() => {
              setState('loading');
              loadSegment(oldest.continuationOf!.sessionId, generationRef.current);
            }}
            className="rounded-md px-2 py-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
          >
            {t('continuation.loadEarlier')}
          </button>
        </div>
      )}
      {state === 'missing' && <Divider label={t('continuation.previousDeleted')} />}
      {state === 'failed' && <Divider label={t('continuation.loadFailed')} />}
      {ordered.map((segment, index) => (
        <section key={segment.id} className="opacity-80" data-continuation-segment={segment.id}>
          <ol className="flex flex-col gap-3">
            {segment.messages.map((message) => (
              <li key={message.id} data-role={message.role}>
                <p className="mb-1 text-xs font-medium text-[var(--ink-muted)]">
                  {message.role === 'user' ? t('readOnlyHistory.user') : t('readOnlyHistory.assistant')}
                </p>
                <div className="text-sm text-[var(--ink)]">
                  <Markdown preserveNewlines={message.role === 'user'}>{message.text}</Markdown>
                </div>
              </li>
            ))}
          </ol>
          <Divider
            label={t('continuation.switchedTo', {
              target: ordered[index + 1]?.label ?? currentLabel,
            })}
          />
        </section>
      ))}
      {state === 'loading' && segments.length === 0 && (
        <p className="py-2 text-center text-xs text-[var(--ink-muted)]">{t('readOnlyHistory.loading')}</p>
      )}
    </div>
  );
}

export default memo(ContinuationSegments);
