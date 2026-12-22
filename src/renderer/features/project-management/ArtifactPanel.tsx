import CustomSelect from '@/components/CustomSelect';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { matterArtifact, matterGet } from '@/api/matterClient';
import { useEmployees } from '@/hooks/useEmployees';
import type { MatterDeliverable, MatterRecord } from '../../../shared/types/matter';

const action = 'rounded-lg border border-[var(--line)] px-2 py-1 hover:bg-[var(--paper-inset)] disabled:opacity-50';
const field = 'min-w-0 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2 py-1';

export function ArtifactPanel({ matter, onRevision }: { matter: MatterRecord; onRevision?: (id: string) => void }) {
  const { t } = useTranslation('task');
  const employees = useEmployees();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const sealed = ['delivered', 'archived'].includes(matter.status);
  const files = matter.deliverables.filter(d => d.kind === 'local_file' || d.kind === 'image');
  const inspect = files.length > 0;
  const [checked, setChecked] = useState<MatterRecord>();
  useEffect(() => {
    if (!inspect) return;
    let active = true;
    const verify = () => void matterGet(matter.id).then(row => {
      if (active) setChecked(row);
    }).catch(() => { if (active) setNotice(t('matter.artifact.failed')); });
    verify();
    window.addEventListener('focus', verify);
    return () => { active = false; window.removeEventListener('focus', verify); };
  }, [inspect, matter.id, t]);

  const run = async (op: string, item?: MatterDeliverable, data?: Record<string, unknown>) => {
    setBusy(true);
    setNotice('');
    try {
      const result = await matterArtifact(matter, { op, ...(item && {
        deliverableId: item.id, version: item.version, sha256: item.sha256,
      }), ...data }, op === 'request' ? t('matter.artifact.instructions') : t('matter.artifact.reworkPrompt'));
      if (op === 'revise') onRevision?.(result.id);
      if (result.dispatch) setNotice(t('matter.artifact.sent'));
      return result;
    } catch {
      setNotice(t(op === 'collect' ? 'matter.artifact.pending' : 'matter.artifact.failed'));
    } finally { setBusy(false); }
  };
  if (!files.length && matter.status === 'archived') return null;
  const reviewers = employees.filter(e => e.teamAgentId === matter.teamId && e.id !== matter.ownerEmployeeId
    && e.activeSessionId && e.activeSessionId !== matter.sourceAnchor.sessionId);
  return <section className="space-y-2 rounded-xl border border-[var(--line)] bg-[var(--paper)] p-3 text-xs">
    <h3 className="font-medium">{t('matter.artifact.title')}</h3>
    {!sealed && <label className="flex items-center gap-2">
      <input type="checkbox" checked={!!matter.reviewGate?.enabled} disabled={busy}
        onChange={e => void run('gate', undefined, { enabled: e.target.checked })} />
      {t('matter.artifact.gate')}
    </label>}
    {matter.reviewGate?.enabled && files.length < matter.deliverables.length &&
      <p role="status">{t('matter.artifact.filesOnly')}</p>}
    {files.map(item => <Artifact key={item.id + ':' + item.version} {...{ run, reviewers, busy, sealed }}
      item={checked?.revision === matter.revision ? checked.deliverables.find(d => d.id === item.id) ?? item : item}
      enabled={!!matter.reviewGate?.enabled} />)}
    {matter.status === 'delivered' && <button className={action} disabled={busy} onClick={() => void run('revise')}>{t('matter.artifact.revise')}</button>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}

function Artifact({ item, run, reviewers, busy, sealed, enabled }: {
  item: MatterDeliverable;
  run: (op: string, item: MatterDeliverable, data?: Record<string, unknown>) => Promise<(MatterRecord & { diff?: string }) | undefined>;
  reviewers: { id: string; name: string }[];
  busy: boolean; sealed: boolean; enabled: boolean;
}) {
  const { t } = useTranslation('task');
  const [excerpt, setExcerpt] = useState('');
  const [line, setLine] = useState('');
  const [body, setBody] = useState('');
  const [diff, setDiff] = useState<string>();
  const [employeeId, setEmployee] = useState('');
  const versions = item.versions?.filter(v => v.hasText) ?? [];
  const [from, setFrom] = useState(versions.at(-2)?.version);
  const [to, setTo] = useState(versions.at(-1)?.version);
  const options = versions.map(v => ({ value: String(v.version), label: 'v' + v.version }));
  const stale = item.stale || item.verificationStatus === 'unavailable' || !item.sha256;
  const review = item.reviews?.at(-1);
  const open = item.comments?.some(c => c.status === 'open' && c.version === item.version);
  return <fieldset disabled={busy} className="min-w-0 space-y-2 border-t border-[var(--line)] pt-2">
    <div className="flex flex-wrap items-center gap-2">
      <strong className="truncate">{item.label}</strong>
      <code>v{item.version} · {item.sha256?.slice(0, 8)}</code>
      <span className="rounded-full bg-[var(--paper-inset)] px-2 py-1">{t(stale ? 'matter.artifact.stale' : 'matter.artifact.verified')}</span>
      {!sealed && <button className={action} onClick={() => void run('refresh', item)}>{t('matter.artifact.refresh')}</button>}
    </div>
    {versions.length > 1 && <div className="flex gap-2">
      <CustomSelect size="sm" ariaLabel={t('matter.artifact.from')} value={String(from)}
        options={options} onChange={v => { setFrom(Number(v)); setDiff(undefined); }} />
      <CustomSelect size="sm" ariaLabel={t('matter.artifact.to')} value={String(to)}
        options={options} onChange={v => { setTo(Number(v)); setDiff(undefined); }} />
      <button className={action} disabled={from === to} onClick={async () => setDiff((await run('diff', item, { from, to }))?.diff)}>{t('matter.artifact.compare')}</button>
    </div>}
    {diff !== undefined && <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[var(--paper-inset)] p-2">{diff}</pre>}
    {item.comments?.map(c => <div key={c.id} className="break-words">
      <blockquote className="text-[var(--ink-muted)]">v{c.version} {c.startLine && '#' + c.startLine} · {c.excerpt}</blockquote>{c.body}{' '}
      {c.status === 'resolved' ? t('matter.artifact.resolved') : !sealed && !stale && c.version === item.version &&
        <button className={action} onClick={() => void run('resolve', item, { commentId: c.id })}>{t('matter.artifact.resolve')}</button>}
    </div>)}
    {!sealed && !stale && versions.some(v => v.version === item.version) && <>
      <input type="number" min={1} className={field + ' w-full'} value={line} onChange={e => setLine(e.target.value)} placeholder={t('matter.artifact.line')} />
      <textarea rows={2} className={field + ' w-full'} value={excerpt} onChange={e => setExcerpt(e.target.value)} placeholder={t('matter.artifact.excerpt')} />
      <textarea rows={2} className={field + ' w-full'} value={body} onChange={e => setBody(e.target.value)} placeholder={t('matter.artifact.body')} />
      <button className={action} disabled={!body.trim() || !excerpt.trim()} onClick={async () => {
        if (await run('comment', item, { excerpt, body, ...(line && { startLine: Number(line), endLine: Number(line) + excerpt.split('\n').length - 1 }) })) { setLine(''); setBody(''); setExcerpt(''); }
      }}>{t('matter.artifact.add')}</button>
      {open && <button className={action} onClick={() => void run('rework', item)}>{t('matter.artifact.rework')}</button>}
    </>}
    {enabled && <div className="space-y-1">
      <p>{review && !review.stale && !item.pendingReview && !stale
        ? t(review.verdict === 'PASS' ? 'matter.artifact.pass' : 'matter.artifact.block')
        : t('matter.artifact.waiting')}</p>
      {item.reviews?.map(r => <p key={r.requestId} className="break-words">v{r.version} · {r.reviewerModel} · {r.stale ? t('matter.artifact.expired') : r.verdict} · {r.summary}</p>)}
      {!sealed && !stale && <div className="flex flex-wrap gap-1">
        <CustomSelect size="sm" value={employeeId} ariaLabel={t('matter.artifact.reviewer')}
          placeholder={t('matter.artifact.reviewer')} onChange={setEmployee}
          options={reviewers.map(e => ({ value: e.id, label: e.name }))} />
        <button className={action} disabled={!employeeId} onClick={() => void run('request', item, { employeeId })}>{t('matter.artifact.request')}</button>
        {item.pendingReview && <button className={action} onClick={() => void run('collect', item, { requestId: item.pendingReview?.requestId })}>{t('matter.artifact.collect')}</button>}
      </div>}
    </div>}
  </fieldset>;
}
