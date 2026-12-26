import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { selectedReviewIds, usePeerReviewPreferences } from './peerReviewConfig';
import { moveMenuFocus } from './ReviewSelect';
import './review.css';
import { useTranslation } from 'react-i18next';
import { CloseIcon, ScaleIcon, SlidersHorizontalIcon, TeamIcon } from '@/components/icons';
import { ModelVendorIcon, resolveModelVendor } from '@/components/ModelVendorIcon';
import { Popover } from '@/components/ui/Popover';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import type { PeerReviewComposerState } from './usePeerReviewComposer';

const Setup = lazy(() => import('./ReviewSetup'));

function SeatIcons({ candidate }: { candidate: PeerReviewComposerState['linkedCandidate'] }) {
  const seen = new Set<string>();
  const prefs = usePeerReviewPreferences();
  if (!candidate) return null;
  const active = prefs.seatsByTeam?.[candidate.teamId]
    ? selectedReviewIds(candidate).map((id) => {
        const employee = candidate.employees.find((e) => e.id === id);
        return { seatId: id, modelId: employee?.defaultTarget?.model, displayName: employee?.name ?? '' };
      })
    : candidate.snapshot.seats;
  const seats = active.filter((seat) => {
    const vendor = resolveModelVendor(seat.modelId ?? '', seat.displayName);
    if (seen.has(vendor)) return false;
    seen.add(vendor);
    return true;
  });
  if (!seats?.length) return null;
  return (
    <span className="peer-review-seats inline-flex shrink-0 items-center gap-1" aria-hidden="true">
      {seats.slice(0, 3).map((seat) => (
        <ModelVendorIcon
          key={seat.seatId}
          modelId={seat.modelId ?? ''}
          modelName={seat.displayName}
          className="h-3.5 w-3.5"
        />
      ))}
      {seats.length > 3 && <span className="text-xs">+{seats.length - 3}</span>}
    </span>
  );
}

export function PeerReviewToggle({
  review,
  disabled,
  validate,
}: {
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
  const { armed, pinned, setupOpen, drawerOpen, activeExecutingRun, linkedCandidate } = review;
  const state = activeExecutingRun ? 'running' : !armed ? 'off' : pinned ? 'locked' : 'oneshot';
  const selected = state !== 'off';
  const label =
    state === 'off' ? t('peerReview.name') : `${t('peerReview.name')} · ${t(`peerReview.toggle.${state}`)}`;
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
  useEffect(() => {
    if (!drawerOpen || pickerOpen) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) review.closeDrawer();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [drawerOpen, pickerOpen, review]);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) trigger.current?.focus({ preventScroll: true });
    wasOpen.current = open;
  }, [open]);
  const [bounds, setBounds] = useState<DOMRect>();
  useLayoutEffect(() => {
    const area = trigger.current?.closest('[data-chat-conversation], main');
    if (!drawerOpen || !area) return;
    const measure = () => {
      const rect = area.getBoundingClientRect();
      const header = area.querySelector(':scope > [data-chat-header]');
      const top = Math.max(rect.top, header?.getBoundingClientRect().bottom ?? rect.top);
      setBounds(new DOMRect(rect.left, top, rect.width, Math.max(0, rect.bottom - top)));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    const header = area.querySelector(':scope > [data-chat-header]');
    if (header) observer.observe(header);
    const children = new MutationObserver(measure);
    children.observe(area, { childList: true });
    measure();
    return () => {
      children.disconnect();
      observer.disconnect();
    };
  }, [drawerOpen]);
  const setup = (
    <Suspense fallback={null}>
      <Setup review={review} onPickerOpen={setPickerOpen} />
    </Suspense>
  );
  return (
    <>
      <button
        ref={(node) => {
          trigger.current = node;
          composer.current = node?.closest<HTMLElement>('[data-composer-container]') ?? node;
        }}
        type="button"
        aria-label={label}
        aria-pressed={selected}
        aria-expanded={open}
        aria-haspopup={armed && !panel ? 'menu' : 'dialog'}
        aria-busy={!!activeExecutingRun}
        disabled={blocked}
        data-state={state}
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
        className="peer-review-trigger flex h-[30px] shrink-0 items-center gap-1.5 rounded-[8px] px-2 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-60"
      >
        <ScaleIcon className="h-4 w-4 shrink-0" />
        <span className="toolbar-label whitespace-nowrap">{t('peerReview.name')}</span>
        {selected && <SeatIcons candidate={linkedCandidate} />}
      </button>
      {open && drawerOpen ? (
        createPortal(
          <div
            className="pr-mask"
            data-overlay-backdrop=""
            style={
              bounds && {
                top: bounds.top,
                left: bounds.left,
                width: bounds.width,
                height: bounds.height,
              }
            }
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !pickerOpen) close();
            }}
          >
            {setup}
          </div>,
          document.body,
        )
      ) : (
        <Popover
          key={panel ? 'setup' : 'menu'}
          unstyled
          zIndex={255}
          open={open}
          closeOnEscape={!pickerOpen}
          anchorRef={panel ? composer : trigger}
          matchAnchorWidth={panel}
          placement="top-start"
          offset={panel ? 8 : 6}
          onClose={close}
          maxHeight="80vh"
          onPositioned={() => rounds.current?.focus({ preventScroll: true })}
          className={panel ? 'pr-panel' : 'pr-menu'}
        >
          {panel ? (
            setup
          ) : (
            <div role="menu" aria-label={t('peerReview.name')} onKeyDown={moveMenuFocus}>
              <button
                role="menuitem"
                type="button"
                ref={rounds}
                onClick={() => {
                  setOptionsOpen(false);
                  review.openDrawer();
                }}
              >
                <SlidersHorizontalIcon className="size-4" />
                {t('peerReview.drawer.title')}
              </button>
              <button
                role="menuitem"
                type="button"
                onClick={() => {
                  setOptionsOpen(false);
                  review.openSetup();
                }}
              >
                <TeamIcon className="size-4" />
                {t('peerReview.drawer.switchTeam')}
              </button>
              <hr />
              <button
                role="menuitem"
                type="button"
                onClick={() => {
                  close();
                  review.setArmed(false);
                }}
              >
                <CloseIcon className="size-4" />
                {t('peerReview.toggle.off')}
              </button>
            </div>
          )}
        </Popover>
      )}
    </>
  );
}
