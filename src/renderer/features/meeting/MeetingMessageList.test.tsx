import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

import {
  MeetingMessageList,
  formatMeetingInlineTime,
  formatMeetingTimeDivider,
  pickSpeakerAvatarTone,
  shouldGroupWithPrevious,
  shouldShowTimeDivider,
  type MeetingTimelineMessage,
} from './MeetingMessageList';
import { MeetingView } from './MeetingView';

describe('MeetingMessageList group-chat bubbles & avatars', () => {
  it('renders 38px court avatars for user, eunuch, and minister, and triggers @ mention on left avatar click', () => {
    const onMentionSpeaker = vi.fn();
    const now = new Date(2026, 11, 15, 10, 30, 0);

    render(
      <MeetingMessageList
        now={now}
        onMentionSpeaker={onMentionSpeaker}
        messages={[
          {
            id: 'u1',
            role: 'user',
            content: '请同步进展',
            timestamp: new Date(2026, 11, 15, 10, 0, 0).toISOString(),
          },
          {
            id: 'a-eunuch',
            role: 'assistant',
            content: '奴才这就汇总。',
            timestamp: new Date(2026, 11, 15, 10, 0, 20).toISOString(),
          },
          {
            id: 'a-minister',
            role: 'assistant',
            content: '核心研发已完成自测。',
            timestamp: new Date(2026, 11, 15, 10, 0, 40).toISOString(),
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
      />,
    );

    // User avatar on right
    const userAvatar = screen.getByTestId('meeting-user-avatar');
    expect(userAvatar).toHaveClass('meeting-avatar', 'meeting-avatar--emperor');
    expect(userAvatar.querySelector('img')?.getAttribute('alt')).toBe('皇上');

    // Left avatars: eunuch & minister
    const speakerAvatars = screen.getAllByTestId('meeting-speaker-avatar');
    expect(speakerAvatars).toHaveLength(2);
    expect(speakerAvatars[0]).toHaveClass('meeting-avatar', 'meeting-avatar--eunuch');
    expect(speakerAvatars[0]).toHaveAttribute('title', '点击 @ 公公（会议助理）');
    expect(speakerAvatars[1]).toHaveClass('meeting-avatar', pickSpeakerAvatarTone('核心研发'));
    expect(speakerAvatars[1]).toHaveAttribute('title', '点击 @ 研发负责人');

    fireEvent.click(speakerAvatars[0]!);
    expect(onMentionSpeaker).toHaveBeenNthCalledWith(1, {
      speakerName: '公公（会议助理）',
      isEunuch: true,
    });

    fireEvent.click(speakerAvatars[1]!);
    expect(onMentionSpeaker).toHaveBeenNthCalledWith(2, {
      speakerName: '研发负责人',
      teamName: '核心研发',
      employeeId: 'e1',
      sourceSessionId: 's1',
      isEunuch: false,
    });
  });

  it('inserts centered time dividers on first message, >= 5 min gap, and cross-day boundaries', () => {
    const now = new Date(2026, 11, 15, 12, 0, 0);
    const messages: MeetingTimelineMessage[] = [
      {
        id: 'm1',
        role: 'user',
        content: '昨天的消息',
        timestamp: new Date(2026, 11, 14, 18, 20, 0).toISOString(),
      },
      {
        id: 'm2',
        role: 'assistant',
        content: '今天上午第一条',
        timestamp: new Date(2026, 11, 15, 9, 0, 0).toISOString(),
      },
      {
        id: 'm3',
        role: 'user',
        content: '3 分钟后追问（不插时间胶囊）',
        timestamp: new Date(2026, 11, 15, 9, 3, 0).toISOString(),
      },
      {
        id: 'm4',
        role: 'assistant',
        content: '6 分钟后回复（应插时间胶囊）',
        timestamp: new Date(2026, 11, 15, 9, 9, 0).toISOString(),
      },
    ];

    render(<MeetingMessageList now={now} messages={messages} />);

    const dividers = screen.getAllByTestId('meeting-time-divider');
    expect(dividers).toHaveLength(3);
    expect(dividers[0]).toHaveTextContent('昨天 18:20');
    expect(dividers[1]).toHaveTextContent('09:00');
    expect(dividers[2]).toHaveTextContent('09:09');
  });

  it('groups consecutive same-speaker messages within 2 minutes and splits when gap exceeds 2 minutes', () => {
    const now = new Date(2026, 11, 15, 12, 0, 0);
    const baseMeta = {
      kind: 'agent-reply' as const,
      speakerType: 'employee' as const,
      employeeId: 'e1',
      teamName: '核心研发',
      speakerName: '研发负责人',
      sourceSessionId: 's1',
      status: 'ok' as const,
    };

    render(
      <MeetingMessageList
        now={now}
        messages={[
          {
            id: 'r1',
            role: 'assistant',
            content: '第一条汇报',
            timestamp: new Date(2026, 11, 15, 10, 0, 0).toISOString(),
            meetingMeta: { ...baseMeta, eventId: 'ev1' },
          },
          {
            id: 'r2',
            role: 'assistant',
            content: '一分钟内补充（应合并隐藏重复头像和尖角）',
            timestamp: new Date(2026, 11, 15, 10, 1, 10).toISOString(),
            meetingMeta: { ...baseMeta, eventId: 'ev2' },
          },
          {
            id: 'r3',
            role: 'assistant',
            content: '三分钟后再补充（超 2 分钟不合并，重新显示头像与尖角）',
            timestamp: new Date(2026, 11, 15, 10, 4, 20).toISOString(),
            meetingMeta: { ...baseMeta, eventId: 'ev3' },
          },
        ]}
      />,
    );

    const replies = screen.getAllByTestId('meeting-agent-reply');
    expect(replies).toHaveLength(3);

    // r1: group leader -> has avatar, has-tail, data-grouped="false"
    expect(replies[0]).toHaveAttribute('data-grouped', 'false');
    expect(within(replies[0]!).getByTestId('meeting-speaker-avatar')).toBeTruthy();
    expect(replies[0]!.querySelector('.meeting-bubble-left.has-tail')).toBeTruthy();

    // r2: grouped within 2 minutes -> spacer instead of avatar, no tail, no duplicate meta row
    expect(replies[1]).toHaveAttribute('data-grouped', 'true');
    expect(within(replies[1]!).queryByTestId('meeting-speaker-avatar')).toBeNull();
    expect(within(replies[1]!).getByTestId('meeting-avatar-spacer')).toBeTruthy();
    expect(replies[1]!.querySelector('.meeting-bubble-left.has-tail')).toBeNull();
    expect(within(replies[1]!).queryByTestId('meeting-reply-timestamp')).toBeNull();

    // r3: > 2 minutes later -> starts new ungrouped block with avatar & tail again
    expect(replies[2]).toHaveAttribute('data-grouped', 'false');
    expect(within(replies[2]!).getByTestId('meeting-speaker-avatar')).toBeTruthy();
    expect(replies[2]!.querySelector('.meeting-bubble-left.has-tail')).toBeTruthy();
  });

  it('renders matching 38px court avatars on eunuch and minister thinking bubbles', () => {
    render(
      <MeetingMessageList
        messages={[]}
        eunuchThinking={true}
        thinkingSpeakers={[{ id: 's1', name: '研发负责人', teamName: '核心研发' }]}
      />,
    );

    const thinkingBubbles = screen.getAllByTestId('meeting-thinking-bubble');
    expect(thinkingBubbles).toHaveLength(2);

    const eunuchAvatar = within(thinkingBubbles[0]!).getByTestId('meeting-thinking-avatar');
    expect(eunuchAvatar).toHaveClass('meeting-avatar', 'meeting-avatar--eunuch');
    expect(thinkingBubbles[0]).toHaveTextContent('公公（会议助理）');
    expect(thinkingBubbles[0]).toHaveTextContent('思考中');

    const ministerAvatar = within(thinkingBubbles[1]!).getByTestId('meeting-thinking-avatar');
    expect(ministerAvatar).toHaveClass('meeting-avatar', pickSpeakerAvatarTone('核心研发'));
    expect(thinkingBubbles[1]).toHaveTextContent('研发负责人');
    expect(thinkingBubbles[1]).toHaveTextContent('核心研发');
    expect(thinkingBubbles[1]).toHaveTextContent('思考中');
  });

  it('wires left avatar click in MeetingView directly into composer @ mention', () => {
    render(
      <MeetingView
        messages={[
          {
            id: 'a-minister',
            role: 'assistant',
            content: '已收到。',
            timestamp: '2026-12-15T06:00:00.000Z',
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
        employees={[
          { id: 'e1', teamAgentId: 'team-1', name: '研发负责人', roleTitle: '项目负责人', activeSessionId: 's1' },
        ]}
        teams={[{ agentId: 'team-1', name: '核心研发' }]}
        onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
      />,
    );

    fireEvent.click(screen.getByTestId('meeting-speaker-avatar'));
    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    expect(input.value).toBe('@研发负责人 ');
  });

  it('formats inline time, time divider, and grouping predicates accurately', () => {
    const ref = new Date(2026, 11, 15, 10, 0, 0);
    const sameDay = new Date(2026, 11, 15, 6, 48, 0).toISOString();
    const yesterday = new Date(2026, 11, 14, 18, 20, 0).toISOString();
    const earlierYear = new Date(2025, 4, 3, 9, 5, 0).toISOString();

    expect(formatMeetingInlineTime(sameDay)).toBe('06:48');
    expect(formatMeetingTimeDivider(sameDay, ref)).toBe('06:48');
    expect(formatMeetingTimeDivider(yesterday, ref)).toBe('昨天 18:20');
    expect(formatMeetingTimeDivider(earlierYear, ref)).toBe('2025-05-03 09:05');

    expect(shouldShowTimeDivider(undefined, sameDay)).toBe(true);
    expect(
      shouldShowTimeDivider(
        new Date(2026, 11, 15, 10, 0, 0).toISOString(),
        new Date(2026, 11, 15, 10, 4, 59).toISOString(),
      ),
    ).toBe(false);
    expect(
      shouldShowTimeDivider(
        new Date(2026, 11, 15, 10, 0, 0).toISOString(),
        new Date(2026, 11, 15, 10, 5, 0).toISOString(),
      ),
    ).toBe(true);

    const m1: MeetingTimelineMessage = {
      id: '1',
      role: 'user',
      content: 'a',
      timestamp: new Date(2026, 11, 15, 10, 0, 0).toISOString(),
    };
    const m2: MeetingTimelineMessage = {
      id: '2',
      role: 'user',
      content: 'b',
      timestamp: new Date(2026, 11, 15, 10, 2, 0).toISOString(),
    };
    const m3: MeetingTimelineMessage = {
      id: '3',
      role: 'user',
      content: 'c',
      timestamp: new Date(2026, 11, 15, 10, 2, 1).toISOString(),
    };
    expect(shouldGroupWithPrevious(m1, m2, false)).toBe(true);
    expect(shouldGroupWithPrevious(m1, m3, false)).toBe(false);
    expect(shouldGroupWithPrevious(m1, m2, true)).toBe(false);
  });
});
