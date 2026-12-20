import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { TFunction } from 'i18next';
import { describe, expect, it, vi } from 'vitest';

import {
  ContinuationOpenError,
  rebindEmployeeForContinuationSession,
  resolveProviderSwitchDialogPresentation,
  resolveProviderSwitchErrorToastKey,
} from '@/features/chat/providerSwitchContinuation';
import { collectContinuedSessionIds } from '../../../shared/sessionContinuation';
import {
  collectArchivedEmployeeSessionIds,
  filterVisibleSessions,
} from '@/utils/sessionVisibility';

const zhChat = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../../i18n/locales/zh-CN/chat.json'), 'utf8'),
) as {
  shell: {
    providerSwitch: Record<string, unknown>;
    toasts: Record<string, string>;
  };
};

const enChat = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../../i18n/locales/en-US/chat.json'), 'utf8'),
) as {
  shell: {
    providerSwitch: Record<string, unknown>;
    toasts: Record<string, string>;
  };
};

function lookupNested(obj: Record<string, unknown>, path: string): string {
  const parts = path.split('.');
  let cur: unknown = obj;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return path;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === 'string' ? cur : path;
}

const zhT = ((key: string) => lookupNested(zhChat as unknown as Record<string, unknown>, key)) as unknown as TFunction<'chat'>;

