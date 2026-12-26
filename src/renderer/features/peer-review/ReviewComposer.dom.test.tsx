import { renderHook, act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { provisionTeamFromTemplate } from '../team-templates/templateProvisioner';
import { i18n } from '@/i18n';
import { reviewRun, seat } from './peerReviewTestData';
import { PeerReviewToggle } from './PeerReviewToggle';
import { useReviewComposer } from './ReviewComposer';
import { PeerReviewProgressBar } from './PeerReviewProgressBar';
import { updatePeerReviewPreferences, resolveAdvisoryTeamCandidates, resetPeerReviewPreferencesForTest, evaluatePeerReviewSend, resolvePeerReviewStopAction } from './peerReviewConfig';
import { peerReviewRunStore } from './peerReviewRunStore';

const send = vi.fn();
const start = vi.fn();
const stop = vi.fn();
vi.mock('@/hooks/useConfig', () => ({ useConfig: () => ({
  projects: [{ id: 'team', path: '/team', name: 'Advisory', displayName: '顾问团队' }], config: { agents: [] },
}) }));
vi.mock('@/config/services/employeeService', () => ({
  subscribeEmployees: () => () => undefined,
  listEmployees: async () => ['主持人','Advisor'].map((name,i) => ({
    name, id: String(i), teamAgentId: 'team', activeSessionId: String(i),
    coordinatorGuardrails: { forbidDirectCodeWrites: true },
    defaultTarget: { runtime: 'builtin', providerId: 'p', model: 'm' },
  })),
}));
vi.mock('@/api/sessionClient', () => ({ getSessions: async () => [{ id: '1', runtime: 'builtin', model: 'live', providerId: 'p' }] }));
vi.mock('../team-templates/useTemplateModelCatalogs', () => ({ useTemplateModelCatalogs: () => ({visibleProviders: [], defaultModelSelection:{}}) }));
vi.mock('../team-templates/TemplateConfigView', () => ({ MemberModelPicker: () => <span>model</span> }));
vi.mock('../team-templates/templateProvisioner', () => ({ provisionTeamFromTemplate: vi.fn() }));
function Harness() {
  const review = useReviewComposer({sessionId: 'test', workspacePath: '/work', messages: [], tabApi: { apiGet: vi.fn(), apiPost: start }}, send);
  return <>
    {review.entry()}
    {review.panel}
    <button onClick={() => void review.send('question')}>send</button>
  </>;
}
beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  resetPeerReviewPreferencesForTest();
  start.mockResolvedValue({ run: reviewRun() });
  vi.spyOn(peerReviewRunStore, 'follow').mockImplementation(() => undefined);
  vi.spyOn(peerReviewRunStore, 'loadSession').mockResolvedValue();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); localStorage.clear(); });
it('arms only after linking and resets on successful submit', async () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: '多模型评审', pressed: false }));
  await screen.findByTestId('peer-review-setup-card', {}, { timeout: 5000 });
  const choose = screen.queryByText('关联已有顾问团队');
  if (choose) fireEvent.click(choose);
  fireEvent.click(await screen.findByText('关联并开启'));
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(await screen.findByRole('button', { name: '多模型评审', pressed: false })).toBeVisible();
  fireEvent.click(screen.getByText('send'));
  expect(send).toHaveBeenCalledOnce();
  expect(start.mock.calls[0][1].request.seats.map((s: { employeeId: string }) => s.employeeId)).toEqual(['1']);
});
it('keeps pinned review enabled and does not discard failed drafts', async () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: '多模型评审', pressed: false }));
  await screen.findByTestId('peer-review-setup-card', {}, { timeout: 5000 });
  const choose = screen.queryByText('关联已有顾问团队');
  if (choose) fireEvent.click(choose);
  fireEvent.click(await screen.findByText('关联并开启'));
  fireEvent.click(screen.getByRole('button', { name: '多模型评审 · 本轮' }));
  fireEvent.click(screen.getByText('常驻开启'));
  fireEvent.keyDown(document, { key: 'Escape' });
  start.mockRejectedValueOnce({ error: 'specific', message: 'generic' });
  fireEvent.click(screen.getByText('send'));
  expect(await screen.findByText('specific')).toBeVisible();
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('button', { name: '多模型评审 · 常驻', pressed: true })).toBeVisible();
});
it('progress expands per seat and cancels only by explicit action', () => {
  const run = reviewRun({phase: 'round1_running'});
  const view = render(<PeerReviewProgressBar run={run} onCancel={stop} />);
  fireEvent.click(screen.getByText(/第 1 轮独立初审中/));
  expect(screen.getByText(run.seats[0].spec.displayName)).toBeVisible();
  fireEvent.click(screen.getByText('取消'));
  view.unmount();
  expect(stop).toHaveBeenCalledOnce();
});

