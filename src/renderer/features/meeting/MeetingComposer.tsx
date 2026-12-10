import { useCallback, useMemo, useRef, useState } from 'react';
import { AtIcon, CloseIcon, HelperIcon, SendIcon, TeamIcon } from '@/components/icons';

import ConfirmDialog from '@/components/ConfirmDialog';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import {
  expandMeetingMentions,
  extractTextShortcutMentions,
  MEETING_ALL_MENTION_TOKEN,
  MEETING_ASSISTANT_MENTION_TOKEN,
  MEETING_DISPATCH_CONFIRM_THRESHOLD,
  type MeetingRosterEmployee,
  type MeetingTeamDirectoryEntry,
} from '../../../shared/meetingMentions';
import type { MeetingMentionTarget } from '../../../shared/types/meeting';

export interface MeetingComposerProps {
  employees: readonly MeetingRosterEmployee[];
  teams: readonly MeetingTeamDirectoryEntry[];
  sending?: boolean;
  onSend: (payload: {
    clientRequestId: string;
    text: string;
    mentions: MeetingMentionTarget[];
  }) => Promise<void> | void;
}

function targetKey(target: MeetingMentionTarget): string {
  switch (target.kind) {
    case 'all_leaders':
      return 'all_leaders';
    case 'assistant':
      return 'assistant';
    case 'employee':
      return `employee:${target.employeeId}`;
    case 'session':
      return `session:${target.sessionId}`;
  }
}

function targetLabel(target: MeetingMentionTarget): string {
  switch (target.kind) {
    case 'all_leaders':
      return MEETING_ALL_MENTION_TOKEN;
    case 'assistant':
      return MEETING_ASSISTANT_MENTION_TOKEN;
    case 'employee':
    case 'session':
      return `@${target.displayName}`;
  }
}

