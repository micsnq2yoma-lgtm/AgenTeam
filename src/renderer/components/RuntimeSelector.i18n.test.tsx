import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { RuntimeDetections } from '@/../shared/types/runtime';
import { ANTIGRAVITY_INSTALL_DOCS_URL } from '@/utils/antigravityCatalog';
import * as openExternalModule from '@/utils/openExternal';
import RuntimeSelector, {
  CLAUDE_CODE_INSTALL_DOCS_URL,
  CODEX_CLI_INSTALL_DOCS_URL,
} from './RuntimeSelector';

const detections: RuntimeDetections = {
  antigravity: { installed: true },
  builtin: { installed: true },
  'claude-code': { installed: true, version: '1.0.0' },
  codex: { installed: true, version: '1.0.0' },
};

describe('RuntimeSelector launcher trigger', () => {
  it('shows the compact runtime name without a dropdown chevron', () => {
    const { container } = render(
      <RuntimeSelector value="builtin" detections={detections} onChange={vi.fn()} variant="launcher" />,
    );

    const trigger = screen.getByTitle('Runtime: AgenTeam (Claude Agent SDK)');
    expect(trigger).toHaveTextContent('Claude Agent SDK');
    expect(trigger).not.toHaveTextContent('AgenTeam (Claude Agent SDK)');
    expect(container.querySelectorAll('svg')).toHaveLength(0);
  });

  it('opens the runtime list when the name itself is clicked and keeps unified ghost hover/open styling', async () => {
    const user = userEvent.setup();
    render(<RuntimeSelector value="builtin" detections={detections} onChange={vi.fn()} variant="launcher" />);

    const trigger = screen.getByTitle('Runtime: AgenTeam (Claude Agent SDK)');
    expect(trigger.className).toContain('h-[30px]');
    expect(trigger.className).toContain('rounded-[8px]');
    expect(trigger.className).toContain('px-2');
    expect(trigger.className).not.toContain('border ');
    expect(trigger.className).toContain('hover:bg-[var(--hover-bg)]');
    expect(trigger.className).toContain('hover:[--runtime-icon-surface:var(--hover-bg)]');

    await user.click(trigger);

    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger.className).toContain('bg-[var(--hover-bg)]');
    expect(trigger.className).toContain('text-[var(--ink)]');
    expect(trigger.className).toContain('[--runtime-icon-surface:var(--hover-bg)]');
    expect(screen.getByRole('button', { name: /Codex CLI/ })).toBeInTheDocument();
  });

  it('supports compact picker variant with chevron and open-state callback for nested model picker usage', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    const onChange = vi.fn();
    render(
      <RuntimeSelector
        value="builtin"
        detections={detections}
        onChange={onChange}
        onOpenChange={onOpenChange}
        variant="picker"
      />,
    );

    const trigger = screen.getByTitle('Runtime: AgenTeam (Claude Agent SDK)');
    expect(trigger.className).toContain('h-8');
    expect(trigger.querySelector('svg')).toBeInTheDocument();

    await user.click(trigger);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);

    await user.click(screen.getByRole('button', { name: 'Codex CLI' }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith('codex');
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });
});

