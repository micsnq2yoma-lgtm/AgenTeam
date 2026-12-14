import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { LoaderIcon, PlusIcon } from '@/components/icons';
import { useToast } from '@/components/Toast';
import {
  getHubAccountStatus,
  getHubSkillsState,
  HUB_ACCOUNT_CHANGED_EVENT,
  HUB_SKILLS_CHANGED_EVENT,
  installHubSkill,
  isHubAccountError,
  joinHubTeam,
  syncHubSkills,
  type HubAccountStatus,
  type HubSkill,
  type HubSkillsState,
  type HubTeamView,
} from '@/config/services/hubAccountService';
import { accountActions } from '@/features/account/accountStore';
import { LoginDialog } from '@/features/account/LoginDialog';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { listenWithCleanup } from '@/utils/tauriListen';
import type { PluginStatus, UnifiedPluginView } from '../../../shared/unifiedPlugin';
import { PLUGIN_STATUS_DOT_CLASS, PluginSwitch } from './pluginVisuals';

export interface OrgHubSkill extends HubSkill {
  teamId?: string | null;
  teamSlug?: string | null;
  teamName?: string | null;
}

export interface OrgExclusivePluginItem {
  skill: OrgHubSkill;
  teamId: string | null;
  teamName: string | null;
}

export interface OrgPluginsSectionProps {
  searchQuery?: string;
  installedPlugins?: UnifiedPluginView[];
  busyIds?: ReadonlySet<string>;
  onTogglePlugin?: (plugin: UnifiedPluginView, enabled: boolean) => void | Promise<void>;
  onSelectPlugin?: (plugin: UnifiedPluginView) => void;
  onPluginCatalogChanged?: () => void;
  onOrgPluginCountChange?: (count: number | null) => void;
  onOrgSkillNamesChange?: (names: ReadonlySet<string>) => void;
}

const TEAM_KNOWN_ERRORS = new Set([
  'invalid_team_code',
  'already_team_member',
  'rate_limited',
  'needs_relogin',
  'network',
]);

const SKILL_KNOWN_ERRORS = new Set([
  'no_trusted_keys',
  'untrusted_key',
  'invalid_signature',
  'bundle_mismatch',
  'skill_conflict',
  'install_failed',
  'network',
]);

/** i18n key for one Hub Skill install/update error code. */
export function hubSkillErrorKey(code: string): string {
  return SKILL_KNOWN_ERRORS.has(code)
    ? `hubAccount.skills.errors.${code}`
    : 'hubAccount.errors.generic';
}

/**
 * Filter Hub catalog entries to organization-exclusive plugins only.
 * Public skills (`visibility: "public"`, `team === null` or `teamId === null`)
 * and entries for users without any joined organization are strictly excluded.
 */
export function filterOrgExclusiveSkills(
  skills: readonly OrgHubSkill[],
  teams: readonly HubTeamView[],
): OrgExclusivePluginItem[] {
  if (teams.length === 0) return [];

  const byId = new Map<string, HubTeamView>();
  const bySlug = new Map<string, HubTeamView>();
  const byName = new Map<string, HubTeamView>();
  for (const team of teams) {
    byId.set(team.id, team);
    bySlug.set(team.slug, team);
    byName.set(team.name, team);
  }

  const results: OrgExclusivePluginItem[] = [];

  for (const skill of skills) {
    const hasTeamField = Object.prototype.hasOwnProperty.call(skill, 'team');
    const hasTeamIdField = Object.prototype.hasOwnProperty.call(skill, 'teamId');
    const hasTeamSlugField = Object.prototype.hasOwnProperty.call(skill, 'teamSlug');
    const hasTeamNameField = Object.prototype.hasOwnProperty.call(skill, 'teamName');

    // Public Hub plugins are shown in the Team tab, never here.
    if (skill.visibility === 'public') continue;
    // Strictly exclude explicitly public skills (team: null / teamId: null).
    if ((hasTeamField && skill.team === null) || (hasTeamIdField && skill.teamId === null)) {
      continue;
    }

    const rawId = skill.team?.id ?? skill.teamId ?? undefined;
    const rawSlug = skill.team?.slug ?? skill.teamSlug ?? undefined;
    const rawName = skill.team?.name ?? skill.teamName ?? undefined;
    const hasAnyTeamMeta = Boolean(rawId || rawSlug || rawName) || hasTeamField || hasTeamIdField || hasTeamSlugField || hasTeamNameField;

    if (hasAnyTeamMeta) {
      const matched =
        (rawId ? byId.get(rawId) : undefined) ??
        (rawSlug ? bySlug.get(rawSlug) : undefined) ??
        (rawName ? byName.get(rawName) : undefined);

      // If metadata names a specific team the user is not a member of, exclude it.
      if (!matched) continue;

      results.push({
        skill,
        teamId: matched.id,
        teamName: matched.name,
      });
      continue;
    }

    // Legacy backend payloads without per-skill team metadata: only shown after
    // verifying the user has joined at least one organization.
    if (teams.length === 1) {
      results.push({
        skill,
        teamId: teams[0].id,
        teamName: teams[0].name,
      });
    } else {
      results.push({
        skill,
        teamId: null,
        teamName: null,
      });
    }
  }

  return results;
}

