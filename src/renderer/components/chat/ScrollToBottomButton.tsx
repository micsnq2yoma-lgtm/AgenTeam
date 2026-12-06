import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownIcon } from '@/components/icons';

export interface ScrollToBottomButtonProps {
  visible: boolean;
  isStreaming?: boolean;
  bottomOffsetPx: number;
  onClick: () => void;
}

const ScrollToBottomButton = memo(function ScrollToBottomButton({
  visible,
  isStreaming = false,
  bottomOffsetPx,
  onClick,
}: ScrollToBottomButtonProps) {
  const { t } = useTranslation('chat');
  const label = t('scrollToBottom');

  return (
    <div
      data-scroll-to-bottom-container
      aria-hidden={!visible}
      className="pointer-events-none absolute inset-x-0 z-20 flex justify-center"
      style={{ bottom: `${bottomOffsetPx}px` }}
    >
      <button
        type="button"
        data-scroll-to-bottom-button
        aria-label={label}
        aria-hidden={!visible}
        disabled={!visible}
        tabIndex={visible ? 0 : -1}
        onClick={onClick}
        className={`relative flex h-9 w-9 items-center justify-center rounded-full border border-[var(--line)] bg-[var(--paper-elevated)] text-[var(--ink-secondary)] shadow-md transition-[opacity,transform,background-color,border-color,color] duration-[var(--duration-normal)] ease-out motion-reduce:transition-none hover:border-[var(--line-strong)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--paper)] ${
          visible
            ? 'pointer-events-auto translate-y-0 opacity-100'
            : 'pointer-events-none translate-y-2 opacity-0'
        }`}
      >
        <ArrowDownIcon className="h-4 w-4" />
        {isStreaming && visible && (
          <span
            data-scroll-to-bottom-streaming-dot
            aria-hidden="true"
            className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-[var(--status-running)] ring-2 ring-[var(--paper-elevated)]"
          />
        )}
      </button>
    </div>
  );
});

export default ScrollToBottomButton;
