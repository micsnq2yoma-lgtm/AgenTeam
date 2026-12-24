import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isTauriEnvironment } from '@/utils/browserMock';
import { ChevronDownIcon } from './icons/AppIcons';

type Limits = { daily: number; turns: number; concurrent: number };
type Policy = { enabled: boolean; metered: Limits | null };
type Status = Policy & {
  paused: boolean;
  active: number;
  queueLength: number;
  pools: { name: string; state: 'limited' | 'available' | 'offline' | 'disabled' | 'blocked' }[];
  assistants: { id: string; title: string; pending: boolean; dirty: boolean; pinned: boolean; running: boolean }[];
};

const refresh = 'agenteam:dispatch-refresh';
const button = 'rounded-lg px-2 py-1 text-xs text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] disabled:opacity-50';
const card = 'space-y-2 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-3 text-xs text-[var(--ink)]';

function Controls({ initial, busy, save }: { initial: Policy; busy: boolean; save: (policy: Policy) => void }) {
  const { t } = useTranslation('app', { keyPrefix: 'teamDispatch' });
  const [enabled, enable] = useState(initial.enabled);
  const [paid, pay] = useState(!!initial.metered);
  return (
    <form className={card} onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      save({ enabled, metered: enabled && paid
        ? { daily: Number(data.get('daily')), turns: 1, concurrent: Number(data.get('concurrent')) }
        : null });
    }}>
      <fieldset disabled={busy} className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2"><input type="checkbox" checked={enabled} onChange={e => enable(e.target.checked)} />{t('title')}</label>
        {enabled && <label className="flex items-center gap-2"><input type="checkbox" checked={paid} onChange={e => pay(e.target.checked)} />{t('paid')}</label>}
        {enabled && paid && (['daily', 'turns', 'concurrent'] as const).map(field => (
          <label key={field} className="flex items-center gap-2">{t(field)}
            <input type="number" required min={1} max={Number.MAX_SAFE_INTEGER} name={field} readOnly={field === 'turns'}
              defaultValue={field === 'turns' ? 1 : initial.metered?.[field] ?? 1}
              className="w-16 rounded-lg border border-[var(--line)] bg-[var(--paper)] p-1" />
          </label>
        ))}
        <button className={button + ' bg-[var(--paper-inset)]'}>{t('apply')}</button>
      </fieldset>
    </form>
  );
}

