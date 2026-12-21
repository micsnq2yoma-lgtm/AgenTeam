import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  authorizeMailTask, getMailSettings, prepareMailTaskAuthorization, revokeMailTask, setMailAccessPolicy,
  type MailConsent, type MailSettingsState,
} from '@/config/services/mailAccountService';
import { isTauriEnvironment } from '@/utils/browserMock';

const action = 'rounded-md border border-[var(--line)] px-2 py-1 text-xs hover:bg-[var(--paper-inset)] disabled:opacity-50';

function Scope({ count, address }: { count: number; address?: string | null }) {
  const { t } = useTranslation('settings');
  if (!count) return <span>{t('mailAccounts.accessPolicy.none')}</span>;
  return <span>{count === 1 ? t('mailAccounts.accessPolicy.single', { address }) : t('mailAccounts.accessPolicy.all', { count })}</span>;
}

export function MailGrants({ state, onChange, taskId, recovery }: {
  state: MailSettingsState;
  onChange: (state: MailSettingsState) => void;
  taskId?: string;
  recovery?: string;
}) {
  const { t } = useTranslation('settings');
  const [card, setCard] = useState<MailConsent>();
  const [attachments, setAttachments] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [pick, setPick] = useState(false);
  const [query, setQuery] = useState('');
  const accounts = state.accounts.filter(a => a.enabled);
  const grants = (state.authorizedTaskViews ?? []).filter(a => !taskId || a.taskId === taskId);
  const candidates = (state.candidateTasks ?? []).filter(a => !a.alreadyAuthorized && (taskId ? a.taskId === taskId : a.runtimeSupported));
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setFailed(false);
    setCard(undefined);
    try { await work(); } catch { setFailed(true); } finally { setBusy(false); }
  };
  const prepare = (id: string) => void run(async () => {
    setAttachments(false);
    setCard(await prepareMailTaskAuthorization(id));
  });
  if (taskId && !grants.length && !candidates.length) return null;
  if (recovery && grants.some(g => g.status === 'active')) return null;
  const hint = <span>{t('mailAccounts.accessPolicy.builtin')} · {t('mailAccounts.accessPolicy.independent')}</span>;
  const scope = <Scope count={accounts.length} address={accounts[0]?.address} />;
  return <section className="space-y-2 rounded-xl border border-[var(--line)] p-3 text-xs">
    <div className="flex flex-wrap items-center gap-2">
      <strong>{taskId ? t('mailAccounts.accessPolicy.mail') : t('mailAccounts.authorizedTasks.title')}</strong>
      {scope}
      {!taskId && <button type="button" className={action} onClick={() => setPick(!pick)}>{t('mailAccounts.authorizedTasks.add')}</button>}
    </div>
    {grants.map(g => <div key={g.taskId} className="flex flex-wrap items-center gap-2">
      <span>{g.teamName} <span>{g.taskName}</span></span>
      <span className="rounded-full bg-[var(--paper-inset)] px-2">{t(`mailAccounts.authorizedTasks.status.${g.status}`)}</span>
      <span>{g.allowSafeAttachments ? t('mailAccounts.accessPolicy.files') : t('mailAccounts.accessPolicy.text')}</span>
      {g.status === 'stale' && (g.runtimeSupported ?
        <button className={action} type="button" disabled={busy || !accounts.length} onClick={() => prepare(g.taskId)}>
          {recovery ? t('mailAccounts.accessPolicy.renew') : t('mailAccounts.authorizedTasks.reauthorize')}
        </button> : hint)}
      <button className={action} type="button" disabled={busy} onClick={() => void run(async () => onChange(await revokeMailTask(g.taskId)))}>
        {t('mailAccounts.authorizedTasks.revoke')}
      </button>
    </div>)}
    {(taskId || pick) && <>
      {!taskId && candidates.length > 5 && <input className="w-full rounded-md border border-[var(--line)] p-2" placeholder={t('mailAccounts.accessPolicy.search')} value={query} onChange={e => setQuery(e.target.value)} />}
      {!taskId && !candidates.length && t('mailAccounts.authorizedTasks.noCandidates')}
      {candidates.filter(c => candidates.length <= 5 || (c.taskName + c.teamName).toLowerCase().includes(query.trim().toLowerCase())).map(c =>
        <div className="flex flex-wrap items-center gap-2" key={c.taskId}>
          <span>{c.teamName} <span>{c.taskName}</span></span>
          {c.runtimeSupported ? <button className={action} type="button" disabled={busy || !accounts.length} onClick={() => prepare(c.taskId)}>
            {recovery ? t('mailAccounts.accessPolicy.grant') : t('mailAccounts.authorizedTasks.authorize')}
          </button> : hint}
        </div>)}
    </>}
    {failed && <p role="alert">{t('mailAccounts.accessPolicy.retry')}</p>}
    {card && <div role="dialog" aria-label={t('mailAccounts.authorizedTasks.confirmTitle')} className="space-y-3 rounded-lg bg-[var(--paper-inset)] p-3">
      <strong>{card.teamName} · {card.taskName}</strong>
      <div><Scope count={card.enabledMailboxCount} address={card.singleMailboxAddress} /></div>
      <label className="flex items-center gap-2"><input type="checkbox" checked={attachments} onChange={e => setAttachments(e.target.checked)} />{t('mailAccounts.accessPolicy.attachments')}</label>
      <div className="flex gap-2">
        <button type="button" className={action} onClick={() => setCard(undefined)}>{t('mailAccounts.accessPolicy.cancel')}</button>
        <button type="button" className={action} disabled={busy || !card.enabledMailboxCount} onClick={() => void run(async () => {
          onChange(await authorizeMailTask(card.taskId, card.confirmationNonce, attachments));
          setPick(false);
        })}>{t('mailAccounts.authorizedTasks.confirmButton')}</button>
      </div>
    </div>}
  </section>;
}

