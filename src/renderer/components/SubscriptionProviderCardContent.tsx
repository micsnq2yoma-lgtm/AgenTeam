import type { ReactNode } from 'react';
import { ProviderErrorDetailButton } from '@/pages/settings/components/ProviderCardShell';

interface SubscriptionProviderCardContentProps {
  /** Single-line UI-font status or account label (never `font-mono`, no green Verified pill). */
  status: ReactNode;
  /** Optional single-line action controls (`h-8` primary button or `size-8` icon buttons). */
  actions?: ReactNode;
  /** Optional error text; replaces the left status line with single-line truncated error + detail Popover. */
  errorText?: string;
  /** Optional verbose diagnostic detail shown inside the error Popover. */
  errorDetail?: string;
  /** Keep showing the left status label when an account is still connected and error is non-fatal. */
  keepStatusOnError?: boolean;
}

/**
 * Single-line `h-8` footer content for subscription provider cards inside
 * `ProviderCardShell` Slot 4. Never renders explanatory descriptions or
 * multi-line blocks inside the card body.
 */
export default function SubscriptionProviderCardContent({
  status,
  actions,
  errorText,
  errorDetail,
  keepStatusOnError = false,
}: SubscriptionProviderCardContentProps) {
  return (
    <div className="flex h-8 w-full min-w-0 items-center justify-between gap-2">
      <div className="min-w-0 flex-1">
        {errorText && !keepStatusOnError ? (
          <span
            role="alert"
            className="block truncate text-xs text-[var(--error)]"
            title={errorText}
          >
            {errorText}
          </span>
        ) : (
          <div className="flex min-w-0 items-center gap-1.5 text-xs text-[var(--ink-muted)]">
            {status}
          </div>
        )}
      </div>
      {(errorText || actions) && (
        <div className="flex shrink-0 items-center gap-1">
          {errorText && (
            <ProviderErrorDetailButton summary={errorText} detail={errorDetail} />
          )}
          {actions}
        </div>
      )}
    </div>
  );
}
