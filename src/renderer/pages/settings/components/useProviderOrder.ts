import { useCallback, useMemo, useRef, useState } from 'react';
import { arrayMove } from '@dnd-kit/sortable';
import { normalizeProviderOrder, type AppConfig } from '@/config/types';

export function reorderGroup(
  ids: string[],
  order: string[],
  visible: string[],
  from: string,
  to: string,
) {
  const full = normalizeProviderOrder(ids, order);
  const group = new Set(visible);
  const slots = full.filter((id) => group.has(id));
  const start = slots.indexOf(from);
  const end = slots.indexOf(to);
  if (start < 0 || end < 0 || start === end) return null;
  const moved = arrayMove(slots, start, end);
  let index = 0;
  return full.map((id) => (group.has(id) ? moved[index++] : id));
}

// ConfigProvider publishes the committed order. Only pending writes need a local projection.
export function useProviderOrder<T extends { id: string }>(
  providers: T[],
  updateConfig: (patch: Partial<AppConfig>) => Promise<void>,
  onError: () => void,
) {
  const [pending, setPending] = useState<string[]>();
  const latest = useRef<string[] | undefined>(undefined);
  const tail = useRef(Promise.resolve());
  const saveOrder = useCallback(
    (patch: Partial<AppConfig>) => {
      const write = tail.current.then(() => updateConfig(patch));
      tail.current = write.catch(() => undefined);
      return write;
    },
    [updateConfig],
  );

  const ordered = useMemo(() => {
    if (!pending) return providers;
    const byId = new Map(providers.map((p) => [p.id, p]));
    return normalizeProviderOrder([...byId.keys()], pending).map(
      (id) => byId.get(id)!,
    );
  }, [pending, providers]);

  function move(visible: string[], from: string, to: string) {
    const ids = providers.map((p) => p.id);
    const next = reorderGroup(ids, latest.current ?? ids, visible, from, to);
    if (!next) return;
    latest.current = next;
    setPending(next);
    void saveOrder({ providerOrder: next })
      .catch(() => {
        if (latest.current === next) onError();
      })
      .finally(() => {
        if (latest.current !== next) return;
        latest.current = undefined;
        setPending(undefined);
      });
  }
  return { ordered, move, saveOrder };
}
