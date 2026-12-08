import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import Message from '@/components/Message';
import QueuedMessagesPanel from '@/components/QueuedMessageBubble';
import { ConfigDataContext, type ConfigDataValue } from '@/config/ConfigProvider';
import type { EmployeeRecord } from '@/config/services/employeeService';
import type { SessionMetadata } from '@/api/sessionClient';
import type { Message as MessageType } from '@/types/chat';
import { resetSessionMentionMetaCacheForTests } from '@/utils/sessionMentionMeta';

const mocks = vi.hoisted(() => ({
  listEmployees: vi.fn<() => Promise<EmployeeRecord[]>>(),
  getSessions: vi.fn<() => Promise<SessionMetadata[]>>(),
}));

vi.mock('@/config/services/employeeService', () => ({
  listEmployees: () => mocks.listEmployees(),
}));

vi.mock('@/api/sessionClient', () => ({
  getSessions: () => mocks.getSessions(),
}));

vi.mock('@/context/ImagePreviewContext', () => ({
  useImagePreview: () => ({ openPreview: vi.fn() }),
}));

vi.mock('@/analytics', () => ({ track: vi.fn() }));

function makeUserMessage(content: string): MessageType {
  return {
    id: 'msg-1',
    role: 'user',
    content,
    timestamp: new Date(2026, 11, 8, 10, 0, 0),
  } as MessageType;
}

function makeConfigContext(): ConfigDataValue {
  return {
    config: {} as ConfigDataValue['config'],
    providers: [],
    projects: [
      {
        id: 'proj-1',
        agentId: 'team-agenteam',
        name: 'AgenTeam',
        displayName: 'AgenTeam 核心团队',
        path: '/work/agenteam',
      },
      {
        id: 'proj-2',
        agentId: 'team-advisor',
        name: 'Advisor',
        displayName: '顾问团队',
        path: '/work/advisor',
      },
    ] as ConfigDataValue['projects'],
    apiKeys: {},
    providerVerifyStatus: {},
    managedCodexModelCatalogStatus: null,
  } as unknown as ConfigDataValue;
}

