// Tracks in-flight outbound Session Inbox / Watch deliveries (e.g. `send.result`
// and `watch.completed` pushes back to the caller Session via Rust management API).
//
// `GET /api/session-state` exposes `pendingDeliveries` from this leaf tracker so
// Rust `BackgroundCompletion` does not reap a headless target Sidecar after its
// turn flips to `idle` while the outbound `POST /api/inbox/deliver` is still
// booting or draining the caller Sidecar.

let pendingInboxDeliveries = 0;

export function hasPendingInboxDeliveries(): boolean {
  return pendingInboxDeliveries > 0;
}

export function getPendingInboxDeliveryCount(): number {
  return pendingInboxDeliveries;
}

/**
 * Synchronously marks an outbound inbox/watch delivery as in-flight before
 * invoking `factory`, and clears it when the returned promise settles.
 *
 * Calling this synchronously before dynamic `import(...)` / `setState('idle')`
 * eliminates any microtask gap where `/api/session-state` could report idle
 * before the outbound HTTP request starts.
 */
export function trackInboxDelivery<T>(factory: () => Promise<T>): Promise<T> {
  pendingInboxDeliveries += 1;
  let promise: Promise<T>;
  try {
    promise = factory();
  } catch (error) {
    pendingInboxDeliveries = Math.max(0, pendingInboxDeliveries - 1);
    return Promise.reject(error);
  }
  return promise.finally(() => {
    pendingInboxDeliveries = Math.max(0, pendingInboxDeliveries - 1);
  });
}

export function __resetPendingInboxDeliveriesForTest(): void {
  pendingInboxDeliveries = 0;
}
