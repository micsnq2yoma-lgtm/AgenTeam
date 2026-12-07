import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  AvatarCropDialog,
  CROP_CIRCLE_DIAMETER,
  clampCropOffset,
  computeBaseScale,
} from './AvatarCropDialog';

function mockImagePrototype(props: { complete: boolean; naturalWidth: number; naturalHeight: number }) {
  const completeSpy = vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(props.complete);
  const widthSpy = vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(props.naturalWidth);
  const heightSpy = vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(props.naturalHeight);
  return {
    update(next: { complete: boolean; naturalWidth: number; naturalHeight: number }) {
      completeSpy.mockReturnValue(next.complete);
      widthSpy.mockReturnValue(next.naturalWidth);
      heightSpy.mockReturnValue(next.naturalHeight);
    },
    restore() {
      completeSpy.mockRestore();
      widthSpy.mockRestore();
      heightSpy.mockRestore();
    },
  };
}

describe('AvatarCropDialog', () => {
  let restoreImgMock: (() => void) | null = null;

  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  afterEach(() => {
    restoreImgMock?.();
    restoreImgMock = null;
    vi.restoreAllMocks();
  });

  it('preserves 3:4 portrait aspect ratio, renders both live previews, enables Apply, clamps horizontal pan, and confirms when image is already complete on mount without firing onLoad', async () => {
    const imgMock = mockImagePrototype({ complete: true, naturalWidth: 900, naturalHeight: 1200 });
    restoreImgMock = () => imgMock.restore();

    const drawImage = vi.fn();
    const ctx = {
      imageSmoothingEnabled: false,
      imageSmoothingQuality: 'low',
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      drawImage,
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb, mime) => {
      cb(new Blob(['fake-avatar'], { type: mime ?? 'image/webp' }));
    });

    const onConfirm = vi.fn();
    render(
      <AvatarCropDialog
        imageSrc="data:image/jpeg;base64,portrait3x4"
        onCancel={vi.fn()}
        onRepick={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    const cropImg = document.querySelector<HTMLImageElement>('[data-avatar-crop-image]')!;
    expect(cropImg).toBeInTheDocument();
    expect(cropImg).not.toHaveClass('opacity-0');
    expect(cropImg.style.width).toBe('900px');
    expect(cropImg.style.height).toBe('1200px');

    // Both live preview circles (profile card 58px & sidebar 32px) render their <img>.
    const cardPreview = document.querySelector('[data-avatar-crop-preview-circle="58"] img');
    const sidebarPreview = document.querySelector('[data-avatar-crop-preview-circle="32"] img');
    expect(cardPreview).toBeInTheDocument();
    expect(sidebarPreview).toBeInTheDocument();

    // Apply button is immediately enabled without needing another onLoad event.
    const applyBtn = screen.getByRole('button', { name: '使用此头像' });
    expect(applyBtn).toBeEnabled();

    // Dragging diagonally on a 3:4 portrait at zoom=1 pans vertically while clamping x to 0.
    const viewport = document.querySelector<HTMLElement>('[data-avatar-crop-viewport]')!;
    fireEvent.pointerDown(viewport, { pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(viewport, { pointerId: 1, clientX: 140, clientY: 125 });
    fireEvent.pointerUp(viewport, { pointerId: 1 });

    expect(cropImg.style.transform).toContain('translate(0px, 25px)');

    // Clicking Apply exports and invokes onConfirm with a data URL.
    fireEvent.click(applyBtn);
    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledTimes(1);
    });
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(onConfirm.mock.calls[0]![0]).toMatch(/^data:image\/webp;base64,/);
  });

  it('preserves 16:9 landscape aspect ratio and allows horizontal panning while clamping y to 0', () => {
    const imgMock = mockImagePrototype({ complete: true, naturalWidth: 1600, naturalHeight: 900 });
    restoreImgMock = () => imgMock.restore();

    render(
      <AvatarCropDialog
        imageSrc="data:image/jpeg;base64,landscape16x9"
        onCancel={vi.fn()}
        onRepick={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    const cropImg = document.querySelector<HTMLImageElement>('[data-avatar-crop-image]')!;
    expect(cropImg.style.width).toBe('1600px');
    expect(cropImg.style.height).toBe('900px');
    expect(screen.getByRole('button', { name: '使用此头像' })).toBeEnabled();

    const viewport = document.querySelector<HTMLElement>('[data-avatar-crop-viewport]')!;
    fireEvent.pointerDown(viewport, { pointerId: 2, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(viewport, { pointerId: 2, clientX: 145, clientY: 130 });
    fireEvent.pointerUp(viewport, { pointerId: 2 });

    expect(cropImg.style.transform).toContain('translate(45px, 0px)');
  });

  it('hides unmeasured image without 1:1 squashing until load, handles repick to a new cached image, and reports decode error', () => {
    const imgMock = mockImagePrototype({ complete: false, naturalWidth: 0, naturalHeight: 0 });
    restoreImgMock = () => imgMock.restore();

    const onLoadError = vi.fn();
    const { rerender } = render(
      <AvatarCropDialog
        imageSrc="data:image/png;base64,pending"
        onCancel={vi.fn()}
        onRepick={vi.fn()}
        onLoadError={onLoadError}
        onConfirm={vi.fn()}
      />,
    );

    const cropImg = document.querySelector<HTMLImageElement>('[data-avatar-crop-image]')!;
    // Before natural dimensions arrive, image stays hidden without forced 196x196 square styling.
    expect(cropImg).toHaveClass('opacity-0');
    expect(cropImg.style.width).toBe('');
    expect(cropImg.style.height).toBe('');
    expect(screen.getByRole('button', { name: '使用此头像' })).toBeDisabled();

    // Simulate async load completing for a 600x900 image.
    imgMock.update({ complete: true, naturalWidth: 600, naturalHeight: 900 });
    fireEvent.load(cropImg);
    expect(cropImg).not.toHaveClass('opacity-0');
    expect(cropImg.style.width).toBe('600px');
    expect(cropImg.style.height).toBe('900px');
    expect(screen.getByRole('button', { name: '使用此头像' })).toBeEnabled();

    // Repick to a different synchronously decoded 1200x800 image.
    imgMock.update({ complete: true, naturalWidth: 1200, naturalHeight: 800 });
    rerender(
      <AvatarCropDialog
        imageSrc="data:image/jpeg;base64,repicked"
        onCancel={vi.fn()}
        onRepick={vi.fn()}
        onLoadError={onLoadError}
        onConfirm={vi.fn()}
      />,
    );
    expect(cropImg.style.width).toBe('1200px');
    expect(cropImg.style.height).toBe('800px');
    expect(screen.getByRole('button', { name: '使用此头像' })).toBeEnabled();

    // Decode error clears natural dimensions and notifies caller.
    fireEvent.error(cropImg);
    expect(onLoadError).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '使用此头像' })).toBeDisabled();
  });

  it('computes cover base scale and clamped offsets cleanly for portrait and landscape images', () => {
    const portraitScale = computeBaseScale({ width: 900, height: 1200 }, 0, CROP_CIRCLE_DIAMETER);
    expect(portraitScale).toBeCloseTo(CROP_CIRCLE_DIAMETER / 900);
    const portraitClamped = clampCropOffset({ x: 50, y: 500 }, { width: 900, height: 1200 }, 1, 0);
    expect(portraitClamped.x).toBe(0);
    expect(portraitClamped.y).toBeCloseTo((1200 * portraitScale - CROP_CIRCLE_DIAMETER) / 2);
  });
});
