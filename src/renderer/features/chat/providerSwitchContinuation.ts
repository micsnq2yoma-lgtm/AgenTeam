import { uniqueActiveEmployee } from '../../../shared/activeEmployee';
import type { TFunction } from 'i18next';
import {
  listEmployees,
  resetEmployeeTurn,
} from '@/config/services/employeeService';

export interface ProviderSwitchDialogCopy {
  title: string;
  message: string;
  confirmText: string;
}

export class ContinuationOpenError extends Error {
  readonly code = 'continuationOpenFailed' as const;

  constructor(message = 'Continuation failed to open in this Tab') {
    super(message);
    this.name = 'ContinuationOpenError';
  }
}

/**
 * Rebind any employee currently attached to `sourceSessionId` onto the newly
 * born continuation `targetSessionId` before switching the Tab, so Chat's
 * mount-time `refreshEmployees()` sees the rebound owner instead of triggering
 * duplicate `(2)` promotion.
 */
export async function rebindEmployeeForContinuationSession(
  sourceSessionId: string,
  targetSessionId: string,
  deps: {
    listEmployeesFn?: typeof listEmployees;
    resetEmployeeTurnFn?: typeof resetEmployeeTurn;
  } = {},
): Promise<boolean> {
  const listFn = deps.listEmployeesFn ?? listEmployees;
  const resetFn = deps.resetEmployeeTurnFn ?? resetEmployeeTurn;
  try {
    const employees = await listFn();
    const bound = uniqueActiveEmployee(employees, sourceSessionId);
    if (!bound) return false;
    await resetFn(bound.id, targetSessionId);
    return true;
  } catch (err) {
    console.warn('[App] Failed to rebind employee to continuation:', err);
    return false;
  }
}

export function resolveProviderSwitchDialogPresentation(
  t: TFunction<'chat'>,
  args: {
    copy: ProviderSwitchDialogCopy | null;
    canKeepProviderContext: boolean;
    hasChannelSurface: boolean;
  },
): {
  title: string;
  message: string;
  confirmText: string;
  secondaryText: string | undefined;
} {
  const baseMessage = args.canKeepProviderContext
    ? t('shell.providerSwitch.keepContextMessage')
    : (args.copy?.message ?? t('shell.providerSwitch.defaultMessage'));
  const message =
    baseMessage +
    (args.hasChannelSurface ? `\n\n${t('shell.providerSwitch.channelTransferNotice')}` : '');
  return {
    title: args.copy?.title ?? t('shell.providerSwitch.newSessionTitle'),
    message,
    confirmText: args.canKeepProviderContext
      ? t('shell.providerSwitch.keepContext')
      : (args.copy?.confirmText ?? t('shell.providerSwitch.createNewSession')),
    secondaryText: args.canKeepProviderContext
      ? t('shell.providerSwitch.startBlank')
      : undefined,
  };
}

export function resolveProviderSwitchErrorToastKey(args: {
  err: unknown;
  targetOpened: boolean;
  continuationRequested: boolean;
}):
  | 'shell.toasts.providerSwitchChannelTransferFailed'
  | 'shell.toasts.providerSwitchKeepContextFailed'
  | 'shell.toasts.createNewSessionFailed' {
  if (args.targetOpened) {
    return 'shell.toasts.providerSwitchChannelTransferFailed';
  }
  if (args.err instanceof ContinuationOpenError || args.continuationRequested) {
    return 'shell.toasts.providerSwitchKeepContextFailed';
  }
  return 'shell.toasts.createNewSessionFailed';
}
