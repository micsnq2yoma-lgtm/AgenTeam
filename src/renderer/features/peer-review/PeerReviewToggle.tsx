import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronUpIcon, CloseIcon, LoaderIcon, PinIcon, ShieldCheckIcon, ShieldIcon, SlidersIcon } from '@/components/icons';
import { Popover } from '@/components/ui/Popover';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import type { PeerReviewComposerState } from './usePeerReviewComposer';

const Setup = lazy(() => import('./ReviewSetup'));

export function PeerReviewToggle({ review, disabled, validate }: {
  review: PeerReviewComposerState;
  disabled?: boolean;
  validate?: () => boolean;
}) {
  const { t } = useTranslation('chat');
  const anchor = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const main = useRef<HTMLButtonElement>(null);
  const arrow = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const { armed, pinned, setupOpen, drawerOpen, activeExecutingRun } = review;
  const state = activeExecutingRun ? 'running' : !armed ? 'off' : pinned ? 'locked' : 'oneshot';
  const label = state === "off" ? t("peerReview.name") : `${t("peerReview.name")} · ${t(`peerReview.toggle.${state}`)}`;
  const Icon = activeExecutingRun ? LoaderIcon : armed ? ShieldCheckIcon : ShieldIcon;
  const blocked = disabled || !!activeExecutingRun;
  const panel = setupOpen || drawerOpen;
  const close = () => {
    setPickerOpen(false);
    if (menu) setMenu(false);
    if (setupOpen) review.closeSetup();
    if (drawerOpen) review.closeDrawer();
    (menu ? arrow : main).current?.focus({ preventScroll: true });
  };
  useCloseLayer(() => {
    if (!panel && !menu) return false;
    close();
    return true;
  }, 255);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !panel && !menu) main.current?.focus({ preventScroll: true });
    wasOpen.current = panel;
  }, [panel, menu]);
  const select = (action: () => void) => () => {
    close();
    action();
  };
  const item = 'flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm hover:bg-[var(--hover-bg)] aria-checked:text-[var(--accent-text)]';
  return (
    <div ref={node => {
      anchor.current = node;
      composer.current = node?.closest<HTMLElement>('[data-composer-container]') ?? node;
    }} data-state={state}
      className={`inline-flex h-[30px] shrink-0 items-center whitespace-nowrap rounded-[8px] border ${blocked ? 'opacity-60' : ''} ${
        state === 'off' ? 'border-transparent text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
          : state === 'locked' ? 'border-[var(--accent-border-strong)] bg-[var(--accent-warm-muted)] text-[var(--accent-text)]'
          : 'border-[var(--accent-border)] bg-[var(--accent-warm-subtle)] text-[var(--accent-text)]'
      }`}>
      <button ref={main} type="button" aria-label={label} aria-pressed={armed} disabled={blocked}
        onClick={() => {
          if (validate && !validate()) return;
          if (panel) return close();
          setMenu(false);
          review.toggleArmed();
        }}
        className={`flex h-[30px] items-center gap-1.5 rounded-l-[7px] px-2 text-sm transition-colors hover:bg-[var(--hover-bg)] ${state === 'off' ? 'font-medium text-[var(--ink-muted)] hover:text-[var(--ink)]' : 'font-semibold text-[var(--accent-text)]'}`}>
        <Icon className={activeExecutingRun ? 'h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none' : 'h-4 w-4 shrink-0'} />
        <span className="toolbar-label whitespace-nowrap">{label}</span>
      </button>
      <button ref={arrow} type="button" aria-label={t('peerReview.toggle.options')} aria-haspopup="menu"
        aria-expanded={menu} disabled={blocked} onClick={() => {
          if (validate && !validate()) return;
          if (panel) close();
          setMenu(!menu);
        }}
        className={`inline-flex h-[30px] w-5 items-center justify-center rounded-r-[7px] hover:bg-[var(--hover-bg)] ${state === 'off' ? '' : 'border-l border-[var(--accent-border)]'}`}>
        <ChevronUpIcon className="size-3" />
      </button>
      <Popover zIndex={255} open={!blocked && (menu || panel)} closeOnEscape={!pickerOpen} anchorRef={menu ? anchor : composer} placement="top-start" offset={8}
        onClose={close} className="max-h-[80vh] overflow-y-auto" maxHeight="80vh">
        {menu ? <div role="menu" className="w-48 p-1 text-[var(--ink)]">
          <button type="button" className={item} role="menuitemradio" aria-checked={armed && !pinned}
            onClick={select(() => { review.setPinned(false); review.setArmed(true); })}>
            <ShieldCheckIcon className="size-4" />{t('peerReview.toggle.once')}
          </button>
          <button type="button" className={item} role="menuitemradio" aria-checked={pinned}
            onClick={select(() => review.setPinned(true))}>
            <PinIcon className="size-4" />{t('peerReview.toggle.lock')}
          </button>
          {armed && <button type="button" className={item} role="menuitem" onClick={select(() => review.setArmed(false))}>
            <CloseIcon className="size-4" />{t('peerReview.close')}
          </button>}
          <hr className="my-1 border-[var(--line)]" />
          <button type="button" className={item} role="menuitem" onClick={select(review.linkedCandidate ? review.openDrawer : review.openSetup)}>
            <SlidersIcon className="size-4" />{t('peerReview.drawer.title')}
          </button>
        </div> : <div className="w-[min(640px,calc(100vw-24px))]">
          <Suspense fallback={null}><Setup review={review} onPickerOpen={setPickerOpen} /></Suspense>
        </div>}
      </Popover>
    </div>
  );
}