describe('RuntimeSelector i18n', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US');
  });

  it('renders launcher menu chrome in English', async () => {
    const user = userEvent.setup();
    render(
      <RuntimeSelector
        value="codex"
        detections={{ ...detections, 'claude-code': { installed: false } }}
        onChange={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    await user.click(screen.getByTitle('Runtime: Codex CLI'));

    expect(screen.getByText('Runtime')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Settings/ })).toBeInTheDocument();
    expect(screen.getByText('Not installed')).toBeInTheDocument();
  });

  it.each(['launcher', 'panel'] as const)('does not offer the retired DeepSeek Harness in the %s menu', async (variant) => {
    const user = userEvent.setup();
    render(
      <RuntimeSelector
        value="builtin"
        detections={detections}
        onChange={vi.fn()}
        variant={variant}
      />,
    );

    await user.click(variant === 'launcher'
      ? screen.getByTitle('Runtime: AgenTeam (Claude Agent SDK)')
      : screen.getByRole('button', { name: 'AgenTeam (Claude Agent SDK)' }));
    expect(screen.getByText('Built-in Agent runtimes')).toBeInTheDocument();
    expect(screen.queryByText('AgenTeam (DeepSeek Harness)')).not.toBeInTheDocument();
  });

  it.each(['launcher', 'panel'] as const)('explains both runtime groups in the %s menu', async (variant) => {
    const user = userEvent.setup();
    render(
      <RuntimeSelector
        value="builtin"
        detections={detections}
        onChange={vi.fn()}
        variant={variant}
      />,
    );

    await user.click(variant === 'launcher'
      ? screen.getByTitle('Runtime: AgenTeam (Claude Agent SDK)')
      : screen.getByRole('button', { name: 'AgenTeam (Claude Agent SDK)' }));

    const integratedHelp = screen.getByRole('button', { name: /Built-in Agent runtimes: Built-in Agent runtimes/ });
    const externalHelp = screen.getByRole('button', { name: /External CLI: Other Agent runtimes/ });
    await user.hover(integratedHelp);
    expect(screen.getByRole('tooltip')).toHaveTextContent('You can manage all their settings in AgenTeam.');
    await user.unhover(integratedHelp);
    await user.hover(externalHelp);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Manage their settings and updates in the corresponding app.');
  });

  it('distinguishes Antigravity detection progress and allows re-detection after a failure', async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    const missing = { ...detections, antigravity: { installed: false } };
    const view = render(<RuntimeSelector value="builtin" detections={missing} onChange={vi.fn()} detecting onDetectAgain={retry} />);
    await user.click(screen.getByTitle('Runtime: AgenTeam (Claude Agent SDK)'));
    expect(screen.getByTitle('Antigravity CLI')).toBeDisabled();
    expect(screen.getByTitle('Antigravity CLI')).toHaveTextContent('Detecting…');
    expect(screen.queryByText('Install agy')).not.toBeInTheDocument();
    view.rerender(<RuntimeSelector value="builtin" detections={missing} onChange={vi.fn()} detectionFailed onDetectAgain={retry} />);
    expect(screen.getByTitle('Antigravity CLI')).toBeDisabled();
    expect(screen.getByTitle('Antigravity CLI')).toHaveTextContent('Detection failed');
    await user.click(screen.getByRole('button', { name: 'Detect again' }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('does not expose Runtimes excluded by a custom distribution', async () => {
    const user = userEvent.setup();
    render(
      <RuntimeSelector
        value="builtin"
        detections={detections}
        onChange={vi.fn()}
        distributionPolicy={{
          schemaVersion: 1,
          allowedIntegratedRuntimes: ['claude-agent-sdk'],
          allowedExternalRuntimes: [],
          defaultIntegratedRuntime: 'claude-agent-sdk',
          selectorAvailability: 'always',
        }}
      />,
    );

    const trigger = screen.getByTitle('Runtime: AgenTeam (Claude Agent SDK)');
    await user.click(trigger);
    expect(screen.getAllByRole('button', { name: /AgenTeam \(Claude Agent SDK\)/ })).toHaveLength(1);
    expect(screen.queryByText('Claude Code CLI')).not.toBeInTheDocument();
    expect(screen.queryByText('Codex CLI')).not.toBeInTheDocument();
  });

  it('records an explicit choice even when it matches the displayed default', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<RuntimeSelector value="builtin" detections={detections} onChange={onChange} variant="panel" />);
    await user.click(screen.getByRole('button', { name: 'AgenTeam (Claude Agent SDK)' }));
    await user.click(screen.getAllByRole('button', { name: 'AgenTeam (Claude Agent SDK)' })[1]!);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('builtin');
  });

  it('shows clickable setup guide links for uninstalled Antigravity, Codex CLI, and Claude Code CLI', async () => {
    const user = userEvent.setup();
    const openExternalSpy = vi.spyOn(openExternalModule, 'openExternal').mockResolvedValue();
    const allExternalMissing: RuntimeDetections = {
      builtin: { installed: true },
      antigravity: { installed: false },
      codex: { installed: false },
      'claude-code': { installed: false },
    };

    render(
      <RuntimeSelector
        value="builtin"
        detections={allExternalMissing}
        onChange={vi.fn()}
        variant="picker"
      />,
    );

    await user.click(screen.getByTitle('Runtime: AgenTeam (Claude Agent SDK)'));

    const agyGuide = screen.getByRole('button', { name: 'Antigravity setup guide' });
    const codexGuide = screen.getByRole('button', { name: 'Codex setup guide' });
    const claudeGuide = screen.getByRole('button', { name: 'Claude Code setup guide' });

    await user.click(agyGuide);
    await user.click(codexGuide);
    await user.click(claudeGuide);

    expect(openExternalSpy).toHaveBeenNthCalledWith(1, ANTIGRAVITY_INSTALL_DOCS_URL);
    expect(openExternalSpy).toHaveBeenNthCalledWith(2, CODEX_CLI_INSTALL_DOCS_URL);
    expect(openExternalSpy).toHaveBeenNthCalledWith(3, CLAUDE_CODE_INSTALL_DOCS_URL);
    openExternalSpy.mockRestore();
  });
});