describe('SessionMentionChip in Message bubbles and QueuedMessagesPanel', () => {
  beforeEach(() => {
    mocks.listEmployees.mockReset();
    mocks.getSessions.mockReset();
    resetSessionMentionMetaCacheForTests();
  });

  it('resolves EmployeeRecord.name (including archived turns) first, SessionMetadata.title second, and short 8-char ID fallback', async () => {
    const EMP_ACTIVE = '5e2a9865-28b3-4846-8d50-c3dda95a7a9a';
    const EMP_ARCHIVED = '11223344-5566-7788-99aa-bbccddeeff00';
    const SESSION_ONLY = 'abcdef12-3456-7890-abcd-ef1234567890';
    const DELETED_ID = '99887766-5544-3322-1100-aabbccddeeff';

    mocks.listEmployees.mockResolvedValue([
      {
        id: 'emp-lead',
        teamAgentId: 'team-agenteam',
        name: '项目负责人',
        activeSessionId: EMP_ACTIVE,
        archivedSessionIds: [EMP_ARCHIVED],
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-08T00:00:00Z',
      },
    ]);
    mocks.getSessions.mockResolvedValue([
      {
        id: EMP_ACTIVE,
        agentDir: '/work/agenteam',
        title: '旧会话标题不应覆盖员工名',
        createdAt: '2026-12-01T00:00:00Z',
        lastActiveAt: '2026-12-08T00:00:00Z',
      },
      {
        id: SESSION_ONLY,
        agentDir: '/work/advisor',
        title: '财税顾问',
        createdAt: '2026-12-01T00:00:00Z',
        lastActiveAt: '2026-12-08T00:00:00Z',
      },
    ]);

    const content = `请 @Session-id:${EMP_ACTIVE}，抄送（@Session-id:${EMP_ARCHIVED}）和 @Session-id:${SESSION_ONLY}，以及已删 @Session-id:${DELETED_ID}！`;
    const { container } = render(
      <ConfigDataContext.Provider value={makeConfigContext()}>
        <Message message={makeUserMessage(content)} />
      </ConfigDataContext.Provider>,
    );

    // Wait for async metadata resolution
    await waitFor(() => {
      const leadChip = container.querySelector(`[data-session-mention="${EMP_ACTIVE}"]`);
      expect(leadChip).toHaveTextContent('项目负责人');
    });

    const leadChip = container.querySelector(`[data-session-mention="${EMP_ACTIVE}"]`)!;
    expect(leadChip.querySelector('svg')).toBeTruthy();
    expect(leadChip).toHaveAttribute('title', 'AgenTeam 核心团队 · 项目负责人');
    expect(leadChip).toHaveAttribute('data-mention-kind', 'agent');
    expect(leadChip).toHaveAttribute('data-mention-source', 'employee');

    const archivedChip = container.querySelector(`[data-session-mention="${EMP_ARCHIVED}"]`)!;
    expect(archivedChip).toHaveTextContent('项目负责人');
    expect(archivedChip).toHaveAttribute('title', 'AgenTeam 核心团队 · 项目负责人');

    const sessionChip = container.querySelector(`[data-session-mention="${SESSION_ONLY}"]`)!;
    expect(sessionChip).toHaveTextContent('财税顾问');
    expect(sessionChip).toHaveAttribute('title', '顾问团队 · 财税顾问');
    expect(sessionChip).toHaveAttribute('data-mention-source', 'session');

    const fallbackChip = container.querySelector(`[data-session-mention="${DELETED_ID}"]`)!;
    expect(fallbackChip).toHaveTextContent('99887766');
    expect(fallbackChip.textContent).not.toContain(DELETED_ID);
    expect(fallbackChip.querySelector('svg')).toBeTruthy();
    expect(fallbackChip).toHaveAttribute('data-mention-source', 'fallback');

    // Never leaks raw `@Session-id:` prefix in rendered prose
    expect(container.textContent).not.toContain('@Session-id:');
  });

  it('preserves literal @Session-id tokens inside inline code and fenced code blocks', async () => {
    const ID = '5e2a9865-28b3-4846-8d50-c3dda95a7a9a';
    mocks.listEmployees.mockResolvedValue([]);
    mocks.getSessions.mockResolvedValue([
      {
        id: ID,
        agentDir: '/work/agenteam',
        title: '项目负责人',
        createdAt: '2026-12-01T00:00:00Z',
        lastActiveAt: '2026-12-08T00:00:00Z',
      },
    ]);

    const content = `请 @Session-id:${ID} 检查 \`@Session-id:${ID}\``;
    const { container } = render(<Message message={makeUserMessage(content)} />);

    await waitFor(() => {
      expect(container.querySelectorAll(`[data-session-mention="${ID}"]`)).toHaveLength(1);
    });
    expect(container.querySelector(`[data-session-mention="${ID}"]`)).toHaveTextContent('项目负责人');
    expect(container.querySelector('code')).toHaveTextContent(`@Session-id:${ID}`);
  });

  it('renders agent chips inside QueuedMessagesPanel instead of raw UUIDs', async () => {
    const ID = '5e2a9865-28b3-4846-8d50-c3dda95a7a9a';
    mocks.listEmployees.mockResolvedValue([
      {
        id: 'emp-1',
        teamAgentId: 'team-agenteam',
        name: '总控负责人',
        activeSessionId: ID,
        archivedSessionIds: [],
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-08T00:00:00Z',
      },
    ]);
    mocks.getSessions.mockResolvedValue([]);

    render(
      <QueuedMessagesPanel
        messages={[
          {
            queueId: 'q-1',
            text: `请 @Session-id:${ID} 复核`,
            timestamp: Date.now(),
          },
        ]}
        onCancel={vi.fn()}
        onForceExecute={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('总控负责人')).toBeInTheDocument();
    });
    expect(screen.queryByText(new RegExp(ID))).not.toBeInTheDocument();
  });
});