it('routes idle stop only to review and never reviews a decision turn', () => {
  const activeExecutingRun = reviewRun({phase: 'round1_running'});
  expect(resolvePeerReviewStopAction({activeExecutingRun, isMainTurnBusy: false})).toBe('cancel_peer_review');
  expect(resolvePeerReviewStopAction({activeExecutingRun, isMainTurnBusy: true})).toBe('stop_main_turn');
  expect(evaluatePeerReviewSend({activeExecutingRun, armed:true, hasAttachments:false, isDecisionTurn:true}).kind).toBe('passthrough');
});

vi.mock('../team-templates/teamFolderPath', () => ({findAvailablePath: async () => '/new', resolveDefaultParentDir: async () => '/'}));
it('creates a persistent team with two reviewers without rendering their prompts', async () => {
  vi.mocked(provisionTeamFromTemplate).mockResolvedValue({teamAgentId: 'team'} as Awaited<ReturnType<typeof provisionTeamFromTemplate>>);
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: '多模型评审', pressed: false }));
  await screen.findByTestId('peer-review-setup-card', {}, { timeout: 5000 });
  const choose = screen.queryByText('新建顾问团队');
  if (choose) fireEvent.click(choose);
  expect(screen.getByTestId('peer-review-setup-card').closest('[data-floating-ui-portal]')).toBeTruthy();
  expect(screen.getByText('Claude 顾问').closest('.overflow-y-auto')).toBeTruthy();
  expect(screen.getByText('2 轮交叉互挑')).toBeVisible();
  expect(screen.getByText(/每次提问/)).toBeVisible();
  expect(screen.getAllByText('model')).toHaveLength(2);
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByLabelText('Claude 顾问'));
  expect(screen.getByText(/每次提问 7 次/)).toBeVisible();
  fireEvent.click(screen.getByLabelText('Claude 顾问'));
  fireEvent.click(screen.getByText('创建顾问团队并开启'));
  await waitFor(() => expect(provisionTeamFromTemplate).toHaveBeenCalledOnce());
  expect(vi.mocked(provisionTeamFromTemplate).mock.calls[0][0].displayName).toBe('顾问团队-2');
  expect(vi.mocked(provisionTeamFromTemplate).mock.calls[0][0].members).toHaveLength(3);
});

it.each(['projects', 'agents', 'employees'])('handles malformed %s without crashing the chat', key => {
  const input = { projects: [{ id: 'team' }], agents: [], employees: [], [key]: {} };
  expect(resolveAdvisoryTeamCandidates(input as unknown as Parameters<typeof resolveAdvisoryTeamCandidates>[0])).toEqual([]);
});

it('keeps the review armed through dialog, round, pin and configuration changes', async () => {
  const { container } = render(<Harness />);
  const trigger = screen.getByRole('button', { name: '多模型评审' });
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(trigger.querySelector('.app-icon-scale')).toBeTruthy();
  fireEvent.click(trigger);
  await screen.findByTestId('peer-review-setup-card');
  const link = screen.queryByText('关联已有顾问团队');
  if (link) fireEvent.click(link);
  fireEvent.click(await screen.findByText('关联并开启'));
  expect(screen.queryByTestId('peer-review-composer-bar')).toBeNull();
  expect(trigger).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('dialog')).toHaveTextContent('2 轮');
  fireEvent.click(screen.getByText('评审轮次'));
  expect(screen.getByRole('dialog')).toHaveTextContent('1 轮');
  fireEvent.click(screen.getByText('常驻开启'));
  fireEvent.click(screen.getByText('取消常驻'));
  expect(trigger).toHaveAttribute('aria-pressed', 'true');
  fireEvent.keyDown(document, {key:'Escape'});
  expect(trigger).toHaveFocus();
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(trigger);
  fireEvent.mouseDown(document.body);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(trigger);
  fireEvent.click(screen.getByText('配置'));
  const drawer = await screen.findByTestId('peer-review-config-drawer');
  expect(container.contains(drawer)).toBe(false);
  expect(drawer.closest('.overflow-y-auto')).toBeTruthy();
  expect(drawer).not.toHaveTextContent('默认提示词');
  fireEvent.click(screen.getByText(/添加席位/));
  expect(screen.getAllByText('model')).toHaveLength(2);
  fireEvent.keyDown(document, {key:'Escape'});
  expect(trigger).toHaveFocus();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByText('关闭评审'));
  expect(trigger).toHaveAttribute('aria-pressed','false');
  fireEvent.click(trigger);
  expect(trigger).toHaveAttribute('aria-pressed', 'true');
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

