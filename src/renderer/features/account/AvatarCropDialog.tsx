import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import {
  CloseIcon,
  LoaderIcon,
  RefreshIcon,
  UndoIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from '@/components/icons';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { useCloseLayer } from '@/hooks/useCloseLayer';

export const CROP_VIEWPORT_SIZE = 264;
export const CROP_CIRCLE_DIAMETER = 196;
export const CROP_OUTPUT_SIZE = 256;
export const CROP_MIN_ZOOM = 1;
export const CROP_MAX_ZOOM = 3;

export interface CropOffset {
  x: number;
  y: number;
}

export interface NaturalSize {
  width: number;
  height: number;
}

/**
 * Effective image dimensions after applying 0 / 90 / 180 / 270 degree rotation.
 */
export function rotatedDimensions(natural: NaturalSize, rotationDeg: number): NaturalSize {
  const quarterTurns = ((Math.round(rotationDeg / 90) % 4) + 4) % 4;
  return quarterTurns % 2 === 1
    ? { width: natural.height, height: natural.width }
    : { width: natural.width, height: natural.height };
}

/**
 * Minimum scale so the rotated image fully covers the circular crop area at zoom = 1.0.
 */
export function computeBaseScale(
  natural: NaturalSize,
  rotationDeg: number,
  cropDiameter = CROP_CIRCLE_DIAMETER,
): number {
  const { width, height } = rotatedDimensions(natural, rotationDeg);
  if (width <= 0 || height <= 0) return 1;
  return Math.max(cropDiameter / width, cropDiameter / height);
}

/**
 * Clamp pan offset (in viewport px) so the image always covers the entire crop circle
 * with zero exposed background corners.
 */
export function clampCropOffset(
  offset: CropOffset,
  natural: NaturalSize,
  zoom: number,
  rotationDeg: number,
  cropDiameter = CROP_CIRCLE_DIAMETER,
): CropOffset {
  const baseScale = computeBaseScale(natural, rotationDeg, cropDiameter);
  const scale = baseScale * zoom;
  const { width, height } = rotatedDimensions(natural, rotationDeg);
  const halfW = (width * scale) / 2;
  const halfH = (height * scale) / 2;
  const halfCrop = cropDiameter / 2;
  const maxX = Math.max(0, halfW - halfCrop);
  const maxY = Math.max(0, halfH - halfCrop);
  return {
    x: Math.min(maxX, Math.max(-maxX, offset.x)),
    y: Math.min(maxY, Math.max(-maxY, offset.y)),
  };
}

function encodeCanvasToDataUrl(canvas: HTMLCanvasElement): Promise<string> {
  return new Promise((resolve, reject) => {
    const readBlob = (blob: Blob | null, fallbackMime?: string) => {
      if (!blob) {
        if (fallbackMime) {
          canvas.toBlob((fb) => readBlob(fb), fallbackMime, 0.9);
          return;
        }
        reject(new Error('canvas_encode_failed'));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          resolve(reader.result);
        } else {
          reject(new Error('canvas_read_failed'));
        }
      };
      reader.onerror = () => reject(new Error('canvas_read_failed'));
      reader.readAsDataURL(blob);
    };

    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob(
        (blob) => {
          // Prefer compact WebP when supported; fall back to JPEG q=0.9 if browser emits PNG.
          if (blob && blob.type === 'image/webp') {
            readBlob(blob);
          } else {
            canvas.toBlob((jpegBlob) => readBlob(jpegBlob), 'image/jpeg', 0.9);
          }
        },
        'image/webp',
        0.88,
      );
    } else {
      resolve(canvas.toDataURL('image/jpeg', 0.9));
    }
  });
}

