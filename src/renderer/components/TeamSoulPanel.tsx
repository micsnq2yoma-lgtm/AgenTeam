import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { join } from '@tauri-apps/api/path';
import { getAgenteamDataDir } from '@/utils/appDataDir';

import {
  AlertIcon,
  ChevronLeftIcon,
  CloseIcon,
  EditIcon,
  FolderOpenIcon,
  LoaderIcon,
  RefreshIcon,
  SaveIcon,
  TeamIcon,
} from '@/components/icons';
import Markdown from '@/components/Markdown';
import SyncDefaultPromptsDialog, {
  type SyncDefaultPromptsConfirmPayload,
} from '@/components/SyncDefaultPromptsDialog';
import { useToast } from '@/components/Toast';
import { listEmployees, type EmployeeRecord } from '@/config/services/employeeService';
import { loadProjects } from '@/config/services/projectService';
import type { Project } from '@/config/types';
import {
  resolveDefaultPromptSyncDefaults,
  syncTeamDefaultPrompts,
  type DefaultPromptSyncDefaults,
} from '@/features/team-templates/defaultPromptSync';
import { useWorkspaceFileService } from '@/hooks/useWorkspaceFileService';
import { workspacePathsEqual } from '../../shared/workspacePath';

export type TeamSoulDocKey = 'team' | 'soul' | 'memory';

export interface TeamSoulPanelRef {
  isEditing: () => boolean;
}

interface TeamSoulPanelProps {
  agentDir: string;
  initialDoc?: TeamSoulDocKey;
  /** Optional pre-resolved Project record (falls back to loadProjects lookup). */
  project?: Project | null;
}

type PathCheckMap = Record<string, { exists: boolean; type?: string } | undefined>;

const SOUL_DOC_CANDIDATES: Record<TeamSoulDocKey, readonly string[]> = {
  team: ['TEAM.md', 'CLAUDE.md'],
  soul: ['SOUL.md', 'soul/SOUL.md', '.claude/rules/02-SOUL.md'],
  memory: ['MEMORY.md', 'soul/MEMORY.md', '.claude/rules/04-MEMORY.md'],
};

const ALL_CANDIDATE_PATHS = [
  ...SOUL_DOC_CANDIDATES.team,
  ...SOUL_DOC_CANDIDATES.soul,
  ...SOUL_DOC_CANDIDATES.memory,
];

const DOC_TABS: readonly { key: TeamSoulDocKey; labelKey: string; defaultFile: string }[] = [
  { key: 'team', labelKey: 'agentSettings.teamSoul.tabs.team', defaultFile: 'TEAM.md' },
  { key: 'soul', labelKey: 'agentSettings.teamSoul.tabs.soul', defaultFile: 'SOUL.md' },
  { key: 'memory', labelKey: 'agentSettings.teamSoul.tabs.memory', defaultFile: 'MEMORY.md' },
];

export function resolveTeamSoulPath(docKey: TeamSoulDocKey, checked: PathCheckMap): string {
  const candidates = SOUL_DOC_CANDIDATES[docKey];
  for (const path of candidates) {
    const entry = checked[path];
    if (entry?.exists && entry.type !== 'dir') {
      return path;
    }
  }
  return candidates[0];
}

