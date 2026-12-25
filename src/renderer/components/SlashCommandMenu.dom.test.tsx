/**
 * @vitest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import SlashCommandMenu from './SlashCommandMenu';

// jsdom does not implement scrollIntoView.
beforeEach(() => { Element.prototype.scrollIntoView = vi.fn(); });

it('gives the description its own line below the command name and source tag', () => {
  const description = 'Comprehensive guide to customizing the Antigravity agent';
  render(
    <SlashCommandMenu
      commands={[{ name: 'agy-customizations', description, source: 'sdk' }]}
      selectedIndex={0}
      onSelect={vi.fn()}
      sdkSourceLabel="Antigravity CLI"
    />,
  );

  const name = screen.getByText('/agy-customizations');
  const text = screen.getByText(description);
  expect(name.parentElement).toContainElement(screen.getByText('Antigravity CLI'));
  expect(name.parentElement).not.toContainElement(text);
  expect(text).toHaveClass('line-clamp-2');
  expect(text).toHaveAttribute('title', description);
});

it('renders no empty second line for a command without a description', () => {
  render(
    <SlashCommandMenu
      commands={[{ name: 'bare', description: '', source: 'custom' }]}
      selectedIndex={0}
      onSelect={vi.fn()}
    />,
  );
  expect(screen.getByText('/bare').parentElement?.nextElementSibling).toBeNull();
});
