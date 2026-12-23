export interface ViewportState {
  canLayoutVirtualList: boolean;
  isViewportRecoveryFenced: boolean;
  dataLen: number;
  firstItemIndex: number;
  isLoading: boolean;
  isStreaming: boolean;
  showStatus: boolean;
}

interface Snapshot extends ViewportState {
  documentVisible: boolean;
  visibilityStyle: 'visible' | 'hidden' | 'collapse';
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  paddingTopPx: number;
  paddingBottomPx: number;
  footerTopRel: number | null;
  rows: { index: number; top: number; bottom: number }[];
}

export function diagnoseViewport(s: Snapshot) {
  const { dataLen, clientHeight, scrollHeight, scrollTop, footerTopRel, showStatus, rows } = s;
  if (!s.canLayoutVirtualList || s.isViewportRecoveryFenced || !s.documentVisible ||
      s.visibilityStyle !== 'visible' || dataLen <= 0 || clientHeight < 160 || scrollHeight <= 0) return null;

  const bottomGap = scrollHeight - scrollTop - clientHeight;
  const statusVisible = showStatus && footerTopRel !== null && footerTopRel > 0 && footerTopRel < clientHeight;
  if (bottomGap > 64 && !statusVisible) return null;

  const end = Math.min(clientHeight, footerTopRel ?? clientHeight);
  if (end <= 0) return null; // A tall footer can occupy the entire viewport.
  let visibleAboveFooterRows = 0;
  let zeroHeightRows = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const { index, top, bottom } of rows) {
    if (bottom <= top) zeroHeightRows++;
    if (Math.min(bottom, end) > Math.max(top, 0)) visibleAboveFooterRows++;
    if (Number.isSafeInteger(index)) {
      min = Math.min(min, index);
      max = Math.max(max, index);
    }
  }
  const abnormalPadding = s.paddingBottomPx >= Math.max(200, Math.round(clientHeight * 0.4));
  if (visibleAboveFooterRows && !abnormalPadding) return null;
  // Explicit allowlist. Never spread the caller's state into a persisted warning.
  return {
    reason: visibleAboveFooterRows ? 'abnormal_padding_bottom' : 'blank_above_footer',
    dataLen, firstItemIndex: s.firstItemIndex, mountedRows: rows.length,
    visibleAboveFooterRows, zeroHeightRows, scrollTop, scrollHeight, clientHeight, bottomGap,
    paddingTopPx: s.paddingTopPx, paddingBottomPx: s.paddingBottomPx, footerTopRel,
    lastRowBottomRel: rows.at(-1)?.bottom ?? null, isLoading: s.isLoading,
    isStreaming: s.isStreaming, showStatus, viewportPhase: 'renderable',
    visibilityStyle: s.visibilityStyle, mountedItemIndicesRange: min <= max ? [min, max] : [],
  };
}
