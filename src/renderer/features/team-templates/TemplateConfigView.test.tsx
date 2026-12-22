import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Provider } from '@/config/types';
import { i18n } from '@/i18n';
import type { RuntimeDetections } from '../../../shared/types/runtime';
import {
  createDraftMembersFromTemplate,
  DEFAULT_TEMPLATE_DOMAIN_MODE,
  getBuiltinTeamTemplate,
  getTemplateModePrompts,
  resolvePromptLocale,
  type BuiltinTeamTemplate,
} from './builtinTemplates';
import TemplateConfigView, {
  type TemplateAntigravityCatalog,
  type TemplateConfigDraft,
  type TemplateExternalCliCatalog,
} from './TemplateConfigView';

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

function ModelEffortHarness({
  providers,
  apiKeys,
  runtimeDetections,
  antigravityCatalog,
  codexCliCatalog,
  initialSelection,
  onDraftChange,
}: {
  providers: Provider[];
  apiKeys: Record<string, string>;
  runtimeDetections?: RuntimeDetections;
  antigravityCatalog?: TemplateAntigravityCatalog;
  codexCliCatalog?: TemplateExternalCliCatalog;
  initialSelection?: { runtime?: string; providerId?: string; model?: string };
  onDraftChange?: (draft: TemplateConfigDraft) => void;
}) {
  const [draft, setDraft] = useState<TemplateConfigDraft>(() => {
    const base = buildDraft();
    return {
      ...base,
      members: createDraftMembersFromTemplate(TEMPLATE, initialSelection ?? {}, 'zh-CN', base.domainMode),
    };
  });
  return (
    <TemplateConfigView
      template={TEMPLATE}
      draft={draft}
      duplicateName={false}
      canCreate
      creating={false}
      error={null}
      providers={providers}
      apiKeys={apiKeys}
      verifyStatus={{}}
      runtimeDetections={runtimeDetections}
      antigravityCatalog={antigravityCatalog}
      codexCliCatalog={codexCliCatalog}
      imBotCandidates={[]}
      onChangeDraft={(updater) => {
        setDraft((prev) => {
          const next = updater(prev);
          onDraftChange?.(next);
          return next;
        });
      }}
      onAddMember={vi.fn()}
      onRemoveMember={vi.fn()}
      onPickWorkDir={vi.fn()}
      onBack={vi.fn()}
      onClose={vi.fn()}
      onCreate={vi.fn()}
    />
  );
}

