import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  createDraftMembersFromTemplate,
  DEFAULT_TEMPLATE_DOMAIN_MODE,
  getBuiltinTeamTemplate,
  getTemplateModePrompts,
  resolvePromptLocale,
  type BuiltinTeamTemplate,
} from './builtinTemplates';
import TemplateConfigView, { type TemplateConfigDraft } from './TemplateConfigView';

const TEMPLATE = getBuiltinTeamTemplate('project-execution');

function buildDraft(template: BuiltinTeamTemplate = TEMPLATE): TemplateConfigDraft {
  const mode = DEFAULT_TEMPLATE_DOMAIN_MODE;
  const locale = resolvePromptLocale('zh-CN');
  const prompts = getTemplateModePrompts(template, mode);
  return {
    templateId: template.id,
    domainMode: mode,
    teamName: '项目执行团队',
    linkedWorkDir: '',
    members: createDraftMembersFromTemplate(template, {}, 'zh-CN', mode),
    imBinding: { kind: 'none' },
    teamMd: prompts.teamMd[locale],
    soulMd: prompts.soulMd[locale],
    memoryMd: prompts.memoryMd[locale],
  };
}

function Harness() {
  const [draft, setDraft] = useState<TemplateConfigDraft>(() => buildDraft());
  return (
    <TemplateConfigView
      template={TEMPLATE}
      draft={draft}
      duplicateName={false}
      canCreate
      creating={false}
      error={null}
      providers={[]}
      apiKeys={{}}
      verifyStatus={{}}
      imBotCandidates={[]}
      onChangeDraft={(updater) => setDraft((prev) => updater(prev))}
      onAddMember={vi.fn()}
      onRemoveMember={vi.fn()}
      onPickWorkDir={vi.fn()}
      onBack={vi.fn()}
      onClose={vi.fn()}
      onCreate={vi.fn()}
    />
  );
}

describe('TemplateConfigView domain mode switch', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('defaults to 通用 and exposes a 通用 / 编程 switch', () => {
    render(<Harness />);
    expect(screen.getByRole('tablist', { name: '模板类型' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '通用' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: '编程' })).toHaveAttribute('aria-selected', 'false');
  });

  it('shows the general team prompt by default and switches to coding on toggle', () => {
    const { container } = render(<Harness />);

    fireEvent.click(container.querySelector('[data-template-workflow-toggle]')!);
    const teamArea = screen.getByLabelText('TEAM.md') as HTMLTextAreaElement;
    expect(teamArea.value).toMatch(/负责人|总控/);
    expect(teamArea.value).not.toMatch(/CI|PR|分支|合并/);

    fireEvent.click(screen.getByRole('tab', { name: '编程' }));

    expect(screen.getByRole('tab', { name: '编程' })).toHaveAttribute('aria-selected', 'true');
    expect(teamArea.value).toMatch(/CI|PR|分支|合并/);

    // Untouched member identity follows the mode switch.
    fireEvent.click(container.querySelector('[data-template-member-identity-toggle="project-lead"]')!);
    const identityArea = screen.getByLabelText('项目负责人的岗位职责') as HTMLTextAreaElement;
    const codingIdentity = getTemplateModePrompts(TEMPLATE, 'coding').memberIdentity['project-lead']['zh-CN'];
    expect(identityArea.value).toBe(codingIdentity);
  });

  it('preserves a hand-edited team prompt while switching modes', () => {
    const { container } = render(<Harness />);
    fireEvent.click(container.querySelector('[data-template-workflow-toggle]')!);
    const teamArea = screen.getByLabelText('TEAM.md') as HTMLTextAreaElement;

    fireEvent.change(teamArea, { target: { value: '我的自定义提示词' } });
    fireEvent.click(screen.getByRole('tab', { name: '编程' }));

    expect(teamArea.value).toBe('我的自定义提示词');

    // Identities that were not edited still follow the new mode.
    fireEvent.click(container.querySelector('[data-template-member-identity-toggle="project-lead"]')!);
    const identityArea = screen.getByLabelText('项目负责人的岗位职责') as HTMLTextAreaElement;
    const codingIdentity = getTemplateModePrompts(TEMPLATE, 'coding').memberIdentity['project-lead']['zh-CN'];
    expect(identityArea.value).toBe(codingIdentity);
  });
});
