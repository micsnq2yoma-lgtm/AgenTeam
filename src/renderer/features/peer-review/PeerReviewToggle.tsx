import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CloseIcon, PinIcon, PinOffIcon, RepeatIcon, ScaleIcon, SlidersIcon, TeamIcon } from '@/components/icons';
import { ModelVendorIcon, resolveModelVendor } from '@/components/ModelVendorIcon';
import { Popover } from '@/components/ui/Popover';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import type { PeerReviewComposerState } from './usePeerReviewComposer';

const Setup = lazy(() => import('./ReviewSetup'));

function SeatIcons({ candidate }: { candidate: PeerReviewComposerState['linkedCandidate'] }) {
  const seen = new Set<string>();
  const seats = candidate?.snapshot.seats.filter(seat => {
    const vendor = resolveModelVendor(seat.modelId ?? '', seat.displayName);
    if (seen.has(vendor)) return false;
    seen.add(vendor);
    return true;
  });
  if (!seats?.length) return null;
  return (
    <span className="peer-review-seats inline-flex shrink-0 items-center gap-1" aria-hidden="true">
      {seats.slice(0, 3).map(seat => (
        <ModelVendorIcon key={seat.seatId} modelId={seat.modelId ?? ''} modelName={seat.displayName} className="h-3.5 w-3.5" />
      ))}
      {seats.length > 3 && <span className="text-xs">+{seats.length - 3}</span>}
    </span>
  );
}

export function PeerReviewToggle({ review, disabled, validate }: {
  review: PeerReviewComposerState;
  disabled?: boolean;
  validate?: () => boolean;
}) {
  const { t } = useTranslation('chat');
  const trigger = useRef<HTMLButtonElement>(null);
  const composer = useRef<HTMLElement>(null);
  const rounds = useRef<HTMLButtonElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const { armed, pinned, setupOpen, drawerOpen, activeExecutingRun, linkedCandidate, roundMode } = review;
  const state = activeExecutingRun ? 'running' : !armed ? 'off' : pinned ? 'locked' : 'oneshot';
  const selected = state !== 'off';
  const label = state === 'off' ? t('peerReview.name') : `${t('peerReview.name')} · ${t(`peerReview.toggle.${state}`)}`;
  const blocked = disabled || !!activeExecutingRun;
  const panel = setupOpen || drawerOpen;
  const open = !blocked && (panel || (optionsOpen && armed && !!linkedCandidate));
  const close = () => {
    setOptionsOpen(false);
    setPickerOpen(false);
    if (setupOpen) review.closeSetup();
    if (drawerOpen) review.closeDrawer();
  };
  useCloseLayer(() => {
    if (!open || pickerOpen) return false;
    close();
    return true;
  }, 255);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) trigger.current?.focus({ preventScroll: true });
    wasOpen.current = open;
  }, [open]);
  const item = 'flex w-full items-center gap-2 rounded-lg px-2 py-2 text-sm hover:bg-[var(--hover-bg)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]';
  const Pin = pinned ? PinOffIcon : PinIcon;
  return (
    <>
      <button ref={node => {
        trigger.current = node;
        composer.current = node?.closest<HTMLElement>('[data-composer-container]') ?? node;
      }} type="button" aria-label={label} aria-pressed={selected} aria-expanded={open}
        aria-haspopup="dialog" aria-busy={!!activeExecutingRun} disabled={blocked} data-state={state}
        onClick={() => {
          if (open) return close();
          if (validate && !validate()) return;
          if (!linkedCandidate) review.openSetup();
          else if (armed) setOptionsOpen(true);
          else {
            setOptionsOpen(false);
            review.setArmed(true);
          }
        }}
        className="peer-review-trigger flex h-[30px] shrink-0 items-center gap-1.5 rounded-[8px] px-2 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-60">
        <ScaleIcon className="h-4 w-4 shrink-0" />
        <span className="toolbar-label whitespace-nowrap">{t('peerReview.name')}</span>
        {selected && <SeatIcons candidate={linkedCandidate} />}
      </button>
      <Popover zIndex={255} open={open} closeOnEscape={!pickerOpen} anchorRef={panel ? composer : trigger}
        placement="top-start" offset={8} onClose={close} maxHeight="80vh"
        onPositioned={() => rounds.current?.focus({ preventScroll: true })}
        className="max-h-[80vh] overflow-y-auto">
        <div role="dialog" aria-label={t('peerReview.name')} className={panel
          ? 'w-[min(640px,calc(100vw-24px))]' : 'w-[min(248px,calc(100vw-24px))] p-1.5 text-[var(--ink)]'}>
          {panel ? <Suspense fallback={null}><Setup review={review} onPickerOpen={setPickerOpen} /></Suspense> : (
            <>
              <div className="flex items-center gap-2 px-2 py-2 text-sm font-medium">
                <TeamIcon className="size-4 shrink-0" />
                <span className="mr-auto truncate">{linkedCandidate?.name}</span>
                <SeatIcons candidate={linkedCandidate} />
              </div>
              <button type="button" ref={rounds} className={item}
                onClick={() => review.setRoundMode(roundMode === 'one_round' ? 'two_round' : 'one_round')}>
                <RepeatIcon className="size-4" /><span>{t('peerReview.setup.rounds')}</span>
                <span className="ml-auto text-[var(--ink-muted)]">{t(`peerReview.roundsShort.${roundMode}`)}</span>
              </button>
              <button type="button" className={item} aria-pressed={pinned} onClick={() => review.setPinned(!pinned)}>
                <Pin className="size-4" />{t(pinned ? 'peerReview.toggle.unpin' : 'peerReview.toggle.pin')}
              </button>
              <button type="button" className={item} onClick={() => {
                setOptionsOpen(false);
                if (linkedCandidate) review.openDrawer();
                else review.openSetup();
              }}>
                <SlidersIcon className="size-4" />{t('peerReview.chip.configure')}
              </button>
              <hr className="my-1 border-[var(--line)]" />
              <button type="button" className={item} onClick={() => { close(); review.setArmed(false); }}>
                <CloseIcon className="size-4" />{t('peerReview.toggle.off')}
              </button>
            </>
          )}
        </div>
      </Popover>
    </>
  );
}