export function TaskMailAccess({ taskId, recovery }: { taskId: string; recovery?: string }) {
  const [state, setState] = useState<MailSettingsState>();
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let active = true;
    void getMailSettings().then(s => { if (active) setState(s); }).catch(() => {});
    return () => { active = false; };
  }, [taskId]);
  return state ? <MailGrants key={taskId} taskId={taskId} state={state} onChange={setState} recovery={recovery} /> : null;
}

export function MailRecovery({ result }: { result?: string }) {
  const { t } = useTranslation('settings');
  const [confirm, setConfirm] = useState<MailSettingsState>();
  const [done, setDone] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!result || !isTauriEnvironment() || done || result.length > 16384) return null;
  let error: Record<string, unknown>;
  try { error = JSON.parse(result); } catch { return null; }
  if (!error || error.success !== false) return null;
  if ((error.reason === 'cron_task_not_authorized' && error.code === 'MAIL_SESSION_REQUIRED')
    || (error.reason === 'task_content_changed' && error.code === 'MAIL_TASK_AUTHORIZATION_STALE')) {
    return typeof error.taskId === 'string' && error.taskId.trim()
      ? <TaskMailAccess key={error.taskId} taskId={error.taskId} recovery={error.reason} /> : null;
  }
  if (error.reason !== 'private_im_disabled' || error.code !== 'MAIL_SESSION_REQUIRED') return null;
  const review = async () => {
    try {
      const settings = await getMailSettings();
      setFailed(false);
      setConfirm(settings);
    } catch { setFailed(true); }
  };
  const enabled = confirm?.accounts.filter(a => a.enabled) ?? [];
  const enable = async () => {
    try {
      const { accessPolicy } = await getMailSettings();
      if (!accessPolicy) throw new Error();
      await setMailAccessPolicy(true, accessPolicy.allowSameTeamDelegation);
      setDone(true);
    } catch { setFailed(true); }
  };
  return <div className="flex items-center gap-2 text-xs">
    {failed && <span role="alert">{t('mailAccounts.accessPolicy.retry')}</span>}
    {!confirm ? <button type="button" className={action} onClick={() => void review()}>{t('mailAccounts.accessPolicy.enable')}</button> :
      <><span>{t('mailAccounts.accessPolicy.allowPrivateIm')}</span><Scope count={enabled.length} address={enabled[0]?.address} />
        <button type="button" className={action} onClick={() => setConfirm(undefined)}>{t('mailAccounts.accessPolicy.cancel')}</button>
        <button type="button" className={action} disabled={!enabled.length} onClick={() => void enable()}>{t('mailAccounts.authorizedTasks.confirmButton')}</button></>}
  </div>;
}