const MAX_ICON_URL_LENGTH = 96 * 1024;
const SAFE_ICON_URL_PREFIXES = [
  'https://',
  'data:image/png;base64,',
  'data:image/svg+xml;base64,',
  'data:image/webp;base64,',
  'data:image/jpeg;base64,',
] as const;

export function getHubSkillTitle(skill: Pick<HubSkill, 'name' | 'displayName'>): string {
  return skill.displayName?.trim() || skill.name;
}

export function sanitizeHubSkillIconUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > MAX_ICON_URL_LENGTH) return null;
  return SAFE_ICON_URL_PREFIXES.some((prefix) => trimmed.startsWith(prefix)) ? trimmed : null;
}

function getBadgeChar(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'P';
  const [first] = Array.from(trimmed);
  return (first ?? 'P').toUpperCase();
}

export function OrgPluginsSection({
  searchQuery = '',
  installedPlugins = [],
  busyIds,
  onTogglePlugin,
  onSelectPlugin,
  onPluginCatalogChanged,
  onOrgPluginCountChange,
  onOrgSkillNamesChange,
}: OrgPluginsSectionProps) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const toastRef = useRef(toast);
  useEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  const [accountStatus, setAccountStatus] = useState<HubAccountStatus | null>(null);
  const [accountLoaded, setAccountLoaded] = useState(false);
  const [skillsState, setSkillsState] = useState<HubSkillsState | null>(null);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [selectedTeamId, setSelectedTeamId] = useState<string>('all');
  const [orgCode, setOrgCode] = useState('');
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [showInlineJoin, setShowInlineJoin] = useState(false);
  const [installingSkill, setInstallingSkill] = useState<string | null>(null);
  const [showLoginDialog, setShowLoginDialog] = useState(false);
  const [failedIconKeys, setFailedIconKeys] = useState<ReadonlySet<string>>(() => new Set());

  const mountedRef = useRef(true);
  const skillsRevisionRef = useRef(0);
  const forceSyncNextTeamEffectRef = useRef(false);
  const orgCountCallbackRef = useRef(onOrgPluginCountChange);
  const orgSkillNamesCallbackRef = useRef(onOrgSkillNamesChange);
  useEffect(() => {
    orgCountCallbackRef.current = onOrgPluginCountChange;
    orgSkillNamesCallbackRef.current = onOrgSkillNamesChange;
  }, [onOrgPluginCountChange, onOrgSkillNamesChange]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshOrgSkills = useCallback(async (forceSync = false) => {
    const rev = ++skillsRevisionRef.current;
    setSkillsLoading(true);
    try {
      let nextState: HubSkillsState;
      if (forceSync) {
        nextState = await syncHubSkills();
      } else {
        const current = await getHubSkillsState();
        if (!mountedRef.current || rev !== skillsRevisionRef.current) return;
        setSkillsState(current);
        if (current.checkedAt === null) {
          nextState = await syncHubSkills();
        } else {
          return;
        }
      }
      if (mountedRef.current && rev === skillsRevisionRef.current) {
        setSkillsState(nextState);
      }
    } catch {
      // Keep previous state; explicit error surfaces on user actions.
    } finally {
      if (mountedRef.current && rev === skillsRevisionRef.current) {
        setSkillsLoading(false);
      }
    }
  }, []);

  const refreshAccount = useCallback(async () => {
    try {
      const next = await getHubAccountStatus();
      if (!mountedRef.current) return;
      setAccountStatus(next);
      accountActions.apply(next);
    } catch {
      if (!mountedRef.current) return;
      setAccountStatus(null);
    } finally {
      if (mountedRef.current) setAccountLoaded(true);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      await listenWithCleanup<HubAccountStatus>(
        HUB_ACCOUNT_CHANGED_EVENT,
        (event) => {
          if (!mountedRef.current) return;
          setAccountStatus(event.payload);
          setAccountLoaded(true);
        },
        controller.signal,
      ).catch(() => {});
      await listenWithCleanup<HubSkillsState>(
        HUB_SKILLS_CHANGED_EVENT,
        (event) => {
          if (!mountedRef.current) return;
          skillsRevisionRef.current += 1;
          setSkillsState(event.payload);
        },
        controller.signal,
      ).catch(() => {});
      if (!controller.signal.aborted) {
        await refreshAccount();
      }
    })();
    return () => controller.abort();
  }, [refreshAccount]);

  const isSignedIn = accountStatus?.state === 'signedIn';
  const needsRelogin = accountStatus?.state === 'needsRelogin';
  const teams = useMemo<HubTeamView[]>(
    () => (isSignedIn ? (accountStatus?.teams ?? []) : []),
    [accountStatus?.teams, isSignedIn],
  );
  const teamIdsKey = useMemo(() => teams.map((team) => team.id).join(','), [teams]);

  // Only load organization skills after the user is signed in AND belongs to >= 1 organization.
  useEffect(() => {
    if (!isSignedIn || teams.length === 0) {
      forceSyncNextTeamEffectRef.current = false;
      setSkillsState(null);
      setSkillsLoading(false);
      setSelectedTeamId('all');
      return;
    }
    const forceSync = forceSyncNextTeamEffectRef.current;
    forceSyncNextTeamEffectRef.current = false;
    void refreshOrgSkills(forceSync);
  }, [isSignedIn, refreshOrgSkills, teamIdsKey, teams.length]);

  // Reset team filter if the selected team is no longer present.
  useEffect(() => {
    if (selectedTeamId !== 'all' && !teams.some((team) => team.id === selectedTeamId)) {
      setSelectedTeamId('all');
    }
  }, [selectedTeamId, teams]);

  const orgItems = useMemo(
    () => filterOrgExclusiveSkills((skillsState?.skills ?? []) as OrgHubSkill[], teams),
    [skillsState?.skills, teams],
  );

  useEffect(() => {
    if (!isSignedIn || teams.length === 0) {
      orgCountCallbackRef.current?.(null);
      orgSkillNamesCallbackRef.current?.(new Set());
      return;
    }
    orgCountCallbackRef.current?.(orgItems.length);
    orgSkillNamesCallbackRef.current?.(new Set(orgItems.map((item) => item.skill.name)));
  }, [isSignedIn, orgItems, teams.length]);

  const countsByTeamId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of orgItems) {
      if (item.teamId) {
        counts.set(item.teamId, (counts.get(item.teamId) ?? 0) + 1);
      }
    }
    return counts;
  }, [orgItems]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const visibleItems = useMemo(() => {
    return orgItems.filter((item) => {
      if (selectedTeamId !== 'all' && item.teamId !== selectedTeamId) return false;
      if (!normalizedQuery) return true;
      return (
        (item.skill.displayName?.toLowerCase().includes(normalizedQuery) ?? false) ||
        item.skill.name.toLowerCase().includes(normalizedQuery) ||
        item.skill.description.toLowerCase().includes(normalizedQuery) ||
        (item.teamName?.toLowerCase().includes(normalizedQuery) ?? false)
      );
    });
  }, [normalizedQuery, orgItems, selectedTeamId]);

  const localPluginBySkillName = useMemo(() => {
    const map = new Map<string, UnifiedPluginView>();
    for (const plugin of installedPlugins) {
      if (plugin.id.startsWith('skill:')) {
        map.set(plugin.id.slice('skill:'.length), plugin);
      }
      for (const skillName of plugin.capabilities.skills) {
        if (!map.has(skillName)) {
          map.set(skillName, plugin);
        }
      }
    }
    return map;
  }, [installedPlugins]);

  const formatJoinError = useCallback(
    (error: unknown) => {
      if (isHubAccountError(error) && TEAM_KNOWN_ERRORS.has(error.code)) {
        return t(`account.teams.errors.${error.code}`);
      }
      return t('hubAccount.errors.generic');
    },
    [t],
  );

  const formatSkillError = useCallback((code: string) => t(hubSkillErrorKey(code)), [t]);

  const handleJoinTeam = useCallback(async () => {
    const trimmed = orgCode.trim();
    if (joining || trimmed === '') return;
    setJoining(true);
    setJoinError(null);
    try {
      const updated = await joinHubTeam(trimmed);
      if (!mountedRef.current) return;
      const nextTeamsKey = (updated.state === 'signedIn' ? (updated.teams ?? []) : [])
        .map((team) => team.id)
        .join(',');
      const teamsChanged = nextTeamsKey !== teamIdsKey;
      if (teamsChanged) {
        forceSyncNextTeamEffectRef.current = true;
      }
      accountActions.apply(updated);
      setAccountStatus(updated);
      setOrgCode('');
      setShowInlineJoin(false);
      toastRef.current.success(t('account.teams.joined'));
      if (!teamsChanged) {
        await refreshOrgSkills(true);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      const msg = formatJoinError(error);
      setJoinError(msg);
      toastRef.current.error(msg);
    } finally {
      if (mountedRef.current) setJoining(false);
    }
  }, [formatJoinError, joining, orgCode, refreshOrgSkills, t, teamIdsKey]);

  const handleInstallOrUpdate = useCallback(
    async (skillName: string) => {
      if (installingSkill !== null) return;
      setInstallingSkill(skillName);
      try {
        skillsRevisionRef.current += 1;
        const nextState = await installHubSkill(skillName);
        if (!mountedRef.current) return;
        setSkillsState(nextState);
        onPluginCatalogChanged?.();
      } catch (error) {
        if (!mountedRef.current) return;
        toastRef.current.error(
          isHubAccountError(error) ? formatSkillError(error.code) : t('hubAccount.errors.generic'),
        );
      } finally {
        if (mountedRef.current) setInstallingSkill(null);
      }
    },
    [formatSkillError, installingSkill, onPluginCatalogChanged, t],
  );

  if (!accountLoaded) {
    return (
      <div
        className="flex items-center justify-center rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] py-10 text-sm text-[var(--ink-muted)]"
        data-org-plugins-loading
      >
        <LoaderIcon className="mr-2 h-4 w-4 animate-spin" />
        <span>{t('plugins.hub.org.loading')}</span>
      </div>
    );
  }

  // State A: Not signed in or not a member of any organization
  if (!isSignedIn || teams.length === 0) {
    return (
      <div className="space-y-4" data-org-plugins-section="join">
        <div className="rounded-xl border border-dashed border-[var(--line-strong)] bg-[var(--paper-elevated)] p-5">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-[var(--ink)]">
              {t('plugins.hub.org.joinCardTitle')}
            </h3>
            {!isSignedIn && (
              <span className="shrink-0 rounded-full bg-[var(--paper-inset)] px-2.5 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
                {t('plugins.hub.org.loginRequiredBadge')}
              </span>
            )}
          </div>

          {!isSignedIn ? (
            <div className="mt-4 flex items-center gap-2.5">
              <input
                type="text"
                disabled
                value=""
                readOnly
                placeholder={t('plugins.hub.org.codePlaceholder')}
                aria-label={t('plugins.hub.org.codeInputAria')}
                className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper-inset)]/60 px-3 py-2 font-mono text-sm text-[var(--ink-muted)] placeholder:text-[var(--ink-subtle)]"
              />
              <button
                type="button"
                onClick={() => setShowLoginDialog(true)}
                className="inline-flex h-9 shrink-0 items-center justify-center rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)] transition-colors hover:bg-[var(--accent-warm-hover)]"
              >
                {needsRelogin ? t('plugins.hub.org.reloginButton') : t('plugins.hub.org.loginButton')}
              </button>
            </div>
          ) : (
            <div className="mt-4 space-y-2">
              <div className="flex items-center gap-2.5">
                <input
                  type="text"
                  value={orgCode}
                  disabled={joining}
                  onChange={(event) => {
                    setOrgCode(event.target.value);
                    if (joinError) setJoinError(null);
                  }}
                  onKeyDown={(event) => {
                    if (isImeComposingEvent(event)) return;
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void handleJoinTeam();
                    }
                  }}
                  placeholder={t('plugins.hub.org.codePlaceholder')}
                  aria-label={t('plugins.hub.org.codeInputAria')}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 font-mono text-sm text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-60"
                />
                <button
                  type="button"
                  disabled={joining || orgCode.trim() === ''}
                  onClick={() => void handleJoinTeam()}
                  className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)] transition-colors hover:bg-[var(--accent-warm-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {joining && <LoaderIcon className="h-3.5 w-3.5 animate-spin" />}
                  <span>{joining ? t('plugins.hub.org.joining') : t('plugins.hub.org.joinButton')}</span>
                </button>
              </div>
              {joinError && (
                <p role="alert" className="text-xs text-[var(--error)]">
                  {joinError}
                </p>
              )}
            </div>
          )}
        </div>

        {showLoginDialog && (
          <LoginDialog
            needsRelogin={needsRelogin}
            onClose={() => {
              setShowLoginDialog(false);
              void refreshAccount();
            }}
          />
        )}
      </div>
    );
  }

  // State B: Signed in and joined >= 1 organization
  return (
    <div className="space-y-4" data-org-plugins-section="joined">
      {/* Top org filter pills + compact "+ 输入组织码" trigger */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="flex flex-wrap items-center gap-2"
          role="tablist"
          aria-label={t('plugins.hub.org.filterAria')}
          data-org-filter-pills
        >
          <button
            type="button"
            role="tab"
            aria-selected={selectedTeamId === 'all'}
            data-org-filter="all"
            onClick={() => setSelectedTeamId('all')}
            className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
              selectedTeamId === 'all'
                ? 'border-[var(--line-strong)] bg-[var(--paper-elevated)] font-semibold text-[var(--ink)] shadow-xs'
                : 'border-transparent bg-transparent text-[var(--ink-muted)] hover:border-[var(--line)] hover:bg-[var(--paper-elevated)]/60 hover:text-[var(--ink)]'
            }`}
          >
            {t('plugins.hub.org.allOrgs')}
          </button>
          {teams.map((team) => {
            const active = selectedTeamId === team.id;
            const count = countsByTeamId.get(team.id) ?? 0;
            return (
              <button
                key={team.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-org-filter={team.id}
                onClick={() => setSelectedTeamId(team.id)}
                className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  active
                    ? 'border-[var(--line-strong)] bg-[var(--paper-elevated)] font-semibold text-[var(--ink)] shadow-xs'
                    : 'border-transparent bg-transparent text-[var(--ink-muted)] hover:border-[var(--line)] hover:bg-[var(--paper-elevated)]/60 hover:text-[var(--ink)]'
                }`}
              >
                {count > 0 ? `${team.name} · ${count}` : team.name}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => {
            setShowInlineJoin((open) => !open);
            setJoinError(null);
          }}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-1 text-xs font-medium text-[var(--ink)] transition-colors hover:border-[var(--line-strong)] hover:bg-[var(--paper-inset)]"
        >
          <PlusIcon className="h-3.5 w-3.5" />
          <span>{t('plugins.hub.org.addOrgCode')}</span>
        </button>
      </div>

      {/* Inline join-another-org bar */}
      {showInlineJoin && (
        <div
          className="space-y-2 rounded-xl border border-dashed border-[var(--line-strong)] bg-[var(--paper-elevated)] p-3.5"
          data-org-inline-join
        >
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={orgCode}
              disabled={joining}
              onChange={(event) => {
                setOrgCode(event.target.value);
                if (joinError) setJoinError(null);
              }}
              onKeyDown={(event) => {
                if (isImeComposingEvent(event)) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void handleJoinTeam();
                }
              }}
              placeholder={t('plugins.hub.org.codePlaceholder')}
              aria-label={t('plugins.hub.org.codeInputAria')}
              className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 font-mono text-sm text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-60"
            />
            <button
              type="button"
              disabled={joining || orgCode.trim() === ''}
              onClick={() => void handleJoinTeam()}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 text-sm font-semibold text-[var(--on-accent)] transition-colors hover:bg-[var(--accent-warm-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {joining && <LoaderIcon className="h-3.5 w-3.5 animate-spin" />}
              <span>{joining ? t('plugins.hub.org.joining') : t('plugins.hub.org.joinButton')}</span>
            </button>
            <button
              type="button"
              disabled={joining}
              onClick={() => {
                setShowInlineJoin(false);
                setOrgCode('');
                setJoinError(null);
              }}
              className="h-8 shrink-0 rounded-lg border border-[var(--line)] px-3 text-sm text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
            >
              {t('plugins.hub.org.cancelAddCode')}
            </button>
          </div>
          {joinError && (
            <p role="alert" className="text-xs text-[var(--error)]">
              {joinError}
            </p>
          )}
        </div>
      )}

      {skillsState && !skillsState.trustedKeys && (
        <p role="alert" className="text-xs text-[var(--ink-muted)]">
          {t('hubAccount.skills.errors.no_trusted_keys')}
        </p>
      )}

      {skillsLoading && visibleItems.length === 0 ? (
        <div className="flex items-center justify-center rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] py-10 text-sm text-[var(--ink-muted)]">
          <LoaderIcon className="mr-2 h-4 w-4 animate-spin" />
          <span>{t('plugins.hub.org.loading')}</span>
        </div>
      ) : visibleItems.length === 0 ? (
        <div
          className="rounded-xl border border-dashed border-[var(--line)] bg-[var(--paper-elevated)] px-4 py-10 text-center text-sm text-[var(--ink-muted)]"
          data-org-plugins-empty
        >
          {normalizedQuery ? t('plugins.hub.org.emptySearch') : t('plugins.hub.org.empty')}
        </div>
      ) : (
        <div
          className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3"
          data-org-plugins-list
        >
          {visibleItems.map(({ skill, teamName }) => {
            const isInstalled =
              skill.status === 'installed' ||
              skill.status === 'updateAvailable' ||
              skill.status === 'notInCatalog';
            const canUpdate = skill.status === 'updateAvailable';
            const canGet = skill.status === 'notInstalled' || skill.status === 'conflict';
            const localPlugin = localPluginBySkillName.get(skill.name);
            const isDisabled = Boolean(isInstalled && localPlugin && !localPlugin.enabled);
            const canOpenDetail = Boolean(isInstalled && localPlugin && onSelectPlugin);
            const isInstallingThis = installingSkill === skill.name;
            const switchBusy = localPlugin ? Boolean(busyIds?.has(localPlugin.id)) : false;
            const title = getHubSkillTitle(skill);
            const safeIconUrl = sanitizeHubSkillIconUrl(skill.iconUrl);
            const iconKey = safeIconUrl ? `${skill.name}::${safeIconUrl}` : '';
            const showIconImage = Boolean(safeIconUrl && !failedIconKeys.has(iconKey));

            const errorMessage = skill.error ? formatSkillError(skill.error) : null;
            const dotStatus: PluginStatus = errorMessage
              ? 'error'
              : canUpdate
                ? 'needs_config'
                : isInstalled
                  ? localPlugin && !localPlugin.enabled
                    ? 'disabled'
                    : 'ready'
                  : 'disabled';
            const baseStatusLabel = errorMessage
              ? errorMessage
              : canUpdate
                ? t('plugins.hub.hubSkill.updateAvailable')
                : isInstalled
                  ? localPlugin
                    ? localPlugin.enabled
                      ? t('plugins.hub.status.enabled')
                      : t('plugins.hub.status.disabled')
                    : t('plugins.hub.hubSkill.installed')
                  : t('plugins.hub.status.notInstalled');
            const showTeamSuffix =
              !errorMessage && selectedTeamId === 'all' && teams.length > 1 && Boolean(teamName);
            const statusText = showTeamSuffix ? `${baseStatusLabel} · ${teamName}` : baseStatusLabel;
            const openDetail = () => {
              if (localPlugin && onSelectPlugin) onSelectPlugin(localPlugin);
            };

            return (
              <div
                key={skill.name}
                data-org-plugin-card={skill.name}
                title={skill.description || undefined}
                role={canOpenDetail ? 'button' : undefined}
                tabIndex={canOpenDetail ? 0 : undefined}
                onClick={canOpenDetail ? openDetail : undefined}
                onKeyDown={
                  canOpenDetail
                    ? (e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openDetail();
                        }
                      }
                    : undefined
                }
                className={`group flex h-[68px] items-center justify-between gap-2.5 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] px-3.5 shadow-[0_1px_2px_rgba(28,22,18,0.03)] transition-all hover:border-[var(--line-strong)] hover:shadow-sm ${
                  canOpenDetail ? 'cursor-pointer' : ''
                } ${isDisabled ? 'opacity-70' : ''}`}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  {showIconImage && safeIconUrl ? (
                    <div
                      data-org-plugin-icon={skill.name}
                      className="flex h-[38px] w-[38px] shrink-0 items-center justify-center overflow-hidden rounded-[10px] bg-white p-1.5 ring-1 ring-black/8 dark:ring-white/10"
                    >
                      <img
                        src={safeIconUrl}
                        alt={title}
                        draggable={false}
                        className="h-full w-full object-contain"
                        onError={() => {
                          setFailedIconKeys((prev) => {
                            if (prev.has(iconKey)) return prev;
                            const next = new Set(prev);
                            next.add(iconKey);
                            return next;
                          });
                        }}
                      />
                    </div>
                  ) : (
                    <div
                      aria-hidden="true"
                      data-org-plugin-badge={skill.name}
                      className="flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-[10px] bg-[var(--accent-warm-subtle)] text-sm font-semibold text-[var(--accent)]"
                    >
                      {getBadgeChar(title)}
                    </div>
                  )}

                  <div className="min-w-0 flex-1">
                    <h3 className="truncate text-sm font-semibold text-[var(--ink)]">{title}</h3>
                    <div
                      className={`mt-0.5 flex items-center gap-1.5 text-xs ${
                        errorMessage ? 'text-[var(--error)]' : 'text-[var(--ink-muted)]'
                      }`}
                    >
                      <span
                        data-org-plugin-status-dot={dotStatus}
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${PLUGIN_STATUS_DOT_CLASS[dotStatus]}`}
                        aria-hidden="true"
                      />
                      <span className="truncate">{statusText}</span>
                    </div>
                  </div>
                </div>

                <div
                  className="flex shrink-0 items-center gap-2"
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  {canGet && (
                    <button
                      type="button"
                      disabled={installingSkill !== null || skillsState?.trustedKeys === false}
                      aria-label={t('plugins.hub.org.getNamed', { name: title })}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleInstallOrUpdate(skill.name);
                      }}
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-[var(--line-strong)] bg-[var(--paper-elevated)] px-2.5 text-xs font-semibold text-[var(--ink)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--accent-warm-subtle)] hover:text-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isInstallingThis && <LoaderIcon className="h-3 w-3 animate-spin" />}
                      <span>
                        {isInstallingThis ? t('plugins.hub.org.installing') : t('plugins.hub.org.getButton')}
                      </span>
                    </button>
                  )}
                  {canUpdate && (
                    <button
                      type="button"
                      disabled={installingSkill !== null || skillsState?.trustedKeys === false}
                      aria-label={t('plugins.hub.org.updateNamed', { name: title })}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleInstallOrUpdate(skill.name);
                      }}
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-[var(--line-strong)] bg-[var(--paper-elevated)] px-2.5 text-xs font-medium text-[var(--ink)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isInstallingThis && <LoaderIcon className="h-3 w-3 animate-spin" />}
                      <span>
                        {isInstallingThis
                          ? t('plugins.hub.org.installing')
                          : t('plugins.hub.org.updateButton')}
                      </span>
                    </button>
                  )}
                  {isInstalled && localPlugin && onTogglePlugin && (
                    <PluginSwitch
                      checked={localPlugin.enabled}
                      disabled={switchBusy}
                      ariaLabel={t('plugins.hub.org.toggleAria', { name: title })}
                      onChange={(next) => void onTogglePlugin(localPlugin, next)}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