export function DispatchPanel({ teamId, settings = false }: { teamId: string; settings?: boolean }) {
  const { t } = useTranslation('app', { keyPrefix: 'teamDispatch' });
  const [status, setStatus] = useState<Status>();
  const [unavailable, setUnavailable] = useState(false);
  const [open, expand] = useState(false);
  const [busy, setBusy] = useState(false);
  const [ack, acknowledge] = useState<boolean>();
  const [failed, setFailed] = useState(false);
  const [record, show] = useState<{id: string; text: string}>();
  const [stopping, stop] = useState<string>();
  const revision = useRef(0);
  const read = useCallback(async () => {
    const token = ++revision.current;
    try {
      const data = await invoke<Status>('cmd_dispatch_team_status', { teamId });
      if (revision.current !== token) return;
      setStatus(data);
      setUnavailable(!data);
    } catch {
      if (revision.current === token) setUnavailable(true);
    }
  }, [teamId]);

  useEffect(() => {
    if (!isTauriEnvironment()) return;
    void read();
    window.addEventListener(refresh, read);
    return () => {
      window.removeEventListener(refresh, read);
    };
  }, [read]);

  const loaded = !!status;
  useEffect(() => {
    if (settings || !loaded || unavailable) return;
    const timer = window.setInterval(() => { if (!document.hidden) void read(); }, open ? 5000 : 30000);
    return () => window.clearInterval(timer);
  }, [settings, loaded, unavailable, open, read]);

  async function run(command: string, args: Record<string, unknown>) {
    acknowledge(undefined);
    setFailed(false);
    setBusy(true);
    try {
      const text = await invoke<string>(command, args);
      if (command === 'cmd_dispatch_record') show({ id: String(args.id), text });
      else window.dispatchEvent(new Event(refresh));
      if (command === 'cmd_dispatch_pause') acknowledge(Boolean(args.paused));
      stop(undefined);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const error = failed && <p role="alert" className="text-[var(--error)]">{t('fail')}</p>;
  const pauseButton = (pause: boolean) => (
    <button type="button" className={button + ' bg-[var(--paper-inset)]'} disabled={busy}
      onClick={() => void run('cmd_dispatch_pause', { paused: pause })}>{t(pause ? 'pause' : 'resume')}</button>
  );
  if (unavailable) return settings ? (
    <div className={card}>
      <p>{t('unsupported')}</p>
      <div className="flex flex-wrap gap-2">{pauseButton(true)}{pauseButton(false)}</div>
      <p className="text-[var(--ink-muted)]">{t('direct')}</p>
      {ack !== undefined && <p role="status">{t(ack ? 'paused' : 'resumed')}</p>}
      {error}
    </div>
  ) : null;
  if (!status) return null;
  const { enabled, paused, assistants, pools, active, queueLength, metered } = status;
  if (settings) return <>
    <Controls key={JSON.stringify([enabled, metered])} initial={status} busy={busy}
      save={policy => void run('cmd_dispatch_team_policy', { teamId, ...policy })} />
    {error}
  </>;
  if (!enabled && !paused && !queueLength && !active && !assistants.length) return null;
  const counts = t('summary', { active, count: queueLength });
  return (
    <div className="ml-2 min-w-0 text-xs text-[var(--ink-secondary)]">
      <button type="button" aria-expanded={open} onClick={() => expand(!open)}
        className="flex h-8 w-full items-center gap-1 rounded-lg px-2 hover:bg-[var(--hover-bg)]">
        <ChevronDownIcon className={'h-3.5 w-3.5 shrink-0 ' + (open ? '' : '-rotate-90')} />
        <span className="shrink-0 font-medium">{t('title')}</span>
        <span className="ml-auto truncate text-[var(--ink-muted)]">{paused ? t('paused') : counts}</span>
      </button>
      {open && <div className={card}>
        <p className="font-medium">{counts}</p>
        {pools.map(pool => <div key={pool.name} className="flex flex-wrap justify-between gap-1">
          <span className="truncate">{pool.name}</span><span className="text-[var(--ink-muted)]">{t(pool.state)}</span>
        </div>)}
        {pauseButton(!paused)}
        <p className="text-[var(--ink-muted)]">{t('direct')}</p>
        {!!assistants.length && <p className="border-t border-[var(--line)] pt-2">{t('temp')}</p>}
        {assistants.map(({ id, title, pinned, running, pending, dirty }) => (
          <div key={id} className="space-y-1">
            <p className="break-words font-medium">{title}</p>
            {(dirty || pending) && <p className="text-[var(--accent-text)]">{t(dirty ? 'dirty' : 'pending')}</p>}
            <fieldset disabled={busy} className="flex min-w-0 flex-wrap">
              <button type="button" className={button} onClick={() => record?.id === id ? show(undefined) : void run('cmd_dispatch_record', { teamId, id })}>{t(record?.id === id ? 'close' : 'record')}</button>
              <button type="button" className={button} onClick={() => void run('cmd_dispatch_pin', { teamId, id, pinned: !pinned })}>{t(pinned ? 'unpin' : 'pin')}</button>
              {running && (stopping === id ? <>
                <button type="button" className={button} onClick={() => void run('cmd_dispatch_stop', { teamId, id })}>{t('sure')}</button>
                <button type="button" className={button} onClick={() => stop(undefined)}>{t('cancel')}</button>
              </> : <button type="button" className={button} onClick={() => stop(id)}>{t('stop')}</button>)}
            </fieldset>
            {record?.id === id && <p className="max-h-40 select-text overflow-auto whitespace-pre-wrap break-words">{record.text || t('empty')}</p>}
          </div>
        ))}
        {error}
      </div>}
    </div>
  );
}
