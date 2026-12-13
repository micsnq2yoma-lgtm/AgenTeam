import { ChannelSessionBindings, WorkspaceChannelSessionBindings } from '../channels/ChannelSessionBindings';
// Agent channels section: list channels, add/remove, start/stop, configure
// All channel operations open in a unified overlay panel (same size as WorkspaceConfigPanel)
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { useState, useCallback, useRef, useEffect, useMemo, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { PlusIcon, CloseIcon, LoaderIcon } from '@/components/icons';
import type { AgentConfig, ChannelConfig, ChannelType } from '../../../../shared/types/agent';
import type { AgentStatusData, ChannelStatusData } from '@/hooks/useAgentStatuses';
import { rebindChannelSession } from '@/api/sessionHandoverClient';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { useToast } from '@/components/Toast';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { dismissTopmost } from '@/utils/closeLayer';
import {
  patchAgentChannelConfig,
  startAndEnableAgentChannel,
  stopAndDisableAgentChannel,
} from '@/config/services/agentConfigService';
import { buildChannelBindingPatch } from '@/config/services/channelLeaderBinding';
import { listEmployees } from '@/config/services/employeeService';
import ChannelPlatformSelect from '../channels/ChannelPlatformSelect';
import ChannelWizard from '../channels/ChannelWizard';
import ChannelDetailView from '../channels/ChannelDetailView';
import { ChannelPlatformIcon, getChannelPlatformLabel } from '../channelPlatform';
import { resolveChannelDisplayName } from '@/utils/channelDisplayName';

interface AgentChannelsSectionProps {
  agent: AgentConfig;
  workspacePath?: string;
  status?: AgentStatusData;
  onAgentChanged: () => void;
  /** Settings registry deep link. It opens this exact wizard once and returns
   * cancel/complete/close to the Channels section, never the platform picker. */
  initialAddPlatform?: ChannelType;
  onInitialAddPlatformConsumed?: () => void;
}

function getChannelStatus(status: AgentStatusData | undefined, channelId: string): ChannelStatusData | undefined {
  return status?.channels.find(ch => ch.channelId === channelId);
}

// Overlay state machine
/** Where a Channel overlay starts: the platform picker, a platform's wizard, or one Channel's detail. */
export type ChannelOverlayEntry =
  | { view: 'add'; platform?: ChannelType }
  | { view: 'detail'; channelId: string };

const CHANNEL_OVERLAY_Z_INDEX = 210;

function ChannelOverlayPanel({
  children,
  onClose,
}: {
  children: ReactNode;
  onClose: () => void;
}) {
  useCloseLayer(() => {
    onClose();
    return true;
  }, CHANNEL_OVERLAY_Z_INDEX);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposingEvent(event)) return;
      if (event.key !== 'Escape' || !dismissTopmost()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, []);

  return createPortal(
    <OverlayBackdrop onClose={onClose} className="z-[210]">
      <div
        className="relative flex h-[90vh] w-[90vw] max-w-5xl flex-col overflow-hidden rounded-2xl bg-[var(--paper-elevated)] shadow-2xl"
      >
        <button
          onClick={onClose}
          className="absolute right-4 top-4 z-10 rounded-lg p-2 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
        >
          <CloseIcon className="h-5 w-5" />
        </button>
        <div className="flex-1 overflow-y-auto px-8 py-6">
          <div className="mx-auto max-w-2xl">
            {children}
          </div>
        </div>
      </div>
    </OverlayBackdrop>,
    document.body,
  );
}

