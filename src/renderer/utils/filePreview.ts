import type { WorkspaceFileService } from '@/hooks/useWorkspaceFileService';
import type { FilePreviewTarget } from '@/types/filePreview';
import { isHtmlFile } from '@/utils/htmlPreviewSandbox';
import { getRichDocKind, type RichDocKind } from '../../shared/fileTypes';

export interface LoadedFilePreview extends FilePreviewTarget {
  content: string;
  size: number;
  richDocKind?: RichDocKind;
  /** The path is valid but its source could not be loaded. */
  error?: string;
}

export type ResolvedFilePreview =
  | { kind: 'browser'; target: FilePreviewTarget; url: string }
  | { kind: 'file'; file: LoadedFilePreview };

/** Decide the consumer before loading its data. HTML opens in the sandboxed
 * preview from bounded text. The native browser runs outside that sandbox, so
 * it is only used when explicitly requested, never as a silent fallback. */
export async function resolveFilePreview(
  service: Pick<WorkspaceFileService, 'readPreview' | 'readLocalPreview' | 'resolvePreviewPath' | 'resolveLocalPreviewPath'>,
  target: FilePreviewTarget,
  browserEnabled: boolean,
  inBrowser = false,
): Promise<ResolvedFilePreview> {
  const local = target.sourceScope === 'local';
  const localPath = target.localPath ?? target.path;
  const resolvePath = () => local
    ? service.resolveLocalPreviewPath({ fullPath: localPath })
    : service.resolvePreviewPath({ path: target.path });
  const canBrowse = browserEnabled && isHtmlFile(target.name) &&
    !target.focusTarget && target.initialLineNumber === undefined && !target.initialEditMode;
  if (canBrowse && inBrowser) return { kind: 'browser', target, url: await resolvePath() };
  const actualName = local ? (localPath.split(/[/\\]/).pop() ?? target.name) : target.name;
  const richDocKind = getRichDocKind(actualName);
  if (richDocKind) {
    return { kind: 'file', file: { ...target, content: '', size: 0, richDocKind } };
  }
  try {
    const loaded = local
      ? await service.readLocalPreview({ fullPath: localPath })
      : await service.readPreview({ path: target.path });
    return { kind: 'file', file: { ...target, ...loaded, name: target.name || loaded.name } };
  } catch (error) {
    // An oversized page can still be browsed: show why, with the browser action.
    if (!canBrowse) throw error;
    await resolvePath();
    return { kind: 'file', file: { ...target, content: '', size: 0, error: filePreviewErrorMessage(error) } };
  }
}

/** Tauri Result<_, String> rejects with a string, not necessarily an Error. */
export function filePreviewErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
