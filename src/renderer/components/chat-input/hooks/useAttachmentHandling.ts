import { WORKSPACE_FILES_DIR, WORKSPACE_FILES_GITIGNORE_PATTERN } from '../../../../shared/workspaceFilesDir';
import { open } from '@tauri-apps/plugin-dialog';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import type { Provider } from '@/config/types';
import { modelSupportsModality } from '@/config/services/providerService';
import { isTauriEnvironment } from '@/utils/browserMock';
import { renameIfBareClipboardImage } from '@/utils/clipboardImage';
import { isDebugMode } from '@/utils/debug';
import { resolveAttachmentUrl } from '@/utils/attachmentUrl';
import { ALLOWED_IMAGE_MIME_TYPES, isChatImageFile, isImageMimeType } from '@/../shared/fileTypes';
import type { FileReferenceUndoAction } from '@/hooks/useUndoStack';
import { normalizeWorkspacePathIdentity } from '@/../shared/workspacePath';

import type { ImageAttachment } from '../types';
import { MAX_IMAGES, MAX_IMAGE_SIZE } from '../constants';
import { formatFileReferenceToken, type FileMentionKind } from '../fileMentions';

interface PreparedImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  relativePath: string;
}

interface WorkspaceCopyResult {
  success: boolean;
  copiedFiles?: Array<{ targetPath: string }>;
}

interface AttachmentFileService {
  isAvailable: boolean;
  importBase64Files(input: {
    files: Array<{ name: string; content: string }>;
    targetDir: string;
  }): Promise<{ success: boolean; files?: string[] }>;
  addGitignore(input: { pattern: string }): Promise<unknown>;
  prepareUserImageAttachments(input: {
    sessionId: string;
    paths: string[];
  }): Promise<{
    attachments: PreparedImageAttachment[];
    errors: Array<{ code?: string; path: string }>;
  }>;
  copyPaths(input: {
    sourcePaths: string[];
    targetDir: string;
    autoRename: boolean;
  }): Promise<WorkspaceCopyResult>;
}

interface AttachmentUndoStack {
  generateBatchId: () => string;
  push: (action: FileReferenceUndoAction) => void;
}

interface AttachmentToast {
  warning: (message: string) => void;
  error: (message: string) => void;
  info: (message: string) => void;
  success: (message: string) => void;
}

interface AttachmentImportScope {
  workspaceIdentity: string;
}

interface UseAttachmentHandlingParams {
  fileService: AttachmentFileService;
  workspacePath?: string | null;
  provider?: Provider | null;
  currentModelId?: string | null;
  isExternalRuntime: boolean;
  attachmentSessionId?: string | null;
  inputValueRef: MutableRefObject<string>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  toastRef: MutableRefObject<AttachmentToast>;
  undoStack: AttachmentUndoStack;
  setInputValue: Dispatch<SetStateAction<string>>;
  setShowPlusMenu: Dispatch<SetStateAction<boolean>>;
  notifyUnsupportedImageFallback: () => void;
  onWorkspaceRefresh?: () => void;
  /** Report explicitly inserted file/folder references so the composer can distinguish folders accurately. */
  onReferencesInserted?: (entries: Array<{ path: string; kind: FileMentionKind }>) => void;
  /** Focus textarea, reveal caret in viewport, and sync highlight backdrop after programmatic insertion. */
  onCaretMoved?: (caretPos: number, options?: { respectExternalFocus?: boolean }) => void;
  /** Unsent images restored from the composer draft when the input remounts. */
  initialImages?: readonly ImageAttachment[];
}

