import { act, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ThemeRegistry, ThemeRuntimeProvider } from '@/theme';
import { agenTeamWarmTheme } from '@/theme/themes/agenteam-warm';

const prism = vi.hoisted(() => ({
  languages: [] as string[],
  renders: 0,
}));

vi.mock('react-syntax-highlighter', () => {
  const renderMockPrism = ({ language, children }: { language: string; children: string }) => {
    prism.languages.push(language);
    prism.renders += 1;
    return (
      <pre data-testid="syntax" data-language={language}>
        {children}
      </pre>
    );
  };
  return {
    Prism: renderMockPrism,
    PrismLight: renderMockPrism,
    createElement: () => null,
  };
});

import CodeBlock, { STREAMING_HIGHLIGHT_IDLE_MS } from './CodeBlock';

const registry = new ThemeRegistry([agenTeamWarmTheme]);
const selection = { themeId: agenTeamWarmTheme.id, appearanceMode: 'light' as const };

function wrap(node: ReactNode) {
  return (
    <ThemeRuntimeProvider registry={registry} selection={selection}>
      {node}
    </ThemeRuntimeProvider>
  );
}

const FENCE = ['const one = 1;', 'const two = 2;', 'const three = 3;', 'const four = 4;', 'const five = 5;', 'const six = 6;'].join('\n');

const lastLanguage = () => prism.languages[prism.languages.length - 1];

function renderStreaming(language: string, text = FENCE) {
  return render(wrap(
    <CodeBlock language={language} streaming>
      {text}
    </CodeBlock>,
  ));
}

let now = 0;
beforeEach(() => {
  prism.languages.length = 0;
  prism.renders = 0;
  now = 1_000;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(performance, 'now').mockImplementation(() => now);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('CodeBlock streaming highlight throttle', () => {
  it('renders plain text during rapid appends and re-highlights after an idle pause', () => {
    const view = renderStreaming('ts');
    // Mounted highlighted; the first commit is not a burst.
    expect(lastLanguage()).toBe('ts');

    now += 16;
    view.rerender(wrap(
      <CodeBlock language="ts" streaming>
        {`${FENCE}\nconst seven = 7;`}
      </CodeBlock>,
    ));
    // A rapid append drops the grammar and renders the plain source.
    expect(lastLanguage()).toBe('text');

    // The trailing edge of the burst restores the full highlight.
    act(() => vi.advanceTimersByTime(STREAMING_HIGHLIGHT_IDLE_MS));
    expect(lastLanguage()).toBe('ts');
  });

  it('highlights immediately once the fence finishes streaming', () => {
    const view = renderStreaming('ts');
    now += 16;
    const text = `${FENCE}\nconst seven = 7;`;
    view.rerender(wrap(<CodeBlock language="ts" streaming>{text}</CodeBlock>));
    expect(lastLanguage()).toBe('text');

    now += 16;
    view.rerender(wrap(<CodeBlock language="ts">{text}</CodeBlock>));
    expect(lastLanguage()).toBe('ts');
  });

  it.each(['python', 'rust', 'json', 'bash', 'sql', 'go', 'yaml'])(
    'throttles rapid streaming appends for %s too',
    (language) => {
      const view = renderStreaming(language);
      expect(lastLanguage()).toBe(language);

      now += 16;
      view.rerender(wrap(
        <CodeBlock language={language} streaming>
          {`${FENCE}\nnext = 7`}
        </CodeBlock>,
      ));
      expect(lastLanguage()).toBe('text');

      act(() => vi.advanceTimersByTime(STREAMING_HIGHLIGHT_IDLE_MS));
      expect(lastLanguage()).toBe(language);
    },
  );

  it('does not throttle short fences, which are cheap to highlight', () => {
    const view = render(wrap(<CodeBlock language="ts" streaming>const a = 1;</CodeBlock>));
    expect(lastLanguage()).toBe('ts');

    now += 16;
    view.rerender(wrap(<CodeBlock language="ts" streaming>const a = 12;</CodeBlock>));
    expect(lastLanguage()).toBe('ts');
  });

  it('skips the Prism pass when a finalized block re-renders with unchanged props', () => {
    const text = FENCE;

    const { rerender } = render(wrap(
      <div>
        <CodeBlock language="ts">{text}</CodeBlock>
      </div>,
    ));
    const rendersAfterMount = prism.renders;

    rerender(wrap(
      <div>
        <CodeBlock language="ts">{text}</CodeBlock>
      </div>,
    ));
    expect(prism.renders).toBe(rendersAfterMount);
  });
});