describe('cross-runtime continuation employee rebind & dialog copy', () => {
  it('rebinds bound employee before switching tab, and isolates errors so tab switch still proceeds', async () => {
    const callOrder: string[] = [];
    const listEmployeesFn = vi.fn(async () => {
      callOrder.push('listEmployees');
      return [
        {
          id: 'emp-gpt',
          teamAgentId: 'team-advisory',
          name: 'GPT 高级顾问',
          activeSessionId: 'sess-1',
          archivedSessionIds: [],
          createdAt: '2026-12-12T10:00:00.000Z',
          updatedAt: '2026-12-12T10:00:00.000Z',
        },
      ];
    });
    const resetEmployeeTurnFn = vi.fn(async (employeeId: string, nextSessionId: string) => {
      callOrder.push(`resetEmployeeTurn:${employeeId}->${nextSessionId}`);
      return {
        id: employeeId,
        teamAgentId: 'team-advisory',
        name: 'GPT 高级顾问',
        activeSessionId: nextSessionId,
        archivedSessionIds: ['sess-1'],
        createdAt: '2026-12-12T10:00:00.000Z',
        updatedAt: '2026-12-12T10:05:00.000Z',
      };
    });

    const rebound = await rebindEmployeeForContinuationSession('sess-1', 'sess-2', {
      listEmployeesFn,
      resetEmployeeTurnFn,
    });
    callOrder.push('tabWorkspaceController.update');

    expect(rebound).toBe(true);
    expect(resetEmployeeTurnFn).toHaveBeenCalledWith('emp-gpt', 'sess-2');
    expect(callOrder).toEqual([
      'listEmployees',
      'resetEmployeeTurn:emp-gpt->sess-2',
      'tabWorkspaceController.update',
    ]);

    const [original] = await listEmployeesFn();
    const other = { ...original!, id: 'unrelated-desk' };
    for (const records of [[original!, other], [other, original!]]) {
      await expect(rebindEmployeeForContinuationSession('sess-1', 'sess-2', {
        listEmployeesFn: async () => records, resetEmployeeTurnFn,
      })).resolves.toBe(false);
    }
    expect(resetEmployeeTurnFn).toHaveBeenCalledTimes(1);

    // Non-fatal failure: employee IPC failure must not throw or block tab switch.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failedResult = await rebindEmployeeForContinuationSession('sess-1', 'sess-2', {
      listEmployeesFn: vi.fn(async () => {
        throw new Error('IPC offline');
      }),
      resetEmployeeTurnFn,
    });
    expect(failedResult).toBe(false);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('renders keepContextMessage and startBlank secondary action when history exists (no contradictory copy)', () => {
    const dialog = resolveProviderSwitchDialogPresentation(zhT, {
      copy: {
        title: zhT('shell.providerSwitch.codexTarget.title'),
        message: zhT('shell.providerSwitch.codexTarget.message'),
        confirmText: zhT('shell.providerSwitch.codexTarget.confirm'),
      },
      canKeepProviderContext: true,
      hasChannelSurface: false,
    });

    expect(dialog.message).toBe(zhT('shell.providerSwitch.keepContextMessage'));
    expect(dialog.message).not.toContain('不能复用');
    expect(dialog.message).not.toContain('在新 Tab');
    expect(dialog.confirmText).toBe(zhT('shell.providerSwitch.keepContext'));
    expect(dialog.secondaryText).toBe(zhT('shell.providerSwitch.startBlank'));
    expect(dialog.secondaryText).not.toBe(zhT('shell.providerSwitch.codexTarget.confirm'));

    // Blank/empty session falls back to non-continuation copy with no secondary button.
    const blankDialog = resolveProviderSwitchDialogPresentation(zhT, {
      copy: {
        title: zhT('shell.providerSwitch.codexTarget.title'),
        message: zhT('shell.providerSwitch.codexTarget.message'),
        confirmText: zhT('shell.providerSwitch.codexTarget.confirm'),
      },
      canKeepProviderContext: false,
      hasChannelSurface: false,
    });
    expect(blankDialog.message).toBe(zhT('shell.providerSwitch.codexTarget.message'));
    expect(blankDialog.confirmText).toBe(zhT('shell.providerSwitch.codexTarget.confirm'));
    expect(blankDialog.secondaryText).toBeUndefined();
  });

  it('routes keep-context open failures to providerSwitchKeepContextFailed toast', () => {
    expect(
      resolveProviderSwitchErrorToastKey({
        err: new ContinuationOpenError(),
        targetOpened: false,
        continuationRequested: true,
      }),
    ).toBe('shell.toasts.providerSwitchKeepContextFailed');

    expect(
      resolveProviderSwitchErrorToastKey({
        err: new Error('network error'),
        targetOpened: false,
        continuationRequested: true,
      }),
    ).toBe('shell.toasts.providerSwitchKeepContextFailed');

    expect(
      resolveProviderSwitchErrorToastKey({
        err: new Error('channel failed'),
        targetOpened: true,
        continuationRequested: true,
      }),
    ).toBe('shell.toasts.providerSwitchChannelTransferFailed');

    expect(
      resolveProviderSwitchErrorToastKey({
        err: new Error('create failed'),
        targetOpened: false,
        continuationRequested: false,
      }),
    ).toBe('shell.toasts.createNewSessionFailed');
  });

  it('keeps continuation tail visible with original employee name while folding predecessor', () => {
    const sessions = [
      { id: 'sess-1', title: 'GPT 高级顾问' },
      {
        id: 'sess-2',
        title: 'GPT 高级顾问',
        continuationOf: { sessionId: 'sess-1', at: '2026-12-12T10:05:00.000Z' },
      },
    ];
    const employees = [
      {
        id: 'emp-gpt',
        name: 'GPT 高级顾问',
        activeSessionId: 'sess-2',
        archivedSessionIds: ['sess-1'],
      },
    ];

    const continuedIds = collectContinuedSessionIds(sessions);
    const nonContinued = sessions.filter((s) => !continuedIds.has(s.id));
    const archivedIds = collectArchivedEmployeeSessionIds(employees);
    const visible = filterVisibleSessions(nonContinued, {
      showAutomationSessions: false,
      archivedEmployeeSessionIds: archivedIds,
    });

    expect(visible.map((s) => s.id)).toEqual(['sess-2']);
    const bound = employees.find((e) => e.activeSessionId === visible[0]?.id);
    expect(bound?.name).toBe('GPT 高级顾问');
    expect(bound?.name).not.toContain('(2)');
  });

  it('contract: chat.json providerSwitch messages must not mention "在新 Tab" / "in a new tab" or "不能复用"', () => {
    const collectMessages = (root: Record<string, unknown>): string[] => {
      const results: string[] = [];
      for (const [key, value] of Object.entries(root)) {
        if (typeof value === 'string' && (key === 'message' || key.endsWith('Message'))) {
          results.push(value);
        } else if (value && typeof value === 'object') {
          results.push(...collectMessages(value as Record<string, unknown>));
        }
      }
      return results;
    };

    const zhMessages = collectMessages(zhChat.shell.providerSwitch);
    const enMessages = collectMessages(enChat.shell.providerSwitch);
    expect(zhMessages.length).toBeGreaterThanOrEqual(6);
    expect(enMessages.length).toBeGreaterThanOrEqual(6);

    for (const msg of zhMessages) {
      expect(msg).not.toContain('在新 Tab');
      expect(msg).not.toContain('不能复用');
    }
    for (const msg of enMessages) {
      expect(msg.toLowerCase()).not.toContain('in a new tab');
      expect(msg.toLowerCase()).not.toContain('cannot reuse');
    }
    expect(zhChat.shell.toasts.providerSwitchKeepContextFailed).toBeTruthy();
    expect(enChat.shell.toasts.providerSwitchKeepContextFailed).toBeTruthy();
  });
});
