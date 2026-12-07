/**
 * Shared surface & geometry tokens for the expanded sidebar symmetric footer
 * toolbar (Plan D: Account | Plugins | Settings).
 */
export const SIDEBAR_FOOTER_TOOLBAR_BASE =
  'h-8 rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]';

export const SIDEBAR_FOOTER_TOOLBAR_IDLE =
  'border-[var(--line)] bg-[var(--paper-inset)]/60 text-[var(--ink-muted)] hover:border-[var(--line-strong)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]';

export const SIDEBAR_FOOTER_TOOLBAR_ACTIVE =
  'border-[var(--line-strong)] bg-[var(--paper-elevated)] text-[var(--ink)] shadow-xs';
