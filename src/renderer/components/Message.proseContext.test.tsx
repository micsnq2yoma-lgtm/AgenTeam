/**
 * 回归不变量：聊天 assistant 正文容器 MUST 携带 `ai-message-content`。
 *
 * 背景（PRD 0.2.34 Part 2）：该 CSS 类曾长期是死代码，导致规范和实际渲染
 * 分叉。本测试继续固定 host prose 接线；具体字号、行高、列表与 compact 节奏
 * 现由内层 `.markdown-content` 单一拥有并由 Markdown.typography.test 覆盖。
 *
 * 本测试把接线本身固化为不变量：下次重构 Message.tsx 时该类再静默脱落，
 * 这里会先红。覆盖 string 与 ContentBlock[] 两个 assistant 分支（第三个
 * widget-segment 分支共享同一容器 class 字符串，但 mount WidgetRenderer
 * 需要 iframe/postMessage 桩，不值得为同一断言引入；见 Message.tsx
 * renderWidgetSegments 的文本段容器）。
 */
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/context/ImagePreviewContext', () => ({
    useImagePreview: () => ({ openPreview: vi.fn() }),
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
    useWorkspaceFileService: () => ({
        isAvailable: false,
        checkPaths: vi.fn(),
        checkLocalPaths: vi.fn(),
        openWithDefault: vi.fn(),
        openPathWithDefault: vi.fn(),
        openPathExternal: vi.fn(),
        openInFinder: vi.fn(),
        readPreview: vi.fn(),
        readLocalPreview: vi.fn(),
        readFileAsBlobUrl: vi.fn(),
        readLocalFileAsBlobUrl: vi.fn(),
    }),
}));

vi.mock('@/analytics', () => ({ track: vi.fn() }));

import Message from '@/components/Message';
import { renderWithTheme } from '@/test/renderWithTheme';
import type { Message as MessageType } from '@/types/chat';
import {
    SPACE_ISSUE_CONTEXT_TAG,
    TASK_COMMENT_TAG,
    buildGoalContextReminder,
    buildGoalContinuationReminder,
} from '../../shared/systemReminder';

function assistantMessage(content: MessageType['content']): MessageType {
    return {
        id: 'm-prose-test',
        role: 'assistant',
        content,
        timestamp: new Date('2026-06-12T00:00:00Z'),
    };
}

function userMessage(content: string): MessageType {
    return {
        id: 'm-space-issue-test',
        role: 'user',
        content,
        timestamp: new Date('2026-07-06T00:00:00Z'),
    };
}

it('uses the full composer width for process cards and assistant prose', () => {
    const { container } = render(
        <Message message={assistantMessage([{ type: 'text', text: 'Hello' }])} />
    );
    const article = container.querySelector('[data-role="assistant"] article');
    expect(article).toHaveClass('w-full', 'py-2');
    expect(article?.className).not.toMatch(/mx-auto|max-w-|px-/);
    expect(article?.querySelector('.ai-message-content')?.parentElement).not.toHaveClass('px-1');
});

it('keeps assistant actions aligned with the message', () => {
    const { container } = render(<Message message={assistantMessage([{ type: 'text', text: 'Hello' }])} />);
    expect(container.querySelector('[class~="group/actions"]')).not.toHaveClass('px-4');
});

it('keeps system card padding inside the border', () => {
    const { container } = render(<Message message={userMessage('<local-command-stdout>cost</local-command-stdout>')} />);
    const card = container.querySelector('.border.p-4');
    expect(card).toBeInTheDocument();
    expect(card?.parentElement).not.toHaveClass('px-4');
});

it('aligns plain text fallback with the same edge', () => {
    const { container } = render(<Message message={assistantMessage('Hello')} />);
    expect(container.querySelector('[data-role="assistant"]')).not.toHaveClass('px-4');
});

describe('assistant 正文 prose 上下文接线（ai-message-content）', () => {
    it('string 分支容器携带 ai-message-content', () => {
        const { container } = render(
            <Message message={assistantMessage('你好，这是一段 AI 回复。')} />
        );
        const prose = container.querySelector('.ai-message-content');
        expect(prose).not.toBeNull();
        expect(prose!.textContent).toContain('这是一段 AI 回复');
    });

    it('ContentBlock[] 分支的文本块容器携带 ai-message-content', () => {
        const { container } = render(
            <Message
                message={assistantMessage([
                    { type: 'text', text: '块模式下的 AI 回复文本。' },
                ] as MessageType['content'])}
            />
        );
        const prose = container.querySelector('.ai-message-content');
        expect(prose).not.toBeNull();
        expect(prose!.textContent).toContain('块模式下的 AI 回复文本');
    });
});

