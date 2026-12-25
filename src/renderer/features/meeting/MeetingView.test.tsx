import { meetingDrafts } from './meetingDrafts';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { buildMeetingAssistantContextReminder } from '../../../shared/systemReminder';
import { createMeetingTabLifecycle } from './tabLifecycle';
import { MeetingView } from './MeetingView';

const openPreview = vi.hoisted(() => vi.fn());
vi.mock('@/context/ImagePreviewContext', () => ({ useImagePreview: () => ({ openPreview }) }));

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
  it('preserves intrinsic scene dimensions and maps scaled canvas clicks to the correct mentions', () => {
    render(<MeetingView messages={[]} employees={EMPLOYEES} teams={TEAMS} onSendRequest={vi.fn()} />);
    const canvas = screen.getByTestId('court-stage-canvas');
    expect(canvas).toHaveAttribute('width', '990');
    expect(canvas).toHaveAttribute('height', '339');
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(97, 59, 660, 226));
    fireEvent.click(canvas, { clientX: 97 + 148 * 2, clientY: 59 + 56 * 2 });
    expect(screen.getByTestId('meeting-input')).toHaveValue('@研发负责人 ');
    fireEvent.click(canvas, { clientX: 97 + 62 * 2, clientY: 59 + 80 * 2 });
    expect(screen.getByTestId('meeting-input')).toHaveValue('@研发负责人 @公公（会议助理） ');
  });

  it('renders full-width edge-to-edge court stage and restores quick @ mentions and eunuch model selector in composer', () => {
    const onSelectModel = vi.fn();
    render(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES}
        teams={TEAMS}
        modelOptions={[
          { id: 'global', label: 'Claude Sonnet', sub: '跟随全局默认模型', isGlobal: true },
          { id: 'anthropic::opus', label: 'Claude Opus', sub: 'Anthropic', isGlobal: false, providerId: 'anthropic', model: 'opus' },
        ]}
        selectedModelId="global"
        onSelectModel={onSelectModel}
        onSendRequest={vi.fn()}
      />,
    );
    const stage = screen.getByTestId('court-meeting-stage');
    expect(stage).not.toHaveClass('px-4');
    const frame = screen.getByTestId('court-stage-frame');
    expect(frame).toHaveClass('w-full');
    expect(frame).not.toHaveClass('max-w-3xl');
    expect(frame.querySelector('.meeting-stage-backdrop')).toBeNull();
    expect(frame.querySelector('.meeting-stage-canvas-wrap')).toBeNull();
    expect(screen.getByTestId('court-stage-canvas').parentElement).toBe(frame);
    expect(screen.getByTestId('court-plaque-layer').parentElement).toBe(frame);

    // Dragging the stage divider resizes stage height, persists to localStorage, and double-click resets it.
    const divider = screen.getByTestId('court-stage-divider');
    expect(divider).toHaveClass('is-resizable');
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, width: 1320, height: 452, top: 0, left: 0, right: 1320, bottom: 452,
      toJSON: () => ({}),
    });
    fireEvent.pointerDown(divider, { button: 0, clientY: 452 });
    fireEvent(window, new PointerEvent('pointermove', { clientY: 252 }));
    fireEvent(window, new PointerEvent('pointerup', { clientY: 252 }));
    expect(frame.style.height).toBe('252px');
    expect(window.localStorage.getItem('agenteam:meetingStageHeightPx')).toBe('252');
    fireEvent.doubleClick(divider);
    expect(frame.style.height).toBe('');
    expect(window.localStorage.getItem('agenteam:meetingStageHeightPx')).toBeNull();

    const inner = screen.getByTestId('meeting-composer-inner');
    const add = within(inner).getByRole('button', { name: '添加图片' });
    const allPill = within(inner).getByTestId('mention-option-all');
    const eunuchPill = within(inner).getByTestId('mention-option-assistant');
    const memberBtn = within(inner).getByTestId('meeting-mention-button');
    const modelBtn = within(inner).getByTestId('eunuch-model-button');
    const clearBtn = within(inner).getByTestId('meeting-clear-mentions');
    const send = screen.getByTestId('meeting-send-button');

    expect(clearBtn).toBeDisabled();
    expect(within(modelBtn).getByTestId('eunuch-model-global-badge')).toHaveTextContent('全局默认');
    expect(send).toBeDisabled();

    // Clicking quick @ pills syncs bidirectionally with textarea & mention chips; clear resets all.
    fireEvent.click(eunuchPill);
    expect(screen.getByTestId('meeting-input')).toHaveValue('@公公（会议助理） ');
    expect(clearBtn).not.toBeDisabled();
    fireEvent.click(allPill);
    expect(screen.getByTestId('meeting-input')).toHaveValue('@公公（会议助理） @所有人 ');
    fireEvent.click(clearBtn);
    expect(screen.getByTestId('meeting-input')).toHaveValue('');
    expect(screen.queryByTestId('meeting-selected-mentions')).toBeNull();

    // Eunuch model selector opens upward menu and invokes onSelectModel.
    fireEvent.click(modelBtn);
    const menu = screen.getByTestId('eunuch-model-menu');
    fireEvent.click(within(menu).getByTestId('eunuch-model-option-anthropic::opus'));
    expect(onSelectModel).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'anthropic::opus', providerId: 'anthropic', model: 'opus' }),
    );
    expect(screen.queryByTestId('eunuch-model-menu')).toBeNull();

    // Attach image & @ member button remain intact.
    const click = vi.spyOn(inner.querySelector<HTMLInputElement>('input[type=file]')!, 'click');
    fireEvent.click(add);
    expect(click).toHaveBeenCalledOnce();
    fireEvent.click(memberBtn);
    expect(screen.getByTestId('meeting-mention-picker')).toBeInTheDocument();
  });

  it('previews clipboard images and submits an image alone into the optimistic timeline', async () => {
    const send = vi.fn().mockResolvedValue({ ok: true });
    render(<MeetingView messages={[]} employees={EMPLOYEES} teams={TEAMS} onSendRequest={send} />);
    const input = screen.getByTestId('meeting-input');
    const file = new File([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)], 'clip.png', { type: 'image/png' });
    fireEvent.paste(input, { clipboardData: { items: [{ kind: 'file', type: file.type, getAsFile: () => file }], files: [file] } });
    expect(await screen.findAllByAltText('clip.png')).toHaveLength(1);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: '', images: [expect.objectContaining({ data: 'iVBORw0KGgo=' })] }));
    expect(within(screen.getByTestId('meeting-user-message')).getByAltText('clip.png')).toBeVisible();
  });

  it('restores files-only paste and mentions across remount, removes, selects and drops pictures', async () => {
    const props = { messages: [], employees: EMPLOYEES, teams: TEAMS, onSendRequest: vi.fn(), draftKey: 'meeting-draft' };
    const first = render(<MeetingView {...props} />);
    const file = new File(['abc'], 'test.png', { type: 'image/png' });
    fireEvent.click(screen.getByTestId('court-plaque-eunuch'));
    fireEvent.paste(screen.getByTestId('meeting-input'), { clipboardData: { files: [file] } });
    await screen.findByAltText('test.png');
    first.unmount();
    const { container } = render(<MeetingView {...props} />);
    const input = screen.getByTestId('meeting-input');
    expect(input).toHaveValue('@公公（会议助理） ');
    expect(screen.getByTestId('meeting-selected-mentions')).toHaveTextContent('公公');
    fireEvent.click(screen.getByAltText('test.png'));
    expect(openPreview).toHaveBeenCalledWith('data:image/png;base64,YWJj', 'test.png');
    fireEvent.click(screen.getByLabelText('Remove test.png'));
    expect(screen.queryByAltText('test.png')).toBeNull();
    fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [file] } });
    await screen.findByAltText('test.png');
    fireEvent.drop(input, { dataTransfer: { types: ['Files'], files: [file] } });
    await waitFor(() => expect(screen.getAllByAltText('test.png')).toHaveLength(2));
  });

  it('retains quoted image drafts after rejection and prevents concurrent submission', async () => {
    const send = vi.fn().mockRejectedValue(new Error('offline'));
    const attachments = [{ id: 'a', name: 'reply.png', size: 3, isImage: true, previewUrl: 'data:image/png;base64,YWJj' }];
    render(<MeetingView messages={[{ id: 'a', role: 'assistant', content: '', timestamp: '', attachments }]}
      employees={EMPLOYEES} teams={TEAMS} onSendRequest={send} />);
    expect(screen.getByAltText('reply.png')).toBeVisible();
    fireEvent.click(screen.getByTestId('meeting-quote-button'));
    const input = screen.getByTestId('meeting-input');
    fireEvent.change(input, { target: { value: 'check' } });
    fireEvent.paste(input, { clipboardData: { files: [new File(['abc'], 'draft.png', { type: 'image/png' })] } });
    await screen.findByAltText('draft.png');
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(screen.getByTestId('meeting-send-button'));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('offline')).toBeVisible();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ text: expect.stringContaining('> 引用'), images: [expect.objectContaining({ name: 'draft.png' })] });
    expect(input).toHaveValue('check');
    expect(screen.getByTestId('meeting-quote-bar')).toHaveTextContent('[图片]');
    expect(screen.getByLabelText('Remove draft.png')).toBeVisible();
  });

  it('keeps picker keys separate from IME, newline', () => {
    const send = vi.fn();
    render(<MeetingView messages={[]} employees={EMPLOYEES} teams={TEAMS} onSendRequest={send} />);
    const input = screen.getByTestId('meeting-input');
    fireEvent.change(input, { target: { value: '@研发' } });
    const search = screen.getByTestId('meeting-picker-search');
    fireEvent.keyDown(search, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })).toBe(true);
    expect(search).toBeVisible();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(input).toHaveValue('@研发负责人 ');
    fireEvent.change(input, { target: { value: '@' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('meeting-mention-picker')).toBeNull();
    fireEvent.change(screen.getByTestId('meeting-input'), { target: { value: '选人 @' } });
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('meeting-mention-picker')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('caps multiline growth, rejects invalid attachments and resets height on success', async () => {
    const send = vi.fn().mockResolvedValue({ ok: true });
    render(<MeetingView messages={[]} employees={EMPLOYEES} teams={TEAMS} onSendRequest={send} />);
    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    Object.defineProperty(input, 'scrollHeight', { get: () => input.value ? 220 : 20 });
    fireEvent.change(input, { target: { value: 'first\nsecond' } });
    expect(input.style.height).toBe('120px');
    fireEvent.paste(input, { clipboardData: { files: [new File(['x'], 'bad.svg', { type: 'image/svg+xml' })] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('PNG');
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(input.style.height).toBe('78px'));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: 'first\nsecond' }));
  });

  it('rejects a file over 10 MiB and keeps the first eight images on overflow', async () => {
    render(<MeetingView messages={[]} employees={EMPLOYEES} teams={TEAMS} onSendRequest={vi.fn()} />);
    const paste = (files: File[]) => fireEvent.paste(screen.getByTestId('meeting-input'), { clipboardData: { files } });
    paste([new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'huge.png', { type: 'image/png' })]);
    expect(await screen.findByRole('alert')).toHaveTextContent('10 MB');
    expect(screen.getByTestId('meeting-send-button')).toBeDisabled();
    const file = new File(['abc'], 'small.png', { type: 'image/png' });
    paste(Array(8).fill(file));
    await waitFor(() => expect(screen.getAllByAltText('small.png')).toHaveLength(8));
    paste([file]);
    expect(screen.getByRole('alert')).toHaveTextContent('8');
    expect(screen.getAllByAltText('small.png')).toHaveLength(8);
  });

  it('restores a replaced meeting on a new tab and clears its draft after send', async () => {
    const tab = { id: 'old-tab', view: 'meeting' as const, sessionId: 'resident', title: '', agentDir: '/tmp' };
    const lifecycle = createMeetingTabLifecycle({
      startBackgroundCompletion: vi.fn(async () => ({ started: false })),
      stopSseProxy: vi.fn(), releaseTabSession: vi.fn(), stopLegacyTabSidecar: vi.fn(), log: vi.fn(),
    });
    const send = vi.fn().mockResolvedValue({ ok: true });
    const mount = (id: string, sessionId: string) => render(
      <MeetingView key={id} messages={[]} employees={EMPLOYEES} teams={TEAMS}
        draftKey={sessionId} onSendRequest={send} />,
    );
    const first = mount(tab.id, tab.sessionId);
    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    fireEvent.click(screen.getByTestId('court-plaque-eunuch'));
    const text = input.value + 'pending';
    fireEvent.change(input, { target: { value: text } });
    fireEvent.paste(input, { clipboardData: { files: [new File(['abc'], 'pending.png', { type: 'image/png' })] } });
    await screen.findByAltText('pending.png');
    first.unmount();
    await lifecycle.afterDetach?.(tab, 'replaced');
    expect(meetingDrafts.get(tab.id)).toBeUndefined();
    const other = mount('other-tab', 'other-session');
    expect(screen.getByTestId('meeting-input')).toHaveValue('');
    expect(screen.queryByAltText('pending.png')).toBeNull();
    other.unmount();
    mount('new-tab', tab.sessionId);
    expect(screen.getByTestId('meeting-input')).toHaveValue(text);
    expect(screen.getByTestId('meeting-selected-mentions')).toBeVisible();
    expect(screen.getByAltText('pending.png')).toHaveAttribute('src', 'data:image/png;base64,YWJj');
    fireEvent.click(screen.getByTestId('meeting-send-button'));
    await waitFor(() => expect(meetingDrafts.get(tab.sessionId)).toBeUndefined());
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('applies late send success only to the submitted draft (edited=%s)', async (edited) => {
    const pending = Promise.withResolvers<{ ok: true; dispatches: []; assistantTriggered: false }>();
    const draftKey = 'late-send';
    const mount = () => render(<MeetingView messages={[]} employees={EMPLOYEES} teams={TEAMS}
      draftKey={draftKey} onSendRequest={() => pending.promise} />);
    const first = mount();
    const type = (value: string) => fireEvent.change(screen.getByTestId('meeting-input'), { target: { value } });
    type('submitted');
    fireEvent.click(screen.getByTestId('meeting-send-button'));
    first.unmount();
    mount();
    if (edited) type('new draft');
    await act(async () => { pending.resolve({ ok: true, dispatches: [], assistantTriggered: false }); });
    expect(screen.getByTestId('meeting-input')).toHaveValue(edited ? 'new draft' : '');
    expect(meetingDrafts.get(draftKey)?.text).toBe(edited ? 'new draft' : undefined);
    meetingDrafts.delete(draftKey);
  });

  it('drops cached attachments when the meeting is closed, not on a normal remount', async () => {
    const props = { messages: [], teams: TEAMS, employees: EMPLOYEES, draftKey: 'closed', onSendRequest: vi.fn() };
    const view = render(<MeetingView {...props} />);
    fireEvent.paste(screen.getByTestId('meeting-input'), {
      clipboardData: { files: [new File(['abc'], 'closed.png', { type: 'image/png' })] },
    });
    await screen.findByAltText('closed.png');
    view.unmount();
    await createMeetingTabLifecycle({
      startBackgroundCompletion: vi.fn(async () => ({ started: false })),
      stopSseProxy: vi.fn(), releaseTabSession: vi.fn(), stopLegacyTabSidecar: vi.fn(), log: vi.fn(),
    }).afterDetach?.({ id: 'tab', sessionId: 'closed', view: 'meeting', title: '', agentDir: '/tmp' }, 'user');
    render(<MeetingView {...props} />);
    expect(screen.queryByAltText('closed.png')).toBeNull();
  });

  it('ignores composing Enter', () => {
    const send = vi.fn().mockResolvedValue({ ok: true });
    render(<MeetingView messages={[]} employees={EMPLOYEES} teams={TEAMS} onSendRequest={send} />);
    const input = screen.getByTestId('meeting-input');
    fireEvent.change(input, { target: { value: 'pinyin' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(send).not.toHaveBeenCalled();
  });

  it('hides pure MEETING_CONTEXT triggers, hides thinking blocks, renders dispatch states and blinking thinking bubbles, and jumps to speaker session', () => {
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
            id: 'a-thinking-only',
            role: 'assistant',
            content: '<thinking>内部推理过程不应显示</thinking>',
            timestamp: '2026-12-09T10:00:30Z',
          },
          {
            id: 'a1',
            role: 'assistant',
            content: '<thinking>隐藏推理</thinking>日志正常，无异常报错。',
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
        eunuchThinking={true}
        onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
        onOpenSession={onOpenSession}
      />,
    );

    // Pure hidden reminder is NOT rendered as a second user bubble.
    expect(screen.getAllByTestId('meeting-user-message')).toHaveLength(1);
    // Thinking-only assistant message is hidden; raw <thinking> tags are stripped from prose.
    expect(screen.queryByText(/内部推理过程不应显示/)).toBeNull();
    expect(screen.queryByText(/隐藏推理/)).toBeNull();
    expect(screen.getByText('日志正常，无异常报错。')).toBeTruthy();
    // Blinking "..." thinking bubbles render for both eunuch and running dispatched minister.
    const thinkingBubbles = screen.getAllByTestId('meeting-thinking-bubble');
    expect(thinkingBubbles).toHaveLength(2);
    // Running session derives "处理中" badge.
    expect(screen.getByText(/处理中/)).toBeTruthy();
    // Agent reply renders speaker attribution and jump action.
    expect(screen.getByTestId('meeting-agent-reply')).toBeTruthy();
    fireEvent.click(screen.getByTestId('meeting-jump-session'));
    expect(onOpenSession).toHaveBeenCalledWith('s1');
  });

  it('confirms typed @所有人 when targets >= 5', () => {
    const onSendRequest = vi.fn(
      async (_req: { clientRequestId: string; text: string }) => ({ ok: true, dispatches: [], assistantTriggered: false }),
    );

    render(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={onSendRequest}
      />,
    );

    // Select @所有人 (5 leaders in EMPLOYEES -> triggers confirmation dialog).
    fireEvent.change(screen.getByTestId('meeting-input'), { target: { value: '@所有人 ' } });
    fireEvent.click(screen.getByTestId('meeting-send-button'));

    expect(screen.getByText('将向 5 位智能体发送消息')).toBeTruthy();
    expect(onSendRequest).not.toHaveBeenCalled();

    const sendButtons = screen.getAllByRole('button', { name: '发送' });
    fireEvent.click(sendButtons[sendButtons.length - 1]!);
    expect(onSendRequest).toHaveBeenCalledTimes(1);
  });

  it('replaces a typed trigger even when stage mousedown dismisses the picker first', () => {
    render(<MeetingView messages={[]} employees={EMPLOYEES} teams={TEAMS} onSendRequest={vi.fn()} />);
    const input = screen.getByTestId('meeting-input');
    fireEvent.change(input, { target: { value: '且@' } });
    const plaque = screen.getByTestId('court-plaque-team-1');
    fireEvent.mouseDown(plaque);
    fireEvent.click(plaque);
    expect(input).toHaveValue('且 @研发负责人 ');
  });

  it('does not move the caret on the next edit after a duplicate shortcut', () => {
    render(<MeetingView messages={[]} employees={EMPLOYEES} teams={TEAMS} onSendRequest={vi.fn()} />);
    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    const button = screen.getByTestId('court-plaque-eunuch');
    fireEvent.click(button);
    fireEvent.click(button);
    const next = input.value + '继续';
    fireEvent.change(input, { target: { value: next, selectionStart: next.length } });
    expect(input.selectionStart).toBe(next.length);
  });

  it('preserves a pasted email when a shortcut is clicked', () => {
    render(<MeetingView messages={[]} employees={EMPLOYEES} teams={TEAMS} onSendRequest={vi.fn()} />);
    const input = screen.getByTestId('meeting-input');
    fireEvent.change(input, { target: { value: 'a@example.com' } });
    expect(screen.queryByTestId('meeting-mention-picker')).toBeNull();
    fireEvent.click(screen.getByTestId('court-plaque-eunuch'));
    expect(input).toHaveValue('a@example.com @公公（会议助理） ');
  });

  it('excludes orphan employees when no teams remain', () => {
    render(<MeetingView messages={[]} employees={EMPLOYEES} teams={[]} onSendRequest={vi.fn()} />);
    fireEvent.change(screen.getByTestId('meeting-input'), { target: { value: '选人 @' } });
    expect(screen.queryByTestId('mention-option-employee-e1')).toBeNull();
  });

  it.each(['继续', ' 继续'])('inserts a meeting member at the caret before %j', async tail => {
    const send = vi.fn().mockResolvedValue({ ok: true });
    render(<MeetingView messages={[]} employees={EMPLOYEES} teams={TEAMS} onSendRequest={send} />);
    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '且@' + tail, selectionStart: 2 } });
    fireEvent.click(screen.getByTestId('mention-option-employee-e1'));
    expect(input.value).toBe('且 @研发负责人 继续');
    expect(input.selectionStart).toBe('且 @研发负责人 '.length);
    fireEvent.click(screen.getByTestId('court-plaque-team-1'));
    expect(input.value).toBe('且 @研发负责人 继续');
    fireEvent.click(screen.getByTestId('court-plaque-eunuch'));
    expect(input.value).toBe('且 @研发负责人 @公公（会议助理） 继续');
    fireEvent.click(screen.getByTestId('meeting-send-button'));
    await waitFor(() => expect(send.mock.calls[0]?.[0].mentions).toHaveLength(2));
  });

  it('keeps @mentions bidirectionally synced with textarea edits, chip removal, clear button, and atomic Backspace', () => {
    render(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
      />,
    );

    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    expect(screen.queryByTestId('meeting-selected-mentions')).toBeNull();

    // 1. Add @公公（会议助理） -> compact chips row appears + text both appear
    fireEvent.click(screen.getByTestId('court-plaque-eunuch'));
    expect(input.value).toBe('@公公（会议助理） ');
    const chipsBox = screen.getByTestId('meeting-selected-mentions');
    expect(within(chipsBox).getByText('@公公（会议助理）')).toBeTruthy();

    // 2. Clicking chip × removes both chip AND token from textarea; empty row unmounts
    fireEvent.click(within(chipsBox).getByRole('button', { name: '移除 @公公（会议助理）' }));
    expect(input.value).toBe('');
    expect(screen.queryByTestId('meeting-selected-mentions')).toBeNull();

    // 3. Typing legacy @会议助理 syncs chip, and manually deleting text removes chip
    fireEvent.change(input, { target: { value: '@会议助理 总结一下' } });
    expect(within(screen.getByTestId('meeting-selected-mentions')).getByText('@公公（会议助理）')).toBeTruthy();
    fireEvent.change(input, { target: { value: '总结一下' } });
    expect(screen.queryByTestId('meeting-selected-mentions')).toBeNull();

    // 4. Atomic Backspace removes the entire @token + trailing space and syncs chip
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByTestId('court-plaque-team-1'));
    expect(input.value).toBe('@研发负责人 ');
    expect(within(screen.getByTestId('meeting-selected-mentions')).getByText('@研发负责人')).toBeTruthy();
    input.setSelectionRange(input.value.length, input.value.length);
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(input.value).toBe('');
    expect(screen.queryByTestId('meeting-selected-mentions')).toBeNull();

  });

  it('renders court stage plaques dynamically, supports fold/expand toggle, and wires roster search + click-to-mention', () => {
    render(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES}
        teams={[
          ...TEAMS,
          { agentId: 'team-archived', name: '已归档团队', archived: true },
        ]}
        onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
      />,
    );

    // 1. Attendee badge & dynamic plaques exclude archived teams
    expect(screen.getByTestId('meeting-attendee-badge')).toHaveTextContent('1 皇上 · 1 公公 · 2 位大臣');
    expect(screen.getByTestId('court-plaque-team-1')).toBeTruthy();
    expect(screen.getByTestId('court-plaque-team-2')).toBeTruthy();
    expect(screen.queryByTestId('court-plaque-team-archived')).toBeNull();

    // 2. Fold/expand court stage handle
    const stage = screen.getByTestId('court-meeting-stage');
    const foldBtn = screen.getByTestId('court-stage-fold-handle');
    expect(stage).toHaveAttribute('data-collapsed', 'false');
    expect(foldBtn).toHaveTextContent('收起');
    fireEvent.click(foldBtn);
    expect(stage).toHaveAttribute('data-collapsed', 'true');
    expect(foldBtn).toHaveTextContent('展开');
    fireEvent.click(foldBtn);
    expect(stage).toHaveAttribute('data-collapsed', 'false');

    // 3. Right roster panel defaults to collapsed and opens as an overlay drawer
    expect(screen.queryByTestId('meeting-roster-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('meeting-toggle-roster'));
    const roster = screen.getByTestId('meeting-roster-panel');
    expect(screen.getByTestId('meeting-split').contains(roster)).toBe(false);
    expect(screen.getByTestId('meeting-view').contains(roster)).toBe(true);
    expect(within(roster).getByTestId('meeting-roster-row-e1')).toHaveAttribute('data-roster-section', 'leader');
    expect(within(roster).getByTestId('meeting-roster-row-e2')).toHaveAttribute('data-roster-section', 'member');
    expect(within(roster).getByTestId('meeting-roster-team-chip-e2')).toHaveTextContent('核心研发');

    fireEvent.change(screen.getByTestId('meeting-roster-search'), { target: { value: '智能体一号' } });
    expect(within(roster).queryByTestId('meeting-roster-row-e1')).toBeNull();
    expect(within(roster).getByTestId('meeting-roster-row-e2')).toBeTruthy();

    fireEvent.click(within(roster).getByTestId('meeting-roster-row-e2'));
    expect((screen.getByTestId('meeting-input') as HTMLTextAreaElement).value).toContain('@智能体一号');

    // 4. Close & reopen roster panel
    fireEvent.click(screen.getByTestId('meeting-roster-close'));
    expect(screen.queryByTestId('meeting-roster-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('meeting-toggle-roster'));
    expect(screen.getByTestId('meeting-roster-panel')).toBeTruthy();
  });


  it('supports ArrowLeft/ArrowRight dual-pane keyboard navigation in @ picker', () => {
    render(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
      />,
    );

    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    // Open picker via "@"
    fireEvent.change(input, { target: { value: '@' } });
    const picker = screen.getByTestId('meeting-mention-picker');
    expect(picker).toHaveAttribute('data-picker-focus-col', 'members');

    // Press ArrowLeft -> moves focus to left teams column
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(picker).toHaveAttribute('data-picker-focus-col', 'teams');
    expect(screen.getByTestId('meeting-picker-team-team-1')).toHaveAttribute('data-kbd-focused', 'true');

    // Press ArrowDown -> switches to team-2 (产品设计)
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByTestId('meeting-picker-team-team-2')).toHaveAttribute('data-kbd-focused', 'true');

    // Press ArrowRight -> enters team-2's members column, then Enter selects 设计负责人
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(picker).toHaveAttribute('data-picker-focus-col', 'members');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('@设计负责人 ');
  });

  it('renders Markdown in replies, surfaces runtimeError, omits blank roster meta rows, and disambiguates duplicate employee names', () => {
    const duplicateEmployees = [
      { id: 'dup-1', teamAgentId: 'team-1', name: '项目负责人', roleTitle: '负责人', activeSessionId: 'sd1' },
      { id: 'dup-2', teamAgentId: 'team-2', name: '项目负责人', roleTitle: '负责人', activeSessionId: 'sd2' },
      { id: 'plain-no-meta', teamAgentId: 'team-1', name: '静默成员', activeSessionId: 'sd3' },
    ];

    render(
      <MeetingView
        messages={[
          {
            id: 'a-md',
            role: 'assistant',
            content: '### 进度汇总\n\n**核心结论**：全部验证通过。',
            timestamp: '2026-12-12T10:00:00Z',
            meetingMeta: {
              kind: 'agent-reply',
              speakerType: 'employee',
              employeeId: 'dup-1',
              teamName: '核心研发',
              speakerName: '项目负责人',
              sourceSessionId: 'sd1',
              eventId: 'ev-md',
              status: 'ok',
            },
          },
        ]}
        employees={duplicateEmployees}
        teams={TEAMS}
        runningSessionIds={new Set(['sd1', 'sd3'])}
        runtimeError="authentication_failed: API Key 无效"
        onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
      />,
    );

    // 1. Runtime error banner is visible instead of silently swallowed
    expect(screen.getByTestId('meeting-error-banner')).toHaveTextContent('authentication_failed: API Key 无效');

    // 2. Markdown heading & bold render structurally (not raw ### / **)
    const reply = screen.getByTestId('meeting-agent-reply');
    expect(reply.querySelector('h3')).toHaveTextContent('进度汇总');
    expect(reply.querySelector('strong')).toHaveTextContent('核心结论');

    // 3. Roster drawer opens on demand; row without meta omits empty 2nd line even when running, and places 奏报中/思考中 inline on row 1
    expect(screen.queryByTestId('meeting-roster-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('meeting-toggle-roster'));
    expect(screen.queryByTestId('meeting-roster-meta-plain-no-meta')).toBeNull();
    expect(screen.getByTestId('meeting-roster-row-plain-no-meta')).toHaveClass('is-compact');
    const leaderPrimary = screen.getByTestId('meeting-roster-primary-dup-1');
    expect(within(leaderPrimary).getByTestId('meeting-roster-running-tag-dup-1')).toHaveTextContent('奏报中');
    expect(within(leaderPrimary).getByTestId('meeting-roster-team-chip-dup-1')).toHaveClass('text-xs');
    const memberPrimary = screen.getByTestId('meeting-roster-primary-plain-no-meta');
    expect(within(memberPrimary).getByTestId('meeting-roster-running-tag-plain-no-meta')).toHaveTextContent('思考中');

    // 4. Clicking duplicate-name ministers disambiguates with teamName·name
    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    fireEvent.click(screen.getByTestId('court-plaque-team-1'));
    expect(input.value).toBe('@核心研发·项目负责人 ');
    fireEvent.click(screen.getByTestId('court-plaque-team-2'));
    expect(input.value).toBe('@核心研发·项目负责人 @产品设计·项目负责人 ');
  });

  it('clears runtimeError on resend, blocks mentioning empty teams without bogus sessionId, and strips unclosed <thinking> tags', async () => {
    const onClearRuntimeError = vi.fn();
    const onSendRequest = vi.fn(
      async (_req: { clientRequestId: string; text: string }) => ({ ok: true, dispatches: [], assistantTriggered: false }),
    );

    const { rerender } = render(
      <MeetingView
        messages={[
          {
            id: 'a-unclosed',
            role: 'assistant',
            content: '正式结论。<thinking>流式截断未闭合思考不应泄漏',
            timestamp: '2026-12-12T10:00:00Z',
          },
          {
            id: 'a-unclosed-only',
            role: 'assistant',
            content: '<thinking>纯未闭合思考气泡不应渲染',
            timestamp: '2026-12-12T10:00:01Z',
          },
        ]}
        employees={EMPLOYEES.filter((e) => e.teamAgentId === 'team-1')}
        teams={[
          { agentId: 'team-1', name: '核心研发' },
          { agentId: 'team-empty', name: '空团队' },
        ]}
        runtimeError="authentication_failed: 旧错误"
        onClearRuntimeError={onClearRuntimeError}
        onSendRequest={onSendRequest}
      />,
    );

    // P2-8: Unclosed <thinking> tags are stripped cleanly
    expect(screen.getByText('正式结论。')).toBeTruthy();
    expect(screen.queryByText(/流式截断未闭合思考不应泄漏/)).toBeNull();
    expect(screen.queryByText(/纯未闭合思考气泡不应渲染/)).toBeNull();

    // P1-2: Empty team plaque tooltip & click does NOT insert team.agentId as mention
    const emptyPlaque = screen.getByTestId('court-plaque-team-empty');
    expect(emptyPlaque).toHaveAttribute('title', '空团队（暂无可 @ 成员）');
    fireEvent.click(emptyPlaque);
    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    expect(input.value).toBe('');
    expect(screen.getByTestId('meeting-error-banner')).toHaveTextContent('该团队暂无可 @ 的成员');

    // P1-1: Resending a message calls onClearRuntimeError and removes banner when parent clears runtimeError
    fireEvent.change(input, { target: { value: '@公公（会议助理） 重试发送' } });
    fireEvent.click(screen.getByTestId('meeting-send-button'));
    expect(onClearRuntimeError).toHaveBeenCalledTimes(1);
    expect(onSendRequest).toHaveBeenCalledTimes(1);

    rerender(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES.filter((e) => e.teamAgentId === 'team-1')}
        teams={[{ agentId: 'team-1', name: '核心研发' }]}
        runtimeError={null}
        onClearRuntimeError={onClearRuntimeError}
        onSendRequest={onSendRequest}
      />,
    );
    expect(screen.queryByTestId('meeting-error-banner')).toBeNull();
  });

  it('renders static emperor plaque (YOU) and clickable eunuch plaque (公公 (会议助理)) in the court stage', () => {
    render(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
      />,
    );

    const emperorPlaque = screen.getByTestId('court-plaque-emperor');
    expect(emperorPlaque).toHaveTextContent('YOU');
    expect(emperorPlaque.tagName).toBe('DIV');
    expect(emperorPlaque).toHaveClass('meeting-court-plaque', 'meeting-court-plaque--static');

    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    fireEvent.click(emperorPlaque);
    expect(input.value).toBe('');

    const eunuchPlaque = screen.getByTestId('court-plaque-eunuch');
    expect(eunuchPlaque).toHaveTextContent('公公 (会议助理)');
    expect(eunuchPlaque.tagName).toBe('BUTTON');
    expect(eunuchPlaque).toHaveClass('meeting-court-plaque');

    fireEvent.click(eunuchPlaque);
    expect(input.value).toContain('@公公（会议助理）');
  });

  it('optimistically renders user message immediately on send and deduplicates cleanly when backend message arrives', async () => {
    let resolveSend!: (value: { ok: boolean; messageId?: string; dispatches: []; assistantTriggered: boolean }) => void;
    const onSendRequest = vi.fn(
      (_req: { clientRequestId: string; text: string }) =>
        new Promise<{ ok: boolean; messageId?: string; dispatches: []; assistantTriggered: boolean }>((resolve) => {
          resolveSend = resolve;
        }),
    );

    const { rerender } = render(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={onSendRequest}
      />,
    );

    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '@公公（会议助理） 立刻汇报进度' } });
    fireEvent.click(screen.getByTestId('meeting-send-button'));

    // Appears immediately before /api/meeting/send resolves (0ms optimistic render).
    const optimisticRows = screen.getAllByTestId('meeting-user-message');
    expect(optimisticRows).toHaveLength(1);
    expect(optimisticRows[0]).toHaveTextContent('@公公（会议助理） 立刻汇报进度');
    expect(optimisticRows[0]).toHaveAttribute('data-optimistic-status', 'sending');
    const sentClientRequestId = onSendRequest.mock.calls[0]![0].clientRequestId;

    // Resolve HTTP request: even before SSE delivers the canonical message,
    // the optimistic bubble transitions to 'confirmed' so a dropped SSE never strands it in 'sending'.
    await act(async () => {
      resolveSend({ ok: true, messageId: 'srv-msg-1', dispatches: [], assistantTriggered: true });
    });
    expect(screen.getAllByTestId('meeting-user-message')[0]).toHaveAttribute(
      'data-optimistic-status',
      'confirmed',
    );
    rerender(
      <MeetingView
        messages={[
          {
            id: 'srv-msg-1',
            role: 'user',
            content: '@公公（会议助理） 立刻汇报进度',
            timestamp: '2026-12-13T14:30:12.000Z',
            clientRequestId: sentClientRequestId,
            meetingMeta: {
              kind: 'user-message',
              clientRequestId: sentClientRequestId,
              mentionedAssistant: true,
              dispatches: [],
            },
          },
        ]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={onSendRequest}
      />,
    );

    // Strictly deduplicated: exactly 1 user bubble remains, now confirmed.
    const confirmedRows = screen.getAllByTestId('meeting-user-message');
    expect(confirmedRows).toHaveLength(1);
    expect(confirmedRows[0]).toHaveAttribute('data-optimistic-status', 'confirmed');
  });

  it('marks optimistic message failed on send error and clears old error + failed bubble on next send', async () => {
    const onSendRequest = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: '后端不可用', dispatches: [], assistantTriggered: false })
      .mockResolvedValueOnce({ ok: true, messageId: 'srv-msg-2', dispatches: [], assistantTriggered: false });

    render(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={onSendRequest}
      />,
    );

    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '第一次发送' } });
    fireEvent.click(screen.getByTestId('meeting-send-button'));

    await waitFor(() => {
      expect(screen.getByTestId('meeting-error-banner')).toHaveTextContent('后端不可用');
      expect(screen.getByTestId('meeting-user-send-failed')).toHaveTextContent('发送失败');
    });

    expect(screen.getByTestId('meeting-input')).toHaveValue(onSendRequest.mock.calls[0]![0].text);
    // Next send clears both the error banner and the prior failed optimistic bubble.
    fireEvent.change(input, { target: { value: '第二次发送' } });
    fireEvent.click(screen.getByTestId('meeting-send-button'));

    await waitFor(() => {
      expect(screen.queryByTestId('meeting-error-banner')).toBeNull();
      expect(screen.queryByTestId('meeting-user-send-failed')).toBeNull();
    });
    const rows = screen.getAllByTestId('meeting-user-message');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('第二次发送');
  });

  it('renders user footer (full timestamp + quote + copy) and reply footer (quote + copy without duplicate timestamp) with copy feedback and quote-bar roundtrip', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const onSendRequest = vi.fn(
      async (_req: { clientRequestId: string; text: string }) => ({ ok: true, dispatches: [], assistantTriggered: false }),
    );

    render(
      <MeetingView
        messages={[
          {
            id: 'u-1',
            role: 'user',
            content: '@公公（会议助理） 汇总一下进度',
            timestamp: '2026-12-13T14:39:12.000Z',
          },
          {
            id: 'a-1',
            role: 'assistant',
            content: '目前已有 3 个团队完成交付。',
            timestamp: '2026-12-13T14:39:28.000Z',
          },
        ]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={onSendRequest}
      />,
    );

    // User footer: compact HH:mm timestamp (full YYYY-MM-DD HH:mm:ss in title) + quote + copy.
    const userFooter = screen.getByTestId('meeting-user-footer');
    const userTs = within(userFooter).getByTestId('meeting-user-timestamp');
    expect(userTs.textContent).toMatch(/^\d{2}:\d{2}$/);
    expect(userTs.getAttribute('title')).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(within(userFooter).getByTestId('meeting-quote-button')).toBeTruthy();
    const userCopyBtn = within(userFooter).getByTestId('meeting-copy-button');

    // Reply header has compact HH:mm timestamp (full in title); reply footer has quote + copy without repeating timestamp.
    const replyTs = screen.getByTestId('meeting-reply-timestamp');
    expect(replyTs.textContent).toMatch(/^\d{2}:\d{2}$/);
    expect(replyTs.getAttribute('title')).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const replyFooter = screen.getByTestId('meeting-reply-footer');
    expect(within(replyFooter).queryByTestId('meeting-reply-timestamp')).toBeNull();

    // Copy button writes plain text and flips to copied state.
    fireEvent.click(userCopyBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('@公公（会议助理） 汇总一下进度');
      expect(userCopyBtn).toHaveAttribute('data-copied', 'true');
    });

    // Click quote on assistant reply -> quote bar appears with neutral message-quote styling & can be cancelled.
    fireEvent.click(within(replyFooter).getByTestId('meeting-quote-button'));
    const meetingQuoteBar = screen.getByTestId('meeting-quote-bar');
    expect(meetingQuoteBar).toHaveClass('message-quote', 'bg-transparent', 'gap-2.5');
    expect(meetingQuoteBar.className).not.toContain('border-[var(--accent)]');
    const meetingQuoteRule = meetingQuoteBar.querySelector<HTMLElement>('[aria-hidden="true"]')!;
    expect(meetingQuoteRule).toHaveClass('w-0.5', 'my-0.75', 'bg-[var(--quote-rule)]');
    expect(meetingQuoteBar).toHaveTextContent('公公（会议助理）');
    expect(meetingQuoteBar).toHaveTextContent('目前已有 3 个团队完成交付。');

    fireEvent.click(screen.getByTestId('meeting-quote-clear'));
    expect(screen.queryByTestId('meeting-quote-bar')).toBeNull();

    expect(screen.getByTestId('meeting-input')).toHaveFocus();
    // Quote again and submit -> quoted prefix is embedded in sent text and quote bar clears.
    fireEvent.click(within(replyFooter).getByTestId('meeting-quote-button'));
    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '请催一下其余团队' } });
    fireEvent.click(screen.getByTestId('meeting-send-button'));

    await waitFor(() => {
      expect(onSendRequest).toHaveBeenCalledTimes(1);
    });
    expect(onSendRequest.mock.calls[0]![0].text).toBe(
      '> 引用 公公（会议助理）：目前已有 3 个团队完成交付。\n\n请催一下其余团队',
    );
    expect(screen.queryByTestId('meeting-quote-bar')).toBeNull();
  });

  it('centers message list and composer inner containers to max-w-5xl (1024px) while keeping outer scroll container full-width (Plan 1)', () => {
    render(
      <MeetingView
        title="智能体会议"
        messages={[
          {
            id: 'msg-center-1',
            role: 'user',
            content: '测试居中宽度',
            timestamp: '2026-12-15T05:00:00.000Z',
          },
        ]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
      />,
    );

    const view = screen.getByTestId('meeting-view');
    expect(view).toHaveClass('relative', 'bg-[var(--meeting-surface)]');
    expect(view.querySelector('header')).toHaveClass('bg-[var(--meeting-surface)]');
    expect(view.querySelector('header svg')).toHaveClass('app-icon-team', 'h-4', 'w-4', 'text-[var(--accent)]');
    expect(view.querySelector('header svg')).not.toHaveClass('app-icon-message-circle');
    expect(screen.getByTestId('meeting-split')).toHaveClass('meeting-split', 'relative');

    const scrollOuter = screen.getByTestId('meeting-message-list');
    expect(scrollOuter).toHaveClass('overflow-y-auto', 'px-4', 'pt-5');
    expect(scrollOuter).not.toHaveClass('pb-36', 'max-w-5xl', 'max-w-3xl', 'px-6');
    expect(scrollOuter).toHaveStyle({ paddingBottom: '144px' });
    expect(scrollOuter).toHaveAttribute('data-bottom-padding', '144');

    const msgInner = screen.getByTestId('meeting-message-list-inner');
    expect(msgInner).toHaveClass('mx-auto', 'w-full', 'max-w-5xl', 'px-3');

    const composerOverlay = screen.getByTestId('meeting-composer-overlay');
    expect(composerOverlay).toHaveClass(
      'pointer-events-none',
      'absolute',
      'inset-x-0',
      'bottom-0',
      'z-30',
      'px-4',
      'pb-4',
    );
    expect(composerOverlay).not.toHaveClass('border-t', 'shrink-0');

    const fade = screen.getByTestId('meeting-composer-fade');
    expect(fade).toHaveClass('pointer-events-none', 'absolute', 'inset-x-0', 'bottom-0', 'h-32');
    expect(fade.getAttribute('style') ?? '').toContain('var(--meeting-surface-a0)');
    expect(fade.getAttribute('style') ?? '').not.toContain('transparent');

    const composerInner = screen.getByTestId('meeting-composer-inner');
    expect(composerInner).toHaveClass('pointer-events-auto', 'relative', 'w-full', 'max-w-5xl');
    expect(screen.queryByTestId('meeting-selected-mentions')).toBeNull();
    expect(screen.queryByText(/未指定成员/)).toBeNull();
    expect(screen.queryByText(/本次发送给/)).toBeNull();
  });

  it('measures MeetingComposer with ResizeObserver and dynamically updates message-list bottom padding with a 144px floor', () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    let resizeCallback: ResizeObserverCallback | null = null;
    const observed: Element[] = [];
    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }
      observe(target: Element) {
        observed.push(target);
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver as unknown as typeof ResizeObserver);

    try {
      render(
        <MeetingView
          messages={[
            {
              id: 'm1',
              role: 'user',
              content: '最后一条消息必须完整可见',
              timestamp: '2026-12-15T05:00:00.000Z',
            },
          ]}
          employees={EMPLOYEES}
          teams={TEAMS}
          onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
        />,
      );

      const overlay = screen.getByTestId('meeting-composer-overlay');
      const scrollOuter = screen.getByTestId('meeting-message-list');
      expect(observed).toContain(overlay);
      fireEvent.click(screen.getByTestId('meeting-toggle-roster'));
      const rosterList = screen.getByTestId('meeting-roster-list');
      expect(rosterList).toHaveStyle({ paddingBottom: '64px' });
      expect(rosterList).toHaveAttribute('data-bottom-padding', '64');

      let measuredHeight = 112;
      expect(resizeCallback).toBeTypeOf('function');
      expect(scrollOuter).toHaveStyle({ paddingBottom: '144px' });

      const rectSpy = vi.spyOn(overlay, 'getBoundingClientRect');
      rectSpy.mockImplementation(() => ({ height: measuredHeight } as DOMRect));

      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      // Heights below the floor keep the 144px minimum clearance.
      expect(scrollOuter).toHaveStyle({ paddingBottom: '144px' });
      expect(scrollOuter).toHaveAttribute('data-bottom-padding', '144');
      // Roster list clears the measured composer (height + 16px, floor 64px).
      expect(rosterList).toHaveStyle({ paddingBottom: '128px' });
      expect(rosterList).toHaveAttribute('data-bottom-padding', '128');

      measuredHeight = 236.2;
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      expect(scrollOuter).toHaveStyle({ paddingBottom: '237px' });
      expect(scrollOuter).toHaveAttribute('data-bottom-padding', '237');
      expect(rosterList).toHaveStyle({ paddingBottom: '253px' });
      expect(rosterList).toHaveAttribute('data-bottom-padding', '253');

      measuredHeight = 168;
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      expect(scrollOuter).toHaveStyle({ paddingBottom: '168px' });
      expect(rosterList).toHaveStyle({ paddingBottom: '184px' });
      expect(rosterList).toHaveAttribute('data-bottom-padding', '184');
    } finally {
      vi.stubGlobal('ResizeObserver', originalResizeObserver);
    }
  });

  it('pins initial load to the bottom and follows appended messages only while stuck to bottom', () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.getAttribute('data-testid') === 'meeting-message-list') return 900;
        return originalDescriptor?.get ? originalDescriptor.get.call(this) : 0;
      },
    });
    const makeProps = (items: { id: string; content: string }[]) => ({
      messages: items.map(({ id, content }) => ({
        id,
        role: 'user' as const,
        content,
        timestamp: '2026-12-15T05:00:00.000Z',
      })),
      employees: EMPLOYEES,
      teams: TEAMS,
      onSendRequest: vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false })),
    });

    try {
      const { rerender } = render(
        <MeetingView {...makeProps([{ id: 'm1', content: '第一条' }])} />,
      );
      const scrollOuter = screen.getByTestId('meeting-message-list');
      // Initial mount/load anchors to the latest message.
      expect(scrollOuter.scrollTop).toBe(900);

      let scrollHeight = 900;
      Object.defineProperty(scrollOuter, 'scrollHeight', {
        configurable: true,
        get: () => scrollHeight,
      });
      Object.defineProperty(scrollOuter, 'clientHeight', {
        configurable: true,
        value: 400,
      });

      // User scrolls up 300px to read history.
      scrollOuter.scrollTop = 900 - 400 - 300;
      fireEvent.scroll(scrollOuter);

      // Appending a message must not yank the user back to the bottom.
      scrollHeight = 1100;
      rerender(
        <MeetingView
          {...makeProps([
            { id: 'm1', content: '第一条' },
            { id: 'm2', content: '第二条' },
          ])}
        />,
      );
      expect(scrollOuter.scrollTop).toBe(200);

      // Returning to the bottom re-enables follow-the-tail for later appends.
      scrollOuter.scrollTop = 1100 - 400;
      fireEvent.scroll(scrollOuter);
      scrollHeight = 1250;
      rerender(
        <MeetingView
          {...makeProps([
            { id: 'm1', content: '第一条' },
            { id: 'm2', content: '第二条' },
            { id: 'm3', content: '第三条' },
          ])}
        />,
      );
      expect(scrollOuter.scrollTop).toBe(1250);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalDescriptor);
      } else {
        delete (HTMLElement.prototype as { scrollHeight?: unknown }).scrollHeight;
      }
    }
  });

  it('clamps popover max-height to the space between composer anchor and meeting header bottom', () => {
    render(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
      />,
    );
    const view = screen.getByTestId('meeting-view');
    const header = view.querySelector('header');
    expect(header).toBeTruthy();
    const inner = screen.getByTestId('meeting-composer-inner');
    const overlay = screen.getByTestId('meeting-composer-overlay');
    let headerBottom = 100;
    let innerTop = 340;
    vi.spyOn(header as HTMLElement, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 48, bottom: headerBottom } as DOMRect),
    );
    vi.spyOn(view, 'getBoundingClientRect').mockImplementation(() => ({ top: 48 } as DOMRect));
    vi.spyOn(inner, 'getBoundingClientRect').mockImplementation(() => ({ top: innerTop } as DOMRect));

    fireEvent.change(screen.getByTestId('meeting-input'), { target: { value: '选人 @' } });
    expect(screen.getByTestId('meeting-mention-picker')).toBeTruthy();
    expect(overlay.style.getPropertyValue('--meeting-picker-max-height')).toBe('220px');

    headerBottom = 260;
    fireEvent(window, new Event('resize'));
    expect(overlay.style.getPropertyValue('--meeting-picker-max-height')).toBe('60px');

    headerBottom = 120;
    innerTop = 400;
    fireEvent(window, new Event('resize'));
    expect(overlay.style.getPropertyValue('--meeting-picker-max-height')).toBe('260px');

    headerBottom = 300;
    fireEvent(window, new Event('resize'));
    expect(overlay.style.getPropertyValue('--meeting-picker-max-height')).toBe('80px');

    headerBottom = 400;
    fireEvent(window, new Event('resize'));
    expect(overlay.style.getPropertyValue('--meeting-picker-max-height')).toBe('0px');
  });

  it('falls back to the MeetingView top when the header is absent', () => {
    render(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
      />,
    );
    const view = screen.getByTestId('meeting-view');
    const inner = screen.getByTestId('meeting-composer-inner');
    const overlay = screen.getByTestId('meeting-composer-overlay');
    vi.spyOn(view, 'querySelector').mockReturnValue(null);
    vi.spyOn(view, 'getBoundingClientRect').mockImplementation(() => ({ top: 120 } as DOMRect));
    vi.spyOn(inner, 'getBoundingClientRect').mockImplementation(() => ({ top: 340 } as DOMRect));

    fireEvent.change(screen.getByTestId('meeting-input'), { target: { value: '选人 @' } });
    expect(screen.getByTestId('meeting-mention-picker')).toBeTruthy();
    expect(overlay.style.getPropertyValue('--meeting-picker-max-height')).toBe('200px');
  });

  it('keeps the last message pinned to the bottom as composer height grows only while stuck to bottom', () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    let resizeCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver as unknown as typeof ResizeObserver);

    try {
      render(
        <MeetingView
          messages={[
            {
              id: 'm1',
              role: 'user',
              content: '历史消息',
              timestamp: '2026-12-15T05:00:00.000Z',
            },
          ]}
          employees={EMPLOYEES}
          teams={TEAMS}
          onSendRequest={vi.fn(async () => ({ ok: true, dispatches: [], assistantTriggered: false }))}
        />,
      );

      const overlay = screen.getByTestId('meeting-composer-overlay');
      const scrollOuter = screen.getByTestId('meeting-message-list');
      let scrollHeight = 900;
      Object.defineProperty(scrollOuter, 'scrollHeight', {
        configurable: true,
        get: () => scrollHeight,
      });
      Object.defineProperty(scrollOuter, 'clientHeight', {
        configurable: true,
        value: 400,
      });

      let measuredHeight = 240;
      const rectSpy = vi.spyOn(overlay, 'getBoundingClientRect');
      rectSpy.mockImplementation(() => ({ height: measuredHeight } as DOMRect));
      scrollHeight = 980;
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      // Still at bottom: growing composer padding keeps the tail fully visible.
      expect(scrollOuter).toHaveStyle({ paddingBottom: '240px' });
      expect(scrollOuter.scrollTop).toBe(980);

      // User scrolls up to read history; a later composer resize must not yank them back.
      scrollOuter.scrollTop = 120;
      fireEvent.scroll(scrollOuter);
      measuredHeight = 300;
      scrollHeight = 1100;
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      expect(scrollOuter).toHaveStyle({ paddingBottom: '300px' });
      expect(scrollOuter.scrollTop).toBe(120);
    } finally {
      vi.stubGlobal('ResizeObserver', originalResizeObserver);
    }
  });

  it('keeps composer and popovers above the roster drawer and allows selecting a member then sending without blocking input', async () => {
    const onSendRequest = vi.fn(
      async (_req: { clientRequestId: string; text: string }) => ({ ok: true, dispatches: [], assistantTriggered: false }),
    );
    render(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={onSendRequest}
      />,
    );

    const overlay = screen.getByTestId('meeting-composer-overlay');
    expect(overlay).toHaveClass('z-30');
    expect(overlay).not.toHaveClass('z-20');

    fireEvent.click(screen.getByTestId('meeting-toggle-roster'));
    const roster = screen.getByTestId('meeting-roster-panel');
    expect(within(roster).getByTestId('meeting-roster-close')).toBeTruthy();

    // Pick a member from the still-open drawer: focus returns to the input and typing/sending works.
    fireEvent.click(within(roster).getByTestId('meeting-roster-row-e1'));
    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    expect(input.value).toBe('@研发负责人 ');
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: '@研发负责人 请汇报' } });

    // Mention popovers stay inside the elevated composer stacking context above the drawer.
    fireEvent.change(screen.getByTestId('meeting-input'), { target: { value: '选人 @' } });
    const picker = screen.getByTestId('meeting-mention-picker');
    expect(picker.closest('[data-testid="meeting-composer-overlay"]')).not.toBeNull();
    expect(picker).toHaveClass('meeting-at-picker');

    fireEvent.change(input, { target: { value: '@研发负责人 请汇报' } });
    expect(screen.queryByTestId('meeting-mention-picker')).toBeNull();

    // Sending while the drawer is open still reaches the meeting send pipeline.
    fireEvent.click(screen.getByTestId('meeting-send-button'));
    await waitFor(() => {
      expect(onSendRequest).toHaveBeenCalledTimes(1);
    });
    expect(onSendRequest.mock.calls[0]![0].text).toContain('@研发负责人 请汇报');
  });

  it('deletes a failed optimistic meeting bubble in one click without dialog while preserving composer draft', async () => {
    const onSendRequest = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: '网络超时', dispatches: [], assistantTriggered: false });

    render(
      <MeetingView
        messages={[
          {
            id: 'srv-ok-1',
            role: 'user',
            content: '之前已发送成功的消息',
            timestamp: '2026-12-16T07:50:00.000Z',
          },
        ]}
        employees={EMPLOYEES}
        teams={TEAMS}
        onSendRequest={onSendRequest}
      />,
    );

    // Normal confirmed user bubble never shows failed delete pill.
    expect(screen.queryByTestId('meeting-delete-failed-message')).toBeNull();

    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '@公公（会议助理） 请各团队汇报当前交付状态' } });
    fireEvent.click(screen.getByTestId('meeting-send-button'));

    await waitFor(() => {
      expect(screen.getByTestId('meeting-user-send-failed')).toHaveTextContent('发送失败');
    });
    const deleteBtn = screen.getByTestId('meeting-delete-failed-message');
    expect(deleteBtn).toHaveClass('failed-message-delete-pill');
    expect(deleteBtn).toHaveTextContent('删除');

    // Draft in composer is preserved after failed send.
    expect(input.value).toBe('@公公（会议助理） 请各团队汇报当前交付状态');

    // One-click delete removes ONLY the failed optimistic bubble, clears error banner, and preserves composer draft.
    fireEvent.click(deleteBtn);
    expect(screen.queryByTestId('meeting-user-send-failed')).toBeNull();
    expect(screen.queryByTestId('meeting-delete-failed-message')).toBeNull();
    expect(screen.queryByTestId('meeting-error-banner')).toBeNull();
    expect(screen.getAllByTestId('meeting-user-message')).toHaveLength(1);
    expect(screen.getAllByTestId('meeting-user-message')[0]).toHaveTextContent('之前已发送成功的消息');
    expect(input.value).toBe('@公公（会议助理） 请各团队汇报当前交付状态');
  });

  it('does not clear an unrelated non-send-failure error banner when deleting a failed meeting bubble', async () => {
    const onSendRequest = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: '网络超时', dispatches: [], assistantTriggered: false });

    render(
      <MeetingView
        messages={[]}
        employees={EMPLOYEES.filter((e) => e.teamAgentId === 'team-1')}
        teams={[
          { agentId: 'team-1', name: '核心研发' },
          { agentId: 'team-empty', name: '空团队' },
        ]}
        onSendRequest={onSendRequest}
      />,
    );

    const input = screen.getByTestId('meeting-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '失败消息' } });
    fireEvent.click(screen.getByTestId('meeting-send-button'));

    await waitFor(() => {
      expect(screen.getByTestId('meeting-user-send-failed')).toHaveTextContent('发送失败');
    });

    // Trigger an unrelated non-send-failure banner (empty team plaque).
    fireEvent.click(screen.getByTestId('court-plaque-team-empty'));
    expect(screen.getByTestId('meeting-error-banner')).toHaveTextContent('该团队暂无可 @ 的成员');

    // Deleting the failed bubble must keep the unrelated banner intact.
    fireEvent.click(screen.getByTestId('meeting-delete-failed-message'));
    expect(screen.queryByTestId('meeting-user-send-failed')).toBeNull();
    expect(screen.getByTestId('meeting-error-banner')).toHaveTextContent('该团队暂无可 @ 的成员');
  });
});
