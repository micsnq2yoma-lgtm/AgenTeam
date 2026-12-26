import { useLayoutEffect, useRef, type ComponentProps } from 'react';
import CustomSelect from '@/components/CustomSelect';

export function moveMenuFocus(event: React.KeyboardEvent<HTMLElement>) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  const items = Array.from(event.currentTarget.querySelectorAll('button'));
  const index = items.findIndex((item) => item === document.activeElement);
  items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
}

function Options({
  options,
  select,
}: Pick<ComponentProps<typeof CustomSelect>, 'options'> & {
  select: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    ref.current?.querySelector('button')?.focus();
  }, []);
  return (
    <div ref={ref} role="menu" className="pr-options max-h-60 overflow-y-auto" onKeyDown={moveMenuFocus}>
      {options.map((o) => (
        <button key={o.value} type="button" role="menuitem" onClick={() => select(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function ReviewSelect(props: ComponentProps<typeof CustomSelect>) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={ref}
      className={props.className}
      onKeyDown={(e) => {
        if (e.target === ref.current?.querySelector('button') && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
          e.preventDefault();
          ref.current?.querySelector('button')?.click();
        }
      }}
    >
      <CustomSelect
        {...props}
        className="pr-select rounded-[8px]"
        popoverMinWidth={150}
        renderMenu={(select) => (
          <Options
            options={props.options}
            select={(id) => {
              select(id);
              ref.current?.querySelector('button')?.focus();
            }}
          />
        )}
      />
    </div>
  );
}
