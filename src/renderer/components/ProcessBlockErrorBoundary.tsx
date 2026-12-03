import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { i18n } from '@/i18n';
import type { ContentBlock } from '@/types/chat';
import { describeRendererError, reportRendererBootEvent } from '@/utils/rendererDiagnostics';

interface ProcessBlockErrorBoundaryProps {
  messageId?: string;
  block: ContentBlock;
  children: ReactNode;
}

interface ProcessBlockErrorBoundaryState {
  hasError: boolean;
  failedBlockRef: ContentBlock | null;
}

function summarizeMalformedSubagentEntries(rawCalls: unknown): string[] {
  if (!Array.isArray(rawCalls)) return [];
  const kinds = new Set<string>();
  for (const entry of rawCalls) {
    if (entry === null) {
      kinds.add('null');
    } else if (typeof entry !== 'object') {
      kinds.add(typeof entry);
    } else if (Array.isArray(entry)) {
      kinds.add('array');
    } else if (typeof (entry as { name?: unknown }).name !== 'string' || !(entry as { name: string }).name.trim()) {
      kinds.add('object:missing-name');
    }
  }
  return [...kinds];
}

/**
 * Local error boundary isolating a single ProcessRow (thinking/tool card)
 * so one malformed block never crashes the whole chat window.
 */
export default class ProcessBlockErrorBoundary extends Component<
  ProcessBlockErrorBoundaryProps,
  ProcessBlockErrorBoundaryState
> {
  constructor(props: ProcessBlockErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, failedBlockRef: null };
  }

  static getDerivedStateFromError(): Partial<ProcessBlockErrorBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: ProcessBlockErrorBoundaryProps,
    state: ProcessBlockErrorBoundaryState,
  ): Partial<ProcessBlockErrorBoundaryState> | null {
    if (state.hasError && state.failedBlockRef && props.block !== state.failedBlockRef) {
      return { hasError: false, failedBlockRef: null };
    }
    return null;
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const { messageId, block } = this.props;
    const tool = block.tool;
    const rawSubagentCalls = tool?.subagentCalls as unknown;
    const diagnosticMeta = {
      messageId: messageId ?? null,
      blockId: block.id ?? null,
      blockType: block.type,
      toolId: tool?.id ?? null,
      toolName: typeof tool?.name === 'string' ? tool.name : null,
      subagentCallsCount: Array.isArray(rawSubagentCalls) ? rawSubagentCalls.length : 0,
      subagentCallsOmittedCount: tool?.subagentCallsOmittedCount ?? 0,
      malformedEntryTypes: summarizeMalformedSubagentEntries(rawSubagentCalls),
    };
    this.setState({ failedBlockRef: block });
    reportRendererBootEvent(
      'process-block-render-error',
      `${JSON.stringify(diagnosticMeta)} ${describeRendererError(error)}`,
    );
    console.error('[ProcessBlockErrorBoundary] Isolated render failure:', diagnosticMeta, error, info.componentStack);
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false, failedBlockRef: null });
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const t = i18n.getFixedT(null, 'app');
    return (
      <div
        data-process-block-error="true"
        className="flex items-center justify-between gap-3 border-b border-[var(--line-subtle)] px-4 py-2 text-xs text-[var(--ink-muted)] last:border-b-0"
      >
        <span>{t('blockGroup.renderError')}</span>
        <button
          type="button"
          onClick={this.handleRetry}
          className="shrink-0 rounded px-2 py-0.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--hover-bg)] cursor-pointer"
        >
          {t('blockGroup.retry')}
        </button>
      </div>
    );
  }
}
