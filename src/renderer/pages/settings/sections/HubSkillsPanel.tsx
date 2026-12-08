import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useToast } from '@/components/Toast';
import {
  getHubSkillsState,
  HUB_SKILLS_CHANGED_EVENT,
  installHubSkill,
  isHubAccountError,
  syncHubSkills,
  type HubSkill,
  type HubSkillsState,
} from '@/config/services/hubAccountService';
import {
  getHubSkillTitle,
  sanitizeHubSkillIconUrl,
} from '@/features/plugins/OrgPluginsSection';
import { listenWithCleanup } from '@/utils/tauriListen';

const SKILL_ERRORS = new Set([
  'no_trusted_keys',
  'untrusted_key',
  'invalid_signature',
  'bundle_mismatch',
  'skill_conflict',
  'install_failed',
  'network',
]);

/** Team Skills offered by Hub. Rust downloads, verifies and installs; this only renders and asks. */
export function HubSkillsPanel({
  onSkillInstalled,
}: {
  onSkillInstalled?: () => void;
} = {}) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const [state, setState] = useState<HubSkillsState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failedIconKeys, setFailedIconKeys] = useState<ReadonlySet<string>>(() => new Set());
  const revision = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      await listenWithCleanup<HubSkillsState>(
        HUB_SKILLS_CHANGED_EVENT,
        (event) => {
          revision.current += 1;
          setState(event.payload);
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const r = ++revision.current;
      try {
        const current = await getHubSkillsState();
        if (r === revision.current) setState(current);
        // First open in this run: fetch the catalog so the list is not empty.
        if (current.checkedAt === null) {
          const synced = await syncHubSkills();
          if (r === revision.current) setState(synced);
        }
      } catch {
        // The panel shows the "check now" button; errors surface on demand.
      }
    })();
    return () => controller.abort();
  }, []);

  const errorText = useCallback(
    (code: string) => t(SKILL_ERRORS.has(code) ? `hubAccount.skills.errors.${code}` : 'hubAccount.errors.generic'),
    [t],
  );

  const act = useCallback(
    async (key: string, action: () => Promise<HubSkillsState>, notifyInstalled = false) => {
      if (busy) return;
      setBusy(key);
      try {
        revision.current += 1;
        setState(await action());
        if (notifyInstalled) onSkillInstalled?.();
      } catch (error) {
        toast.error(isHubAccountError(error) ? errorText(error.code) : t('hubAccount.errors.generic'));
      } finally {
        setBusy(null);
      }
    },
    [busy, errorText, onSkillInstalled, t, toast],
  );

  const actionFor = (skill: HubSkill) => {
    if (skill.status === 'notInstalled' || skill.status === 'conflict') return 'install';
    if (skill.status === 'updateAvailable') return 'update';
    return null;
  };

  return (
    <section aria-label={t('hubAccount.skills.title')}>
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h3 className="text-base font-semibold text-[var(--ink)]">{t('hubAccount.skills.title')}</h3>
          {state && state.skills.length > 0 && (
            <span className="text-xs text-[var(--ink-muted)]">({state.skills.length})</span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void act('sync', syncHubSkills)}
          disabled={busy !== null}
          className="shrink-0 rounded-lg border border-[var(--line)] px-3 py-1.5 text-sm text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:opacity-50"
        >
          {busy === 'sync' ? t('hubAccount.skills.checking') : t('hubAccount.skills.checkNow')}
        </button>
      </div>
      {state && !state.trustedKeys && (
        <p role="alert" className="mb-3 text-xs text-[var(--ink-muted)]">
          {t('hubAccount.skills.errors.no_trusted_keys')}
        </p>
      )}
      {state?.lastError && (
        <p role="alert" className="mb-3 text-xs text-[var(--ink-muted)]">
          {t('hubAccount.skills.loadFailed')}
        </p>
      )}
      {state && state.checkedAt !== null && state.skills.length === 0 && (
        <div className="rounded-xl border border-dashed border-[var(--line)] bg-[var(--paper-inset)]/30 py-6 text-center">
          <p className="text-sm text-[var(--ink-muted)]">{t('hubAccount.skills.empty')}</p>
        </div>
      )}
      {state && state.skills.length > 0 && (
        <ul className="divide-y divide-[var(--line)] rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] px-4">
          {state.skills.map((skill) => {
            const action = actionFor(skill);
            const title = getHubSkillTitle(skill);
            const safeIconUrl = sanitizeHubSkillIconUrl(skill.iconUrl);
            const iconKey = safeIconUrl ? `${skill.name}::${safeIconUrl}` : '';
            const showIcon = Boolean(safeIconUrl && !failedIconKeys.has(iconKey));
            return (
              <li key={skill.name} className="flex items-start justify-between gap-3 py-3" data-skill={skill.name}>
                <div className="flex min-w-0 items-start gap-2.5">
                  {showIcon && safeIconUrl && (
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-[var(--line)] bg-[var(--paper)] p-1">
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
                  )}
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-[var(--ink)]">
                      {title}
                      {skill.policy && (
                        <span className="ml-2 rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink-muted)]">
                          {t(`hubAccount.skills.policy.${skill.policy}`, { defaultValue: skill.policy })}
                        </span>
                      )}
                    </p>
                    {skill.description && (
                      <p className="mt-0.5 line-clamp-2 text-xs text-[var(--ink-muted)]">{skill.description}</p>
                    )}
                    <p className="mt-1 text-xs text-[var(--ink-secondary)]">
                      {t(`hubAccount.skills.status.${skill.status}`, {
                        installed: skill.installedVersion ?? '',
                        current: skill.currentVersion ?? '',
                      })}
                    </p>
                    {skill.error && <p className="mt-1 text-xs text-[var(--ink-muted)]">{errorText(skill.error)}</p>}
                  </div>
                </div>
                {action && (
                  <button
                    type="button"
                    onClick={() => void act(skill.name, () => installHubSkill(skill.name), true)}
                    disabled={busy !== null || !state.trustedKeys}
                    aria-label={t(`hubAccount.skills.${action}Named`, { name: title })}
                    className="shrink-0 rounded-lg border border-[var(--line)] px-3 py-1.5 text-sm text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:opacity-50"
                  >
                    {busy === skill.name ? t('hubAccount.skills.installing') : t(`hubAccount.skills.${action}`)}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
