import { KNOWLEDGE_ERROR_CODES } from '../../../shared/knowledge';
import CustomSelect from '@/components/CustomSelect';
import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import KnowledgeHome from './KnowledgeHome';
import { knowledgeClient } from './knowledgeClient';
import { memoryCurator, type MemoryUndoReceipt } from './memoryCurator';
import { useKnowledgeChangeSubscription } from './useKnowledgeEvents';

const tabs = ['stream', 'activity', 'profile', 'entities', 'libraries', 'privacy'] as const;
type Tab = (typeof tabs)[number];
type Item = {
  id: string;
  title: string;
  kind: string;
  at: number;
  state: string;
  scope: string;
  editable: boolean;
  removable?: boolean;
  restorable: boolean;
  evidence?: string[];
  kb?: string;
  revision?: string;
};
type History = Awaited<ReturnType<typeof memoryCurator.history>>;
type Profile = {
  identity: string;
  expected: string;
  version: number;
  global: boolean;
  body: string;
  sections: Record<string, string>;
  external?: string;
  conflict?: string;
  rolledBack: boolean;
  sharedTeamRules: boolean;
};
type Profiles = {
  profiles: Profile[];
  proposals: { section: string; operationId: string; text: string }[];
};
type Privacy = {
  locked: boolean;
  protected: boolean;
  hits: number;
  fields: Record<string, string[]>;
  retention: Record<string, number>;
};
type Request = Record<string, unknown>;
function command<T>(request: Request) {
  return invoke<T>('memory_center', { request });
}
function profiles(request: Request = {}) {
  return invoke<Profiles>('memory_profiles', { request });
}
const control =
  'rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 text-sm text-[var(--ink)] focus:border-[var(--accent)]';
const button =
  'rounded-lg px-2.5 py-1.5 text-sm text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50';
function logFailure(cause: unknown) {
  const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : cause;
  console.warn('[MemoryCenter]', KNOWLEDGE_ERROR_CODES.find((value) => value === code) ?? 'unknown');
}

const retryStyle = 'rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-3 py-1.5 text-sm text-[var(--button-secondary-text)] hover:bg-[var(--button-secondary-bg-hover)]';
const row = 'flex flex-wrap items-center gap-2 border-b border-[var(--line)] py-4';
function useLabels() {
  const { t } = useTranslation('launcher');
  return (key: string) => t('memory.' + key);
}

export function MemoryAccess({ agent }: { agent: string }) {
  const l = useLabels();
  const [value, set] = useState<{ enabled: boolean; shared: boolean }>();
  const [failed, fail] = useState(false);
  const [busy, wait] = useState(false);
  const update = useCallback(
    async (enabled?: boolean) => {
      wait(true);
      fail(false);
      try {
        const result = await command<{ enabled: boolean; shared: boolean }>({
          action: 'access',
          agent,
          enabled,
        });
        if (typeof result?.enabled === 'boolean') set(result);
      } catch (cause) {
        logFailure(cause);
        fail(true);
      } finally {
        wait(false);
      }
    },
    [agent],
  );
  useEffect(() => {
    void update();
  }, [update]);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          disabled={busy || !value}
          checked={value?.enabled ?? true}
          onChange={(e) => void update(e.target.checked)}
        />
        {l('access')}
      </label>
      {value?.shared && <span className="text-xs text-[var(--ink-muted)]">{l('shared')}</span>}
      {failed && <button type="button" className={retryStyle} onClick={() => void update()}>{l('retry')}</button>}
    </div>
  );
}

export default function MemoryCenter({ isActive = true }: { isActive?: boolean }) {
  const [tab, setTab] = useState<Tab>('stream');
  const l = useLabels();
  return (
    <div
      data-testid="knowledge-home"
      className="mx-auto flex h-full min-h-0 max-w-7xl gap-3 p-3 text-sm"
    >
      <nav
        aria-label={l('title')}
        className="flex w-40 shrink-0 flex-col gap-1 overflow-auto border-r border-[var(--line)] pr-3"
      >
        {tabs.map((key) => (
          <button
            key={key}
            aria-pressed={tab === key}
            className={
              button +
              ' text-left aria-pressed:bg-[var(--hover-bg)] aria-pressed:font-medium aria-pressed:text-[var(--ink)]'
            }
            onClick={() => setTab(key)}
          >
            {l(key)}
          </button>
        ))}
      </nav>
      <div className="min-h-0 min-w-0 flex-1">
        {tab === 'libraries' ? (
          <KnowledgeHome isActive={isActive} />
        ) : (
          isActive && <Panel key={tab} tab={tab} />
        )}
      </div>
    </div>
  );
}

