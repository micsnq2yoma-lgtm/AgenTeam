import { expect, it } from 'vitest';
import { diagnoseViewport } from './chatViewportBlankDiag';

const base = {
  canLayoutVirtualList: true, isViewportRecoveryFenced: false, documentVisible: true,
  dataLen: 80, firstItemIndex: 123, clientHeight: 600, scrollHeight: 1600, scrollTop: 1000,
  paddingTopPx: 0, paddingBottomPx: 0, footerTopRel: 580, isLoading: true,
  isStreaming: false, showStatus: true, visibilityStyle: 'visible' as const,
  rows: [{ index: 1, top: 560, bottom: 600 }],
};

it('ignores visible bubbles, history and unavailable viewports', () => {
  expect(diagnoseViewport(base)).toBeNull();
  for (const change of [
    { scrollTop: 0, footerTopRel: 600 }, { documentVisible: false },
    { canLayoutVirtualList: false }, { isViewportRecoveryFenced: true },
    { dataLen: 0 }, { clientHeight: 159 }, { scrollHeight: 0 },
    { scrollTop: 0, showStatus: false },
  ]) expect(diagnoseViewport({ ...base, rows: [], paddingBottomPx: 640, ...change })).toBeNull();
});

it('requires positive overlap and respects inclusive gap and padding thresholds', () => {
  expect(diagnoseViewport({ ...base, scrollTop: 0, rows: [
    { index: 1, top: 100, bottom: 100 }, { index: 2, top: 580, bottom: 590 },
  ] })).toMatchObject({ reason: 'blank_above_footer', zeroHeightRows: 1 });
  expect(diagnoseViewport({ ...base, scrollTop: 936, footerTopRel: null, rows: [] })?.reason)
    .toBe('blank_above_footer');
  expect(diagnoseViewport({ ...base, paddingBottomPx: 239 })).toBeNull();
  expect(diagnoseViewport({ ...base, paddingBottomPx: 240 })?.reason).toBe('abnormal_padding_bottom');
});
