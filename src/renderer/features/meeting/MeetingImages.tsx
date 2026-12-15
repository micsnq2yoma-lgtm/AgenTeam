import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

import AttachmentPreviewList, { type AttachmentPreviewItem } from '@/components/AttachmentPreviewList';
import { MAX_IMAGES, MAX_IMAGE_SIZE } from '@/components/chat-input/constants';
import { useImagePreview } from '@/context/ImagePreviewContext';
import { useTabActive } from '@/context/TabContext';
import { useFileDropZone } from '@/hooks/useFileDropZone';
import { useTauriFileDrop } from '@/hooks/useTauriFileDrop';
import { useWorkspaceFileService } from '@/hooks/useWorkspaceFileService';
import { isChatImageFile, isImageMimeType } from '../../../shared/fileTypes';
import type { MeetingImage } from '../../../shared/types/meeting';

export function imagePreview(image: MeetingImage): AttachmentPreviewItem {
  return {
    id: image.id, name: image.name, isImage: true,
    size: Math.floor(image.data.replace(/=+$/, '').length * 3 / 4),
    previewUrl: `data:${image.mimeType};base64,${image.data}`,
  };
}

export function MeetingImages({ attachments, onRemove }: {
  attachments: AttachmentPreviewItem[];
  onRemove?: (id: string) => void;
}) {
  const { openPreview } = useImagePreview();
  return <AttachmentPreviewList attachments={attachments} compact={!onRemove} onRemove={onRemove} onPreview={openPreview} />;
}

function readImage(file: File): Promise<MeetingImage> {
  return new Promise((resolve, reject) => {
    if (!isImageMimeType(file.type) || !file.size || file.size > MAX_IMAGE_SIZE) {
      reject(new Error('请选择不超过 10 MB 的 PNG、JPEG、GIF 或 WebP 图片'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve({
      id: crypto.randomUUID(), name: file.name || 'image.png', mimeType: file.type,
      data: String(reader.result).split(',')[1]!,
    });
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
}

export function useMeetingImages(
  initial: MeetingImage[] | undefined, wrapper: RefObject<HTMLDivElement | null>, sending: boolean,
) {
  const [images, setImages] = useState<MeetingImage[]>(initial ?? []);
  const [reading, setReading] = useState(false);
  const [imageError, setImageError] = useState('');
  const busy = useRef(false);
  const active = useTabActive();
  const { readPathsAsBase64 } = useWorkspaceFileService(null);

  const add = useCallback(async (count: number, load: () => Promise<MeetingImage[]>) => {
    if (!count || sending || busy.current) return;
    if (images.length + count > MAX_IMAGES) {
      setImageError(`最多添加 ${MAX_IMAGES} 张图片`);
      return;
    }
    busy.current = true;
    setReading(true);
    setImageError('');
    try {
      const loaded = await load();
      setImages(prev => [...prev, ...loaded]);
    } catch (error) {
      setImageError(error instanceof Error ? error.message : '图片读取失败');
    } finally {
      busy.current = false;
      setReading(false);
    }
  }, [images.length, sending]);

  const addFiles = (files: File[]) => void add(files.length, () => Promise.all(files.map(readImage)));
  const { dragHandlers, isDragActive } = useFileDropZone({ onFilesDropped: addFiles });
  const { registerZone, unregisterZone, activeZoneId } = useTauriFileDrop({ enabled: active && !sending });
  useEffect(() => {
    registerZone('meeting', wrapper.current, paths => {
      void add(paths.length, async () => {
        if (!paths.every(isChatImageFile)) throw new Error('请选择图片文件');
        const { files } = await readPathsAsBase64({ paths });
        if (files.length !== paths.length) throw new Error('图片读取失败');
        return files.map(({ name, mimeType, data, error }) => {
          const image = { id: crypto.randomUUID(), name, mimeType, data };
          if (error || !data || !isImageMimeType(mimeType) || imagePreview(image).size > MAX_IMAGE_SIZE) {
            throw new Error('请选择不超过 10 MB 的图片');
          }
          return image;
        });
      });
    });
    return () => unregisterZone('meeting');
  }, [add, readPathsAsBase64, registerZone, unregisterZone, wrapper]);

  return { images, setImages, reading, imageError, addFiles, dragHandlers, dragging: isDragActive || activeZoneId === 'meeting' };
}