describe('user bubble Markdown heading semantics', () => {
    it.each(['\n', '\r\n'])('renders an adjacent --- as a separator with %j line endings', newline => {
        const source = ['第一行正文', '第二行正文', '---', '下一段正文'].join(newline);
        const { container } = render(<Message message={userMessage(source)} />);
        const prose = container.querySelector('.user-message-content')!;

        expect(prose.querySelector('h1, h2, h3, h4, h5, h6')).toBeNull();
        expect(prose.querySelector('p')?.textContent).toBe('第一行正文\n第二行正文');
        expect(prose.querySelector('p br')).not.toBeNull();
        expect(prose.querySelector('hr')).not.toBeNull();
        expect(prose.querySelector('hr + p')?.textContent).toBe('下一段正文');
    });

    it('renders explicit ATX headings but leaves inline and unspaced hashes as text', () => {
        const source = '句中 # 只是符号\n\n结果：## 仍然是正文\n\n#标签\n\n# 真正的标题\n\n## 二级标题';
        const { container } = render(<Message message={userMessage(source)} />);
        const prose = container.querySelector('.user-message-content')!;

        expect([...prose.querySelectorAll('h1, h2')].map(node => node.textContent))
            .toEqual(['真正的标题', '二级标题']);
        expect([...prose.querySelectorAll('p')].map(node => node.textContent))
            .toEqual(['句中 # 只是符号', '结果：## 仍然是正文', '#标签']);
    });

    it('keeps default assistant Setext headings', () => {
        const { container } = render(<Message message={assistantMessage('标题\n---')} />);

        expect(container.querySelector('.ai-message-content h2')?.textContent).toBe('标题');
        expect(container.querySelector('hr')).toBeNull();
    });
});

describe('Task comment system-reminder user bubble', () => {
    it('shows only the visible human comment with the Task comment badge', () => {
        const content = [
            '<system-reminder>',
            `<${TASK_COMMENT_TAG}>`,
            '<instruction>hidden local Task reply protocol</instruction>',
            '<task>hidden task path and identifiers</task>',
            `</${TASK_COMMENT_TAG}>`,
            '</system-reminder>',
            '先不要升级数据库驱动，只修另外一个。',
        ].join('\n');

        const { container } = render(<Message message={userMessage(content)} />);

        expect(container).toHaveTextContent(/Task 评论|Task comment/);
        expect(container).toHaveTextContent('先不要升级数据库驱动，只修另外一个。');
        expect(container).not.toHaveTextContent('hidden local Task reply protocol');
        expect(container).not.toHaveTextContent('hidden task path and identifiers');
    });
});

describe('chat Markdown fenced code horizontal scroll ownership', () => {
    const longCode = [
        '```text',
        'a long unwrapped code line that must stay inside its own horizontal scroll surface',
        '```',
    ].join('\n');

    it('keeps user/query code blocks horizontally scrollable', () => {
        const { container } = renderWithTheme(<Message message={userMessage(longCode)} />);

        expect(container.querySelector('.user-message-content pre')).toHaveClass('overflow-x-auto');
    });

    it('keeps assistant code blocks horizontally scrollable', () => {
        const { container } = renderWithTheme(<Message message={assistantMessage(longCode)} />);

        expect(container.querySelector('.ai-message-content pre')).toHaveClass('overflow-x-auto');
    });
});

describe('Space issue system-reminder user bubble', () => {
    it('hides the operational payload and renders the Space issue badge with visible text', () => {
        const visibleText = 'AgenTeam Space 已投递一个 Issue 通知，Registered Agent 开始处理。';
        const content = [
            '<system-reminder>',
            `<${SPACE_ISSUE_CONTEXT_TAG}>`,
            '<agenteam-space-event version="1" type="issue-delivery">',
            '<issue-instruction>hidden issue instructions</issue-instruction>',
            '<issue id="issue_1">hidden issue facts</issue>',
            '</agenteam-space-event>',
            `</${SPACE_ISSUE_CONTEXT_TAG}>`,
            '</system-reminder>',
            visibleText,
        ].join('\n');

        const { container } = render(<Message message={userMessage(content)} />);

        expect(container).toHaveTextContent('Space issue');
        expect(container).toHaveTextContent(visibleText);
        expect(container).not.toHaveTextContent('hidden issue instructions');
        expect(container).not.toHaveTextContent('hidden issue facts');
    });

    it('does not render a bubble when visible text is missing', () => {
        const content = [
            '<system-reminder>',
            `<${SPACE_ISSUE_CONTEXT_TAG}>`,
            '<agenteam-space-event version="1" type="issue-delivery">',
            '<issue-instruction>hidden issue instructions</issue-instruction>',
            '<issue id="issue_1">hidden issue facts</issue>',
            '</agenteam-space-event>',
            `</${SPACE_ISSUE_CONTEXT_TAG}>`,
            '</system-reminder>',
        ].join('\n');

        const { container } = render(<Message message={userMessage(content)} />);

        expect(container.querySelector('[data-role="user"]')).toBeNull();
        expect(container).not.toHaveTextContent('hidden issue instructions');
        expect(container).not.toHaveTextContent('hidden issue facts');
    });
});

