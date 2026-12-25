import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

    // User avatar on right (pure head asset)
    const userAvatar = screen.getByTestId('meeting-user-avatar');
    expect(userAvatar).toHaveClass('meeting-avatar', 'meeting-avatar--emperor');
    expect(userAvatar.querySelector('img')?.getAttribute('alt')).toBe('皇上');
    expect(userAvatar.querySelector('img')?.getAttribute('src')).toContain('emperor-head.png');

    // Left avatars: eunuch & minister (pure head assets)
    const speakerAvatars = screen.getAllByTestId('meeting-speaker-avatar');
    expect(speakerAvatars).toHaveLength(2);
    expect(speakerAvatars[0]).toHaveClass('meeting-avatar', 'meeting-avatar--eunuch');
    expect(speakerAvatars[0]?.querySelector('img')?.getAttribute('src')).toContain('eunuch-head.png');
    expect(speakerAvatars[0]).toHaveAttribute('title', '点击 @ 公公（会议助理）');
    expect(speakerAvatars[1]).toHaveClass('meeting-avatar', pickSpeakerAvatarTone('核心研发'));
    expect(speakerAvatars[1]?.querySelector('img')?.getAttribute('src')).toContain('minister-head.png');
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

    // Both default assistant (eunuch) and agent-reply bubbles render Markdown with compact density
    const assistantReply = screen.getByTestId('meeting-assistant-reply');
    const agentReply = screen.getByTestId('meeting-agent-reply');
    expect(assistantReply.querySelector('.markdown-content.markdown-content--compact')).toBeTruthy();
    expect(agentReply.querySelector('.markdown-content.markdown-content--compact')).toBeTruthy();
  });

  it('unifies circular 3x pure-head meeting avatars and 6-color pure cool minister palette across meeting & sidebar', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/renderer/index.css'), 'utf8').replace(/\r\n/g, '\n');

    // Circular 38x38 avatar with 3x pixelated 14x10 pure-head framing
    expect(css).toContain('.meeting-avatar {\n  position: relative;\n  width: 38px;\n  height: 38px;\n  border-radius: 9999px;');
    expect(css).toContain('width: 42px;\n  height: 30px;\n  max-width: none;\n  image-rendering: pixelated;');

    // Exclusive Emperor warm yellow & Eunuch cinnabar red (light + dark)
    expect(css).toContain('background-color: #f5e2b8;');
    expect(css).toContain('background-color: #5c4d2e;');
    expect(css).toContain('background-color: #f0cdcb;');
    expect(css).toContain('background-color: #5e3636;');

    // 6 pure cool minister tones unified across sidebar team cards and meeting avatars (no warm yellow/red collisions)
    for (const coolHex of ['#d3e1ec', '#d4e4d8', '#e0d8ec', '#cfe4e4', '#d6dcf0', '#dde2e8']) {
      expect(css).toContain(`background-color: ${coolHex};`);
    }
    expect(css).toContain('--team-card-morandi-0: #d3e1ec;');
    expect(css).toContain('--team-card-morandi-5: #dde2e8;');
    expect(css).not.toContain('--team-card-morandi-0: #f3d8c7;');
    expect(css).not.toContain('--team-card-morandi-4: #efe4c6;');

    // Face-to-face meeting avatars: ministers mirror horizontally to face right toward the Emperor
    expect(css).toContain('.meeting-avatar--tone-0 img,\n.meeting-avatar--tone-1 img,\n.meeting-avatar--tone-2 img,\n.meeting-avatar--tone-3 img,\n.meeting-avatar--tone-4 img,\n.meeting-avatar--tone-5 img {\n  left: -6.5px;\n  transform: scaleX(-1);\n}');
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
    expect(dividers[0]).toHaveClass('mb-3');
    expect(dividers[0]).not.toHaveClass('my-3');
    expect(dividers[1]).toHaveTextContent('09:00');
    expect(dividers[1]).toHaveClass('my-3');
    expect(dividers[2]).toHaveTextContent('09:09');
    expect(dividers[2]).toHaveClass('my-3');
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
    expect(thinkingBubbles[0]).toHaveAttribute('data-thinking-speaker', 'eunuch');
    expect(thinkingBubbles[1]).toHaveAttribute('data-thinking-speaker', 's1');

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

  it('preserves meeting-empty-state and clickable dispatch badge buttons wired to onOpenSession', () => {
    const onOpenSession = vi.fn();
    const { rerender } = render(<MeetingMessageList messages={[]} onOpenSession={onOpenSession} />);
    expect(screen.getByTestId('meeting-empty-state')).toBeTruthy();

    rerender(
      <MeetingMessageList
        onOpenSession={onOpenSession}
        messages={[
          {
            id: 'u-dispatch',
            role: 'user',
            content: '@研发负责人 查日志',
            timestamp: new Date(2026, 11, 15, 10, 0, 0).toISOString(),
            meetingMeta: {
              kind: 'user-message',
              clientRequestId: 'req-1',
              dispatches: [
                {
                  requestEventId: 'ev-1',
                  targetType: 'employee',
                  employeeId: 'e1',
                  displayName: '研发负责人',
                  targetSessionId: 'sess-1',
                  status: 'replied',
                  updatedAt: new Date(2026, 11, 15, 10, 0, 1).toISOString(),
                },
              ],
            },
          },
        ]}
      />,
    );

    const badges = screen.getByTestId('meeting-dispatch-badges');
    const badgeBtn = within(badges).getByRole('button', { name: /研发负责人/ });
    expect(badgeBtn).not.toBeDisabled();
    fireEvent.click(badgeBtn);
    expect(onOpenSession).toHaveBeenCalledWith('sess-1');
  });

  it('does not group different speakers within 2 minutes or same speaker across midnight boundary', () => {
    const now = new Date(2026, 11, 16, 1, 0, 0);
    render(
      <MeetingMessageList
        now={now}
        messages={[
          {
            id: 'day1-eunuch',
            role: 'assistant',
            content: '跨日前一条',
            timestamp: new Date(2026, 11, 15, 23, 59, 30).toISOString(),
          },
          {
            id: 'day2-eunuch',
            role: 'assistant',
            content: '跨日后仅隔 40 秒但不应合并',
            timestamp: new Date(2026, 11, 16, 0, 0, 10).toISOString(),
          },
          {
            id: 'day2-minister',
            role: 'assistant',
            content: '不同发言人 10 秒后也不应合并',
            timestamp: new Date(2026, 11, 16, 0, 0, 20).toISOString(),
            meetingMeta: {
              kind: 'agent-reply',
              speakerType: 'employee',
              employeeId: 'e1',
              teamName: '核心研发',
              speakerName: '研发负责人',
              sourceSessionId: 's1',
              eventId: 'ev-diff',
              status: 'ok',
            },
          },
        ]}
      />,
    );

    const eunuchReplies = screen.getAllByTestId('meeting-assistant-reply');
    expect(eunuchReplies).toHaveLength(2);
    expect(eunuchReplies[0]).toHaveAttribute('data-grouped', 'false');
    expect(eunuchReplies[1]).toHaveAttribute('data-grouped', 'false');

    const agentReply = screen.getByTestId('meeting-agent-reply');
    expect(agentReply).toHaveAttribute('data-grouped', 'false');
    expect(screen.getAllByTestId('meeting-time-divider')).toHaveLength(2);
  });

  it('wires eunuch & minister avatar clicks in MeetingView and refuses ambiguous duplicate-name fallback without teamName', () => {
    render(
      <MeetingView
        messages={[
          {
            id: 'a-eunuch',
            role: 'assistant',
            content: '奴才在。',
            timestamp: '2026-12-15T06:00:00.000Z',
          },
          {
            id: 'a-ambiguous',
            role: 'assistant',
            content: '无 teamName 同名回复',
            timestamp: '2026-12-15T06:00:10.000Z',
            meetingMeta: {
              kind: 'agent-reply',
              speakerType: 'employee',
              speakerName: '项目负责人',
              sourceSessionId: 'stale-ambiguous-session',
              eventId: 'ev-amb',
              status: 'ok',
            },
          },
          {
            id: 'a-exact-team',
            role: 'assistant',
            content: '带精确 teamName 的同名回复',
            timestamp: '2026-12-15T06:00:20.000Z',
            meetingMeta: {
              kind: 'agent-reply',
              speakerType: 'employee',
              teamName: '产品设计',
              speakerName: '项目负责人',
              sourceSessionId: 'stale-exact-session',
              eventId: 'ev-exact',
              status: 'ok',
            },
          },
        ]}
        employees={[
          { id: 'dup-1', teamAgentId: 'team-1', name: '项目负责人', roleTitle: '负责人', activeSessionId: 's1' },
          { id: 'dup-2', teamAgentId: 'team-2', name: '项目负责人', roleTitle: '负责人', activeSessionId: 's2' },
        ]}
        teams={[
          { agentId: 'team-1', name: '核心研发' },
          { agentId: 'team-2', name: '产品设计' },
        ]}
        onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
      />,
    );

    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    const avatars = screen.getAllByTestId('meeting-speaker-avatar');
    expect(avatars).toHaveLength(3);

    // 1. Clicking ambiguous duplicate-name speaker without teamName must NOT blindly pick first employee
    fireEvent.click(avatars[1]!);
    expect(input.value).toBe('');

    // 2. Clicking eunuch avatar inserts @公公（会议助理）
    fireEvent.click(avatars[0]!);
    expect(input.value).toBe('@公公（会议助理） ');

    // 3. Clicking duplicate-name speaker with exact teamName resolves precisely
    fireEvent.click(avatars[2]!);
    expect(input.value).toBe('@公公（会议助理） @产品设计·项目负责人 ');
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
