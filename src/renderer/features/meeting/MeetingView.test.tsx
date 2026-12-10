import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { buildMeetingAssistantContextReminder } from '../../../shared/systemReminder';
import { MeetingView } from './MeetingView';

const TEAMS = [
  { agentId: 'team-1', name: '核心研发' },
  { agentId: 'team-2', name: '产品设计' },
];

const EMPLOYEES = [
  { id: 'e1', teamAgentId: 'team-1', name: '研发负责人', roleTitle: '项目负责人', activeSessionId: 's1' },
  { id: 'e2', teamAgentId: 'team-1', name: '智能体一号', roleTitle: '后端开发', activeSessionId: 's2' },
  { id: 'e3', teamAgentId: 'team-2', name: '设计负责人', roleTitle: '项目负责人', activeSessionId: 's3' },
  { id: 'e4', teamAgentId: 'team-2', name: '测试负责人', roleTitle: '项目负责人', activeSessionId: 's4' },
  { id: 'e5', teamAgentId: 'team-2', name: '运维负责人', roleTitle: '项目负责人', activeSessionId: 's5' },
  { id: 'e6', teamAgentId: 'team-2', name: '安全负责人', roleTitle: '项目负责人', activeSessionId: 's6' },
];

describe('MeetingView', () => {
  it('hides pure MEETING_CONTEXT triggers, renders dispatch states, and jumps to speaker session', () => {
    const onOpenSession = vi.fn();
    const hiddenReminder = buildMeetingAssistantContextReminder({
      entries: [],
      userRequest: '@会议助理 总结',
    });

    render(
      <MeetingView
        messages={[
          {
            id: 'u1',
            role: 'user',
            content: '@研发负责人 查下日志',
            timestamp: '2026-12-09T10:00:00Z',
            meetingMeta: {
              kind: 'user-message',
              clientRequestId: 'c1',
              dispatches: [
                {
                  requestEventId: 'r1',
                  targetType: 'employee',
                  employeeId: 'e1',
                  displayName: '研发负责人',
                  targetSessionId: 's1',
                  status: 'queued',
                  updatedAt: '2026-12-09T10:00:00Z',
                },
              ],
            },
          },
          {
            id: 'u-hidden',
            role: 'user',
            content: hiddenReminder,
            timestamp: '2026-12-09T10:00:01Z',
          },
          {
            id: 'a1',
            role: 'assistant',
            content: '日志正常，无异常报错。',
            timestamp: '2026-12-09T10:01:00Z',
            meetingMeta: {
              kind: 'agent-reply',
              speakerType: 'employee',
              employeeId: 'e1',
              teamName: '核心研发',
              speakerName: '研发负责人',
              sourceSessionId: 's1',
              eventId: 'ev1',
              status: 'ok',
            },
          },
        ]}
        employees={EMPLOYEES}
        teams={TEAMS}
        runningSessionIds={new Set(['s1'])}
        onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
        onOpenSession={onOpenSession}
      />,
    );

    // Pure hidden reminder is NOT rendered as a second user bubble.
    expect(screen.getAllByTestId('meeting-user-message')).toHaveLength(1);
    // Running session derives "处理中" badge.
    expect(screen.getByText(/处理中/)).toBeTruthy();
    // Agent reply renders speaker attribution and jump action.
    expect(screen.getByTestId('meeting-agent-reply')).toBeTruthy();
    fireEvent.click(screen.getByTestId('meeting-jump-session'));
    expect(onOpenSession).toHaveBeenCalledWith('s1');
  });

  it('shows @所有人 and @会议助理 in mention picker and confirms when targets >= 5', () => {
    const onSendRequest = vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }));

    render(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={onSendRequest}
      />,
    );

    fireEvent.click(screen.getByTestId('meeting-mention-button'));
    expect(screen.getByTestId('mention-option-all')).toBeTruthy();
    expect(screen.getByTestId('mention-option-assistant')).toBeTruthy();

    // Select @所有人 (5 leaders in EMPLOYEES -> triggers confirmation dialog).
    fireEvent.click(screen.getByTestId('mention-option-all'));
    fireEvent.click(screen.getByTestId('meeting-send-button'));

    expect(screen.getByText('将向 5 位智能体发送消息')).toBeTruthy();
    expect(onSendRequest).not.toHaveBeenCalled();

    const sendButtons = screen.getAllByRole('button', { name: '发送' });
    fireEvent.click(sendButtons[sendButtons.length - 1]!);
    expect(onSendRequest).toHaveBeenCalledTimes(1);
  });
});
