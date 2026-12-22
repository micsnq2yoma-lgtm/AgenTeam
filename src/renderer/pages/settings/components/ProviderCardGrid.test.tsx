import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProviderCardGrid } from './ProviderCardGrid';
import { reorderGroup, useProviderOrder } from './useProviderOrder';

const ids = ['a', 'disabled', 'org', 'b', 'c'];
const cards = ids.map((id) => ({ id, name: id }));
const group = ['a', 'b', 'c'];
const swapped = ['b', 'disabled', 'org', 'a', 'c'];

it('replaces only visible slots and drops invalid and duplicate IDs', () => {
  expect(
    reorderGroup(
      ids,
      ['a', 'bad', 'disabled', 'a', 'org', 'b', 'c'],
      group,
      'a',
      'b',
    ),
  ).toEqual(swapped);
  expect(reorderGroup(ids, ids, group, 'b', 'b')).toBeNull();
  expect(reorderGroup(ids, ids, group, 'a', 'org')).toBeNull();
});

function mount(save = vi.fn().mockResolvedValue(undefined)) {
  const failed = vi.fn();
  function Grid() {
    const { ordered, move } = useProviderOrder(cards, save, failed);
    return (
      <ProviderCardGrid
        className="grid"
        providers={ordered.filter((p) => group.includes(p.id))}
        onMove={move}
        renderCard={(p) => (
          <div>
            {p.name}
            <input />
            <button>save</button>
          </div>
        )}
      />
    );
  }
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      const left =
        Array.from(this.parentElement?.children ?? []).indexOf(this) * 100;
      return {
        left,
        right: left + 90,
        top: 0,
        bottom: 90,
        width: 90,
        height: 90,
        x: left,
        y: 0,
        toJSON: () => null,
      };
    },
  );
  const { container } = render(<Grid />);
  const nodes = () =>
    Array.from(
      container.querySelectorAll<HTMLElement>('[data-sortable-provider]'),
    );
  const order = () => nodes().map((n) => n.dataset.sortableProvider);
  return { save, failed, nodes, order };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function drag(node: HTMLElement, end = 115) {
  class Pointer extends MouseEvent {
    isPrimary = true;
    pointerId = 1;
  }
  vi.stubGlobal('PointerEvent', Pointer);
  fireEvent.pointerDown(node, {
    button: 0,
    clientX: node.getBoundingClientRect().left + 10,
    clientY: 10,
  });
  fireEvent.pointerMove(document, {
    clientX: node.getBoundingClientRect().left + 18,
    clientY: 10,
  });
  fireEvent.pointerMove(document, { clientX: end, clientY: 10 });
  await act(async () => {
    fireEvent.pointerUp(document);
  });
}

it('sorts immediately, persists all slots, and rolls back on error', async () => {
  const pending = Promise.withResolvers<void>();
  const { save, failed, nodes, order } = mount(vi.fn(() => pending.promise));
  expect(order()).toEqual(group);
  await drag(nodes()[0]);
  expect(order()).toEqual(['b', 'a', 'c']);
  expect(save).toHaveBeenCalledWith({ providerOrder: swapped });
  pending.reject(new Error('disk'));
  await waitFor(() => expect(failed).toHaveBeenCalledOnce());
  expect(order()).toEqual(group);
});

it('does not intercept inputs, buttons or same-position drops', async () => {
  const { save, nodes } = mount();
  expect(nodes()[0].tabIndex).toBe(0);
  await drag(screen.getAllByRole('textbox')[0]);
  await drag(screen.getAllByText('save')[0]);
  await drag(nodes()[0], 20);
  expect(save).not.toHaveBeenCalled();
});

it('serializes quick moves against the latest optimistic order', async () => {
  const pending = Promise.withResolvers<void>();
  const { save, nodes, order } = mount(
    vi.fn().mockReturnValueOnce(pending.promise),
  );
  await drag(nodes()[0]);
  await drag(nodes()[1], 215);
  expect(order()).toEqual(['b', 'c', 'a']);
  expect(save).toHaveBeenCalledOnce();
  pending.resolve();
  await waitFor(() =>
    expect(save).toHaveBeenLastCalledWith({
      providerOrder: ['b', 'disabled', 'org', 'c', 'a'],
    }),
  );
});
it('moves a focused card using the keyboard', async () => {
  const { save, nodes } = mount();
  const node = nodes()[0];
  node.focus();
  fireEvent.keyDown(node, { code: 'Space' });
  await waitFor(() => expect(node.getAttribute('aria-pressed')).toBe('true'));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  fireEvent.keyDown(node, { code: 'ArrowRight' });
  fireEvent.keyDown(node, { code: 'Space' });
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith({ providerOrder: swapped }),
  );
});
