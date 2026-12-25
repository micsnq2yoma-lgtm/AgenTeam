import { isBrowserResourceReady } from '../../shared/browserTools';
import { useBrowserResourceStatus } from './useBrowserResourceStatus';

/** Read-only renderer projection of the Rust-owned Browser resource state. */
export function useBrowserResourceReady(): boolean {
  const status = useBrowserResourceStatus();
  return isBrowserResourceReady(status);
}
