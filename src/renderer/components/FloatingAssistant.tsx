import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { useTranslation } from 'react-i18next';

import agenteamMark from '@/assets/brand/agenteam-mark.svg';
import { track } from '@/analytics';
import {
  AttachIcon,
  CloseIcon,
  HistoryIcon,
  LoaderIcon,
  SendIcon,
} from '@/components/icons';
import { HelperModelPicker, resolveInitialHelperModel } from '@/components/HelperModelPicker';
import SessionHistoryDropdown from '@/components/SessionHistoryDropdown';
import Tip from '@/components/Tip';
import { ensureSelfAwarenessWorkspace } from '@/config/configService';
import { useConfigActions } from '@/config/useConfigActions';
import { useConfigData } from '@/config/useConfigData';
import { useImagePreview } from '@/context/ImagePreviewContext';
import { useAntigravityCatalog } from '@/hooks/useAntigravityCatalog';
import { useChatComposerKeydown } from '@/hooks/useChatComposerKeydown';
import { useHelperAgentModelDefaults } from '@/hooks/useHelperAgentModelDefaults';
import { useImageAttachments } from '@/hooks/useImageAttachments';
import { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import { sendKeyHint } from '@/utils/chatSendKey';
import { dispatchHelperRequest } from '@/utils/dispatchHelperRequest';
import { isTauriEnvironment } from '@/utils/browserMock';
import { isImeComposingEvent } from '@/utils/imeKeyboard';

export interface FloatingAssistantProps {
  onNavigateToProviders?: () => void;
}

/**
 * Global right-edge floating AI Assistant (Z4 card geometry + official AgenTeam logo).
 *
 * Uses the repository's canonical `agenteam-mark.svg` inside a 48x48 rounded card
 * with a subtle 6px warm-accent indicator dot. Clicking opens a floating composer
 * popover on the right edge that reuses the full helper capabilities (session
 * history, image attachments, keyboard shortcuts, and HelperModelPicker including
 * Antigravity CLI models).
 */
export function FloatingAssistant({ onNavigateToProviders }: FloatingAssistantProps) {
  const { t } = useTranslation('settings');
  const { providers, apiKeys, providerVerifyStatus, projects } = useConfigData();
  const { addProject, patchProject } = useConfigActions();
  const helperDefaults = useHelperAgentModelDefaults();
  const { openPreview } = useImagePreview();

  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [appVersion, setAppVersion] = useState('');
  const [localOverride, setLocalOverride] = useState<{ providerId: string; model: string } | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const historyBtnRef = useRef<HTMLButtonElement>(null);
  const pickerOpenRef = useRef(false);
  const historyEnsuringRef = useRef(false);
  const sendingRef = useRef(false);
  const mountedRef = useRef(true);
  const sendingTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    mountedRef.current = false;
    if (sendingTimerRef.current !== null) {
      window.clearTimeout(sendingTimerRef.current);
      sendingTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!open || appVersion) return;
    if (!isTauriEnvironment()) {
      setAppVersion('dev');
      return;
    }
    void getVersion()
      .then((v) => {
        if (mountedRef.current) setAppVersion(v);
      })
      .catch(() => {
        if (mountedRef.current) setAppVersion('unknown');
      });
  }, [open, appVersion]);

  useEffect(() => {
    if (open) {
      textareaRef.current?.focus();
    } else {
      setShowHistory(false);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (isImeComposingEvent(e)) return;
      if (e.key === 'Escape' && !pickerOpenRef.current && !showHistory) {
        setOpen(false);
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [open, showHistory]);

  const runtimeDetection = useRuntimeDetections();
  const antigravityCatalog = useAntigravityCatalog({
    detection: runtimeDetection.detections.antigravity,
    enabled: open && runtimeDetection.detections.antigravity.installed,
    onRedetect: runtimeDetection.retry,
  });

  const helperAgentDir = useMemo(() => {
    const helperProject = projects.find((p) => p.internal === true);
    return helperProject?.path ?? '';
  }, [projects]);

  const effectiveInitialProviderId = localOverride?.providerId ?? helperDefaults.initialProviderId;
  const effectiveInitialModel = localOverride?.model ?? helperDefaults.initialModel;

  const picked = useMemo(
    () =>
      resolveInitialHelperModel(
        providers,
        apiKeys,
        providerVerifyStatus,
        {
          providerId: effectiveInitialProviderId,
          model: effectiveInitialModel,
        },
        antigravityCatalog.models,
      ),
    [
      providers,
      apiKeys,
      providerVerifyStatus,
      effectiveInitialProviderId,
      effectiveInitialModel,
      antigravityCatalog.models,
    ],
  );

  const handleModelChange = useCallback(
    (providerId: string, model: string) => {
      setLocalOverride({ providerId, model });
      helperDefaults.onModelChange?.(providerId, model);
    },
    [helperDefaults],
  );

  const {
    images,
    addFile,
    removeAt,
    clear: clearImages,
    isDragging,
    dragHandlers,
    pasteHandler,
  } = useImageAttachments();

  const handleHistoryClick = useCallback(async () => {
    if (showHistory) {
      setShowHistory(false);
      return;
    }
    if (!helperAgentDir) {
      if (historyEnsuringRef.current) return;
      historyEnsuringRef.current = true;
      try {
        const project = await ensureSelfAwarenessWorkspace(projects, addProject, patchProject);
        if (!project) return;
      } finally {
        historyEnsuringRef.current = false;
      }
      if (!mountedRef.current) return;
    }
    setShowHistory(true);
  }, [showHistory, helperAgentDir, projects, addProject, patchProject]);

  const handleSelectHistorySession = useCallback(
    (sessionId: string) => {
      setShowHistory(false);
      setOpen(false);
      dispatchHelperRequest({
        description: '',
        appVersion: appVersion || 'dev',
        resumeSessionId: sessionId,
      });
    },
    [appVersion],
  );

  const hasContent = text.trim().length > 0 || images.length > 0;
  const hasValidModel = Boolean(picked.providerId && picked.model);
  const canSend = hasContent && hasValidModel && !isSending;

  const isMac = useMemo(() => navigator.platform.toLowerCase().includes('mac'), []);

  const handleSend = useCallback(() => {
    if (!canSend || sendingRef.current) return;
    sendingRef.current = true;
    setIsSending(true);
    track('bug_report_submit', { has_screenshot: images.length > 0 });
    dispatchHelperRequest({
      description: text,
      providerId: picked.providerId,
      model: picked.model,
      appVersion: appVersion || 'dev',
      images,
      assistantEntry: 'other',
    });
    setText('');
    clearImages();
    setOpen(false);
    if (sendingTimerRef.current !== null) window.clearTimeout(sendingTimerRef.current);
    sendingTimerRef.current = window.setTimeout(() => {
      sendingTimerRef.current = null;
      sendingRef.current = false;
      if (mountedRef.current) setIsSending(false);
    }, 400);
  }, [canSend, text, picked, appVersion, images, clearImages]);

  const {
    onKeyDown: handleKeyDown,
    onCompositionStart,
    onCompositionEnd,
    sendShortcut,
  } = useChatComposerKeydown(handleSend);

  const submitTip = useMemo(() => {
    if (!hasContent) return { label: t('helper.emptyTip'), shortcut: undefined };
    if (!hasValidModel) return { label: t('helper.configureModelTip'), shortcut: undefined };
    return { label: t('helper.send'), shortcut: sendKeyHint(sendShortcut, isMac).shortcut };
  }, [hasContent, hasValidModel, isMac, sendShortcut, t]);

  return (
    <>
      {!open && (
        <button
          type="button"
          data-floating-assistant-trigger
          aria-label={t('helper.title')}
          title={t('helper.title')}
          onClick={() => setOpen(true)}
          className="fixed bottom-24 right-4 z-30 flex h-12 w-12 items-center justify-center rounded-[14px] border border-[var(--line)] bg-[var(--paper-elevated)] shadow-md transition-all duration-200 hover:-translate-y-0.5 hover:scale-[1.03] hover:border-[var(--line-strong)] hover:shadow-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-border)]"
        >
          <span
            aria-hidden="true"
            className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-[var(--accent)] ring-2 ring-[var(--paper-elevated)]"
          />
          <img
            src={agenteamMark}
            alt=""
            aria-hidden="true"
            draggable={false}
            className="h-6 w-6 object-contain"
          />
        </button>
      )}

      {open && (
        <section
          role="dialog"
          aria-label={t('helper.title')}
          data-floating-assistant-panel
          className="fixed bottom-20 right-4 z-40 flex w-[360px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-[var(--radius-xl)] border border-[var(--line-strong)] bg-[var(--paper-elevated)] shadow-xl"
        >
          {/* Minimal header */}
          <div className="flex items-center justify-between border-b border-[var(--line)] px-3.5 py-2.5">
            <div className="flex items-center gap-2">
              <img
                src={agenteamMark}
                alt=""
                aria-hidden="true"
                draggable={false}
                className="h-5 w-5 object-contain"
              />
              <span className="text-sm font-semibold text-[var(--ink)]">
                {t('helper.title')}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <button
                ref={historyBtnRef}
                type="button"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={handleHistoryClick}
                aria-label={t('helper.history')}
                title={t('helper.history')}
                className={`flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors ${
                  showHistory
                    ? 'bg-[var(--paper-inset)] text-[var(--ink)]'
                    : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                }`}
              >
                <HistoryIcon className="h-3.5 w-3.5 shrink-0" />
                <span>{t('helper.history')}</span>
              </button>
              {helperAgentDir && (
                <SessionHistoryDropdown
                  agentDir={helperAgentDir}
                  currentSessionId={null}
                  onSelectSession={handleSelectHistorySession}
                  isOpen={showHistory}
                  onClose={() => setShowHistory(false)}
                  triggerRef={historyBtnRef}
                />
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label={t('common.close', { defaultValue: 'Close' })}
                className="rounded-lg p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
              >
                <CloseIcon className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Composer body */}
          <div
            className={`relative flex flex-col ${
              isDragging ? 'ring-2 ring-inset ring-[var(--accent-warm)]/40' : ''
            } ${isSending ? 'pointer-events-none opacity-70' : ''}`}
            {...dragHandlers}
          >
            <div className="px-3.5 pb-2 pt-3">
              <textarea
                ref={textareaRef}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={handleKeyDown}
                onCompositionStart={onCompositionStart}
                onCompositionEnd={onCompositionEnd}
                onPaste={pasteHandler}
                placeholder={t('helper.placeholder')}
                rows={4}
                disabled={isSending}
                className="w-full resize-none bg-transparent text-sm leading-relaxed text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:outline-none"
              />

              {images.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {images.map((img) => (
                    <div
                      key={img.id}
                      className="group relative h-12 w-12 overflow-hidden rounded-lg border border-[var(--line)] bg-[var(--paper-inset)]"
                    >
                      <img
                        src={img.preview}
                        alt={img.name ?? ''}
                        className="h-full w-full cursor-pointer object-cover"
                        onClick={() => openPreview(img.preview, img.name ?? '')}
                      />
                      <button
                        type="button"
                        onClick={() => removeAt(img.id)}
                        className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--ink)]/70 text-[var(--paper)] opacity-0 transition-opacity group-hover:opacity-100"
                      >
                        <CloseIcon className="h-2.5 w-2.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-[var(--line-subtle)] px-2.5 py-2">
              <div className="flex min-w-0 items-center gap-1">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []);
                    for (const f of files) {
                      void addFile(f);
                    }
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  title={t('helper.attachImage', { defaultValue: 'Attach image' })}
                  className="rounded-lg p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                >
                  <AttachIcon className="h-4 w-4" />
                </button>
                <HelperModelPicker
                  providers={providers}
                  apiKeys={apiKeys}
                  verifyStatus={providerVerifyStatus}
                  antigravityModels={antigravityCatalog.models}
                  value={picked}
                  onChange={handleModelChange}
                  onNavigateToProviders={
                    onNavigateToProviders
                      ? () => {
                          setOpen(false);
                          onNavigateToProviders();
                        }
                      : undefined
                  }
                  onOpenChange={(isOpen) => {
                    pickerOpenRef.current = isOpen;
                  }}
                  placement="top-start"
                />
              </div>

              <Tip label={submitTip.label} shortcut={submitTip.shortcut}>
                <button
                  type="button"
                  onClick={handleSend}
                  disabled={!canSend}
                  aria-label={t('helper.send')}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--button-primary-bg)] text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {isSending ? (
                    <LoaderIcon className="h-4 w-4 animate-spin" />
                  ) : (
                    <SendIcon className="h-4 w-4" />
                  )}
                </button>
              </Tip>
            </div>
          </div>
        </section>
      )}
    </>
  );
}

export default FloatingAssistant;
