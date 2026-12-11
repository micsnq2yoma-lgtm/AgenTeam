import { useEffect, useRef, useState } from 'react';

import { normalizeWorkspacePathIdentity } from '../../shared/workspacePath';

export const INTRODUCTION_FILE_PATH = 'INTRODUCTION.md';

export type WelcomeScenario = 'project-execution' | 'advisory' | 'general';

export type IntroductionReader = (relativePath: string) => Promise<string | null>;

const DEFAULT_INTRODUCTION_MARKER = '<!-- agenteam-default-introduction -->';
const LEGACY_XIAOT_SIGNATURES = [
  '# 小 T · 与你一同进化的 Agent',
  '嗨，我是小 T',
  '多个助理共享',
  '开启「主动模式」',
] as const;

/**
 * Returns true when `content` is empty, the bundled default placeholder,
 * or a legacy "小 T" template that should seamlessly upgrade to the new
 * dynamic welcome hero. Any user-authored INTRODUCTION.md returns false.
 */
export function isLegacyDefaultIntroduction(content: string | null | undefined): boolean {
  const trimmed = content?.trim() ?? '';
  if (!trimmed) return true;
  if (trimmed.includes(DEFAULT_INTRODUCTION_MARKER)) return true;
  if (trimmed.startsWith('# Agent 名称') && trimmed.includes('在这里编写使用指南')) return true;
  if (trimmed.startsWith('# 团队简介') && trimmed.includes('在这里编写团队欢迎语与使用指南')) return true;
  return LEGACY_XIAOT_SIGNATURES.some((signature) => trimmed.includes(signature));
}

export function resolveWelcomeScenario({
  templateId,
  teamName,
  employeeName,
}: {
  templateId?: string | null;
  teamName?: string | null;
  employeeName?: string | null;
}): WelcomeScenario {
  const normalizedTemplate = templateId?.trim().toLowerCase() ?? '';
  if (normalizedTemplate === 'project-execution') return 'project-execution';
  if (normalizedTemplate === 'advisory-team' || normalizedTemplate === 'advisor') return 'advisory';

  const combined = `${teamName ?? ''} ${employeeName ?? ''}`.toLowerCase();
  if (
    combined.includes('项目执行')
    || combined.includes('项目负责人')
    || combined.includes('project execution')
    || combined.includes('project lead')
  ) {
    return 'project-execution';
  }
  if (
    combined.includes('顾问')
    || combined.includes('咨询')
    || combined.includes('评审')
    || combined.includes('advisory')
    || combined.includes('advisor')
    || combined.includes('consultant')
  ) {
    return 'advisory';
  }
  return 'general';
}

export function normalizeIntroductionContent(content: string | null): string | null {
  return content && content.trim() ? content : null;
}

export function isIntroductionAbsentError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('File not found')
    || message.includes('Not a regular file')
    || message.includes('File type not supported')
    || message.includes('File too large to preview')
    || message.includes('File is not valid UTF-8');
}

export function shouldShowIntroductionOverlay({
  historyMessageCount,
  hasStreamingMessage,
  isSessionLoading,
  isLoading,
  sessionState,
  showStartupOverlay,
  isContinuation = false,
}: {
  content?: string | null;
  historyMessageCount: number;
  hasStreamingMessage: boolean;
  isSessionLoading: boolean;
  isLoading: boolean;
  sessionState: string;
  showStartupOverlay: boolean;
  /** A cross-Runtime continuation already shows its earlier segments above. */
  isContinuation?: boolean;
}): boolean {
  return historyMessageCount === 0
    && !isContinuation
    && !hasStreamingMessage
    && !isSessionLoading
    && !isLoading
    && sessionState === 'idle'
    && !showStartupOverlay;
}

export function useIntroductionContent(
  agentDir: string | undefined,
  refreshKey: number,
  readFile: IntroductionReader,
): string | null {
  const [loadedContent, setLoadedContent] = useState<{ workspaceKey: string; content: string | null } | null>(null);
  const activeWorkspaceKeyRef = useRef<string | null>(null);
  const currentWorkspaceKey = agentDir ? normalizeWorkspacePathIdentity(agentDir) : null;

  useEffect(() => {
    if (!currentWorkspaceKey) {
      activeWorkspaceKeyRef.current = null;
      return;
    }

    activeWorkspaceKeyRef.current = currentWorkspaceKey;
    let cancelled = false;
    readFile(INTRODUCTION_FILE_PATH)
      .then((nextContent) => {
        if (!cancelled && activeWorkspaceKeyRef.current === currentWorkspaceKey) {
          const normalizedContent = normalizeIntroductionContent(nextContent);
          setLoadedContent((prev) => (
            prev?.workspaceKey === currentWorkspaceKey && prev.content === normalizedContent
              ? prev
              : { workspaceKey: currentWorkspaceKey, content: normalizedContent }
          ));
        }
      })
      .catch(() => {
        if (!cancelled && activeWorkspaceKeyRef.current === currentWorkspaceKey) {
          setLoadedContent((prev) => (
            prev?.workspaceKey === currentWorkspaceKey
              ? prev
              : { workspaceKey: currentWorkspaceKey, content: null }
          ));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [currentWorkspaceKey, refreshKey, readFile]);

  return loadedContent?.workspaceKey === currentWorkspaceKey ? loadedContent.content : null;
}
