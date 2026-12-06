import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { EmployeeRecord } from '@/config/services/employeeService';
import EmployeeTurnControls from './EmployeeTurnControls';

const sampleEmployee: EmployeeRecord = {
  id: 'emp-1',
  teamAgentId: 'team-1',
  name: '员工一号',
  roleTitle: '前端开发',
  activeSessionId: 'sess-active-2',
  archivedSessionIds: ['sess-old-1'],
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T01:00:00.000Z',
};

describe('EmployeeTurnControls', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('renders nothing when no employee is bound to the active session', () => {
    const { container } = render(
      <EmployeeTurnControls
        employee={null}
        onResetTurn={vi.fn()}
        onOpenArchivedSession={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('confirms and dispatches onResetTurn while preserving employee identity', async () => {
    const onResetTurn = vi.fn().mockResolvedValue(undefined);
    render(
      <EmployeeTurnControls
        employee={sampleEmployee}
        onResetTurn={onResetTurn}
        onOpenArchivedSession={vi.fn()}
      />,
    );

    fireEvent.click(document.querySelector('[data-employee-reset-turn-button]')!);
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument();

    const buttons = screen.getAllByRole('button', { name: '开启新轮次' });
    fireEvent.click(buttons[buttons.length - 1]);

    await waitFor(() => {
      expect(onResetTurn).toHaveBeenCalledTimes(1);
      expect(onResetTurn).toHaveBeenCalledWith(sampleEmployee);
    });
  });

  it('opens archived turn list and dispatches onOpenArchivedSession for read-only review', () => {
    const onOpenArchivedSession = vi.fn();
    render(
      <EmployeeTurnControls
        employee={sampleEmployee}
        onResetTurn={vi.fn()}
        onOpenArchivedSession={onOpenArchivedSession}
      />,
    );

    const archiveBtn = document.querySelector('[data-employee-archived-turns-button]')!;
    expect(archiveBtn).toHaveTextContent('1');
    fireEvent.click(archiveBtn);

    const item = document.querySelector('[data-employee-archived-turn-item="sess-old-1"]')!;
    fireEvent.click(item);
    expect(onOpenArchivedSession).toHaveBeenCalledWith('sess-old-1');
  });
});
