import { isRetiredRuntimeBinding } from '../../shared/integrated-runtimes/identity';
import { deleteSession, getSessionMetadata, type SessionDeleteResult } from '../SessionStore';
import { withLogContext } from '../logger-context';

/**
 * Single SessionEngine deletion entry: routes never branch on Runtime family.
 *
 * Sessions created by the retired Integrated DSH runtime cannot have their
 * native storage purged (the runtime is no longer bundled), so only the
 * Product record is removed and DSH's own files are left on disk.
 */
export async function deleteProductSessionWithRuntime(
  sessionId: string,
): Promise<SessionDeleteResult> {
  if (isRetiredRuntimeBinding(getSessionMetadata(sessionId)?.runtimeBinding)) {
    withLogContext({ sessionId, runtime: 'dsh' }, () => {
      console.log('[session-delete] retired DSH Session: removing the Product record only; native DSH storage stays on disk');
    });
  }
  return deleteSession(sessionId, { kind: 'user-delete' });
}
