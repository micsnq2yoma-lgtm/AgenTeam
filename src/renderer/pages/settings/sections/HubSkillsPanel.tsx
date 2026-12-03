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
export function HubSkillsPanel() {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const [state, setState] = useState<HubSkillsState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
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
    async (key: string, action: () => Promise<HubSkillsState>) => {
      if (busy) return;
      setBusy(key);
      try {
        revision.current += 1;
        setState(await action());
      } catch (error) {
        toast.error(isHubAccountError(error) ? errorText(error.code) : t('hubAccount.errors.generic'));
      } finally {
        setBusy(null);
      }
    },
    [busy, errorText, t, toast],
  );

  const actionFor = (skill: HubSkill) => {
    if (skill.status === 'notInstalled' || skill.status === 'conflict') return 'install';
    if (skill.status === 'updateAvailable') return 'update';
    return null;
  };

  return (
    <section className="mt-5 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5" aria-label={t('hubAccount.skills.title')}>
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-medium">{t('hubAccount.skills.title')}</h2>
          <p className="mt-1 text-xs text-[var(--ink-muted)]">{t('hubAccount.skills.description')}</p>
        </div>
        <button
          type="button"
          onClick={() => void act('sync', syncHubSkills)}
          disabled={busy !== null}
          className="shrink-0 rounded-lg border border-[var(--line)] px-3 py-1.5 text-sm hover:bg-[var(--hover-bg)] disabled:opacity-50"
        >
          {busy === 'sync' ? t('hubAccount.skills.checking') : t('hubAccount.skills.checkNow')}
        </button>
      </div>
      {state && !state.trustedKeys && (
        <p role="alert" className="mt-3 text-xs text-[var(--ink-muted)]">
          {t('hubAccount.skills.errors.no_trusted_keys')}
        </p>
      )}
      {state?.lastError && (
        <p role="alert" className="mt-3 text-xs text-[var(--ink-muted)]">
          {t('hubAccount.skills.loadFailed')}
        </p>
      )}
      {state && state.checkedAt !== null && state.skills.length === 0 && (
        <p className="mt-3 text-sm text-[var(--ink-muted)]">{t('hubAccount.skills.empty')}</p>
      )}
      {state && state.skills.length > 0 && (
        <ul className="mt-3 divide-y divide-[var(--line)]">
          {state.skills.map((skill) => {
            const action = actionFor(skill);
            return (
              <li key={skill.name} className="flex items-start justify-between gap-3 py-3" data-skill={skill.name}>
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    {skill.name}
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
                {action && (
                  <button
                    type="button"
                    onClick={() => void act(skill.name, () => installHubSkill(skill.name))}
                    disabled={busy !== null || !state.trustedKeys}
                    aria-label={t(`hubAccount.skills.${action}Named`, { name: skill.name })}
                    className="shrink-0 rounded-lg border border-[var(--line)] px-3 py-1.5 text-sm hover:bg-[var(--hover-bg)] disabled:opacity-50"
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
