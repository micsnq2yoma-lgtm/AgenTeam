// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import * as Icons from './AppIcons';
import {
  CheckIcon,
  ChevronUpIcon,
  ClipboardListIcon,
  EditIcon,
  HandIcon,
  ListFilterIcon,
  PinIcon,
  PluginIcon,
  PlusIcon,
  QuoteIcon,
  SettingsIcon,
  ShieldCheckIcon,
  StarIcon,
  SquarePenIcon,
  TasksIcon,
  ZapIcon,
} from './AppIcons';

const iconEntries = Object.entries(Icons).filter(([name]) => name.endsWith('Icon'));

describe('AppIcons', () => {
  it('renders every exported glyph on the shared grid with a stable class', () => {
    expect(iconEntries.length).toBeGreaterThan(140);
    for (const [name, Icon] of iconEntries) {
      const Component = Icon as Icons.AppIconComponent;
      const { container, unmount } = render(<Component />);
      const svg = container.querySelector('svg')!;
      expect(svg, name).toHaveAttribute('viewBox', '1.75 1.75 16.5 16.5');
      expect(svg.getAttribute('class'), name).toMatch(/^app-icon app-icon-[a-z0-9-]+$/);
      expect(svg.children.length, name).toBeGreaterThan(0);
      unmount();
    }
  });

  it('keeps the former lucide prop contract for size, stroke and fill', () => {
    const { container } = render(<StarIcon size={14} strokeWidth={1.5} fill="currentColor" className="h-3 w-3" />);
    const svg = container.querySelector('svg')!;

    expect(svg).toHaveAttribute('width', '14');
    expect(svg).toHaveAttribute('height', '14');
    // strokeWidth is lucide-equivalent: 2 maps to the 1.35-unit product line.
    expect(Number(svg.getAttribute('stroke-width'))).toBeCloseTo(1.5 * (1.35 / 2));
    expect(svg).toHaveAttribute('fill', 'currentColor');
    expect(svg).toHaveClass('app-icon', 'app-icon-star', 'h-3', 'w-3');
  });

  it('is decorative by default and exposed when given an accessible name', () => {
    const { container } = render(<CheckIcon />);
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');

    render(<PinIcon role="img" aria-label="已置顶" />);
    expect(screen.getByRole('img', { name: '已置顶' })).not.toHaveAttribute('aria-hidden');
  });

  it('carries an invisible tint layer that hosts can raise for active states', () => {
    const { container } = render(<TasksIcon />);
    const tint = container.querySelector('.app-icon-tint') as SVGPathElement;

    expect(tint).toHaveAttribute('stroke', 'none');
    expect(tint.style.opacity).toBe('var(--app-icon-tint, 0)');
  });

  it('draws SettingsIcon as a straight, centered 8-tooth precision gear', () => {
    const { container } = render(<SettingsIcon />);
    const svg = container.querySelector('svg')!;
    const tint = svg.querySelector('.app-icon-tint') as SVGPathElement;
    const outline = svg.querySelector('path:not(.app-icon-tint)') as SVGPathElement;
    const centerHole = svg.querySelector('circle') as SVGCircleElement;

    expect(tint).not.toBeNull();
    expect(outline).not.toBeNull();
    expect(outline.getAttribute('d')).toBe(tint.getAttribute('d'));
    // Cardinal teeth use straight horizontal/vertical tops aligned symmetrically around (10, 10).
    expect(outline.getAttribute('d')).toContain('L8.95 2.75 L11.05 2.75');
    expect(outline.getAttribute('d')).toContain('L17.25 8.95 L17.25 11.05');
    expect(outline.getAttribute('d')).toContain('L11.05 17.25 L8.95 17.25');
    expect(outline.getAttribute('d')).toContain('L2.75 11.05 L2.75 8.95');
    expect(centerHole).toHaveAttribute('cx', '10');
    expect(centerHole).toHaveAttribute('cy', '10');
  });

  it('draws SquarePenIcon as the 1-square-pen outline without altering EditIcon', () => {
    const { container } = render(<SquarePenIcon />);
    const svg = container.querySelector('svg')!;
    const paths = [...svg.querySelectorAll('path')].map((path) => path.getAttribute('d'));

    expect(svg).toHaveClass('app-icon', 'app-icon-square-pen');
    expect(Number(svg.getAttribute('stroke-width'))).toBeCloseTo(1.35);
    expect(svg).toHaveAttribute('viewBox', '1.75 1.75 16.5 16.5');
    expect(paths).toEqual([
      'M10.25 4H6.5A2.75 2.75 0 0 0 3.75 6.75v6.75A2.75 2.75 0 0 0 6.5 16.25h6.75A2.75 2.75 0 0 0 16 13.5V9.75',
      'M14.3 3.45a1.55 1.55 0 0 1 2.2 2.2l-5.7 5.7-2.7.65.65-2.7z',
    ]);

    const { container: editContainer } = render(<EditIcon />);
    expect(editContainer.querySelector('svg')).toHaveClass('app-icon', 'app-icon-edit');
  });

  it('draws ListFilterIcon as centered 3-bar descending Lucide list-filter geometry', () => {
    const { container } = render(<ListFilterIcon />);
    const svg = container.querySelector('svg')!;
    const paths = [...svg.querySelectorAll('path')].map((path) => path.getAttribute('d'));

    expect(svg).toHaveClass('app-icon', 'app-icon-list-filter');
    expect(paths).toEqual(['M3.5 5.5h13', 'M6 10h8', 'M8 14.5h4']);
  });

  it('draws QuoteIcon with full-scale Q5 outline double-quote geometry aligned to 3.25..16.75 bounds', () => {
    const { container } = render(<QuoteIcon />);
    const svg = container.querySelector('svg')!;
    const paths = [...svg.querySelectorAll('path')].map((path) => path.getAttribute('d'));

    expect(svg).toHaveClass('app-icon', 'app-icon-quote');
    expect(paths).toEqual([
      'M8.75 10.25H4.85a1.6 1.6 0 0 1-1.6-1.6V5.85a1.6 1.6 0 0 1 1.6-1.6h2.3a1.6 1.6 0 0 1 1.6 1.6v4.4c0 2.75-1.35 4.5-4.35 5.35',
      'M16.75 10.25h-3.9a1.6 1.6 0 0 1-1.6-1.6V5.85a1.6 1.6 0 0 1 1.6-1.6h2.3a1.6 1.6 0 0 1 1.6 1.6v4.4c0 2.75-1.35 4.5-4.35 5.35',
    ]);
  });

  it('draws composer toolbar icons in unified rounded-full geometry on default 1.35 stroke', () => {
    const tintedIcons = [
      ['zap', ZapIcon, 'c.45-.58 1.38-.18 1.24.54'],
      ['plugin', PluginIcon, 'A2.4 2.4 0 0 1 6.25 5.5'],
      ['shield-check', ShieldCheckIcon, 'A1.75 1.75 0 0 1 15.85 6.26'],
    ] as const;

    for (const [name, Icon, expectedArc] of tintedIcons) {
      const { container, unmount } = render(<Icon />);
      const svg = container.querySelector('svg')!;
      const tint = svg.querySelector('.app-icon-tint') as SVGPathElement;
      const outline = svg.querySelector('path:not(.app-icon-tint)') as SVGPathElement;

      expect(svg, name).toHaveClass('app-icon', `app-icon-${name}`);
      expect(Number(svg.getAttribute('stroke-width')), name).toBeCloseTo(1.35);
      expect(tint, name).not.toBeNull();
      expect(outline, name).not.toBeNull();
      expect(outline.getAttribute('d'), name).toBe(tint.getAttribute('d'));
      expect(outline.getAttribute('d'), name).toContain(expectedArc);
      unmount();
    }

    const { container: clipboardContainer } = render(<ClipboardListIcon />);
    const clipRect = clipboardContainer.querySelector('rect')!;
    expect(clipRect).toHaveAttribute('rx', '1.55');
    expect(clipboardContainer.querySelector('path')?.getAttribute('d')).toContain('a2.45 2.45 0 0 1 2.45 2.45');

    const { container: handContainer } = render(<HandIcon />);
    const handPaths = [...handContainer.querySelectorAll('path')].map((path) => path.getAttribute('d'));
    expect(handPaths[3]).toContain('a5.8 5.8 0 0 1-5.8 5.8');

    const { container: plusContainer } = render(<PlusIcon />);
    expect(plusContainer.querySelector('path')?.getAttribute('d')).toBe('M10 5.4v9.2M5.4 10h9.2');

    const { container: chevronContainer } = render(<ChevronUpIcon />);
    expect(chevronContainer.querySelector('path')?.getAttribute('d')).toBe(
      'M5.75 11.75l3.72-3.65a.75.75 0 0 1 1.06 0l3.72 3.65',
    );
  });
});