describe('TemplateConfigView reasoning effort choices parity', () => {
  const providers: Provider[] = [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      vendor: 'DeepSeek',
      cloudProvider: 'deepseek',
      type: 'api',
      isBuiltin: true,
      apiProtocol: 'anthropic',
      primaryModel: 'deepseek-flash',
      config: { baseUrl: 'https://api.deepseek.com/anthropic' },
      models: [
        { model: 'deepseek-flash', modelName: 'DeepSeek V4.1 Flash 1214', modelSeries: 'deepseek' },
      ],
    },
    {
      id: 'deepseek-openai',
      name: 'DeepSeek OpenAI',
      vendor: 'DeepSeek',
      cloudProvider: 'deepseek',
      type: 'api',
      isBuiltin: true,
      apiProtocol: 'openai',
      primaryModel: 'deepseek-chat',
      config: { baseUrl: 'https://api.deepseek.com/v1' },
      models: [
        { model: 'deepseek-chat', modelName: 'DeepSeek Chat', modelSeries: 'deepseek' },
      ],
    },
  ];
  const apiKeys = {
    deepseek: 'sk-ds-test',
    'deepseek-openai': 'sk-ds-openai-test',
  };
  const runtimeDetections: RuntimeDetections = {
    builtin: { installed: true },
    'claude-code': { installed: true },
    codex: { installed: true },
    antigravity: { installed: true },
  };
  const antigravityCatalog: TemplateAntigravityCatalog = {
    readiness: 'ready',
    loading: false,
    error: false,
    models: [
      {
        value: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        defaultReasoningEffort: 'high',
        supportedReasoningEfforts: [
          { reasoningEffort: 'low' },
          { reasoningEffort: 'medium' },
          { reasoningEffort: 'high' },
          { reasoningEffort: 'xhigh' },
        ],
      },
      {
        value: 'gemini-2-flash-lite',
        displayName: 'Gemini 2 Flash Lite',
      },
    ],
  };
  const codexCliCatalog: TemplateExternalCliCatalog = {
    loading: false,
    error: false,
    models: [
      {
        value: 'gpt-5.3-codex',
        displayName: 'GPT-5.3-Codex',
        defaultReasoningEffort: 'medium',
      },
    ],
  };

  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('exposes real per-model effort choices (DeepSeek, Claude Code, Codex, Antigravity) and preserves max/xhigh/default', () => {
    let latestDraft: TemplateConfigDraft | null = null;
    const { container } = render(
      <ModelEffortHarness
        providers={providers}
        apiKeys={apiKeys}
        runtimeDetections={runtimeDetections}
        antigravityCatalog={antigravityCatalog}
        codexCliCatalog={codexCliCatalog}
        initialSelection={{ runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-flash' }}
        onDraftChange={(d) => { latestDraft = d; }}
      />,
    );

    const leadTrigger = container.querySelector('[data-template-member-model-trigger="project-lead"]')!;
    fireEvent.click(leadTrigger);

    // 1. DeepSeek (Anthropic protocol) -> default + low/medium/high/xhigh/max
    const getEffortLevels = () => {
      const group = screen.getByRole('group', { name: String(i18n.t('chat:input.reasoningEffort')) });
      return Array.from(within(group).getAllByRole('button')).map((btn) => btn.getAttribute('data-effort'));
    };
    expect(getEffortLevels()).toEqual(['default', 'low', 'medium', 'high', 'xhigh', 'max']);

    // Selecting 'max' persists 'max' and updates the trigger badge
    fireEvent.click(screen.getByRole('button', { name: /Max/ }));
    expect(latestDraft!.members[0].reasoningEffort).toBe('max');
    expect(container.querySelector('[data-template-member-effort-badge="project-lead"]')).toHaveTextContent('Max');

    // Selecting 'default' persists 'default' instead of coercing to 'medium'
    fireEvent.click(leadTrigger);
    fireEvent.click(within(screen.getByRole('group', { name: String(i18n.t('chat:input.reasoningEffort')) })).getByRole('button', { name: /^默认/ }));
    expect(latestDraft!.members[0].reasoningEffort).toBe('default');
    expect(container.querySelector('[data-template-member-effort-badge="project-lead"]')).toHaveTextContent('默认');

    // 2. DeepSeek OpenAI protocol -> includes 'minimal' through 'max'
    fireEvent.click(leadTrigger);
    fireEvent.click(screen.getByRole('button', { name: 'DeepSeek OpenAI' }));
    fireEvent.click(screen.getByRole('button', { name: /DeepSeek Chat/ }));
    expect(getEffortLevels()).toEqual(['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

    // 3. Codex CLI -> minimal..xhigh (no 'max'), selecting 'xhigh' persists 'xhigh'
    fireEvent.click(screen.getByRole('button', { name: 'Codex CLI' }));
    fireEvent.click(screen.getByRole('button', { name: /GPT-5\.3-Codex/ }));
    expect(getEffortLevels()).toEqual(['default', 'minimal', 'low', 'medium', 'high', 'xhigh']);
    fireEvent.click(within(screen.getByRole('group', { name: String(i18n.t('chat:input.reasoningEffort')) })).getByRole('button', { name: /XHigh/ }));
    expect(latestDraft!.members[0].reasoningEffort).toBe('xhigh');
    expect(container.querySelector('[data-template-member-effort-badge="project-lead"]')).toHaveTextContent('XHigh');

    // 4. Antigravity: Gemini 4 Neon exposes low..xhigh; Gemini 2 Flash Lite has no reasoning effort
    fireEvent.click(leadTrigger);
    fireEvent.click(screen.getByRole('button', { name: 'Antigravity' }));
    fireEvent.click(screen.getByRole('button', { name: /Gemini 4 Neon/ }));
    expect(getEffortLevels()).toEqual(['default', 'low', 'medium', 'high', 'xhigh']);

    // Clicking non-reasoning model commits immediately, hides badge, and resets effort to 'default'
    fireEvent.click(screen.getByRole('button', { name: /Gemini 2 Flash Lite/ }));
    expect(latestDraft!.members[0].model).toBe('gemini-2-flash-lite');
    expect(latestDraft!.members[0].reasoningEffort).toBe('default');
    expect(container.querySelector('[data-template-member-effort-badge="project-lead"]')).toBeNull();
  });
});
