// @vitest-environment jsdom
import { fireEvent, render as renderView, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';

import enChat from '@/i18n/locales/en-US/chat.json';
import zhChat from '@/i18n/locales/zh-CN/chat.json';
import IntroductionOverlay from './IntroductionOverlay';

function welcomeI18n(lng: string) {
  const instance = createInstance();
  void instance.init({
    lng,
    resources: { 'zh-CN': { chat: zhChat }, 'en-US': { chat: enChat } },
    interpolation: { escapeValue: false },
  });
  return instance;
}

const chinese = welcomeI18n('zh-CN');
const english = welcomeI18n('en-US');

function render(view: React.ReactElement, i18n = chinese) {
  return renderView(view, {
    wrapper: ({ children }) => <I18nextProvider i18n={i18n}>{children}</I18nextProvider>,
  });
}

vi.mock('@/components/Markdown', () => ({
  default: ({ children }: { children: string }) => <div data-testid="mock-markdown">{children}</div>,
}));

describe('IntroductionOverlay', () => {
  it('renders centered animated official brand mark, team/agent kicker, and project-execution starters', () => {
    const onSelectPrompt = vi.fn();
    const { container } = render(
      <IntroductionOverlay
        content={null}
        teamName="项目执行团队"
        employeeName="项目负责人"
        templateId="project-execution"
        onSelectPrompt={onSelectPrompt}
      />,
    );

    expect(screen.getByTestId('animated-brand-mark')).toBeInTheDocument();
    expect(container.querySelector('.agenteam-brand-eye-lead')).not.toBeNull();
    expect(container.querySelector('.agenteam-brand-eye-left')).not.toBeNull();
    expect(container.querySelector('.agenteam-brand-eye-right')).not.toBeNull();

    expect(screen.getByTestId('welcome-hero-kicker')).toHaveTextContent('项目执行团队 · 项目负责人');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('嗨，今天推进哪件事？');
    expect(screen.getByText(zhChat.welcome.projectExecution.subtitle)).toBeInTheDocument();
  });

  it.each([
    [undefined, zhChat.welcome.general, chinese, '试试问'],
    ['project-execution', zhChat.welcome.projectExecution, chinese, '试试问'],
    ['advisory-team', zhChat.welcome.advisory, chinese, '试试问'],
    [undefined, enChat.welcome.general, english, 'Try asking '],
    ['project-execution', enChat.welcome.projectExecution, english, 'Try asking '],
    ['advisory-team', enChat.welcome.advisory, english, 'Try asking '],
  ] as const)('shows quoted invitations and forwards only the prompt for %s (#%#)', (templateId, copy, language, prefix) => {
    const onSelectPrompt = vi.fn();
    render(<IntroductionOverlay templateId={templateId} onSelectPrompt={onSelectPrompt} />, language);
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(3);
    [copy.starter1, copy.starter2, copy.starter3].forEach((prompt, index) => {
      const invitation = `${prefix}“${prompt}”`;
      expect(buttons[index]).toHaveTextContent(invitation);
      expect(buttons[index]).toHaveAccessibleName(invitation);
      fireEvent.click(buttons[index]);
      expect(onSelectPrompt).toHaveBeenNthCalledWith(index + 1, prompt);
    });
    expect(onSelectPrompt).toHaveBeenCalledTimes(3);
  });

  it('matches advisory and general scenarios and omits duplicate employee label', () => {
    const { rerender } = render(
      <IntroductionOverlay
        teamName="顾问团队"
        templateId="advisory-team"
      />,
    );
    expect(screen.getByTestId('introduction-overlay')).toHaveAttribute('data-welcome-mode', 'advisory');
    expect(screen.getByTestId('welcome-hero-kicker')).toHaveTextContent('顾问团队');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(zhChat.welcome.advisory.greeting);

    rerender(
      <IntroductionOverlay
        teamName="日常项目"
        employeeName="日常项目"
      />,
    );
    expect(screen.getByTestId('introduction-overlay')).toHaveAttribute('data-welcome-mode', 'general');
    expect(screen.getByRole('heading', { level: 1 })).toHaveClass('font-sans');
    expect(screen.getByTestId('introduction-overlay').firstElementChild).toHaveClass('pb-44');
    expect(screen.getByTestId('welcome-hero-kicker')).toHaveTextContent('日常项目');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(zhChat.welcome.general.greeting);
  });

  it('seamlessly upgrades legacy 小 T INTRODUCTION.md to the new dynamic welcome hero', () => {
    render(
      <IntroductionOverlay
        content={'# 小 T · 与你一同进化的 Agent\n\n嗨，我是小 T。\n\n- 👥 **多个助理共享**'}
        teamName="项目执行团队"
        employeeName="项目负责人"
      />,
    );

    expect(screen.getByTestId('welcome-hero-body')).toBeInTheDocument();
    expect(screen.queryByTestId('welcome-custom-markdown')).not.toBeInTheDocument();
    expect(screen.queryByText(/小 T/)).not.toBeInTheDocument();
  });

  it('renders user-customized INTRODUCTION.md beneath the animated brand mark', () => {
    const customContent = '# 我的专属团队\n\n请直接发送临床数据或论文草稿。';
    render(
      <IntroductionOverlay
        content={customContent}
        teamName="EENT 团队"
        employeeName="总控"
      />,
    );

    expect(screen.getByTestId('animated-brand-mark')).toBeInTheDocument();
    expect(screen.getByTestId('welcome-hero-kicker')).toHaveTextContent('EENT 团队 · 总控');
    expect(screen.getByTestId('introduction-overlay')).toHaveAttribute('data-welcome-mode', 'custom-markdown');
    expect(screen.getByTestId('mock-markdown')).toHaveTextContent('我的专属团队');
  });
});
