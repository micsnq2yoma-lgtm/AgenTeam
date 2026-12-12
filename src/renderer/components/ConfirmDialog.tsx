import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { type ReactNode, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { LoaderIcon } from '@/components/icons';
import { useTranslation } from 'react-i18next';

import { useCloseLayer } from '@/hooks/useCloseLayer';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { Z_CLASS, Z_LAYER } from '@/utils/zLayers';

interface ConfirmDialogProps {
    title: string;
    message: string;
    confirmText?: string;
    cancelText?: string;
    confirmLabel?: string; // Deprecated, use confirmText
    cancelLabel?: string;  // Deprecated, use cancelText
    confirmVariant?: 'danger' | 'primary';
    danger?: boolean; // Deprecated, use confirmVariant
    loading?: boolean;
    /**
     * When true, suppress the global Enter-to-confirm shortcut. Use for
     * confirmations triggered automatically as a safety net (e.g. Bug #123's
     * IME-duplication guard) where the user just pressed Enter to send and
     * a reflexive second Enter must NOT silently confirm a danger action.
     * Escape-to-cancel stays on, button clicks still work.
     */
    disableEnterShortcut?: boolean;
    /** Optional middle action, styled as secondary; Enter still triggers onConfirm. */
    secondaryText?: string;
    onSecondary?: () => void;
    children?: ReactNode;
    onConfirm: () => void;
    onCancel: () => void;
}

export default function ConfirmDialog({
    title,
    message,
    confirmText,
    cancelText,
    confirmLabel,
    cancelLabel,
    confirmVariant,
    danger = false,
    loading = false,
    disableEnterShortcut = false,
    secondaryText,
    onSecondary,
    children,
    onConfirm,
    onCancel
}: ConfirmDialogProps) {
    const { t } = useTranslation('common');
    // Cmd+W dismissal: the confirm rung of utils/zLayers.ts matches the
    // component's CSS z-index.
    useCloseLayer(() => { onCancel(); return true; }, Z_LAYER.confirmDialog);

    // Support both old and new props
    const finalConfirmText = confirmText || confirmLabel || t('actions.confirm');
    const finalCancelText = cancelText || cancelLabel || t('actions.cancel');
    const isDanger = confirmVariant === 'danger' || danger;

    // Keyboard: Enter to confirm (unless disabled), Escape to cancel
    const handleKeyDown = useCallback((e: KeyboardEvent) => {
        if (isImeComposingEvent(e)) return;
        if (loading) return;
        if (e.key === 'Enter' && !disableEnterShortcut) {
            e.preventDefault();
            onConfirm();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
        }
    }, [loading, disableEnterShortcut, onConfirm, onCancel]);

    useEffect(() => {
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [handleKeyDown]);

    // Portal to body so the confirm rung competes at the root stacking context.
    // Without this, any caller whose ancestor creates a stacking context renders
    // this dialog behind sibling FloatingPortal content (Popover/DropdownMenu)
    // at body level — observed 2026-05-08 with SessionHistoryDropdown.
    return createPortal(
        <OverlayBackdrop onClose={loading ? undefined : onCancel} className={`${Z_CLASS.confirmDialog} px-4`}>
            <div className="glass-panel w-full max-w-sm">
                <div className="border-b border-[var(--line)] px-5 py-4">
                    <div className="break-words text-lg font-semibold text-[var(--ink)]">{title}</div>
                </div>
                <div className="px-5 py-4">
                    {/* `whitespace-pre-line` lets callers pass multi-line messages via `\n`
                        (e.g. Runtime-switch dialog's three-line explanation). Single-line
                        callers render identically. */}
                    <p className="whitespace-pre-line text-sm leading-relaxed text-[var(--ink-muted)]">{message}</p>
                    {children}
                </div>
                <div className="flex justify-end gap-2 border-t border-[var(--line)] px-5 py-3">
                    <button
                        type="button"
                        onClick={onCancel}
                        disabled={loading}
                        className="rounded-full bg-[var(--button-secondary-bg)] px-4 py-1.5 text-sm font-semibold text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-50"
                    >
                        {finalCancelText}
                    </button>
                    {secondaryText && onSecondary && (
                        <button
                            type="button"
                            onClick={onSecondary}
                            disabled={loading}
                            data-confirm-dialog-secondary
                            className="rounded-full border border-[var(--line-strong)] px-4 py-1.5 text-sm font-semibold text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:opacity-50"
                        >
                            {secondaryText}
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={onConfirm}
                        disabled={loading}
                        className={`flex items-center gap-1.5 rounded-full px-4 py-1.5 text-sm font-semibold transition-colors disabled:opacity-50 ${isDanger
                            ? 'bg-[var(--error)] text-[var(--on-error)] hover:brightness-110'
                            : 'bg-[var(--button-primary-bg)] text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)]'
                            }`}
                    >
                        {loading && <LoaderIcon className="h-3 w-3 animate-spin" />}
                        {finalConfirmText}
                    </button>
                </div>
            </div>
        </OverlayBackdrop>,
        document.body,
    );
}