const TeamSoulPanel = forwardRef<TeamSoulPanelRef, TeamSoulPanelProps>(
  function TeamSoulPanel({ agentDir, initialDoc = 'team', project: projectProp }, ref) {
    const { t, i18n } = useTranslation('settings');
    const toast = useToast();
    const toastRef = useRef(toast);
    useEffect(() => { toastRef.current = toast; }, [toast]);
    const tRef = useRef(t);
    useEffect(() => { tRef.current = t; }, [t]);

    const fileService = useWorkspaceFileService(agentDir || null);
    const fileServiceRef = useRef(fileService);
    useEffect(() => { fileServiceRef.current = fileService; }, [fileService]);

    const isMountedRef = useRef(true);
    useEffect(() => {
      isMountedRef.current = true;
      return () => { isMountedRef.current = false; };
    }, []);

    const [activeDoc, setActiveDoc] = useState<TeamSoulDocKey>(initialDoc);
    const [resolvedPaths, setResolvedPaths] = useState<Record<TeamSoulDocKey, string>>({
      team: 'TEAM.md',
      soul: 'SOUL.md',
      memory: 'MEMORY.md',
    });
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [isEditing, setIsEditing] = useState(false);
    const [content, setContent] = useState('');
    const [editContent, setEditContent] = useState('');
    const [exists, setExists] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // L0 global user profile (USER.md) viewer state
    const [ownerProfileOpen, setOwnerProfileOpen] = useState(false);
    const [ownerProfileLoading, setOwnerProfileLoading] = useState(false);
    const [ownerProfilePath, setOwnerProfilePath] = useState<string | null>(null);
    const [ownerProfileContent, setOwnerProfileContent] = useState('');

    // One-click "Sync default prompts" dialog state
    const [syncDialogState, setSyncDialogState] = useState<{
      project: Project | null;
      employees: EmployeeRecord[];
      defaults: DefaultPromptSyncDefaults;
    } | null>(null);
    const [syncPreparing, setSyncPreparing] = useState(false);
    const [syncSubmitting, setSyncSubmitting] = useState(false);

    useImperativeHandle(ref, () => ({
      isEditing: () => isEditing,
    }), [isEditing]);

    const loadRequestRef = useRef(0);

    const loadDocument = useCallback(async (docKey: TeamSoulDocKey, targetPath: string) => {
      const reqId = ++loadRequestRef.current;
      setLoading(true);
      setError(null);
      try {
        if (targetPath === 'CLAUDE.md') {
          const res = await fileServiceRef.current.readClaudeMd();
          if (!isMountedRef.current || reqId !== loadRequestRef.current) return;
          setContent(res.content);
          setEditContent(res.content);
          setExists(res.exists);
        } else {
          try {
            const res = await fileServiceRef.current.readPreview({ path: targetPath });
            if (!isMountedRef.current || reqId !== loadRequestRef.current) return;
            setContent(res.content);
            setEditContent(res.content);
            setExists(true);
          } catch {
            if (!isMountedRef.current || reqId !== loadRequestRef.current) return;
            setContent('');
            setEditContent('');
            setExists(false);
          }
        }
      } catch (err) {
        if (!isMountedRef.current || reqId !== loadRequestRef.current) return;
        setError(err instanceof Error ? err.message : tRef.current('agentSettings.common.loadFailed'));
      } finally {
        if (isMountedRef.current && reqId === loadRequestRef.current) {
          setLoading(false);
        }
      }
      return docKey;
    }, []);

    useEffect(() => {
      let cancelled = false;
      const init = async () => {
        setLoading(true);
        setError(null);
        let checked: PathCheckMap = {};
        try {
          const res = await fileServiceRef.current.checkPaths({ paths: ALL_CANDIDATE_PATHS });
          checked = res?.results ?? {};
        } catch {
          checked = {};
        }
        if (cancelled || !isMountedRef.current) return;
        const nextPaths: Record<TeamSoulDocKey, string> = {
          team: resolveTeamSoulPath('team', checked),
          soul: resolveTeamSoulPath('soul', checked),
          memory: resolveTeamSoulPath('memory', checked),
        };
        setResolvedPaths(nextPaths);
        setActiveDoc(initialDoc);
        await loadDocument(initialDoc, nextPaths[initialDoc]);
      };
      void init();
      return () => { cancelled = true; };
    }, [agentDir, initialDoc, loadDocument]);

    const handleSwitchDoc = useCallback((docKey: TeamSoulDocKey) => {
      if (isEditing) {
        toastRef.current.warning(tRef.current('agentSettings.panel.unsavedWarning'));
        return;
      }
      setOwnerProfileOpen(false);
      setActiveDoc(docKey);
      void loadDocument(docKey, resolvedPaths[docKey]);
    }, [isEditing, loadDocument, resolvedPaths]);

    const handleEdit = useCallback(() => {
      setEditContent(content);
      setIsEditing(true);
    }, [content]);

    const handleCancel = useCallback(() => {
      setEditContent(content);
      setIsEditing(false);
    }, [content]);

    const handleSave = useCallback(async () => {
      const targetPath = resolvedPaths[activeDoc];
      setSaving(true);
      try {
        if (targetPath === 'CLAUDE.md') {
          await fileServiceRef.current.writeClaudeMd({ content: editContent });
        } else {
          await fileServiceRef.current.saveFile({ path: targetPath, content: editContent });
        }
        if (!isMountedRef.current) return;
        setContent(editContent);
        setExists(true);
        setIsEditing(false);
        toastRef.current.success(tRef.current('agentSettings.teamSoul.saveSuccess', { file: targetPath }));
      } catch (err) {
        if (!isMountedRef.current) return;
        toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.saveFailed'));
      } finally {
        if (isMountedRef.current) setSaving(false);
      }
    }, [activeDoc, editContent, resolvedPaths]);

    const handleOpenOwnerProfile = useCallback(async () => {
      if (isEditing) {
        toastRef.current.warning(tRef.current('agentSettings.panel.unsavedWarning'));
        return;
      }
      setOwnerProfileOpen(true);
      setOwnerProfileLoading(true);
      try {
        const dataDir = await getAgenteamDataDir();
        const globalUserPath = await join(dataDir, 'profile', 'USER.md');
        try {
          const res = await fileServiceRef.current.readLocalPreview({ fullPath: globalUserPath });
          if (!isMountedRef.current) return;
          setOwnerProfilePath(globalUserPath);
          setOwnerProfileContent(res.content);
          return;
        } catch {
          // Fall back to legacy workspace 03-USER.md when L0 USER.md is not yet present.
        }
        try {
          const legacyRes = await fileServiceRef.current.readPreview({ path: '.claude/rules/03-USER.md' });
          if (!isMountedRef.current) return;
          setOwnerProfilePath('.claude/rules/03-USER.md');
          setOwnerProfileContent(legacyRes.content);
        } catch {
          if (!isMountedRef.current) return;
          setOwnerProfilePath(globalUserPath);
          setOwnerProfileContent('');
        }
      } catch {
        if (!isMountedRef.current) return;
        setOwnerProfilePath(null);
        setOwnerProfileContent('');
      } finally {
        if (isMountedRef.current) setOwnerProfileLoading(false);
      }
    }, [isEditing]);

    const handleRevealOwnerProfile = useCallback(() => {
      if (!ownerProfilePath) return;
      void fileServiceRef.current.openPathExternal({ fullPath: ownerProfilePath }).catch((err: unknown) => {
        toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.operationFailed'));
      });
    }, [ownerProfilePath]);

    const handleOpenSyncDialog = useCallback(async () => {
      if (syncPreparing) return;
      setSyncPreparing(true);
      try {
        let resolvedProject: Project | null = projectProp ?? null;
        if (!resolvedProject) {
          try {
            const projects = await loadProjects();
            resolvedProject =
              projects.find((item) => workspacePathsEqual(item.path, agentDir)) ?? null;
          } catch {
            resolvedProject = null;
          }
        }
        let employees: EmployeeRecord[] = [];
        const teamIdentityIds = resolvedProject
          ? [resolvedProject.agentId, resolvedProject.id].filter(
              (id): id is string => typeof id === 'string' && id.trim().length > 0,
            )
          : [];
        if (teamIdentityIds.length > 0) {
          try {
            const all = await listEmployees();
            employees = all.filter((emp) =>
              teamIdentityIds.includes(typeof emp.teamAgentId === 'string' ? emp.teamAgentId.trim() : ''),
            );
          } catch {
            employees = [];
          }
        }
        if (!isMountedRef.current) return;
        const defaults = resolveDefaultPromptSyncDefaults(resolvedProject, i18n.language);
        setSyncDialogState({
          project: resolvedProject,
          employees,
          defaults,
        });
      } finally {
        if (isMountedRef.current) setSyncPreparing(false);
      }
    }, [agentDir, i18n.language, projectProp, syncPreparing]);

    const handleConfirmSyncPrompts = useCallback(
      async (payload: SyncDefaultPromptsConfirmPayload) => {
        if (!syncDialogState) return;
        setSyncSubmitting(true);
        try {
          const result = await syncTeamDefaultPrompts({
            workspacePath: agentDir,
            project: syncDialogState.project,
            templateId: payload.templateId,
            domainMode: payload.domainMode,
            language: i18n.language,
            syncTeamMd: payload.syncTeamMd,
            syncIdentities: payload.syncIdentities,
            employees: syncDialogState.employees,
          });
          if (!isMountedRef.current) return;
          setSyncDialogState(null);
          if (result.teamMd !== null) {
            setResolvedPaths((prev) => ({ ...prev, team: 'TEAM.md' }));
            if (ownerProfileOpen) {
              setOwnerProfileOpen(false);
            }
            if (activeDoc === 'team') {
              setIsEditing(false);
              setContent(result.teamMd);
              setEditContent(result.teamMd);
              setExists(true);
              setError(null);
            }
          }
          toastRef.current.success(
            tRef.current('agentSettings.teamSoul.syncDefaultPromptsSuccess'),
          );
        } catch (err) {
          if (!isMountedRef.current) return;
          toastRef.current.error(
            err instanceof Error
              ? err.message
              : tRef.current('agentSettings.common.operationFailed'),
          );
        } finally {
          if (isMountedRef.current) setSyncSubmitting(false);
        }
      },
      [activeDoc, agentDir, i18n.language, ownerProfileOpen, syncDialogState],
    );

    const activePath = resolvedPaths[activeDoc];

    return (
      <div className="flex h-full flex-col">
        {/* Top bar: doc switcher + global USER.md shortcut */}
        <div className="flex flex-shrink-0 items-center justify-between gap-3 border-b border-[var(--line)] bg-[var(--paper-inset)]/50 px-6 py-2.5">
          <div className="flex items-center gap-1.5" role="tablist" aria-label={t('agentSettings.panel.tabs.teamSoul')}>
            {DOC_TABS.map((item) => {
              const selected = !ownerProfileOpen && activeDoc === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => handleSwitchDoc(item.key)}
                  className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                    selected
                      ? 'bg-[var(--paper-elevated)] text-[var(--accent-warm)] shadow-xs'
                      : 'text-[var(--ink-muted)] hover:bg-[var(--paper-elevated)]/60 hover:text-[var(--ink)]'
                  }`}
                >
                  <span>{t(item.labelKey)}</span>
                </button>
              );
            })}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => void handleOpenSyncDialog()}
              disabled={syncPreparing || saving}
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:border-[var(--line-strong)] hover:text-[var(--ink)] disabled:opacity-50"
            >
              {syncPreparing ? (
                <LoaderIcon className="h-3.5 w-3.5 shrink-0 animate-spin" />
              ) : (
                <RefreshIcon className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>{t('agentSettings.teamSoul.syncDefaultPromptsButton')}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleOpenOwnerProfile()}
              className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                ownerProfileOpen
                  ? 'border-[var(--accent)] bg-[var(--accent-warm-subtle)] text-[var(--accent)]'
                  : 'border-[var(--line)] bg-[var(--paper-elevated)] text-[var(--ink-muted)] hover:border-[var(--line-strong)] hover:text-[var(--ink)]'
              }`}
            >
              <TeamIcon className="h-3.5 w-3.5 shrink-0" />
              <span>{t('agentSettings.teamSoul.ownerProfileButton')}</span>
            </button>
          </div>
        </div>

        {ownerProfileOpen ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex flex-shrink-0 items-center justify-between border-b border-[var(--line)] px-6 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => setOwnerProfileOpen(false)}
                  className="flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                >
                  <ChevronLeftIcon className="h-3.5 w-3.5" />
                  <span>{t('agentSettings.teamSoul.backToSoul')}</span>
                </button>
                <span className="rounded-md bg-[var(--paper-inset)] px-2 py-0.5 font-mono text-xs text-[var(--ink-muted)]">
                  USER.md
                </span>
              </div>
              {ownerProfilePath && ownerProfilePath.includes('USER.md') && !ownerProfilePath.startsWith('.') && (
                <button
                  type="button"
                  onClick={handleRevealOwnerProfile}
                  className="flex items-center gap-1.5 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)]"
                >
                  <FolderOpenIcon className="h-3.5 w-3.5" />
                  <span>{t('agentSettings.teamSoul.openFile')}</span>
                </button>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              {ownerProfileLoading ? (
                <div className="flex h-32 items-center justify-center">
                  <LoaderIcon className="h-5 w-5 animate-spin text-[var(--ink-muted)]" />
                </div>
              ) : ownerProfileContent.trim() ? (
                <div className="mx-auto max-w-3xl rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5">
                  <Markdown>{ownerProfileContent}</Markdown>
                </div>
              ) : (
                <div className="flex h-32 items-center justify-center text-sm text-[var(--ink-subtle)]">
                  {t('agentSettings.teamSoul.ownerProfileEmpty')}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            {/* Action toolbar */}
            <div className="flex flex-shrink-0 items-center justify-between border-b border-[var(--line)] px-6 py-2.5">
              <span className="rounded-md bg-[var(--paper-inset)] px-2 py-0.5 font-mono text-xs text-[var(--ink-muted)]" data-team-soul-path>
                {activePath}
              </span>
              <div className="flex items-center gap-2">
                {isEditing ? (
                  <>
                    <button
                      type="button"
                      onClick={handleCancel}
                      disabled={saving}
                      className="flex items-center gap-1 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)] disabled:opacity-50"
                    >
                      <CloseIcon className="h-3.5 w-3.5" />
                      <span>{t('agentSettings.common.cancel')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSave()}
                      disabled={saving}
                      className="flex items-center gap-1 rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
                    >
                      {saving ? <LoaderIcon className="h-3.5 w-3.5 animate-spin" /> : <SaveIcon className="h-3.5 w-3.5" />}
                      <span>{t('agentSettings.common.save')}</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={handleEdit}
                    disabled={loading}
                    className="flex items-center gap-1.5 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--paper-inset)] disabled:opacity-50"
                  >
                    <EditIcon className="h-3.5 w-3.5" />
                    <span>{t('agentSettings.common.edit')}</span>
                  </button>
                )}
              </div>
            </div>

            {/* Content / Editor */}
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              {error && !loading ? (
                <div className="flex h-full flex-col items-center justify-center gap-3">
                  <AlertIcon className="h-8 w-8 text-[var(--error)]" />
                  <p className="text-sm text-[var(--ink-muted)]">{error}</p>
                </div>
              ) : loading ? (
                <div className="flex h-32 items-center justify-center">
                  <LoaderIcon className="h-5 w-5 animate-spin text-[var(--ink-muted)]" />
                </div>
              ) : isEditing ? (
                <textarea
                  aria-label={activePath}
                  value={editContent}
                  onChange={(e) => setEditContent(e.target.value)}
                  disabled={saving}
                  spellCheck={false}
                  className="h-full min-h-[360px] w-full resize-none rounded-xl border border-[var(--line-strong)] bg-[var(--paper-elevated)] p-4 font-mono text-sm leading-relaxed text-[var(--ink)] outline-none focus:border-[var(--accent)] focus:ring-2 focus:ring-[var(--accent-warm-subtle)]"
                />
              ) : exists && content.trim() ? (
                <div className="mx-auto max-w-3xl rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5">
                  <Markdown>{content}</Markdown>
                </div>
              ) : (
                <div className="flex h-40 flex-col items-center justify-center gap-3">
                  <span className="text-sm text-[var(--ink-subtle)]">{t('agentSettings.common.emptyContent')}</span>
                  <button
                    type="button"
                    onClick={handleEdit}
                    className="flex items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
                  >
                    <EditIcon className="h-3.5 w-3.5" />
                    <span>{t('agentSettings.common.create')}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {syncDialogState && (
          <SyncDefaultPromptsDialog
            detectedTemplateId={syncDialogState.defaults.detectedTemplateId}
            detectedDomainMode={syncDialogState.defaults.detectedDomainMode}
            hasLinkedWorkDir={Boolean(syncDialogState.defaults.linkedWorkDir)}
            employeeCount={syncDialogState.employees.length}
            submitting={syncSubmitting}
            onConfirm={(payload) => void handleConfirmSyncPrompts(payload)}
            onCancel={() => {
              if (!syncSubmitting) setSyncDialogState(null);
            }}
          />
        )}
      </div>
    );
  },
);

export default TeamSoulPanel;
