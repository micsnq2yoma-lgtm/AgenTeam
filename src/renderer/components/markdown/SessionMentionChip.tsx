import { Fragment, memo, useMemo } from 'react';

import { HelperIcon } from '@/components/icons';
import { useConfigDataOptional } from '@/config/useConfigData';
import {
  useSessionMentionMeta,
  type SessionMentionTeamHint,
} from '@/utils/sessionMentionMeta';
import { findSessionMentions } from '../../../shared/sessionMentions';

interface SessionMentionChipProps {
  sessionId: string;
  compact?: boolean;
}

/**
 * Inline pill representing an `@Session-id:<id>` Agent mention inside message
 * bubbles and queued message previews. Displays a standard Agent icon + resolved
 * Agent name (with Team · Name tooltip) while keeping underlying storage/wire
 * payloads untouched.
 */
export const SessionMentionChip = memo(function SessionMentionChip({
  sessionId,
  compact = false,
}: SessionMentionChipProps) {
  const configData = useConfigDataOptional();
  const projects = configData?.projects;
  const teamHints = useMemo<SessionMentionTeamHint[] | undefined>(() => {
    if (!projects?.length) return undefined;
    return projects.map((project) => ({
      agentId: project.agentId,
      path: project.path,
      name: (project.displayName || project.name || '').trim() || project.path,
    }));
  }, [projects]);

  const meta = useSessionMentionMeta(sessionId, teamHints);
  const tooltip = meta.teamName ? `${meta.teamName} · ${meta.name}` : meta.name;

  return (
    <span
      data-session-mention={sessionId}
      data-mention-kind="agent"
      data-mention-source={meta.source}
      title={tooltip}
      className={`inline-flex max-w-full items-center gap-1 align-baseline rounded-md border border-[var(--accent)]/25 bg-[var(--accent)]/10 font-medium text-[var(--accent)] select-text ${
        compact
          ? 'px-1.5 py-0 text-xs leading-snug'
          : 'mx-0.5 px-1.5 py-0.5 text-sm leading-snug'
      }`}
    >
      <HelperIcon className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="truncate">{meta.name}</span>
    </span>
  );
});

/**
 * Render plain text containing `@Session-id:<id>` tokens (e.g. queued message
 * previews) with inline `SessionMentionChip` pills.
 */
export function SessionMentionInlineText({
  text,
  compact = true,
}: {
  text: string;
  compact?: boolean;
}) {
  const spans = useMemo(() => findSessionMentions(text), [text]);
  if (spans.length === 0) return <>{text}</>;

  const nodes: Array<{ key: string; node: React.ReactNode }> = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      nodes.push({
        key: `t-${cursor}`,
        node: text.slice(cursor, span.start),
      });
    }
    nodes.push({
      key: `m-${span.start}-${span.sessionId}`,
      node: <SessionMentionChip sessionId={span.sessionId} compact={compact} />,
    });
    cursor = span.end;
  }
  if (cursor < text.length) {
    nodes.push({
      key: `t-${cursor}`,
      node: text.slice(cursor),
    });
  }

  return (
    <>
      {nodes.map((item) => (
        <Fragment key={item.key}>{item.node}</Fragment>
      ))}
    </>
  );
}

export default SessionMentionChip;
