import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { provisionTeamFromTemplate } from '../team-templates/templateProvisioner';
import { i18n } from '@/i18n';
import { reviewRun } from './peerReviewTestData';
import { PeerReviewToggle, useReviewComposer } from './ReviewComposer';
import { PeerReviewProgressBar } from './PeerReviewProgressBar';
import { resolveAdvisoryTeamCandidates, resetPeerReviewPreferencesForTest, evaluatePeerReviewSend, resolvePeerReviewStopAction } from './peerReviewConfig';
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
    <PeerReviewToggle enabled={review.enabled} onToggle={review.toggle} />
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
  fireEvent.click(screen.getByRole('switch', { name: '多模型评审', checked: false }));
  await screen.findByTestId('peer-review-setup-card', {}, { timeout: 5000 });
  const choose = screen.queryByText('关联已有顾问团队');
  if (choose) fireEvent.click(choose);
  fireEvent.click(await screen.findByText('关联并开启'));
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(await screen.findByRole('switch', { name: '多模型评审', checked: false })).toBeVisible();
  fireEvent.click(screen.getByText('send'));
  expect(send).toHaveBeenCalledOnce();
  expect(start.mock.calls[0][1].request.seats.map((s: { employeeId: string }) => s.employeeId)).toEqual(['1']);
});
it('keeps pinned review enabled and does not discard failed drafts', async () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('switch', { name: '多模型评审', checked: false }));
  await screen.findByTestId('peer-review-setup-card', {}, { timeout: 5000 });
  const choose = screen.queryByText('关联已有顾问团队');
  if (choose) fireEvent.click(choose);
  fireEvent.click(await screen.findByText('关联并开启'));
  fireEvent.click(screen.getByText('常驻开启'));
  start.mockRejectedValueOnce({ error: 'specific', message: 'generic' });
  fireEvent.click(screen.getByText('send'));
  expect(await screen.findByText('specific')).toBeVisible();
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('switch', { name: '多模型评审', checked: true })).toBeVisible();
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
  fireEvent.click(screen.getByRole('switch', { name: '多模型评审', checked: false }));
  await screen.findByTestId('peer-review-setup-card', {}, { timeout: 5000 });
  const choose = screen.queryByText('新建顾问团队');
  if (choose) fireEvent.click(choose);
  expect(screen.getAllByText('model')).toHaveLength(2);
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByText('创建顾问团队并开启'));
  await waitFor(() => expect(provisionTeamFromTemplate).toHaveBeenCalledOnce());
  expect(vi.mocked(provisionTeamFromTemplate).mock.calls[0][0].displayName).toBe('顾问团队-2');
  expect(vi.mocked(provisionTeamFromTemplate).mock.calls[0][0].members).toHaveLength(3);
});

it.each(['projects', 'agents', 'employees'])('handles malformed %s without crashing the chat', key => {
  const input = { projects: [{ id: 'team' }], agents: [], employees: [], [key]: {} };
  expect(resolveAdvisoryTeamCandidates(input as unknown as Parameters<typeof resolveAdvisoryTeamCandidates>[0])).toEqual([]);
});