function AvatarCropPreviewCircle({
  imageSrc,
  natural,
  zoom,
  rotation,
  offset,
  diameter,
  label,
}: {
  imageSrc: string;
  natural: NaturalSize;
  zoom: number;
  rotation: number;
  offset: CropOffset;
  diameter: number;
  label: string;
}) {
  const ratio = diameter / CROP_CIRCLE_DIAMETER;
  const baseScale = computeBaseScale(natural, rotation, CROP_CIRCLE_DIAMETER);
  const drawScale = baseScale * zoom * ratio;

  return (
    <div className="flex flex-col items-center gap-1.5">
      <div
        data-avatar-crop-preview-circle={diameter}
        className="relative overflow-hidden rounded-full border border-[var(--line)] bg-[var(--paper-inset)]"
        style={{ width: diameter, height: diameter }}
      >
        {natural.width > 0 && natural.height > 0 && (
          <img
            src={imageSrc}
            alt=""
            aria-hidden="true"
            draggable={false}
            className="pointer-events-none absolute left-1/2 top-1/2 max-w-none select-none"
            style={{
              width: natural.width,
              height: natural.height,
              transform: `translate(-50%, -50%) translate(${offset.x * ratio}px, ${offset.y * ratio}px) rotate(${rotation}deg) scale(${drawScale})`,
              transformOrigin: 'center center',
            }}
          />
        )}
      </div>
      <span className="text-xs text-[var(--ink-muted)]">{label}</span>
    </div>
  );
}

export interface AvatarCropDialogProps {
  imageSrc: string;
  saving?: boolean;
  onCancel: () => void;
  onRepick: () => void;
  onLoadError?: () => void;
  onConfirm: (base64DataUrl: string) => void | Promise<void>;
}

