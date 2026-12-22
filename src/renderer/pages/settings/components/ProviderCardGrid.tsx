import { useState, type ReactNode } from 'react';
import {
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  rectSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

const controls =
  'input, textarea, select, button, a, label, [role="button"], [contenteditable="true"], [data-no-dnd="true"]';

function SortableCard({
  id,
  name,
  children,
}: {
  id: string;
  name: string;
  children: ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });
  return (
    <div
      ref={setNodeRef}
      data-sortable-provider={id}
      aria-label={name}
      {...attributes}
      role="group"
      onPointerDown={(event) => {
        const target = event.target;
        if (
          target instanceof Element &&
          event.currentTarget.contains(target) &&
          !target.closest(controls)
        ) {
          listeners?.onPointerDown?.(event);
        }
      }}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget) listeners?.onKeyDown?.(event);
      }}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`min-w-0 rounded-lg focus-visible:outline focus-visible:outline-[var(--line-strong)] ${
        isDragging
          ? 'cursor-grabbing bg-[var(--paper-inset)] outline outline-1 outline-dashed outline-[var(--line-strong)]'
          : 'cursor-grab active:cursor-grabbing'
      }`}
    >
      <div className={isDragging ? 'opacity-0' : undefined}>{children}</div>
    </div>
  );
}

export function ProviderCardGrid<T extends { id: string; name: string }>({
  providers,
  renderCard,
  onMove,
  className,
  children,
}: {
  providers: T[];
  renderCard: (provider: T) => ReactNode;
  onMove: (ids: string[], from: string, to: string) => void;
  className: string;
  children?: ReactNode;
}) {
  const [activeId, setActiveId] = useState<string>();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  const ids = providers.map((p) => p.id);
  const active = providers.find((p) => p.id === activeId);
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={(args) =>
        args.pointerCoordinates ? pointerWithin(args) : closestCenter(args)
      }
      onDragStart={({ active }) => setActiveId(String(active.id))}
      onDragCancel={() => setActiveId(undefined)}
      onDragEnd={({ active, over }) => {
        setActiveId(undefined);
        if (over && over.id !== active.id)
          onMove(ids, String(active.id), String(over.id));
      }}
    >
      <SortableContext items={ids} strategy={rectSortingStrategy}>
        <div className={className}>
          {children}
          {providers.map((p) => (
            <SortableCard key={p.id} id={p.id} name={p.name}>
              {renderCard(p)}
            </SortableCard>
          ))}
        </div>
      </SortableContext>
      <DragOverlay>
        {active && (
          <div className="flex h-full cursor-grabbing items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-4 text-lg font-semibold text-[var(--ink)] shadow-lg">
            <span className="truncate">{active.name}</span>
          </div>
        )}
      </DragOverlay>
    </DndContext>
  );
}