describe('Heartbeat system-reminder user bubble', () => {
    it('hides cron relay payload and renders only the visible system notice', () => {
        const content = [
            '<system-reminder>',
            '<HEARTBEAT>',
            '<instruction>hidden relay instruction</instruction>',
            '<task-meta>hidden task metadata</task-meta>',
            '<task-result>hidden task result</task-result>',
            '</HEARTBEAT>',
            '</system-reminder>',
            '[System]收到来自系统投送的信息',
        ].join('\n');

        const { container } = render(<Message message={userMessage(content)} />);

        expect(container).toHaveTextContent('[System]收到来自系统投送的信息');
        expect(container).toHaveTextContent(/Heartbeat|心跳感知/);
        expect(container).not.toHaveTextContent('hidden relay instruction');
        expect(container).not.toHaveTextContent('hidden task metadata');
        expect(container).not.toHaveTextContent('hidden task result');
    });
});

describe('Goal system-reminder user bubble', () => {
    it('renders the first Goal query with the Goal Mode badge', () => {
        const objective = '分析这个项目有什么价值';
        const content = buildGoalContextReminder({
            objective,
            goalId: 'goal_first',
            goalStatus: 'active',
            turnNumber: 1,
            visibleUserMessage: objective,
        });

        const { container } = render(<Message message={userMessage(content)} />);

        expect(container.querySelector('[data-role="user"]')).not.toBeNull();
        expect(container).toHaveTextContent(/Goal Mode|目标模式/);
        expect(container).toHaveTextContent(objective);
        expect(container).not.toHaveTextContent('Continue working toward the active AgenTeam Goal');
    });

    it('does not render pure hidden Goal reminders as user bubbles', () => {
        const content = buildGoalContinuationReminder({
            objective: 'hidden updated objective',
            goalId: 'goal_123',
            goalStatus: 'active',
            turnNumber: 2,
        });

        const { container } = render(<Message message={userMessage(content)} />);

        expect(container.querySelector('[data-role="user"]')).toBeNull();
        expect(container).not.toHaveTextContent('hidden updated objective');
    });

    it('renders Goal context visible tail with the Goal Mode badge only', () => {
        const content = buildGoalContextReminder({
            objective: 'hidden objective',
            goalId: 'goal_123',
            goalStatus: 'paused',
            turnNumber: 3,
            visibleUserMessage: 'Please run tests before continuing',
        });

        const { container } = render(<Message message={userMessage(content)} />);

        expect(container).toHaveTextContent(/Goal Mode|目标模式/);
        expect(container).toHaveTextContent('Please run tests before continuing');
        expect(container).not.toHaveTextContent('hidden objective');
        expect(container).not.toHaveTextContent('Continue the active Goal');
    });
});

