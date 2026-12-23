import { StrictMode, useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SidebarResizeHandle } from './SidebarResizeHandle';

class TestPointerEvent extends MouseEvent {
  pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}

function Fixture({ expanded = true, onCommit = vi.fn() }: { expanded?: boolean; onCommit?: (width: number) => void }) {
  const [width, setWidth] = useState(256);
  return <div data-testid="shell" data-app-shell><aside>
    <SidebarResizeHandle expanded={expanded} width={width} onStart={() => {}}
      onCommit={(value) => { setWidth(value); onCommit(value); }} />
  </aside><main /></div>;
}

const pointer = (clientX: number, pointerId = 1) => ({ clientX, pointerId, button: 0 });
const width = () => screen.getByTestId('shell').style.getPropertyValue('--global-sidebar-expanded-width');
const dragWidth = () => screen.getByTestId('shell').style.getPropertyValue('--global-sidebar-drag-width');
const dragProgress = () => screen.getByTestId('shell').style.getPropertyValue('--global-sidebar-drag-progress');

describe('sidebar width transaction', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => window.setTimeout(() => fn(0), 16));
    vi.stubGlobal('cancelAnimationFrame', window.clearTimeout.bind(window));
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => true);
    Element.prototype.releasePointerCapture = vi.fn();
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('coalesces live changes, clamps them, and commits the final pointer position once', () => {
    const commit = vi.fn();
    render(<StrictMode><Fixture onCommit={commit} /></StrictMode>);
    const handle = screen.getByRole('separator');
    expect(width()).toBe('256px');
    fireEvent.pointerDown(handle, pointer(256));
    fireEvent.pointerMove(window, pointer(300));
    fireEvent.pointerMove(window, pointer(800));
    expect(commit).not.toHaveBeenCalled();
    expect(width()).toBe('256px');
    act(() => vi.advanceTimersByTime(16));
    expect(width()).toBe('480px');
    fireEvent.pointerMove(window, pointer(200));
    act(() => vi.advanceTimersByTime(16));
    expect(width()).toBe('224px');
    fireEvent.pointerUp(window, pointer(312));
    expect(commit).toHaveBeenCalledExactlyOnceWith(312);
    expect(width()).toBe('312px');
    fireEvent.lostPointerCapture(handle, pointer(312));
    expect(width()).toBe('312px');
    expect(document.querySelector('[data-sidebar-resize-shield]')).toBeNull();
    expect(document.body.style.cursor).toBe('');
  });

  it.each(['escape', 'blur', 'cancel', 'lostCapture', 'rail'] as const)('rolls back on %s and releases pending work', (reason) => {
    const commit = vi.fn();
    const view = render(<Fixture onCommit={commit} />);
    const handle = screen.getByRole('separator');
    document.body.style.cursor = 'crosshair';
    document.body.style.userSelect = 'text';
    fireEvent.pointerDown(handle, pointer(256));
    fireEvent.pointerMove(window, pointer(350));
    act(() => vi.advanceTimersByTime(16));
    expect(width()).toBe('350px');
    fireEvent.pointerMove(window, pointer(340));
    if (reason === 'escape') fireEvent.keyDown(window, { key: 'Escape' });
    if (reason === 'blur') fireEvent.blur(window);
    if (reason === 'cancel') fireEvent.pointerCancel(window, pointer(340));
    if (reason === 'lostCapture') fireEvent.lostPointerCapture(handle, pointer(340));
    if (reason === 'rail') view.rerender(<Fixture expanded={false} onCommit={commit} />);
    act(() => vi.advanceTimersByTime(32));
    fireEvent.pointerUp(window, pointer(340));
    expect(commit).not.toHaveBeenCalled();
    expect(width()).toBe('256px');
    expect(document.querySelector('[data-sidebar-resize-shield]')).toBeNull();
    expect(document.body.style.cursor).toBe('crosshair');
    expect(document.body.style.userSelect).toBe('text');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  });

  it('restores shell projection and pointer resources when unmounted during a drag', () => {
    const commit = vi.fn();
    const view = render(<Fixture onCommit={commit} />);
    const shell = screen.getByTestId('shell');
    fireEvent.pointerDown(screen.getByRole('separator'), pointer(256));
    fireEvent.pointerMove(window, pointer(340));
    view.unmount();
    act(() => vi.advanceTimersByTime(32));
    fireEvent.pointerUp(window, pointer(340));
    expect(commit).not.toHaveBeenCalled();
    expect(shell.style.getPropertyValue('--global-sidebar-expanded-width')).toBe('');
    expect(document.body.style.cursor).toBe('');
  });

  it('supports keyboard limits and reset, double-click reset, and no rail focus target', () => {
    const view = render(<Fixture />);
    const handle = screen.getByRole('separator');
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(width()).toBe('264px');
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(width()).toBe('256px');
    fireEvent.keyDown(handle, { key: 'Home' });
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(handle).toHaveAttribute('aria-valuenow', '224');
    fireEvent.keyDown(handle, { key: 'End' });
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(width()).toBe('480px');
    fireEvent.keyDown(handle, { key: 'Enter' });
    expect(width()).toBe('256px');
    fireEvent.keyDown(handle, { key: 'End' });
    fireEvent.doubleClick(handle);
    expect(width()).toBe('256px');
    view.rerender(<Fixture expanded={false} />);
    expect(screen.queryByRole('separator')).toBeNull();
    expect(handle.tabIndex).toBe(-1);
  });

  it('ignores other buttons and pointers', () => {
    const commit = vi.fn();
    render(<Fixture onCommit={commit} />);
    const handle = screen.getByRole('separator');
    fireEvent.pointerDown(handle, { ...pointer(256), button: 2 });
    expect(document.querySelector('[data-sidebar-resize-shield]')).toBeNull();
    fireEvent.pointerDown(handle, pointer(256));
    fireEvent.pointerMove(window, pointer(340, 2));
    fireEvent.pointerUp(window, pointer(340, 2));
    expect(commit).not.toHaveBeenCalled();
    fireEvent.pointerUp(window, pointer(280));
    expect(commit).toHaveBeenCalledExactlyOnceWith(280);
  });

  it('exposes unified right-edge handle in collapsed rail (no left:0 edge handle) and drags 1:1 from 64px with zero dead-zone', () => {
    const onCommit = vi.fn();
    const onDragCollapse = vi.fn();
    const onDragExpand = vi.fn();

    function DragFixture({ initialExpanded = false, forceRail = false }: { initialExpanded?: boolean; forceRail?: boolean }) {
      const [expanded, setExpanded] = useState(initialExpanded);
      const [w, setW] = useState(256);
      return (
        <div data-testid="shell" data-app-shell>
          <aside>
            <SidebarResizeHandle
              expanded={expanded}
              forceRail={forceRail}
              width={w}
              onStart={() => {}}
              onCommit={(value) => { setW(value); onCommit(value); }}
              onDragCollapse={() => { setExpanded(false); onDragCollapse(); }}
              onDragExpand={(value) => { setExpanded(true); setW(value); onDragExpand(value); }}
            />
          </aside>
          <main />
        </div>
      );
    }

    render(<DragFixture initialExpanded={false} />);
    const shell = screen.getByTestId('shell');

    // Legacy left:0 edge expand handle is removed
    expect(document.querySelector('[data-sidebar-edge-expand-handle]')).toBeNull();
    expect(document.querySelector('.global-sidebar-edge-expand-handle')).toBeNull();

    // Unified right-edge resize handle is present and visible in collapsed rail
    const handle = screen.getByRole('separator');
    expect(handle).toBeVisible();
    expect(handle).toHaveClass('global-sidebar-resize-handle');

    // Drag right from 64px rail edge -> 1:1 continuous tracking from pixel 1 (zero dead-zone)
    fireEvent.pointerDown(handle, pointer(64));
    expect(shell).toHaveAttribute('data-sidebar-resizing', 'true');
    expect(dragWidth()).toBe('64px');
    expect(dragProgress()).toBe('0');

    fireEvent.pointerMove(window, pointer(100));
    act(() => vi.advanceTimersByTime(16));
    expect(dragWidth()).toBe('100px');
    expect(Number(dragProgress())).toBeGreaterThan(0);
    expect(Number(dragProgress())).toBeLessThan(1);
    expect(onDragExpand).not.toHaveBeenCalled();

    fireEvent.pointerMove(window, pointer(140));
    act(() => vi.advanceTimersByTime(16));
    expect(dragWidth()).toBe('140px');
    expect(onDragExpand).not.toHaveBeenCalled();

    // Release past 115px -> expands to saved width (256px) and settles smoothly
    fireEvent.pointerUp(window, pointer(140));
    expect(onDragExpand).toHaveBeenCalledExactlyOnceWith(256);
    expect(shell).not.toHaveAttribute('data-sidebar-resizing');
    expect(shell).toHaveAttribute('data-sidebar-settling', 'true');

    // Settle cleans up via fallback timer when transitionend does not fire
    act(() => vi.advanceTimersByTime(260));
    expect(shell).not.toHaveAttribute('data-sidebar-settling');
    expect(dragWidth()).toBe('');
    expect(dragProgress()).toBe('');
  });

  it('clears settling immediately on aside width transitionend while ignoring child or non-width events', () => {
    const onDragExpand = vi.fn();
    const onDragActiveChange = vi.fn();

    function SettleFixture() {
      const [expanded, setExpanded] = useState(false);
      const [w, setW] = useState(256);
      return (
        <div data-testid="shell" data-app-shell>
          <aside data-testid="sidebar-aside">
            <div data-testid="sidebar-child" />
            <SidebarResizeHandle
              expanded={expanded}
              width={w}
              onStart={() => {}}
              onCommit={(value) => setW(value)}
              onDragExpand={(value) => { setExpanded(true); setW(value); onDragExpand(value); }}
              onDragActiveChange={onDragActiveChange}
            />
          </aside>
          <main />
        </div>
      );
    }

    render(<SettleFixture />);
    const shell = screen.getByTestId('shell');
    const aside = screen.getByTestId('sidebar-aside');
    const child = screen.getByTestId('sidebar-child');
    const handle = screen.getByRole('separator');

    fireEvent.pointerDown(handle, pointer(64));
    fireEvent.pointerMove(window, pointer(140));
    act(() => vi.advanceTimersByTime(16));
    fireEvent.pointerUp(window, pointer(140));
    expect(onDragExpand).toHaveBeenCalledExactlyOnceWith(256);
    expect(shell).toHaveAttribute('data-sidebar-settling', 'true');

    // Child bubbled width transitionend must be ignored
    const childEvent = new Event('transitionend', { bubbles: true });
    Object.defineProperty(childEvent, 'propertyName', { value: 'width' });
    act(() => { child.dispatchEvent(childEvent); });
    expect(shell).toHaveAttribute('data-sidebar-settling', 'true');

    // Aside non-width transitionend must be ignored
    const opacityEvent = new Event('transitionend', { bubbles: true });
    Object.defineProperty(opacityEvent, 'propertyName', { value: 'opacity' });
    act(() => { aside.dispatchEvent(opacityEvent); });
    expect(shell).toHaveAttribute('data-sidebar-settling', 'true');

    // Aside width transitionend immediately finishes settling before fallback timeout
    const widthEvent = new Event('transitionend', { bubbles: true });
    Object.defineProperty(widthEvent, 'propertyName', { value: 'width' });
    act(() => { aside.dispatchEvent(widthEvent); });
    expect(shell).not.toHaveAttribute('data-sidebar-settling');
    expect(dragWidth()).toBe('');
    expect(dragProgress()).toBe('');
    expect(onDragActiveChange).toHaveBeenLastCalledWith(false);
  });

  it('supports velocity flick expand from collapsed and snaps back when released below threshold slowly', () => {
    const onDragExpand = vi.fn();
    function CollapsedFixture() {
      const [expanded, setExpanded] = useState(false);
      const [w, setW] = useState(256);
      return (
        <div data-testid="shell" data-app-shell>
          <aside>
            <SidebarResizeHandle
              expanded={expanded}
              width={w}
              onStart={() => {}}
              onCommit={(value) => setW(value)}
              onDragCollapse={() => setExpanded(false)}
              onDragExpand={(value) => { setExpanded(true); setW(value); onDragExpand(value); }}
            />
          </aside>
          <main />
        </div>
      );
    }

    render(<CollapsedFixture />);
    const handle = screen.getByRole('separator');

    // Slow drag to 95px (<= 115px) -> stays collapsed
    fireEvent.pointerDown(handle, pointer(64));
    act(() => vi.advanceTimersByTime(120));
    fireEvent.pointerMove(window, pointer(95));
    act(() => vi.advanceTimersByTime(120));
    fireEvent.pointerUp(window, pointer(95));
    expect(onDragExpand).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(260));

    // Fast right flick (64 -> 96 in 30ms => vx > 0.35 px/ms) -> expands even below 115px
    fireEvent.pointerDown(handle, pointer(64));
    act(() => vi.advanceTimersByTime(15));
    fireEvent.pointerMove(window, pointer(80));
    act(() => vi.advanceTimersByTime(15));
    fireEvent.pointerMove(window, pointer(96));
    fireEvent.pointerUp(window, pointer(96));
    expect(onDragExpand).toHaveBeenCalledExactlyOnceWith(256);
    act(() => vi.advanceTimersByTime(260));
    expect(screen.getByTestId('shell')).not.toHaveAttribute('data-sidebar-settling');
  });

  it('drags continuously past minWidth down to 64px without hitting a wall and collapses on release', () => {
    const onCommit = vi.fn();
    const onDragCollapse = vi.fn();
    const onDragExpand = vi.fn();

    function ExpandedFixture() {
      const [expanded, setExpanded] = useState(true);
      const [w, setW] = useState(256);
      return (
        <div data-testid="shell" data-app-shell>
          <aside>
            <SidebarResizeHandle
              expanded={expanded}
              width={w}
              onStart={() => {}}
              onCommit={(value) => { setW(value); onCommit(value); }}
              onDragCollapse={() => { setExpanded(false); onDragCollapse(); }}
              onDragExpand={(value) => { setExpanded(true); setW(value); onDragExpand(value); }}
            />
          </aside>
          <main />
        </div>
      );
    }

    render(<ExpandedFixture />);
    const shell = screen.getByTestId('shell');
    const handle = screen.getByRole('separator');

    // Drag left past minWidth (224px) down to 130px -> continuous, no wall, no mid-drag collapse
    fireEvent.pointerDown(handle, pointer(256));
    fireEvent.pointerMove(window, pointer(180));
    act(() => vi.advanceTimersByTime(16));
    expect(dragWidth()).toBe('180px');
    expect(onDragCollapse).not.toHaveBeenCalled();

    fireEvent.pointerMove(window, pointer(130));
    act(() => vi.advanceTimersByTime(16));
    expect(dragWidth()).toBe('130px');
    expect(onDragCollapse).not.toHaveBeenCalled();

    // Release at 130px (< 155px) -> collapses without overwriting saved width
    fireEvent.pointerUp(window, pointer(130));
    expect(onDragCollapse).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
    expect(shell).not.toHaveAttribute('data-sidebar-resizing');
    act(() => vi.advanceTimersByTime(260));
    expect(dragWidth()).toBe('');

    // Re-expand by dragging right past minWidth to 290px -> settles in place with zero bounce
    fireEvent.pointerDown(handle, pointer(64));
    fireEvent.pointerMove(window, pointer(290));
    act(() => vi.advanceTimersByTime(16));
    expect(dragWidth()).toBe('290px');
    expect(dragProgress()).toBe('1');
    fireEvent.pointerUp(window, pointer(290));
    expect(onDragExpand).toHaveBeenCalledExactlyOnceWith(290);
    expect(shell).not.toHaveAttribute('data-sidebar-settling');
  });

  it('rolls back cleanly on Escape during collapsed drag and disables handle when forceRail is true', () => {
    const onDragExpand = vi.fn();
    const view = render(
      <div data-testid="shell" data-app-shell>
        <aside>
          <SidebarResizeHandle
            expanded={false}
            forceRail={false}
            width={256}
            onStart={() => {}}
            onCommit={() => {}}
            onDragExpand={onDragExpand}
          />
        </aside>
        <main />
      </div>,
    );
    const shell = screen.getByTestId('shell');
    const handle = screen.getByRole('separator');

    fireEvent.pointerDown(handle, pointer(64));
    fireEvent.pointerMove(window, pointer(160));
    act(() => vi.advanceTimersByTime(16));
    expect(dragWidth()).toBe('160px');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onDragExpand).not.toHaveBeenCalled();
    expect(shell).not.toHaveAttribute('data-sidebar-resizing');
    expect(dragWidth()).toBe('');
    expect(dragProgress()).toBe('');

    // forceRail hides and disables the handle
    view.rerender(
      <div data-testid="shell" data-app-shell>
        <aside>
          <SidebarResizeHandle
            expanded={false}
            forceRail={true}
            width={256}
            onStart={() => {}}
            onCommit={() => {}}
            onDragExpand={onDragExpand}
          />
        </aside>
        <main />
      </div>,
    );
    expect(screen.queryByRole('separator')).toBeNull();
  });
});
