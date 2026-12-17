import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '@/config/types';
import {
  CreateTeamMemberModal,
  extractCreateMemberErrorMessage,
  resolveRuntimeForProviderId,
} from './CreateTeamMemberModal';

const mockConfigState = vi.hoisted(() => ({
  config: {
    defaultProviderId: 'deepseek',
    defaultModelSelection: {
      providerId: 'deepseek',
      model: 'deepseek-chat',
    },
  },
  providers: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        { model: 'deepseek-chat', modelName: 'DeepSeek V3' },
      ],
    },
    {
      id: 'codex-sub',
      name: 'Codex (Managed)',
      models: [
        { model: 'gpt-5.3-codex', modelName: 'GPT-5.3 Codex' },
      ],
    },
  ],
  apiKeys: undefined as Record<string, string> | undefined,
  providerVerifyStatus: {},
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => mockConfigState,
}));

describe('CreateTeamMemberModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('validates required name, derives canonical runtime & permissionMode for managed codex, and submits full payload', async () => {
    const onSubmit = vi.fn(async () => undefined);
    const onClose = vi.fn();

    render(
      <CreateTeamMemberModal
        open
        teamName="ATM修改-Gemini"
        onClose={onClose}
        onSubmit={onSubmit}
      />,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('form')).toHaveClass('rounded-xl');
    expect(screen.getByRole('heading')).toHaveClass('text-lg','font-semibold');
    expect(dialog.querySelector('input')).toHaveClass('rounded-lg');
    for (const name of ['取消','创建并对话']) {
      expect(screen.getByRole('button', { name })).toHaveClass('h-9','rounded-lg');
    }
    expect(screen.getByText('所属团队：ATM修改-Gemini')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '创建并对话' }));
    expect(screen.getByRole('alert')).toHaveTextContent('请输入成员名称');
    expect(onSubmit).not.toHaveBeenCalled();

    const nameInput = screen.getByLabelText(/成员名称/);
    fireEvent.change(nameInput, { target: { value: '美杜莎' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '自定义' }));
    const customRoleInput = screen.getByPlaceholderText('输入自定义角色定位…');
    fireEvent.change(customRoleInput, { target: { value: '前端架构师' } });

    const modelTrigger = screen.getByRole('button', { name: '执行模型' });
    expect(modelTrigger).toHaveTextContent('全局默认 · DeepSeek V3');
    fireEvent.click(modelTrigger);
    fireEvent.click(screen.getByRole('button', { name: 'Codex (Managed) · GPT-5.3 Codex' }));

    fireEvent.click(screen.getByRole('button', { name: '重要操作需确认' }));
    fireEvent.click(screen.getByRole('button', { name: '创建并对话' }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith({
        name: '美杜莎',
        roleTitle: '前端架构师',
        defaultTarget: {
          runtime: 'codex',
          providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
          model: 'gpt-5.3-codex',
        },
        permissionMode: 'ask',
      });
    });
  });

  it('surfaces raw Tauri string rejections verbatim inline without closing and supports Escape close', async () => {
    const onSubmit = vi.fn(() => Promise.reject('当前团队已存在同名智能体「萧炎」'));
    const onClose = vi.fn();

    render(
      <CreateTeamMemberModal
        open
        teamName="ATM修改-Gemini"
        onClose={onClose}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText(/成员名称/), { target: { value: '萧炎' } });
    fireEvent.click(screen.getByRole('button', { name: '独立复核' }));
    fireEvent.click(screen.getByRole('button', { name: '创建并对话' }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith({
        name: '萧炎',
        roleTitle: '独立复核',
        defaultTarget: undefined,
        permissionMode: 'full_access',
      });
    });

    expect(await screen.findByRole('alert')).toHaveTextContent('当前团队已存在同名智能体「萧炎」');
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('guards against duplicate synchronous submissions with submittingRef hard lock', async () => {
    let resolveSubmit!: () => void;
    const onSubmit = vi.fn(
      () => new Promise<void>((resolve) => {
        resolveSubmit = resolve;
      }),
    );

    render(
      <CreateTeamMemberModal
        open
        teamName="ATM修改-Gemini"
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByLabelText(/成员名称/), { target: { value: '药老' } });
    const form = screen.getByRole('dialog').querySelector('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '创建中…' })).toBeDisabled();

    resolveSubmit();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '创建并对话' })).not.toBeDisabled();
    });
  });

  it('normalizes provider runtimes and error payloads cleanly', () => {
    expect(resolveRuntimeForProviderId('deepseek')).toBe('builtin');
    expect(resolveRuntimeForProviderId('codex-sub')).toBe('codex');
    expect(resolveRuntimeForProviderId('antigravity-cli')).toBe('antigravity');
    expect(resolveRuntimeForProviderId('claude-code-cli')).toBe('claude-code');

    expect(extractCreateMemberErrorMessage('raw tauri error')).toBe('raw tauri error');
    expect(extractCreateMemberErrorMessage(new Error('error instance'))).toBe('error instance');
    expect(extractCreateMemberErrorMessage({ message: 'object message' })).toBe('object message');
    expect(extractCreateMemberErrorMessage({ error: 'object error' })).toBe('object error');
    expect(extractCreateMemberErrorMessage(null)).toBe('创建成员失败，请稍后重试');
  });
});