describe('Cross-session request system-reminder user bubble', () => {
    it.each([
        ['Planning &amp; Review', 'Planning & Review'],
        ['Atmer@Example-Mac.local', 'Atmer@Example-Mac.local'],
        ['Atmer &amp; Review@Win &quot;Desk&quot;', 'Atmer & Review@Win "Desk"'],
    ])('renders request source %s without leaking protocol metadata', (sourceAttribute, sourceLabel) => {
        const content = [
            '<system-reminder>',
            '<agenteam-session-event',
            '  version="1"',
            '  type="send.request"',
            '  event_id="evt-visible-request"',
            '  source_session_id="session-source"',
            `  source_label="${sourceAttribute}"`,
            '  target_session_id="session-target"',
            '  source_notification="auto">',
            '<event-summary>',
            'hidden delivery instructions',
            '</event-summary>',
            '<payload>',
            'Please review the release checklist.',
            '</payload>',
            '</agenteam-session-event>',
            '</system-reminder>',
        ].join('\n');

        const { container } = render(<Message message={userMessage(content)} />);

        expect(container.querySelector('[data-role="user"]')).not.toBeNull();
        expect(container).toHaveTextContent('Please review the release checklist.');
        expect(container).toHaveTextContent(sourceLabel);
        expect(container).not.toHaveTextContent('hidden delivery instructions');
        expect(container).not.toHaveTextContent('source_session_id');
    });

    it.each([
        ['[feishu] 管家负责人', 'feishu', '飞书', '管家负责人'],
        ['[openclaw-weixin] 项目负责人', 'openclaw-weixin', '微信', '项目负责人'],
        ['[openclaw-feishu] 管家负责人', 'openclaw-feishu', '飞书', '管家负责人'],
        ['[openclaw-wecom] 运维组', 'openclaw-wecom', '企业微信', '运维组'],
        ['[openclaw-dingtalk] 研发群', 'openclaw-dingtalk', '钉钉', '研发群'],
        ['[openclaw-telegram] TG值班', 'openclaw-telegram', 'Telegram', 'TG值班'],
        ['[openclaw:feishu] 飞书助理', 'openclaw:feishu', '飞书', '飞书助理'],
        ['[lark] Lark助理', 'lark', '飞书', 'Lark助理'],
        ['[Feishu] 大小写助理', 'Feishu', '飞书', '大小写助理'],
        ['[wecom] 企微助理', 'wecom', '企业微信', '企微助理'],
        ['[dingtalk] 钉钉助理', 'dingtalk', '钉钉', '钉钉助理'],
        ['[qqbot] QQ助理', 'qqbot', 'QQ', 'QQ助理'],
        ['[telegram] TG助理', 'telegram', 'Telegram', 'TG助理'],
        ['[feishu]', 'feishu', '飞书', '飞书'],
    ])('renders official platform icon instead of bracket prefix for %s', (sourceAttribute, expectedToken, expectedPlatformName, expectedCleanLabel) => {
        const content = [
            '<system-reminder>',
            '<agenteam-session-event',
            '  version="1"',
            '  type="send.request"',
            '  event_id="evt-channel-icon"',
            '  source_session_id="session-im-source"',
            `  source_label="${sourceAttribute}"`,
            '  target_session_id="session-target"',
            '  source_notification="auto">',
            '<event-summary>',
            'hidden delivery instructions',
            '</event-summary>',
            '<payload>',
            '请处理该请求。',
            '</payload>',
            '</agenteam-session-event>',
            '</system-reminder>',
        ].join('\n');

        const { container } = render(<Message message={userMessage(content)} />);
        const badge = container.querySelector('[data-session-request-badge="true"]');
        expect(badge).not.toBeNull();

        const icon = badge?.querySelector('img');
        expect(icon).not.toBeNull();
        expect(icon?.getAttribute('alt')).toBe(expectedPlatformName);
        expect(icon?.getAttribute('title')).toBe(expectedPlatformName);
        expect(icon?.getAttribute('data-session-request-channel')).toBe(expectedToken);
        expect(icon?.getAttribute('src')).toBeTruthy();

        expect(badge).toHaveTextContent(expectedCleanLabel);
        expect(badge).not.toHaveTextContent(`[${expectedToken}]`);
    });

    it.each([
        '前端体验助理',
        '[custom] Foo',
        '[P0] 紧急修复',
    ])('keeps plain or unknown bracketed source_label %s intact without channel icon', (sourceAttribute) => {
        const content = [
            '<system-reminder>',
            '<agenteam-session-event',
            '  version="1"',
            '  type="send.request"',
            '  event_id="evt-plain-source"',
            '  source_session_id="session-plain-source"',
            `  source_label="${sourceAttribute}"`,
            '  target_session_id="session-target"',
            '  source_notification="auto">',
            '<event-summary>',
            'hidden delivery instructions',
            '</event-summary>',
            '<payload>',
            '请处理该请求。',
            '</payload>',
            '</agenteam-session-event>',
            '</system-reminder>',
        ].join('\n');

        const { container } = render(<Message message={userMessage(content)} />);
        const badge = container.querySelector('[data-session-request-badge="true"]');
        expect(badge).not.toBeNull();
        expect(badge?.querySelector('img')).toBeNull();
        expect(badge).toHaveTextContent(sourceAttribute);
    });
});
