import { render } from '@testing-library/react';
import type { CSSProperties } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ThemeRegistry, ThemeRuntimeProvider } from '@/theme';
import { syntheticTheme } from '@/theme/__tests__/syntheticTheme';
import { agenTeamWarmTheme } from '@/theme/themes/agenteam-warm';

const syntaxCapture = vi.hoisted(() => ({
  styles: [] as Array<Record<string, CSSProperties>>,
  customStyles: [] as CSSProperties[],
}));

vi.mock('react-syntax-highlighter', () => {
  const MockPrism = ({
    style,
    customStyle,
    children,
  }: {
    style: Record<string, CSSProperties>;
    customStyle: CSSProperties;
    children: string;
  }) => {
    syntaxCapture.styles.push(style);
    syntaxCapture.customStyles.push(customStyle);
    return <pre data-testid="syntax">{children}</pre>;
  };
  return {
    Prism: MockPrism,
    PrismLight: MockPrism,
    createElement: () => null,
  };
});

import CodeBlock from './CodeBlock';

describe('CodeBlock Theme adapter', () => {
  it('switches Prism styles with the resolved Theme without retaining synthetic values', () => {
    const registry = new ThemeRegistry([agenTeamWarmTheme, syntheticTheme]);
    const view = render(
      <ThemeRuntimeProvider
        registry={registry}
        selection={{ themeId: syntheticTheme.id, appearanceMode: 'light' }}
      >
        <CodeBlock language="ts">const answer = 42;</CodeBlock>
      </ThemeRuntimeProvider>,
    );

    expect(syntaxCapture.styles.at(-1)?.['code[class*="language-"]']?.color).toBe('#21002f');

    const codeBlock = view.container.querySelector('.markdown-code-block');
    expect(codeBlock).toHaveClass(
      'rounded-xl',
      'border',
      'border-[var(--line)]',
      'bg-[var(--code-bg)]',
    );
    expect(codeBlock?.firstElementChild).toHaveClass(
      'border-b',
      'border-[var(--line-subtle)]',
      'bg-[var(--code-header-bg)]',
    );
    expect(syntaxCapture.customStyles.at(-1)?.background).toBe('transparent');
    expect(view.getByRole('button')).toHaveClass(
      'hover:bg-[var(--line-subtle)]',
      'hover:text-[var(--code-text)]',
    );

    view.rerender(
      <ThemeRuntimeProvider
        registry={registry}
        selection={{ themeId: 'agenteam-warm', appearanceMode: 'light' }}
      >
        <CodeBlock language="ts">const answer = 42;</CodeBlock>
      </ThemeRuntimeProvider>,
    );

    expect(syntaxCapture.styles.at(-1)?.['code[class*="language-"]']?.color).not.toBe('#21002f');
  });
});