export default function AgentChannelsSection({
  agent,
  workspacePath,
  status,
  onAgentChanged,
  initialAddPlatform,
  onInitialAddPlatformConsumed,
}: AgentChannelsSectionProps) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const [loading, setLoading] = useState<string | null>(null);
  const [overlay, setOverlay] = useState<ChannelOverlayEntry | null>(() => (
    initialAddPlatform ? { view: 'add', platform: initialAddPlatform } : null
  ));
  const isMountedRef = useRef(true);

  const resolvedWorkspacePath = useMemo(() => {
    if (workspacePath?.trim()) return workspacePath;
    return status?.channels.flatMap(ch => ch.activeSessions ?? []).find(p => p.workspacePath)?.workspacePath;
  }, [workspacePath, status]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (initialAddPlatform) onInitialAddPlatformConsumed?.();
  }, [initialAddPlatform, onInitialAddPlatformConsumed]);

  const handleStartChannel = useCallback(async (channel: ChannelConfig) => {
    setLoading(channel.id);
    try {
      // issue #219 v2 symmetry: flip enabled=true alongside the runtime start.
      // Without this, a channel that was previously stopped (enabled=false)
      // could only be re-launched runtime-wise but would still be skipped by
      // auto_start_all_enabled_agent_channels on next restart.
      await startAndEnableAgentChannel(agent.id, channel.id);
    } catch (e) {
      console.error('[AgentChannels] Start failed:', e);
      toast.error(t('agentSettings.channelDetail.operationFailed', { message: String(e) }));
    } finally {
      if (isMountedRef.current) {
        setLoading(null);
        onAgentChanged();
      }
    }
  }, [agent.id, onAgentChanged, t, toast]);

  const handleStopChannel = useCallback(async (channelId: string) => {
    setLoading(channelId);
    try {
      // issue #219: persist enabled=false so the channel stays stopped across
      // app restarts. Plain cmd_stop_agent_channel only kills the runtime
      // instance; auto_start_all_enabled_agent_channels would re-launch it
      // next launch because channel.enabled is still true on disk.
      await stopAndDisableAgentChannel(agent.id, channelId);
    } catch (e) {
      console.error('[AgentChannels] Stop failed:', e);
      toast.error(t('agentSettings.channelDetail.operationFailed', { message: String(e) }));
    } finally {
      if (isMountedRef.current) {
        setLoading(null);
        onAgentChanged();
      }
    }
  }, [agent.id, onAgentChanged, t, toast]);

  const closeOverlay = useCallback(() => {
    setOverlay(null);
    onAgentChanged();
  }, [onAgentChanged]);

  return (
    <>
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-medium text-[var(--ink)]">{t('agentSettings.channels.title')}</h3>
          <button
            className="flex items-center gap-1 rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
            onClick={() => setOverlay({ view: 'add' })}
          >
            <PlusIcon className="h-3.5 w-3.5" />
            {t('agentSettings.channels.add')}
          </button>
        </div>

        {(agent.channels?.length ?? 0) === 0 && (
          <div className="flex flex-col items-center rounded-xl border border-dashed border-[var(--line)] bg-[var(--paper-inset)]/30 py-6">
            <p className="text-xs text-[var(--ink-subtle)]">
              {t('agentSettings.channels.empty')}
            </p>
          </div>
        )}

        <div className="space-y-2">
          {(agent.channels ?? []).map(channel => {
            const chStatus = getChannelStatus(status, channel.id);
            const isAwaitingQr = chStatus?.status === 'awaiting-qr';
            const isRunning = chStatus?.status === 'online' || chStatus?.status === 'connecting' || isAwaitingQr;
            const shouldStop = channel.enabled || isRunning;
            const setupIncomplete = channel.setupCompleted === false && !isAwaitingQr && chStatus?.status !== 'error';
            const statusText = isAwaitingQr ? t('agentSettings.channelDetail.awaitingQr')
              : setupIncomplete ? t('agentSettings.channelDetail.incomplete')
              : chStatus?.status === 'online' ? t('agentSettings.channelDetail.statusRunning')
                : chStatus?.status === 'connecting' ? t('agentSettings.channelDetail.statusConnecting')
                : chStatus?.status === 'error' ? t('agentSettings.channelDetail.statusError')
              : t('agentSettings.channelDetail.statusStopped');
            const isHealthyOnline = !setupIncomplete && chStatus?.status === 'online';
            const isConnectingStatus = !isAwaitingQr && !setupIncomplete && chStatus?.status === 'connecting';
            const isWarningStatus = isAwaitingQr || setupIncomplete || chStatus?.status === 'connecting';
            const isErrorStatus = chStatus?.status === 'error';
            const statusDotClass = isHealthyOnline ? 'bg-[var(--success)]'
              : isConnectingStatus ? 'bg-[var(--status-running)]'
              : isWarningStatus ? 'bg-[var(--warning)]'
              : isErrorStatus ? 'bg-[var(--error)]'
              : 'bg-[var(--ink-subtle)]';
            const statusTextClass = isHealthyOnline ? 'text-[var(--success)]'
              : isWarningStatus ? 'text-[var(--warning)]'
              : isErrorStatus ? 'text-[var(--error)]'
              : 'text-[var(--ink-muted)]';
            const isLoading = loading === channel.id;

            const displayName = resolveChannelDisplayName(
              channel,
              chStatus,
              getChannelPlatformLabel(channel.type),
            );

            return (
              <div
                key={channel.id}
                className="flex cursor-pointer items-center gap-3 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] px-4 py-3 transition-all hover:border-[var(--line-strong)] hover:shadow-sm"
                onClick={() => setOverlay({ view: 'detail', channelId: channel.id })}
              >
                <span className="flex-shrink-0"><ChannelPlatformIcon type={channel.type} /></span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium text-[var(--ink)]">
                      {displayName}
                    </span>
                    <div className="flex items-center gap-1.5 flex-shrink-0">
                      <div className={`h-1.5 w-1.5 rounded-full ${statusDotClass}`} />
                      <span className={`text-xs ${statusTextClass}`}>
                        {statusText}
                      </span>
                    </div>
                  </div>
                  {resolvedWorkspacePath ? (
                    <WorkspaceChannelSessionBindings
                      workspacePath={resolvedWorkspacePath}
                      peers={chStatus?.activeSessions}
                      defaultSessionId={channel.defaultSessionId}
                      rebind={async (peer, targetSessionId) => {
                        try {
                          await rebindChannelSession({
                            agentId: agent.id,
                            channelId: channel.id,
                            sessionKey: peer.sessionKey,
                            targetSessionId,
                          });
                          onAgentChanged();
                          toast.success?.(t('agentSettings.channelDetail.sessionRebound'));
                        } catch (e) {
                          toast.error(t('agentSettings.channelDetail.operationFailed', { message: String(e) }));
                        }
                      }}
                      onDefaultSessionChange={async (nextSessionId) => {
                        try {
                          const employees = await listEmployees(agent.id).catch(() => []);
                          const bindingPatch = buildChannelBindingPatch(nextSessionId, employees);
                          await patchAgentChannelConfig(agent.id, channel.id, bindingPatch);
                          onAgentChanged();
                          toast.success?.(t('agentSettings.channelDetail.defaultSessionUpdated'));
                        } catch (e) {
                          toast.error(t('agentSettings.channelDetail.operationFailed', { message: String(e) }));
                        }
                      }}
                    />
                  ) : (
                    <ChannelSessionBindings peers={chStatus?.activeSessions} />
                  )}
                </div>
                <button
                  className={`flex-shrink-0 rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                    shouldStop
                      ? 'border border-[var(--error)]/40 text-[var(--error)] hover:bg-[var(--error)]/10'
                      : 'bg-[var(--button-primary-bg)] text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)]'
                  }`}
                  onClick={e => {
                    e.stopPropagation();
                    if (shouldStop) { handleStopChannel(channel.id); } else { handleStartChannel(channel); }
                  }}
                  // Enabled intent can outlive a failed connection. Stop must
                  // remain available to cancel automatic reconnects.
                  disabled={isLoading}
                >
                  {isLoading ? (
                    <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
                  ) : shouldStop ? t('agentSettings.channels.stop') : t('agentSettings.channels.start')}
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* === Unified Overlay Panel === */}
      {overlay && (
        <ChannelOverlay
          agent={agent}
          workspacePath={resolvedWorkspacePath}
          entry={overlay}
          onClose={closeOverlay}
          onChanged={onAgentChanged}
        />
      )}
    </>
  );
}

/**
 * The Channel page on its own: platform picker → wizard, or one Channel's detail.
 * Settings opens it over the Channels card; Team AI opens it directly, so closing it
 * returns to wherever it was opened from. A wizard entered directly (with a platform)
 * closes on cancel; one reached from the picker goes back to the picker.
 */
export function ChannelOverlay({ agent, workspacePath, entry, onClose, onChanged }: {
  agent: AgentConfig;
  workspacePath?: string;
  entry: ChannelOverlayEntry;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [view, setView] = useState<ChannelOverlayEntry>(entry);
  const dismissRef = useRef<(() => void) | null>(null);
  const startedInWizard = entry.view === 'add' && !!entry.platform;
  return (
    <ChannelOverlayPanel onClose={() => (dismissRef.current ?? onClose)()}>
      {view.view === 'add' && !view.platform && (
        <ChannelPlatformSelect onSelect={platform => setView({ view: 'add', platform })} onCancel={onClose} />
      )}
      {view.view === 'add' && view.platform && (
        <ChannelWizard
          agent={agent}
          workspacePath={workspacePath}
          platform={view.platform}
          dismissRef={dismissRef}
          onDismiss={onClose}
          onComplete={() => onClose()}
          onCancel={() => (startedInWizard ? onClose() : setView({ view: 'add' }))}
        />
      )}
      {view.view === 'detail' && (
        <ChannelDetailView
          agent={agent}
          workspacePath={workspacePath}
          channelId={view.channelId}
          onBack={onClose}
          onChanged={onChanged}
        />
      )}
    </ChannelOverlayPanel>
  );
}
