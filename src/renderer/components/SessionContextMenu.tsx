import {
  ChartIcon,
  CopyIcon,
  EditIcon,
  ExternalIcon,
  PinIcon,
  PinOffIcon,
  StarIcon,
  TrashIcon,
  UserCheckIcon,
} from '@/components/icons';
import { useCallback, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import {
    findDuplicateEmployeeInTeam,
    formatDuplicateEmployeeNameError,
} from '../../shared/employeeName';
import { uniqueActiveEmployee } from '../../shared/activeEmployee';
import { useEmployees } from '@/hooks/useEmployees';

import type { SessionMetadata } from '@/api/sessionClient';
import { MenuItem } from '@/components/ui/MenuItem';
import { Popover, type PopoverPlacement } from '@/components/ui/Popover';
import SessionTagMenuItem, { type GlobalUserTagChange } from '@/components/session-tags/SessionTagMenuItem';
import SessionRenameDialog from '@/components/SessionRenameDialog';

interface SessionContextMenuProps {
    open: boolean;
    onClose: () => void;
    anchorRef: RefObject<HTMLElement | null>;
    placement?: PopoverPlacement;
    session: SessionMetadata;
    /** Effective title shown on the sidebar row (e.g. bound EmployeeRecord.name). */
    displayTitle?: string;
    deleteProtected: boolean;
    onOpenInPopout?: () => void | Promise<void>;
    onCopySessionId: () => void | Promise<void>;
    onToggleFavorite: () => void | Promise<void>;
    onTogglePin?: () => void | Promise<void>;
    isTeamLeader?: boolean;
    onToggleTeamLeader?: () => void | Promise<void>;
    onRenameSession: (sessionId: string, title: string) => Promise<SessionMetadata | null>;
    onShowStats: (origin?: HTMLElement | null) => void;
    onDelete: (origin?: HTMLElement | null) => void;
    onSessionMutationStart: (sessionId: string, scope?: 'session' | 'global') => number;
    onSessionUpdated?: (session: SessionMetadata, mutationSequence: number) => boolean;
    onGlobalTagChange?: (change: GlobalUserTagChange) => void;
}

/**
 * The single owner of the Session resource menu shared by the global sidebar
 * and history-search overlay. Keep item order, labels and action hints here
 * so the two entry points cannot drift.
 */
export default function SessionContextMenu({
    open,
    onClose,
    anchorRef,
    placement = 'bottom-end',
    session,
    displayTitle,
    deleteProtected,
    onOpenInPopout,
    onCopySessionId,
    onToggleFavorite,
    onTogglePin,
    isTeamLeader = false,
    onToggleTeamLeader,
    onRenameSession,
    onShowStats,
    onDelete,
    onSessionMutationStart,
    onSessionUpdated,
    onGlobalTagChange,
}: SessionContextMenuProps) {
    const { t } = useTranslation('launcher');
    const employees = useEmployees();
    const [tagLayerOpen, setTagLayerOpen] = useState(false);
    const [renameOpen, setRenameOpen] = useState(false);

    const validateRenameTitle = useCallback(
        (candidateTitle: string): string | null => {
            const currentEmployee = uniqueActiveEmployee(employees, session.id);
            if (!currentEmployee) return null;
            const duplicate = findDuplicateEmployeeInTeam(
                employees,
                currentEmployee.teamAgentId,
                candidateTitle,
                currentEmployee.id,
            );
            return duplicate ? formatDuplicateEmployeeNameError(candidateTitle) : null;
        },
        [employees, session.id],
    );

    const closeRename = () => {
        setRenameOpen(false);
        onClose();
    };

    return (
        <>
            <Popover
                open={open && !renameOpen}
                onClose={onClose}
                anchorRef={anchorRef}
                placement={placement}
                offset={placement === 'bottom-start' ? 0 : undefined}
                className="session-context-menu global-sidebar-nested-layer w-44 py-1"
                closeOnOutsideClick={!tagLayerOpen}
                closeOnEscape={!tagLayerOpen}
            >
                <MenuItem
                    icon={<CopyIcon className="h-3.5 w-3.5" />}
                    label={t('rightRail.copySessionId')}
                    onClick={() => {
                        onClose();
                        void onCopySessionId();
                    }}
                />
                <MenuItem
                    icon={<EditIcon className="h-3.5 w-3.5" />}
                    label={t('rightRail.rename')}
                    onClick={() => setRenameOpen(true)}
                />
                {onTogglePin && (
                    <MenuItem
                        icon={session.pinnedAt
                            ? <PinOffIcon className="h-3.5 w-3.5" />
                            : <PinIcon className="h-3.5 w-3.5" />}
                        label={session.pinnedAt ? t('rightRail.unpin') : t('rightRail.pin')}
                        onClick={() => {
                            onClose();
                            void onTogglePin();
                        }}
                    />
                )}
                {onToggleTeamLeader && (
                    <MenuItem
                        icon={<UserCheckIcon className="h-3.5 w-3.5" />}
                        label={isTeamLeader ? t('rightRail.removeAsTeamLeader') : t('rightRail.setAsTeamLeader')}
                        onClick={() => {
                            onClose();
                            void onToggleTeamLeader();
                        }}
                    />
                )}
                <MenuItem
                    icon={<StarIcon className="h-3.5 w-3.5" fill={session.favorite ? 'currentColor' : 'none'} />}
                    label={session.favorite ? t('rightRail.unfavorite') : t('rightRail.favorite')}
                    onClick={() => {
                        onClose();
                        void onToggleFavorite();
                    }}
                />
                <SessionTagMenuItem
                    session={session}
                    onMutationStart={onSessionMutationStart}
                    onSessionUpdated={onSessionUpdated ?? (() => true)}
                    onGlobalTagChange={onGlobalTagChange}
                    onSubmenuOpenChange={setTagLayerOpen}
                />
                <MenuItem
                    icon={<ChartIcon className="h-3.5 w-3.5" />}
                    label={t('rightRail.viewStats')}
                    onClick={() => {
                        onClose();
                        onShowStats(anchorRef.current);
                    }}
                />
                {onOpenInPopout && (
                    <MenuItem
                        icon={<ExternalIcon className="h-3.5 w-3.5" />}
                        label={t('rightRail.openInPopout')}
                        onClick={() => {
                            onClose();
                            void onOpenInPopout();
                        }}
                    />
                )}
                <MenuItem
                    icon={<TrashIcon className="h-3.5 w-3.5" />}
                    label={t('rightRail.delete')}
                    tone="danger"
                    title={deleteProtected ? t('rightRail.deleteBlockedByOwner') : undefined}
                    onClick={() => {
                        onClose();
                        onDelete(anchorRef.current);
                    }}
                />
            </Popover>
            {renameOpen && (
                <SessionRenameDialog
                    currentTitle={displayTitle?.trim() || session.title}
                    validateTitle={validateRenameTitle}
                    onCancel={closeRename}
                    onConfirm={async (title) => {
                        const updated = await onRenameSession(session.id, title);
                        if (!updated) throw new Error('Session no longer exists.');
                        closeRename();
                    }}
                />
            )}
        </>
    );
}
