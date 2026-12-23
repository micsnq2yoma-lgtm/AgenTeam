import { createContext, useContext, useCallback, useEffect, useRef, useState, useMemo } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import {
  AlertIcon,
  SuccessIcon,
  InfoIcon,
  CloseIcon,
  WarningIcon,
} from '@/components/icons';
import { useTranslation } from 'react-i18next';

export type ToastType = 'success' | 'error' | 'warning' | 'info';

interface Toast {
    id: string;
    message: string;
    type: ToastType;
}

interface ToastContextValue {
    showToast: (message: string, type?: ToastType, duration?: number) => void;
    success: (message: string, duration?: number) => void;
    error: (message: string, duration?: number) => void;
    warning: (message: string, duration?: number) => void;
    info: (message: string, duration?: number) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const DEFAULT_TOAST_DURATION = 3000; // 3 seconds
const ERROR_TOAST_DURATION = 5000; // 5 seconds — errors need more reading time

const typeConfig = {
    success: {
        icon: SuccessIcon,
        iconColor: 'text-[var(--toast-success)]',
    },
    error: {
        icon: AlertIcon,
        iconColor: 'text-[var(--toast-error)]',
    },
    warning: {
        icon: WarningIcon,
        iconColor: 'text-[var(--toast-warning)]',
    },
    info: {
        icon: InfoIcon,
        iconColor: 'text-[var(--toast-info)]',
    },
};

function ToastItem({ toast, onClose }: { toast: Toast; onClose: () => void }) {
    const { t } = useTranslation('common');
    const config = typeConfig[toast.type];
    const Icon = config.icon;

    return (
        <div
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="flex items-center gap-2.5 py-2 pl-3.5 pr-2 rounded-xl [--theme-radius-xl:var(--radius-card)] border border-[var(--toast-line)] bg-[var(--toast-bg)] text-[var(--toast-ink)] [box-shadow:var(--toast-shadow)] animate-slide-down"
            style={{
                animation: 'slideDown 0.3s ease-out',
            }}
        >
            <Icon className={`size-4.5 shrink-0 [--app-icon-tint:0] ${config.iconColor}`} />
            <span className="text-sm font-medium">{toast.message}</span>
            <button
                type="button"
                aria-label={t('actions.close')}
                onClick={onClose}
                className="ml-auto inline-flex size-6 shrink-0 items-center justify-center rounded-[6px] text-[var(--toast-close)] hover:bg-[var(--toast-hover)] hover:text-[var(--toast-ink)] transition-colors duration-[var(--duration-switch)] ease-[ease] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#c6613f]"
            >
                <CloseIcon className="h-4 w-4" />
            </button>
        </div>
    );
}

export function ToastProvider({ children }: { children: ReactNode }) {
    const [toasts, setToasts] = useState<Toast[]>([]);
    const dismissTimers = useRef(new Set<ReturnType<typeof setTimeout>>());

    // Timers outlive the component otherwise: in tests they fire after the
    // window is torn down ("window is not defined"), and in the app they
    // would call setState on an unmounted provider.
    useEffect(() => {
        const timers = dismissTimers.current;
        return () => {
            for (const timer of timers) clearTimeout(timer);
            timers.clear();
        };
    }, []);

    const removeToast = useCallback((id: string) => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
    }, []);

    const showToast = useCallback((message: string, type: ToastType = 'info', duration?: number) => {
        const id = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

        setToasts((prev) => [...prev, { id, message, type }]);

        // Auto dismiss
        const timer = setTimeout(() => {
            dismissTimers.current.delete(timer);
            removeToast(id);
        }, duration ?? DEFAULT_TOAST_DURATION);
        dismissTimers.current.add(timer);
    }, [removeToast]);

    const success = useCallback((message: string, duration?: number) => showToast(message, 'success', duration), [showToast]);
    const error = useCallback((message: string, duration?: number) => showToast(message, 'error', duration ?? ERROR_TOAST_DURATION), [showToast]);
    const warning = useCallback((message: string, duration?: number) => showToast(message, 'warning', duration), [showToast]);
    const info = useCallback((message: string, duration?: number) => showToast(message, 'info', duration), [showToast]);

    // Memoize context value to prevent unnecessary re-renders of consumers
    // Without this, every toast shown would cause all useToast() consumers to re-render
    // and re-trigger their useEffects that depend on toast
    const contextValue = useMemo(() => ({
        showToast, success, error, warning, info
    }), [showToast, success, error, warning, info]);

    return (
        <ToastContext.Provider value={contextValue}>
            {children}
            {/* Toast container - use portal to ensure it's above all modals */}
            {createPortal(
                <div className="fixed top-16 left-1/2 -translate-x-1/2 z-[9999] flex flex-col gap-2 pointer-events-none">
                    {toasts.map((toast) => (
                        <div key={toast.id} className="pointer-events-auto">
                            <ToastItem toast={toast} onClose={() => removeToast(toast.id)} />
                        </div>
                    ))}
                </div>,
                document.body
            )}
        </ToastContext.Provider>
    );
}

export function useToast(): ToastContextValue {
    const context = useContext(ToastContext);
    if (!context) {
        throw new Error('useToast must be used within a ToastProvider');
    }
    return context;
}

/**
 * Non-throwing variant: returns null when there is no ToastProvider above.
 *
 * Use this in widely-reused, deeply-nested components (e.g. Message /
 * ProcessRow) where toast is best-effort feedback for an optional action — so
 * rendering the component outside a provider (notably in unit tests) degrades
 * gracefully to "no toast" instead of crashing the whole subtree. In the real
 * app ToastProvider always wraps the tree, so this returns the live toast.
 */
export function useToastOptional(): ToastContextValue | null {
    return useContext(ToastContext);
}