export function useAttachmentHandling({
  fileService,
  workspacePath,
  provider,
  currentModelId,
  isExternalRuntime,
  attachmentSessionId,
  inputValueRef,
  textareaRef,
  fileInputRef,
  toastRef,
  undoStack,
  setInputValue,
  setShowPlusMenu,
  notifyUnsupportedImageFallback,
  onWorkspaceRefresh,
  onReferencesInserted,
  onCaretMoved,
  initialImages,
}: UseAttachmentHandlingParams) {
  const { t } = useTranslation('chat');
  const [images, setImageState] = useState<ImageAttachment[]>(() => (initialImages ? [...initialImages] : []));
  const imageCountRef = useRef(initialImages?.length ?? 0);
  const mountedRef = useRef(true);
  const activeReadersRef = useRef<Set<FileReader>>(new Set());
  const workspaceIdentity = normalizeWorkspacePathIdentity(workspacePath ?? '');
  const currentImportScopeRef = useRef<AttachmentImportScope>({ workspaceIdentity });

  useLayoutEffect(() => {
    if (currentImportScopeRef.current.workspaceIdentity === workspaceIdentity) return;
    currentImportScopeRef.current = { workspaceIdentity };
    // FileReader has no AbortSignal. Abort reads owned by the previous workspace
    // so a paste/drop cannot finish into the newly selected workspace draft.
    for (const reader of activeReadersRef.current) {
      if (reader.readyState === FileReader.LOADING) {
        reader.abort();
      }
    }
  }, [workspaceIdentity]);

  useEffect(
    () => {
      mountedRef.current = true;
      const activeReaders = activeReadersRef.current;
      return () => {
        mountedRef.current = false;
        for (const reader of activeReaders) {
          if (reader.readyState === FileReader.LOADING) {
            reader.abort();
          }
        }
        activeReaders.clear();
      };
    },
    [],
  );

  const forgetReader = useCallback((reader: FileReader) => {
    activeReadersRef.current.delete(reader);
  }, []);

  const isImportScopeCurrent = useCallback((scope: AttachmentImportScope) => {
    return mountedRef.current && currentImportScopeRef.current === scope;
  }, []);

  const setImages = useCallback<Dispatch<SetStateAction<ImageAttachment[]>>>((next) => {
    if (typeof next === 'function') {
      setImageState((prev) => {
        const resolved = next(prev);
        imageCountRef.current = resolved.length;
        return resolved;
      });
      return;
    }
    imageCountRef.current = next.length;
    setImageState(next);
  }, []);

  const reserveImageSlot = useCallback(() => {
    if (imageCountRef.current >= MAX_IMAGES) {
      toastRef.current.warning(t('input.attachments.maxImages', { count: MAX_IMAGES }));
      return false;
    }
    imageCountRef.current += 1;
    return true;
  }, [t, toastRef]);

  const insertReferenceText = useCallback((
    paths: string[],
    kind?: FileMentionKind,
  ): { insertPosition: number; leadingSpace: string; trailingSpace: string } => {
    const currentInput = inputValueRef.current;
    const cursorPos = Math.min(
      textareaRef.current?.selectionStart ?? currentInput.length,
      currentInput.length,
    );
    const references = paths.map(path => formatFileReferenceToken(path)).join(' ');

    const before = currentInput.slice(0, cursorPos);
    const after = currentInput.slice(cursorPos);
    const leadingSpace = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
    const trailingSpace = after.length > 0 && /^\s/.test(after) ? '' : ' ';
    const insertedText = `${leadingSpace}${references}${trailingSpace}`;
    const newValue = before + insertedText + after;

    if (kind && onReferencesInserted) {
      onReferencesInserted(paths.map(path => ({ path, kind })));
    }

    inputValueRef.current = newValue;
    setInputValue(newValue);

    // Restore focus, caret, scroll position, and mention backdrop sync after
    // React commits the new value and auto-resize finishes. Upload entry points
    // close the plus menu or run behind a native picker, so the caret can end up
    // on <body> or out of the overflowing textarea viewport until the next keystroke.
    const nextCaret = cursorPos + insertedText.length;
    if (onCaretMoved) {
      onCaretMoved(nextCaret, { respectExternalFocus: true });
    } else if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (!textarea) return;
        const active = document.activeElement;
        if (active !== textarea && active !== document.body && active !== null) return;
        textarea.focus();
        textarea.setSelectionRange(nextCaret, nextCaret);
        if (textarea.scrollHeight > textarea.clientHeight && nextCaret >= textarea.value.length) {
          textarea.scrollTop = textarea.scrollHeight;
        }
      });
    }

    return { insertPosition: cursorPos, leadingSpace, trailingSpace };
  }, [inputValueRef, onCaretMoved, onReferencesInserted, setInputValue, textareaRef]);

  const addImage = useCallback((file: File, importScope: AttachmentImportScope) => {
    if (!ALLOWED_IMAGE_MIME_TYPES.includes(file.type)) {
      toastRef.current.warning(t('input.attachments.unsupportedImageType'));
      return;
    }
    if (file.size > MAX_IMAGE_SIZE) {
      toastRef.current.warning(t('input.attachments.imageTooLarge'));
      return;
    }

    const reader = new FileReader();
    activeReadersRef.current.add(reader);
    reader.onload = (e) => {
      forgetReader(reader);
      if (!isImportScopeCurrent(importScope)) return;
      const dataUrl = e.target?.result as string;
      if (!reserveImageSlot()) return;
      setImageState((prev) => [
        ...prev,
        {
          id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
          file,
          preview: dataUrl,
          source: 'inline_base64',
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
        },
      ]);
    };
    reader.onerror = () => forgetReader(reader);
    reader.onabort = () => forgetReader(reader);
    reader.readAsDataURL(file);
  }, [forgetReader, isImportScopeCurrent, reserveImageSlot, toastRef, t]);

  const addPreparedImageAttachment = useCallback((attachment: PreparedImageAttachment) => {
    const preview = resolveAttachmentUrl({ relativePath: attachment.relativePath });
    if (!preview) {
      toastRef.current.warning(t('input.attachments.previewFailed', { name: attachment.name }));
      return;
    }
    if (!reserveImageSlot()) return;
    setImageState((prev) => [
      ...prev,
      {
        id: attachment.id,
        file: new File([], attachment.name, { type: attachment.mimeType }),
        preview,
        source: 'attachment_ref',
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        relativePath: attachment.relativePath,
      },
    ]);
  }, [reserveImageSlot, toastRef, t]);

  const removeImage = useCallback((id: string) => {
    setImages((prev) => prev.filter((img) => img.id !== id));
  }, [setImages]);

  const fileToBase64 = useCallback((file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      activeReadersRef.current.add(reader);
      reader.onload = () => {
        forgetReader(reader);
        if (!mountedRef.current) {
          reject(new Error('read cancelled'));
          return;
        }
        const result = reader.result as string;
        const base64 = result.split(',')[1];
        resolve(base64);
      };
      reader.onerror = () => {
        forgetReader(reader);
        reject(reader.error ?? new Error('file read failed'));
      };
      reader.onabort = () => {
        forgetReader(reader);
        reject(new Error('read cancelled'));
      };
      reader.readAsDataURL(file);
    });
  }, [forgetReader]);

  const processDroppedFiles = useCallback(async (files: File[]) => {
    const importScope = currentImportScopeRef.current;
    if (isDebugMode()) {
      console.log('[SimpleChatInput] processDroppedFiles called with', files.length, 'files:', files.map(f => f.name));
    }

    const imageFiles: File[] = [];
    const otherFiles: File[] = [];

    for (const file of files) {
      if (isChatImageFile(file.name) || isImageMimeType(file.type)) {
        imageFiles.push(file);
      } else {
        otherFiles.push(file);
      }
    }

    const userIntendedFileCount = otherFiles.length;

    const oversizedImageFiles = imageFiles.filter((file) => file.size > MAX_IMAGE_SIZE);
    if (oversizedImageFiles.length > 0) {
      toastRef.current.warning(
        oversizedImageFiles.length === 1
          ? t('input.attachments.oversizedImageAsFile')
          : t('input.attachments.oversizedImagesAsFile', { count: oversizedImageFiles.length }),
      );
      for (const img of oversizedImageFiles) {
        const idx = imageFiles.indexOf(img);
        if (idx >= 0) imageFiles.splice(idx, 1);
      }
    }

    const fallbackImagesToFiles =
      imageFiles.length > 0 &&
      !isExternalRuntime &&
      !modelSupportsModality(provider, currentModelId, 'image');

    if (fallbackImagesToFiles) {
      notifyUnsupportedImageFallback();
      for (const img of imageFiles) {
        otherFiles.push(renameIfBareClipboardImage(img));
      }
      imageFiles.length = 0;
    }

    for (const file of imageFiles) {
      addImage(file, importScope);
    }

    if (otherFiles.length > 0) {
      if (!fileService.isAvailable) {
        console.error('[SimpleChatInput] workspace file service unavailable');
        toastRef.current.error(
          workspacePath
            ? t('input.attachments.desktopRequiredForUpload')
            : t('input.attachments.selectWorkspaceForUpload'),
        );
        return;
      }
      try {
        const base64Files = await Promise.all(
          otherFiles.map(async (file) => ({
            name: file.name,
            content: await fileToBase64(file),
          }))
        );
        if (!isImportScopeCurrent(importScope)) return;

        const result = await fileService.importBase64Files({
          files: base64Files,
          targetDir: WORKSPACE_FILES_DIR,
        });
        if (!isImportScopeCurrent(importScope)) return;

        if (!result.success || !result.files || result.files.length === 0) {
          throw new Error(t('input.attachments.uploadFailed'));
        }

        try {
          await fileService.addGitignore({ pattern: WORKSPACE_FILES_GITIGNORE_PATTERN });
        } catch {
          // Non-fatal, continue silently.
        }

        if (!isImportScopeCurrent(importScope)) return;
        const importedFiles = result.files;
        const { insertPosition, leadingSpace, trailingSpace } = insertReferenceText(importedFiles, 'file');

        const batchId = undoStack.generateBatchId();

        importedFiles.forEach((filePath, idx) => {
          const prefix = idx === 0 ? leadingSpace : '';
          const suffix = idx < importedFiles.length - 1 ? ' ' : trailingSpace;
          undoStack.push({
            type: 'file-reference',
            batchId,
            insertedText: `${prefix}${formatFileReferenceToken(filePath)}${suffix}`,
            insertPosition,
            copiedFilePath: filePath,
          });
        });

        if (userIntendedFileCount > 0) {
          toastRef.current.success(t('input.attachments.filesAdded', { count: userIntendedFileCount }));
        }

        onWorkspaceRefresh?.();
      } catch (err) {
        if (!isImportScopeCurrent(importScope)) return;
        console.error('[SimpleChatInput] File upload error:', err);
        toastRef.current.error(err instanceof Error ? err.message : t('input.attachments.fileUploadFailed'));
      }
    }
  }, [fileService, workspacePath, addImage, undoStack, fileToBase64, isImportScopeCurrent, notifyUnsupportedImageFallback, onWorkspaceRefresh, provider, currentModelId, isExternalRuntime, toastRef, insertReferenceText, t]);

  const processDroppedFilePaths = useCallback(async (paths: string[]) => {
    const importScope = currentImportScopeRef.current;
    if (isDebugMode()) {
      console.log('[SimpleChatInput] processDroppedFilePaths called with', paths.length, 'paths:', paths);
    }

    if (!fileService.isAvailable) {
      console.error('[SimpleChatInput] workspace file service unavailable for path drop');
      toastRef.current.error(
        workspacePath
          ? t('input.attachments.desktopRequiredForProcess')
          : t('input.attachments.selectWorkspaceForProcess'),
      );
      return;
    }

    const imagePaths: string[] = [];
    const otherPaths: string[] = [];

    for (const path of paths) {
      const filename = path.split(/[\\/]/).pop() || path;
      if (isChatImageFile(filename)) {
        imagePaths.push(path);
      } else {
        otherPaths.push(path);
      }
    }

    const fallbackImagesToFiles =
      imagePaths.length > 0 &&
      !isExternalRuntime &&
      !modelSupportsModality(provider, currentModelId, 'image');

    const userIntendedPathCount = otherPaths.length;

    if (fallbackImagesToFiles) {
      notifyUnsupportedImageFallback();
      otherPaths.push(...imagePaths);
      imagePaths.length = 0;
    }

    if (imagePaths.length > 0) {
      if (!attachmentSessionId) {
        toastRef.current.error(t('input.attachments.sessionNotReadyForImage'));
        return;
      }
      const pendingFileReferencePaths: string[] = [];
      let oversizedCount = 0;
      try {
        const prepared = await fileService.prepareUserImageAttachments({
          sessionId: attachmentSessionId,
          paths: imagePaths,
        });
        if (!isImportScopeCurrent(importScope)) return;
        for (const attachment of prepared.attachments) {
          addPreparedImageAttachment(attachment);
        }
        for (const err of prepared.errors) {
          if (err.code === 'too_large') {
            oversizedCount += 1;
          } else if (isDebugMode()) {
            console.warn('[SimpleChatInput] Failed to prepare image attachment, treating as file:', err);
          }
          pendingFileReferencePaths.push(err.path);
        }
      } catch (err) {
        if (!isImportScopeCurrent(importScope)) return;
        if (isDebugMode()) {
          console.warn('[SimpleChatInput] Failed to prepare image attachments, treating as regular files:', err);
        }
        pendingFileReferencePaths.push(...imagePaths);
      }

      if (oversizedCount > 0) {
        toastRef.current.info(
          oversizedCount === 1
            ? t('input.attachments.oversizedImageAddedAsReference')
            : t('input.attachments.oversizedImagesAddedAsReference', { count: oversizedCount }),
        );
      }
      otherPaths.push(...pendingFileReferencePaths);
      imagePaths.length = 0;
    }

    if (otherPaths.length > 0) {
      try {
        const result = await fileService.copyPaths({
          sourcePaths: otherPaths,
          targetDir: WORKSPACE_FILES_DIR,
          autoRename: true,
        });
        if (!isImportScopeCurrent(importScope)) return;

        if (!result.success) {
          throw new Error(t('input.attachments.copyFailed'));
        }

        const successfulCopies = result.copiedFiles || [];
        if (successfulCopies.length === 0) {
          throw new Error(t('input.attachments.noFilesCopied'));
        }

        try {
          await fileService.addGitignore({ pattern: WORKSPACE_FILES_GITIGNORE_PATTERN });
        } catch {
          // Non-fatal, continue silently.
        }

        if (!isImportScopeCurrent(importScope)) return;
        const { insertPosition, leadingSpace, trailingSpace } = insertReferenceText(
          successfulCopies.map(f => f.targetPath),
          'file',
        );

        const batchId = undoStack.generateBatchId();

        successfulCopies.forEach((file, idx) => {
          const prefix = idx === 0 ? leadingSpace : '';
          const suffix = idx < successfulCopies.length - 1 ? ' ' : trailingSpace;
          undoStack.push({
            type: 'file-reference',
            batchId,
            insertedText: `${prefix}${formatFileReferenceToken(file.targetPath)}${suffix}`,
            insertPosition,
            copiedFilePath: file.targetPath,
          });
        });

        if (userIntendedPathCount > 0) {
          if (successfulCopies.length < otherPaths.length) {
            toastRef.current.warning(t('input.attachments.filesAddedPartial', {
              successCount: successfulCopies.length,
              totalCount: otherPaths.length,
            }));
          } else {
            toastRef.current.success(t('input.attachments.filesAdded', { count: userIntendedPathCount }));
          }
        }

        onWorkspaceRefresh?.();
      } catch (err) {
        if (!isImportScopeCurrent(importScope)) return;
        console.error('[SimpleChatInput] Tauri file copy error:', err);
        toastRef.current.error(err instanceof Error ? err.message : t('input.attachments.fileCopyFailed'));
      }
    }
  }, [fileService, workspacePath, addPreparedImageAttachment, undoStack, isImportScopeCurrent, notifyUnsupportedImageFallback, onWorkspaceRefresh, provider, currentModelId, isExternalRuntime, attachmentSessionId, toastRef, insertReferenceText, t]);

  const handleUploadButtonClick = useCallback(async () => {
    setShowPlusMenu(false);
    if (isTauriEnvironment()) {
      try {
        const selected = await open({
          multiple: true,
          directory: false,
          title: t('input.attachments.pickFilesTitle'),
        });
        if (!mountedRef.current) return;
        const paths = Array.isArray(selected)
          ? selected.filter((path): path is string => typeof path === 'string')
          : (typeof selected === 'string' ? [selected] : []);
        if (paths.length > 0) {
          await processDroppedFilePaths(paths);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        console.error('[SimpleChatInput] File picker error:', err);
        toastRef.current.error(t('input.attachments.pickFilesFailed'));
      }
      return;
    }
    fileInputRef.current?.click();
  }, [processDroppedFilePaths, setShowPlusMenu, fileInputRef, toastRef, t]);

  /**
   * Reference a folder in place: the message carries its absolute path so the
   * Agent reads it where it lives. Nothing is copied into the project, so a
   * large folder costs nothing and the task stays in its current project.
   */
  const handleFolderButtonClick = useCallback(async () => {
    setShowPlusMenu(false);
    if (!isTauriEnvironment()) {
      toastRef.current.info(t('input.attachments.folderDesktopOnly'));
      return;
    }
    try {
      const selected = await open({
        multiple: false,
        directory: true,
        title: t('input.attachments.pickFolderTitle'),
      });
      if (!mountedRef.current || typeof selected !== 'string') return;
      insertReferenceText([selected], 'folder');
    } catch (err) {
      if (!mountedRef.current) return;
      console.error('[SimpleChatInput] Folder picker error:', err);
      toastRef.current.error(t('input.attachments.pickFolderFailed'));
    }
  }, [insertReferenceText, setShowPlusMenu, toastRef, t]);

  const handleFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      void processDroppedFiles(Array.from(files));
    }
    e.target.value = '';
    setShowPlusMenu(false);
  }, [processDroppedFiles, setShowPlusMenu]);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) {
      return;
    }

    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) {
          files.push(file);
        }
      }
    }

    if (files.length > 0) {
      if (isDebugMode()) {
        console.log('[SimpleChatInput] Processing', files.length, 'pasted files');
      }
      // Some sources (Word, Excel, WeChat, screenshot tools…) put a file/item
      // flavor on the clipboard *alongside* plain text. Cancelling the default
      // paste unconditionally dropped that text on the floor: the user pasted
      // a long body and only an attachment appeared. When the clipboard really
      // carries text, let the browser insert it and still attach the files.
      // With no text flavor (screenshots, copied files) keep cancelling so no
      // filename/URL string is pasted behind the attachment.
      const pastedText = typeof e.clipboardData?.getData === 'function'
        ? e.clipboardData.getData('text/plain')
        : '';
      if (!pastedText) {
        e.preventDefault();
      }
      void processDroppedFiles(files);
    }
  }, [processDroppedFiles]);

  return {
    images,
    setImages,
    removeImage,
    processDroppedFiles,
    processDroppedFilePaths,
    handleUploadButtonClick,
    handleFolderButtonClick,
    handleFileChange,
    handlePaste,
  };
}