it('keeps vendor icons outside the narrow label and counts distinct overflow vendors', async () => {
  updatePeerReviewPreferences({ linkedTeamId: 'team', pinned: true });
  const { result } = renderHook(() => useReviewComposer({
    sessionId: null, workspacePath: '/work', messages: [],
  }, send));
  await waitFor(() => expect(result.current.review.linkedCandidate).toBeTruthy());
  const review = result.current.review;
  const team = review.linkedCandidate!;
  const seats = ['gpt-4o','gpt-5','gemini','claude','deepseek'].map(modelId =>
    ({ ...seat(modelId, modelId).spec, modelId }));
  const linkedCandidate = { ...team, snapshot: { ...team.snapshot, seats } };
  const { rerender } = render(<PeerReviewToggle review={{ ...review, linkedCandidate }} />);
  const trigger = screen.getByRole('button', { name: '多模型评审 · 常驻' });
  expect(trigger.querySelector('.toolbar-label')).toHaveTextContent('多模型评审');
  expect(trigger.querySelector('.toolbar-label [data-vendor]')).toBeNull();
  expect([...trigger.querySelectorAll('[data-vendor]')].map(el => el.getAttribute('data-vendor')))
    .toEqual(['openai','gemini','claude']);
  expect(trigger).toHaveTextContent('+1');
  rerender(<PeerReviewToggle review={{ ...review, linkedCandidate: null }} />);
  expect(trigger.querySelector('.peer-review-seats')).toBeNull();
});

it('starts a launcher one-shot on the materialized owner even with local toggle off', async () => {
  updatePeerReviewPreferences({ linkedTeamId: 'team' });
  const { result } = renderHook(() => useReviewComposer({
    sessionId: 'pending-tab', workspacePath: '/work', messages: [],
    materializeOwner: async () => ({ sessionId: 'created' }),
    tabApi: { apiGet: vi.fn(), apiPost: start },
  }, send));
  await waitFor(() => expect(result.current.review.linkedCandidate).toBeTruthy());
  expect(result.current.review.armed).toBe(false);
  await act(async () => {
    expect(await result.current.startReviewForPrompt('first', {
      launch: { teamId: 'team', roundMode: 'one_round' },
    })).toBe('started');
  });
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0][1].request).toMatchObject({ callerSessionId: 'created', roundMode: 'one_round' });
  expect(send).not.toHaveBeenCalled();
});

it('blocks running reviews and renders the running indicator', () => {
  const { result } = renderHook(() => useReviewComposer({
    sessionId: null, workspacePath: '/work', messages: [],
  }, send));
  const review = { ...result.current.review, activeExecutingRun: reviewRun({ phase: 'round1_running' }) };
  render(<PeerReviewToggle review={review} />);
  const trigger = screen.getByRole('button', { name: '多模型评审 · 评审中' });
  expect(trigger).toBeDisabled();
  expect(trigger.closest('[data-state]')).toHaveAttribute('data-state', 'running');
  expect(trigger).toHaveAttribute('aria-pressed', 'true');
});

it('matches the idle permission and plugin toolbar typography, spacing and icon size', () => {
  render(<Harness />);
  const trigger = screen.getByRole('button', { name: '多模型评审', pressed: false });
  expect(trigger).toHaveClass('h-[30px]', 'items-center', 'gap-1.5', 'px-2', 'text-sm', 'font-medium', 'text-[var(--ink-muted)]');
  expect(trigger.querySelector('svg')).toHaveClass('h-4', 'w-4', 'shrink-0');
  expect(trigger.querySelector('.toolbar-label')).toHaveTextContent('多模型评审');
});