function Panel({ tab }: { tab: Tab }) {
  const l = useLabels();
  const [items, setItems] = useState<Item[]>([]);
  const [history, setHistory] = useState<History>();
  const [profile, setProfile] = useState<Profiles>();
  const [privacy, setPrivacy] = useState<Privacy>();
  const [feeds, setFeeds] = useState<Awaited<ReturnType<typeof knowledgeClient.listFeeds>>>([]);
  const [busy, wait] = useState(false);
  const [error, fail] = useState('');
  const [loaded, ready] = useState(false);
  const [detail, show] = useState<string>();
  const [forget, confirm] = useState('');
  const [password, pass] = useState('');
  const [receipt, report] = useState<MemoryUndoReceipt>();
  const [query, search] = useState('');
  const [filters, filter] = useState<Record<string, string>>({});
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++generation.current;
    show(undefined);
    try {
      if (tab === 'activity') {
        const h = await memoryCurator.history();
        if (seq === generation.current) setHistory(h);
      } else if (tab === 'profile') {
        const p = await profiles();
        if (seq === generation.current) setProfile(p);
      } else if (tab === 'privacy') {
        const [p, f] = await Promise.all([
          command<Privacy>({ action: 'privacy' }),
          knowledgeClient.listFeeds(),
        ]);
        if (seq === generation.current) {
          setPrivacy(p);
          setFeeds(f);
        }
      } else {
        const data = await command<{ items: Item[] }>({ action: 'list' });
        if (seq === generation.current) setItems(data.items);
      }
      if (seq === generation.current) {
        ready(true);
        fail('');
      }
    } catch (cause) {
      logFailure(cause);
      if (seq === generation.current) {
        ready(false);
        fail('failed');
      }
    }
  }, [tab]);
  useEffect(() => {
    const token = generation;
    void refresh();
    return () => {
      token.current++;
    };
  }, [refresh]);
  useKnowledgeChangeSubscription(() => {
    void refresh();
  });
  async function change(fn: () => Promise<unknown>) {
    if (busy) return;
    wait(true);
    fail('');
    try {
      if ((await fn()) === false) throw Error();
      confirm('');
      await refresh();
    } catch (cause) {
      logFailure(cause);
      fail('failed');
    } finally {
      wait(false);
    }
  }
  function action(key: string, fn: () => Promise<unknown>) {
    return (
      <button type="button" className={button} disabled={busy} onClick={() => void change(fn)}>
        {l(key)}
      </button>
    );
  }
  function evidence(id: string, label: string) {
    return (
      <button type="button" key={id} className={button + ' underline'} onClick={() => void read(id)}>
        {label}
      </button>
    );
  }
  async function read(id: string, raw?: Item) {
    const seq = ++generation.current;
    fail('');
    show(undefined);
    try {
      const text = raw
        ? await invoke<string | null>('memory_vault_read', {
            kb: raw.kb,
            source: id,
            revision: raw.revision,
          })
        : await command<string>({ action: 'read', id });
      if (seq === generation.current) {
        if (text == null) {
          const state = await command<Privacy>({ action: 'privacy' });
          if (seq === generation.current) fail(state.locked ? 'locked' : 'noRaw');
        } else show(text);
      }
    } catch (cause) {
      logFailure(cause);
      fail('failed');
    }
  }
  const visible = items.filter(
    (i) =>
      (tab !== 'entities' || i.kind === 'entity' || i.kind === 'fact') &&
      i.title.toLowerCase().includes(query.trim().toLowerCase()) &&
      Object.entries(filters).every(([k, v]) => !v || i[k as keyof Item] === v),
  );
  const global = profile?.profiles.find((p) => p.global);
  function review(p: Profile, op: string, extra: Request = {}) {
    return profiles({
      action: op,
      identity: p.identity,
      version: p.version,
      expected: p.expected,
      ...extra,
    });
  }
  function vault() {
    return (
      <form
        className={row}
        onSubmit={(e) => {
          e.preventDefault();
          void change(() => invoke('memory_vault_lock', { password }));
          pass('');
        }}
      >
        <input
          autoComplete="off"
          type="password"
          required
          value={password}
          aria-label={l('password')}
          placeholder={l('password')}
          className={control}
          onChange={(e) => pass(e.target.value)}
        />
        <button className={button} disabled={busy}>
          {l(privacy && !privacy.protected ? 'setPassword' : 'unlock')}
        </button>
      </form>
    );
  }
  return (
    <section className="h-full overflow-auto px-4 pb-10">
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-3 border-b border-[var(--line)] py-4">
          <span>{l(error)}</span>
          {error === 'locked' ? vault() : <button type="button" className={retryStyle} onClick={() => void refresh()}>{l('retry')}</button>}
        </div>
      )}
      {detail !== undefined && (
        <dialog
          open
          className="sticky top-0 z-10 max-h-80 w-full overflow-auto rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-4 text-[var(--ink)]"
        >
          <button className={button} onClick={() => show(undefined)}>
            {l('close')}
          </button>
          <p className="whitespace-pre-wrap break-words">{detail}</p>
        </dialog>
      )}
      {loaded && (tab === 'stream' || tab === 'entities') && (
        <>
          <div className="flex flex-wrap gap-2 py-3">
            <input
              className={control + ' min-w-0 flex-1'}
              type="search"
              aria-label={l('search')}
              placeholder={l('search')}
              value={query}
              onChange={(e) => search(e.target.value)}
            />
            {(['kind', 'scope', 'state'] as const).map((k) => (
              <CustomSelect
                key={k}
                ariaLabel={l(k)}
                value={filters[k] ?? ''}
                options={['', ...new Set(items.map((i) => i[k]).filter(Boolean))].map((value) => ({
                  value,
                  label: l(value || k),
                }))}
                onChange={(v) => filter({ ...filters, [k]: v })}
              />
            ))}
          </div>
          {!visible.length && <p className="py-10 text-center text-[var(--ink-muted)]">{l('empty')}</p>}
          {visible.map((i) => (
            <article className={row} key={i.id}>
              <div className="min-w-36 flex-1 break-words">
                <p>{i.title}</p>
                <div className="mt-1 flex flex-wrap gap-2 text-xs text-[var(--ink-muted)]">
                  {i.at > 0 && new Date(i.at).toLocaleDateString()} {l(i.kind)} {l(i.state)}{' '}
                  {i.scope && l(i.scope)}
                </div>
                {i.evidence?.map((id, n) => evidence(id, l('evidence') + ' ' + (n + 1)))}
              </div>
              {i.state === 'pending' ? (
                <>
                  {action('approveItem', () => command({ action: 'approve', id: i.id }))}
                  {action('dismiss', () => command({ action: 'dismiss', id: i.id }))}
                </>
              ) : i.state === 'archived' ? (
                i.restorable && action('restore', () => memoryCurator.restore(i.id))
              ) : (
                <>
                  {evidence(i.id, l('view'))}
                  {i.revision && (
                    <button className={button} onClick={() => void read(i.id, i)}>
                      {l('raw')}
                    </button>
                  )}
                  {i.editable && (
                    <CustomSelect
                      ariaLabel={i.title + ' · ' + l('visibility')}
                      value={i.scope}
                      disabled={busy}
                      options={['user', 'library', 'private'].map((value) => ({
                        value,
                        label: l(value),
                      }))}
                      onChange={(scope) =>
                        void change(() => command({ action: 'scope', id: i.id, scope }))
                      }
                    />
                  )}
                  {i.removable &&
                    (forget === i.id ? (
                      <>
                        {action('confirmForget', () => command({ action: 'forget', id: i.id }))}
                        <button className={button} onClick={() => confirm('')}>
                          {l('cancel')}
                        </button>
                      </>
                    ) : (
                      <button className={button} onClick={() => confirm(i.id)}>
                        {l('forget')}
                      </button>
                    ))}
                </>
              )}
            </article>
          ))}
        </>
      )}

      {loaded && history && (
        <>
          <div className={row}>
            <label>
              {l('budget')} {history.used} /{' '}
              <input
                className={control + ' w-28'}
                type="number"
                min={0}
                key={history.policy.dailyBudget}
                defaultValue={history.policy.dailyBudget}
                onBlur={(e) => {
                  const dailyBudget = e.target.valueAsNumber;
                  if (
                    Number.isSafeInteger(dailyBudget) &&
                    dailyBudget >= 0 &&
                    dailyBudget !== history.policy.dailyBudget
                  )
                    void change(() => memoryCurator.configure({ ...history.policy, dailyBudget }));
                }}
              />
            </label>
            <label>
              <input
                type="checkbox"
                disabled={busy}
                checked={history.policy.localRulesOnly}
                onChange={(e) =>
                  void change(() =>
                    memoryCurator.configure({ ...history.policy, localRulesOnly: e.target.checked }),
                  )
                }
              />{' '}
              {l('local')}
            </label>
          </div>
          {receipt && (
            <div role="status">
              {(['skippedUserLocked', 'missing', 'conflicts'] as const).map(
                (key) =>
                  receipt[key].length > 0 && (
                    <p className="py-2" key={key}>
                      {l(key)}{' '}
                      {receipt[key]
                        .map(
                          (id) =>
                            history.rounds.flatMap((r) => r.changes).find((c) => c.id === id)?.after
                              .text ?? l('unavailable'),
                        )
                        .join(' · ')}
                    </p>
                  ),
              )}
            </div>
          )}
          {!history.rounds.length && <p>{l('empty')}</p>}
          {history.rounds.map((r) => (
            <article key={r.roundId}>
              <div className={row}>
                <strong className="flex-1">{new Date(r.at).toLocaleString()}</strong>
                {action('undoRound', async () => report(await memoryCurator.undo(r.roundId)))}
              </div>
              {r.changes.map((c) => (
                <div className={row} key={c.id}>
                  <span className="flex-1 break-words">{c.after.text}</span>
                  {Object.keys(c.after.refs).map((id, n) => evidence(id, l('evidence') + ' ' + (n + 1)))}
                  {action('undo', async () => report(await memoryCurator.undo(r.roundId, c.id)))}
                </div>
              ))}
            </article>
          ))}
        </>
      )}
      {loaded && profile && (
        <>
          {profile.profiles.map((p) => (
            <article className="mb-5" key={p.identity}>
              <h3 className="py-2 font-medium">
                {l(p.global ? 'profile' : p.sharedTeamRules ? 'shared' : 'projection')} ·{' '}
                {l(p.conflict ? 'conflict' : p.rolledBack ? 'rolledBack' : 'readOnly')}
              </h3>
              <p className="max-h-60 overflow-auto whitespace-pre-wrap break-words">{p.body}</p>
              {p.conflict ? (
                <div className={row}>
                  <pre className="w-full whitespace-pre-wrap">{p.external}</pre>
                  {p.external && action('accept', () => review(p, 'accept'))}
                  {action('keep', () => review(p, 'keep'))}
                </div>
              ) : (
                p.global &&
                !p.rolledBack &&
                Object.entries(p.sections).map(([section, text]) => (
                  <form
                    className={row}
                    key={section + p.version}
                    onSubmit={(e) => {
                      e.preventDefault();
                      const value = new FormData(e.currentTarget).get('text');
                      void change(() => review(p, 'edit', { section, text: value }));
                    }}
                  >
                    <label className="flex w-full flex-1 items-center gap-3">
                      <span className="w-28">{l(section)}</span>
                      <textarea
                        name="text"
                        className={control + ' min-w-0 flex-1'}
                        defaultValue={text}
                      />
                    </label>
                    <button className={button} disabled={busy}>
                      {l('save')}
                    </button>
                  </form>
                ))
              )}
            </article>
          ))}
          {global &&
            !global.conflict &&
            !global.rolledBack &&
            profile.proposals.map(({ operationId, section, text }) => (
              <div key={operationId} className={row}>
                <span>
                  {l(section)} · {text}
                </span>
                {action('approve', () => review(global, 'approve', { operationId, section }))}
                {action('reject', () => review(global, 'reject', { operationId, section }))}
              </div>
            ))}
        </>
      )}
      {loaded && privacy && (
        <>
          {feeds.map((f) => (
            <article key={f.id} className={row}>
              <strong>{l(f.id)}</strong>
              {action(f.enabled ? 'pause' : 'resume', () =>
                knowledgeClient.setFeedEnabled(f.id, !f.enabled),
              )}
              <label>
                {l('retention')}{' '}
                <CustomSelect
                  ariaLabel={l('retention')}
                  disabled={busy}
                  value={String(privacy.retention[f.id] ?? 0)}
                  options={[0, 7, 30, 90, 365].map((n) => ({
                    value: String(n),
                    label: n ? n + ' ' + l('days') : l('forever'),
                  }))}
                  onChange={(days) =>
                    void change(() => command({ action: 'retention', feed: f.id, days: Number(days) }))
                  }
                />
              </label>
              <fieldset className="flex w-full flex-wrap gap-3">
                <legend className="py-2 text-xs text-[var(--ink-muted)]">{l('redact')}</legend>
                {['phone', 'email', 'address', 'name'].map((field) => {
                  const fields = privacy.fields[f.id] ?? [];
                  return (
                    <label key={field}>
                      <input
                        type="checkbox"
                        disabled={busy}
                        checked={fields.includes(field)}
                        onChange={(e) =>
                          void change(() =>
                            invoke('memory_placeholder_fields', {
                              feed: f.id,
                              fields: e.target.checked
                                ? [...fields, field]
                                : fields.filter((x) => x !== field),
                            }),
                          )
                        }
                      />{' '}
                      {l(field)}
                    </label>
                  );
                })}
              </fieldset>
            </article>
          ))}
          <div className={row}>
            {l('hard')} · {privacy.hits}
          </div>
          <div className={row}>
            {l('vault')} ·{' '}
            {l(privacy.locked ? 'vaultLocked' : privacy.protected ? 'unlocked' : 'device')}
            {privacy.protected && !privacy.locked
              ? action('lock', () => invoke('memory_vault_lock', { password: null }))
              : vault()}
          </div>
        </>
      )}
    </section>
  );
}
