// The project tab may be lazy-mounted or already active. Consume once in either case.
let pending: string | undefined;
const listeners = new Set<() => void>();

export function requestMatterFocus(id: string) {
  pending = id;
  for (const notify of listeners) notify();
}

export function subscribeMatterFocus(select: (id: string) => void) {
  function consume() {
    if (!pending) return;
    const id = pending;
    pending = undefined;
    select(id);
  }
  listeners.add(consume);
  consume();
  return () => { listeners.delete(consume); };
}
