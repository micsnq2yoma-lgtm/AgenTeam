import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateTeamMemberModal } from './CreateTeamMemberModal';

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
      runtime: 'builtin',
      models: [
        { model: 'deepseek-chat', modelName: 'DeepSeek V3' },
      ],
    },
    {
      id: 'antigravity-cli',
      name: 'Antigravity',
      runtime: 'antigravity',
      models: [
        { model: 'gemini-4-neon', modelName: 'Gemini 4 Neon' },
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

  it('validates required member name, supports custom role, model selection and permission mode, and submits full payload', async () => {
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

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('所属团队：ATM修改-Gemini')).toBeInTheDocument();

    // Empty name blocks submission and shows inline error
    fireEvent.click(screen.getByRole('button', { name: '创建并对话' }));
    expect(screen.getByRole('alert')).toHaveTextContent('请输入成员名称');
    expect(onSubmit).not.toHaveBeenCalled();

    // Fill name, choose custom role, explicit model, and confirm permission mode
    const nameInput = screen.getByLabelText(/成员名称/);
    fireEvent.change(nameInput, { target: { value: '美杜莎' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '自定义' }));
    const customRoleInput = screen.getByPlaceholderText('输入自定义角色定位…');
    fireEvent.change(customRoleInput, { target: { value: '前端架构师' } });

    const modelTrigger = screen.getByRole('button', { name: '执行模型' });
    expect(modelTrigger).toHaveTextContent('全局默认 · DeepSeek V3');
    fireEvent.click(modelTrigger);
    fireEvent.click(screen.getByRole('button', { name: 'Antigravity · Gemini 4 Neon' }));

    fireEvent.click(screen.getByRole('button', { name: '重要操作需确认' }));

    fireEvent.click(screen.getByRole('button', { name: '创建并对话' }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith({
        name: '美杜莎',
        roleTitle: '前端架构师',
        defaultTarget: {
          providerId: 'antigravity-cli',
          model: 'gemini-4-neon',
        },
        permissionMode: 'auto',
        seedMaxPermission: false,
      });
    });
  });

  it('submits global default model with fullAgency permission by default and surfaces backend errors without closing', async () => {
    const onSubmit = vi.fn(async () => {
      throw new Error('同团队已存在名为「萧炎」的智能体');
    });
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
        permissionMode: 'fullAgency',
        seedMaxPermission: true,
      });
    });

    expect(await screen.findByRole('alert')).toHaveTextContent('同团队已存在名为「萧炎」的智能体');
    expect(onClose).not.toHaveBeenCalled();

    // Escape closes modal
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