export function MeetingComposer({
  employees,
  teams,
  sending = false,
  onSend,
}: MeetingComposerProps) {
  const [text, setText] = useState('');
  const [selectedMentions, setSelectedMentions] = useState<MeetingMentionTarget[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{
    clientRequestId: string;
    text: string;
    mentions: MeetingMentionTarget[];
    targetCount: number;
  } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const visibleTeams = useMemo(
    () => teams.filter((team) => !team.archived && team.visible !== false),
    [teams],
  );

  const activeTeamId = selectedTeamId && visibleTeams.some((t) => t.agentId === selectedTeamId)
    ? selectedTeamId
    : (visibleTeams[0]?.agentId ?? null);

  const employeesInActiveTeam = useMemo(() => {
    const q = pickerQuery.trim().toLocaleLowerCase();
    if (q) {
      return employees.filter(
        (emp) =>
          emp.name.toLocaleLowerCase().includes(q)
          || (emp.roleTitle?.toLocaleLowerCase().includes(q) ?? false),
      );
    }
    if (!activeTeamId) return employees;
    return employees.filter((emp) => emp.teamAgentId === activeTeamId);
  }, [activeTeamId, employees, pickerQuery]);

  const addMention = useCallback((mention: MeetingMentionTarget) => {
    const key = targetKey(mention);
    setSelectedMentions((prev) =>
      prev.some((item) => targetKey(item) === key) ? prev : [...prev, mention],
    );
    const token = targetLabel(mention);
    setText((prev) => {
      const cleaned = prev.replace(/@[^\s@]*$/u, '');
      const sep = cleaned.length > 0 && !cleaned.endsWith(' ') ? ' ' : '';
      return `${cleaned}${sep}${token} `;
    });
    setPickerOpen(false);
    setPickerQuery('');
    textareaRef.current?.focus();
  }, []);

  const removeMention = useCallback((key: string) => {
    setSelectedMentions((prev) => prev.filter((item) => targetKey(item) !== key));
  }, []);

  const commitSend = useCallback(
    async (payload: { clientRequestId: string; text: string; mentions: MeetingMentionTarget[] }) => {
      setText('');
      setSelectedMentions([]);
      setPickerOpen(false);
      setPendingConfirm(null);
      await onSend(payload);
    },
    [onSend],
  );

  const handleSubmit = useCallback(() => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    const combinedMentions = [
      ...selectedMentions,
      ...extractTextShortcutMentions(trimmed),
    ];
    const expanded = expandMeetingMentions(combinedMentions, employees, visibleTeams);
    const clientRequestId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `meeting-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    if (expanded.targets.length >= MEETING_DISPATCH_CONFIRM_THRESHOLD) {
      setPendingConfirm({
        clientRequestId,
        text: trimmed,
        mentions: combinedMentions,
        targetCount: expanded.targets.length,
      });
      return;
    }

    void commitSend({
      clientRequestId,
      text: trimmed,
      mentions: combinedMentions,
    });
  }, [commitSend, employees, selectedMentions, sending, text, visibleTeams]);

  const handleChange = useCallback((value: string) => {
    setText(value);
    const match = value.match(/(?:^|\s)@([^\s@]*)$/u);
    if (match) {
      setPickerOpen(true);
      setPickerQuery(match[1] ?? '');
    } else {
      setPickerOpen(false);
      setPickerQuery('');
    }
  }, []);

  const teamNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const team of teams) map.set(team.agentId, team.name);
    return map;
  }, [teams]);

  return (
    <div className="relative border-t border-[var(--line)] bg-[var(--paper)] px-4 py-3">
      {pickerOpen && (
        <div
          className="absolute bottom-full left-4 right-4 mb-2 max-h-64 overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-lg"
          data-testid="meeting-mention-picker"
        >
          <div className="flex items-center gap-1 border-b border-[var(--line)] px-2 py-1.5">
            <button
              type="button"
              onClick={() => addMention({ kind: 'all_leaders', displayName: '所有人' })}
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium text-[var(--ink)] hover:bg-[var(--paper-inset)]"
              data-testid="mention-option-all"
            >
              <TeamIcon className="h-3.5 w-3.5" />
              {MEETING_ALL_MENTION_TOKEN}
            </button>
            <button
              type="button"
              onClick={() => addMention({ kind: 'assistant', displayName: '会议助理' })}
              className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium text-[var(--ink)] hover:bg-[var(--paper-inset)]"
              data-testid="mention-option-assistant"
            >
              <HelperIcon className="h-3.5 w-3.5" />
              {MEETING_ASSISTANT_MENTION_TOKEN}
            </button>
          </div>
          <div className="grid max-h-48 grid-cols-12 divide-x divide-[var(--line)]">
            {!pickerQuery.trim() && (
              <div className="col-span-4 overflow-y-auto py-1">
                {visibleTeams.map((team) => (
                  <button
                    key={team.agentId}
                    type="button"
                    onClick={() => setSelectedTeamId(team.agentId)}
                    className={`flex w-full items-center px-3 py-1.5 text-left text-xs ${
                      activeTeamId === team.agentId
                        ? 'bg-[var(--paper-inset)] font-medium text-[var(--ink)]'
                        : 'text-[var(--ink-muted)] hover:bg-[var(--paper-inset)]'
                    }`}
                  >
                    <span className="truncate">{team.name}</span>
                  </button>
                ))}
              </div>
            )}
            <div className={`${pickerQuery.trim() ? 'col-span-12' : 'col-span-8'} overflow-y-auto py-1`}>
              {employeesInActiveTeam.map((emp) => (
                <button
                  key={emp.id}
                  type="button"
                  onClick={() =>
                    addMention({
                      kind: 'employee',
                      employeeId: emp.id,
                      displayName: emp.name,
                      teamAgentId: emp.teamAgentId,
                      teamName: teamNameMap.get(emp.teamAgentId),
                    })
                  }
                  className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs hover:bg-[var(--paper-inset)]"
                  data-testid={`mention-option-employee-${emp.id}`}
                >
                  <span className="truncate font-medium text-[var(--ink)]">{emp.name}</span>
                  {emp.roleTitle && (
                    <span className="shrink-0 text-xs text-[var(--ink-muted)]">{emp.roleTitle}</span>
                  )}
                </button>
              ))}
              {employeesInActiveTeam.length === 0 && (
                <div className="px-3 py-2 text-xs text-[var(--ink-muted)]">无匹配智能体</div>
              )}
            </div>
          </div>
        </div>
      )}

      {selectedMentions.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1.5" data-testid="meeting-selected-mentions">
          {selectedMentions.map((mention) => {
            const key = targetKey(mention);
            return (
              <span
                key={key}
                className="inline-flex items-center gap-1 rounded-full bg-[var(--paper-inset)] px-2.5 py-0.5 text-xs text-[var(--ink)]"
              >
                <span>{targetLabel(mention)}</span>
                <button
                  type="button"
                  aria-label={`移除 ${targetLabel(mention)}`}
                  onClick={() => removeMention(key)}
                  className="text-[var(--ink-muted)] hover:text-[var(--ink)]"
                >
                  <CloseIcon className="h-3 w-3" />
                </button>
              </span>
            );
          })}
        </div>
      )}

      <div className="flex items-end gap-2">
        <button
          type="button"
          onClick={() => setPickerOpen((prev) => !prev)}
          aria-label="提及智能体"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--line)] text-[var(--ink-muted)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
          data-testid="meeting-mention-button"
        >
          <AtIcon className="h-4 w-4" />
        </button>
        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          disabled={sending}
          placeholder="@智能体 / @所有人 / @会议助理"
          onChange={(e) => handleChange(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposingEvent(e.nativeEvent)) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              handleSubmit();
            } else if (e.key === 'Escape' && pickerOpen) {
              e.preventDefault();
              setPickerOpen(false);
            }
          }}
          className="max-h-36 min-h-[36px] flex-1 resize-none rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-2 text-sm text-[var(--ink)] focus:border-[var(--accent)] focus:outline-none"
          data-testid="meeting-input"
        />
        <button
          type="button"
          disabled={!text.trim() || sending}
          onClick={handleSubmit}
          aria-label="发送"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--accent)] text-[var(--on-accent)] disabled:opacity-40"
          data-testid="meeting-send-button"
        >
          <SendIcon className="h-4 w-4" />
        </button>
      </div>

      {pendingConfirm && (
        <ConfirmDialog
          title="发送确认"
          message={`将向 ${pendingConfirm.targetCount} 位智能体发送消息`}
          confirmText="发送"
          cancelText="取消"
          disableEnterShortcut
          onConfirm={() => {
            void commitSend({
              clientRequestId: pendingConfirm.clientRequestId,
              text: pendingConfirm.text,
              mentions: pendingConfirm.mentions,
            });
          }}
          onCancel={() => setPendingConfirm(null)}
        />
      )}
    </div>
  );
}
