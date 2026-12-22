import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { CloseIcon } from '@/components/icons';
import type { WorkspaceFileService } from '@/hooks/useWorkspaceFileService';
import { resolveFileActionTarget } from '@/utils/workspaceFileLinks';

export default function AttachmentQuickLook({ name, src, path, fileService, onClose }: {
  name: string;
  src?: string;
  path?: string;
  fileService: WorkspaceFileService;
  onClose: () => void;
}) {
  const { t } = useTranslation('chat');
  const dialog = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState<string>();
  const [image, setImage] = useState(src);
  const [failed, setFailed] = useState(false);

  // Close while the dialog is still connected so the browser restores focus.
  useLayoutEffect(() => {
    const element = dialog.current!;
    if (typeof element.showModal !== 'function') {
      element.open = true;
      return;
    }
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    let revoke: (() => void) | undefined;
    async function load(file: string) {
      const target = resolveFileActionTarget(file, fileService.workspacePath);
      const local = target?.scope === 'local';
      const resolved = target?.path ?? file;
      if (/\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file)) {
        const handle = local
          ? await fileService.readLocalFileAsBlobUrl({ fullPath: resolved, workspace: fileService.workspacePath })
          : await fileService.readFileAsBlobUrl({ path: resolved });
        if (cancelled) return handle.revoke();
        revoke = handle.revoke;
        setImage(handle.blobUrl);
      } else {
        const result = local
          ? await fileService.readLocalPreview({ fullPath: resolved, workspace: fileService.workspacePath })
          : await fileService.readPreview({ path: resolved });
        if (!cancelled) setText(result.content);
      }
    }
    void load(path).catch(() => { if (!cancelled) setFailed(true); });
    return () => {
      cancelled = true;
      revoke?.();
    };
  }, [fileService, path]);

  function dismiss() {
    dialog.current?.close?.();
    onClose();
  }

  return createPortal(
    <dialog
      ref={dialog}
      aria-label={name}
      className="m-auto max-h-[90dvh] max-w-[90vw] rounded-[var(--radius-panel)] bg-[var(--paper-elevated)] p-0 text-[var(--ink)] shadow-xl backdrop:bg-black/35"
      onCancel={dismiss}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        }
      }}
      onClick={event => {
        event.stopPropagation();
        if (event.target === event.currentTarget) dismiss();
      }}
    >
      <div className="p-4">
        <header className="mb-3 flex items-center justify-between gap-3 text-sm">
          <span className="truncate">{name}</span>
          <button type="button" className="shrink-0 rounded-full p-1 hover:bg-[var(--hover-bg)]" aria-label={t('common:actions.close')} onClick={dismiss}>
            <CloseIcon className="size-4" />
          </button>
        </header>
        {failed ? t('workspaceFiles.directory.toasts.previewFailed') : image ? (
          <img className="mx-auto max-h-[72dvh] max-w-full object-contain" src={image} alt={name} onError={() => setFailed(true)} />
        ) : (
          <pre tabIndex={0} className="max-h-[70dvh] w-[min(72ch,78vw)] overflow-auto whitespace-pre-wrap break-words font-mono text-sm leading-relaxed">{text}</pre>
        )}
      </div>
    </dialog>,
    document.body,
  );
}
