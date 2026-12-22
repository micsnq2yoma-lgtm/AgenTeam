/**
 * CodeBlock - Syntax highlighted code block with copy button
 * Supports all major programming languages via react-syntax-highlighter
 */

import { CheckIcon, CopyIcon } from '@/components/icons';
import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { refractor } from 'refractor/all';
import { useResolvedTheme } from '@/theme';
import { createStreamingHighlight, renderFinishedHighlight } from './streamingHighlight';
import { copyPlainText } from '@/utils/clipboard';

interface CodeBlockProps {
    children: string;
    language?: string;
    className?: string;
    streaming?: boolean;
    sourceOffset?: number;
}

/**
 * A streaming fence re-tokenizes its whole source on every commit, so a burst of
 * reveal ticks costs one full Prism parse per frame. Rapid appends therefore
 * render the plain source (no grammar), and a short idle pause restores the full
 * highlight in one parse. Ending the stream highlights immediately.
 */
export const STREAMING_HIGHLIGHT_IDLE_MS = 150;

interface StreamingHighlightStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => boolean;
  observe: (source: string, streaming: boolean, eligible: boolean) => void;
}

function createStreamingHighlightStore(): StreamingHighlightStore {
  let highlighted = true;
  let lastChangeAt: number | null = null;
  let lastSource: string | null = null;
  let timer: number | null = null;
  const listeners = new Set<() => void>();

  const setHighlighted = (value: boolean) => {
    if (highlighted === value) return;
    highlighted = value;
    for (const listener of listeners) listener();
  };
  const clearTimer = () => {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => highlighted,
    observe: (source, streaming, eligible) => {
      if (!streaming || !eligible) {
        clearTimer();
        setHighlighted(true);
        return;
      }
      // StrictMode replays the effect for the same source; only real appends
      // count toward the burst window (and must not drop the pending timer).
      if (source === lastSource) return;
      clearTimer();
      lastSource = source;
      const now = performance.now();
      const rapid = lastChangeAt !== null
        && now - lastChangeAt < STREAMING_HIGHLIGHT_IDLE_MS;
      lastChangeAt = now;
      if (!rapid) {
        setHighlighted(true);
        return;
      }
      setHighlighted(false);
      timer = window.setTimeout(() => {
        timer = null;
        setHighlighted(true);
      }, STREAMING_HIGHLIGHT_IDLE_MS);
    },
  };
}

/**
 * Returns whether the current streaming source should be syntax highlighted.
 * Commits closer together than {@link STREAMING_HIGHLIGHT_IDLE_MS} are treated
 * as one burst: they keep rendering plain text and only the trailing edge (or
 * the end of the stream) performs a full highlight. The burst window lives in
 * an external store so the timer can flip it without a render-phase state
 * adjustment.
 */
export function useStreamingHighlightPreference(
  source: string,
  streaming: boolean,
  eligible: boolean,
): boolean {
  const store = useMemo(() => createStreamingHighlightStore(), []);
  const highlighted = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useEffect(() => {
    store.observe(source, streaming, eligible);
  }, [store, source, streaming, eligible]);
  return highlighted;
}

function isRegisteredLanguage(language: string): boolean {
  if (!language) return false;
  try {
    return refractor.registered(language);
  } catch {
    return false;
  }
}

function sameCodeBlockProps(prev: CodeBlockProps, next: CodeBlockProps): boolean {
  // Spell out the bail-out contract explicitly: a finalized sibling must skip
  // the Prism pass while another fence streams. All current props are
  // primitives; listing them here keeps that guarantee if a future prop gains
  // object identity (which default shallow compare would then defeat).
  return prev.children === next.children
    && prev.language === next.language
    && prev.className === next.className
    && prev.streaming === next.streaming
    && prev.sourceOffset === next.sourceOffset;
}

export function CodeBlock({ children, language, className, sourceOffset, streaming = false }: CodeBlockProps) {
    const { t } = useTranslation('app');
    const customTheme = useResolvedTheme().adapters.prism;
    const [copied, setCopied] = useState(false);

    // Extract language from className if not provided directly
    const extractedLanguage = language || className?.replace(/language-/, '') || 'text';

    const numbered = children.split('\n').length > 5;
    const source = children.trim();
    // Long fences in a grammar we own go through the incremental renderer;
    // unknown/plain languages already fall back to unhighlighted text cheaply.
    const optimized = streaming
      && numbered
      && extractedLanguage !== 'text'
      && isRegisteredLanguage(extractedLanguage);
    const [wasOptimized, setWasOptimized] = useState(optimized);
    if (optimized && !wasOptimized) setWasOptimized(true);

    const highlighted = useStreamingHighlightPreference(source, streaming, optimized);
    const plain = optimized && !highlighted;
    const highlight = useMemo(
      () => (optimized ? createStreamingHighlight(extractedLanguage, customTheme) : null),
      [optimized, extractedLanguage, customTheme],
    );
    const syntax = useMemo(
      () => (highlight && highlighted ? highlight(source) : null),
      [highlight, highlighted, source],
    );

    const handleCopy = useCallback(async () => {
        try {
            await copyPlainText(children);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
        } catch (err) {
            console.error('Failed to copy:', err);
        }
    }, [children]);

    return (
        <div data-chat-source={sourceOffset} className="markdown-code-block group relative w-full min-w-0 max-w-full overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--code-bg)]">
            {/* Header with language label and copy button */}
            <div className="flex items-center justify-between border-b border-[var(--line-subtle)] bg-[var(--code-header-bg)] px-4 py-1.5 text-xs font-normal">
                <span className="font-mono text-[var(--code-line-number)] uppercase tracking-wide">
                    {extractedLanguage}
                </span>
                <button
                    type="button"
                    onClick={handleCopy}
                    className="flex items-center gap-1.5 rounded px-2 py-1 text-[var(--code-line-number)] transition-colors hover:bg-[var(--line-subtle)] hover:text-[var(--code-text)]"
                    title={copied ? t('markdown.copied') : t('markdown.copyCode')}
                >
                    {copied ? (
                        <>
                            <CheckIcon className="size-3.5" />
                            <span>{t('markdown.copied')}</span>
                        </>
                    ) : (
                        <>
                            <CopyIcon className="size-3.5" />
                            <span>{t('markdown.copy')}</span>
                        </>
                    )}
                </button>
            </div>

            {/* Code content with syntax highlighting */}
            <SyntaxHighlighter
                language={plain ? 'text' : extractedLanguage}
                style={customTheme}
                className="overflow-x-auto"
                customStyle={{
                    margin: 0,
                    background: 'transparent',
                    borderTopLeftRadius: 0,
                    borderTopRightRadius: 0,
                }}
                wrapLines={false}
                renderer={!plain && wasOptimized ? renderFinishedHighlight : undefined}
                {...syntax}
                showLineNumbers={numbered}
                lineNumberStyle={{
                    minWidth: '2.5em',
                    paddingRight: '1em',
                    color: 'var(--code-line-number)',
                    userSelect: 'none',
                }}
                wrapLongLines={false}
            >
                {source}
            </SyntaxHighlighter>
        </div>
    );
}

export default memo(CodeBlock, sameCodeBlockProps);