/** Circular avatar cropper with drag-to-pan, wheel/slider zoom, 90° rotate, and live dual previews. */
export function AvatarCropDialog({
  imageSrc,
  saving = false,
  onCancel,
  onRepick,
  onLoadError,
  onConfirm,
}: AvatarCropDialogProps) {
  const { t } = useTranslation('settings');
  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; origin: CropOffset } | null>(null);

  const [natural, setNatural] = useState<NaturalSize>({ width: 0, height: 0 });
  const [zoom, setZoom] = useState(CROP_MIN_ZOOM);
  const [rotation, setRotation] = useState(0);
  const [offset, setOffset] = useState<CropOffset>({ x: 0, y: 0 });
  const [exporting, setExporting] = useState(false);

  const busy = saving || exporting;

  useCloseLayer(() => {
    if (!busy) onCancel();
    return true;
  }, 320);

  // Reset transform whenever a new image is picked.
  // Data URLs and cached blob URLs can finish decoding synchronously before this
  // effect runs (firing onLoad first or setting img.complete = true immediately),
  // so read natural dimensions from the DOM node instead of blindly zeroing them.
  useLayoutEffect(() => {
    setZoom(CROP_MIN_ZOOM);
    setRotation(0);
    setOffset({ x: 0, y: 0 });
    const imgEl = imgRef.current;
    if (imgEl && imgEl.complete && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
      setNatural({ width: imgEl.naturalWidth, height: imgEl.naturalHeight });
    } else {
      setNatural({ width: 0, height: 0 });
    }
  }, [imageSrc]);

  const baseScale = useMemo(
    () => computeBaseScale(natural, rotation, CROP_CIRCLE_DIAMETER),
    [natural, rotation],
  );
  const effectiveScale = baseScale * zoom;

  const updateZoom = useCallback(
    (nextZoom: number) => {
      const clampedZoom = Math.min(CROP_MAX_ZOOM, Math.max(CROP_MIN_ZOOM, Number(nextZoom.toFixed(2))));
      setZoom(clampedZoom);
      setOffset((prev) => clampCropOffset(prev, natural, clampedZoom, rotation));
    },
    [natural, rotation],
  );

  const handleRotate = () => {
    const nextRot = (rotation + 90) % 360;
    setRotation(nextRot);
    setOffset((prev) => clampCropOffset(prev, natural, zoom, nextRot));
  };

  const handleReset = () => {
    setZoom(CROP_MIN_ZOOM);
    setRotation(0);
    setOffset({ x: 0, y: 0 });
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (busy || natural.width <= 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin: offset,
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    setOffset(
      clampCropOffset(
        { x: drag.origin.x + dx, y: drag.origin.y + dy },
        natural,
        zoom,
        rotation,
      ),
    );
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
    }
  };

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (busy || natural.width <= 0) return;
    event.preventDefault();
    const step = event.deltaY < 0 ? 0.1 : -0.1;
    updateZoom(zoom + step);
  };

  const handleConfirm = async () => {
    const imgEl = imgRef.current;
    if (busy || !imgEl || natural.width <= 0 || natural.height <= 0) return;
    setExporting(true);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = CROP_OUTPUT_SIZE;
      canvas.height = CROP_OUTPUT_SIZE;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('canvas_context_unavailable');
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      const outRatio = CROP_OUTPUT_SIZE / CROP_CIRCLE_DIAMETER;
      ctx.save();
      ctx.translate(
        CROP_OUTPUT_SIZE / 2 + offset.x * outRatio,
        CROP_OUTPUT_SIZE / 2 + offset.y * outRatio,
      );
      ctx.rotate((rotation * Math.PI) / 180);
      const drawW = natural.width * effectiveScale * outRatio;
      const drawH = natural.height * effectiveScale * outRatio;
      ctx.drawImage(imgEl, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.restore();

      const dataUrl = await encodeCanvasToDataUrl(canvas);
      await onConfirm(dataUrl);
    } finally {
      setExporting(false);
    }
  };

  return createPortal(
    <OverlayBackdrop onClose={busy ? undefined : onCancel} className="z-[320] px-4">
      <div
        className="glass-panel w-full max-w-[520px] overflow-hidden"
        role="dialog"
        aria-modal="true"
        aria-label={t('account.avatarCrop.title')}
      >
        <div className="flex items-center justify-between border-b border-[var(--line)] px-5 py-3.5">
          <div className="text-base font-semibold text-[var(--ink)]">{t('account.avatarCrop.title')}</div>
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            aria-label={t('account.close')}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>

        <div className="grid grid-cols-[264px_minmax(0,1fr)] gap-5 px-5 py-5 max-sm:grid-cols-1">
          {/* Interactive dark crop viewport */}
          <div
            data-avatar-crop-viewport
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onWheel={handleWheel}
            className="relative mx-auto cursor-grab select-none overflow-hidden rounded-xl bg-[#181B20] touch-none active:cursor-grabbing"
            style={{ width: CROP_VIEWPORT_SIZE, height: CROP_VIEWPORT_SIZE }}
          >
            <img
              ref={imgRef}
              data-avatar-crop-image
              src={imageSrc}
              alt=""
              draggable={false}
              onLoad={(event) => {
                const target = event.currentTarget;
                if (target.naturalWidth > 0 && target.naturalHeight > 0) {
                  setNatural({ width: target.naturalWidth, height: target.naturalHeight });
                  setOffset({ x: 0, y: 0 });
                }
              }}
              onError={() => {
                setNatural({ width: 0, height: 0 });
                onLoadError?.();
              }}
              className={`pointer-events-none absolute left-1/2 top-1/2 max-w-none select-none ${
                natural.width > 0 && natural.height > 0 ? '' : 'opacity-0'
              }`}
              style={
                natural.width > 0 && natural.height > 0
                  ? {
                      width: natural.width,
                      height: natural.height,
                      transform: `translate(-50%, -50%) translate(${offset.x}px, ${offset.y}px) rotate(${rotation}deg) scale(${effectiveScale})`,
                      transformOrigin: 'center center',
                    }
                  : undefined
              }
            />

            {/* Circular cutout mask + rule-of-thirds guides */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-full border border-white/85"
              style={{
                width: CROP_CIRCLE_DIAMETER,
                height: CROP_CIRCLE_DIAMETER,
                boxShadow: '0 0 0 9999px rgba(10, 12, 16, 0.56)',
              }}
            >
              <span className="absolute inset-x-0 top-1/3 h-px bg-white/20" />
              <span className="absolute inset-x-0 top-2/3 h-px bg-white/20" />
              <span className="absolute inset-y-0 left-1/3 w-px bg-white/20" />
              <span className="absolute inset-y-0 left-2/3 w-px bg-white/20" />
            </div>
          </div>

          {/* Right rail: live previews + zoom slider + rotate/reset */}
          <div className="flex flex-col justify-between gap-4">
            <div className="rounded-xl border border-[var(--line)] bg-[var(--paper-inset)]/55 p-3.5">
              <div className="mb-3 text-xs font-medium text-[var(--ink-muted)]">
                {t('account.avatarCrop.livePreview')}
              </div>
              <div className="flex items-end justify-around gap-3">
                <AvatarCropPreviewCircle
                  imageSrc={imageSrc}
                  natural={natural}
                  zoom={zoom}
                  rotation={rotation}
                  offset={offset}
                  diameter={58}
                  label={t('account.avatarCrop.previewCard')}
                />
                <AvatarCropPreviewCircle
                  imageSrc={imageSrc}
                  natural={natural}
                  zoom={zoom}
                  rotation={rotation}
                  offset={offset}
                  diameter={32}
                  label={t('account.avatarCrop.previewSidebar')}
                />
              </div>
            </div>

            <div className="space-y-3">
              <div>
                <div className="mb-1.5 flex items-center justify-between text-xs">
                  <span className="font-medium text-[var(--ink-secondary)]">
                    {t('account.avatarCrop.zoom')}
                  </span>
                  <span className="font-mono text-[var(--accent)]" data-avatar-crop-zoom-value>
                    {zoom.toFixed(2)}×
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy || zoom <= CROP_MIN_ZOOM}
                    onClick={() => updateZoom(zoom - 0.15)}
                    aria-label={t('account.avatarCrop.zoomOut')}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-40"
                  >
                    <ZoomOutIcon className="h-3.5 w-3.5" />
                  </button>
                  <input
                    type="range"
                    aria-label={t('account.avatarCrop.zoom')}
                    min={CROP_MIN_ZOOM}
                    max={CROP_MAX_ZOOM}
                    step={0.01}
                    value={zoom}
                    disabled={busy}
                    onChange={(event) => updateZoom(Number(event.target.value))}
                    className="h-1.5 flex-1 cursor-pointer accent-[var(--accent)]"
                  />
                  <button
                    type="button"
                    disabled={busy || zoom >= CROP_MAX_ZOOM}
                    onClick={() => updateZoom(zoom + 0.15)}
                    aria-label={t('account.avatarCrop.zoomIn')}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-40"
                  >
                    <ZoomInIcon className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleRotate}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1.5 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:opacity-50"
                >
                  <RefreshIcon className="h-3.5 w-3.5" />
                  {t('account.avatarCrop.rotate')}
                </button>
                <button
                  type="button"
                  disabled={busy || (zoom === CROP_MIN_ZOOM && rotation === 0 && offset.x === 0 && offset.y === 0)}
                  onClick={handleReset}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1.5 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:opacity-50"
                >
                  <UndoIcon className="h-3.5 w-3.5" />
                  {t('account.avatarCrop.reset')}
                </button>
              </div>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-[var(--line)] px-5 py-3">
          <button
            type="button"
            disabled={busy}
            onClick={onRepick}
            className="text-sm font-medium text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink)] disabled:opacity-50"
          >
            {t('account.avatarCrop.repick')}
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={onCancel}
              className="rounded-full bg-[var(--button-secondary-bg)] px-4 py-1.5 text-sm font-semibold text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-50"
            >
              {t('account.avatarCrop.cancel')}
            </button>
            <button
              type="button"
              disabled={busy || natural.width <= 0}
              onClick={() => void handleConfirm()}
              className="inline-flex items-center gap-1.5 rounded-full bg-[var(--button-primary-bg)] px-4 py-1.5 text-sm font-semibold text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
            >
              {busy && <LoaderIcon className="h-3.5 w-3.5 animate-spin" />}
              {t('account.avatarCrop.apply')}
            </button>
          </div>
        </div>
      </div>
    </OverlayBackdrop>,
    document.body,
  );
}
