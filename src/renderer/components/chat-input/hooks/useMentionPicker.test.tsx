import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  sessions: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@/api/sessionClient", () => ({ getSessions: mocks.sessions }));

import {
  buildMentionTeamGroups,
  useMentionPicker,
  type MentionOption,
  type RawMentionSession,
  type SessionWorkspaceMeta,
} from "./useMentionPicker";
import { MentionPicker } from "../components/MentionPicker";

const sessionItem = (
  id: string,
  title = id,
  agentDir = "/ws",
  extra: Partial<RawMentionSession> = {},
): RawMentionSession => ({
  id,
  title,
  agentDir,
  lastActiveAt: "2026-12-06T00:00:00.000Z",
  ...extra,
});

function PickerView({
  query,
  workspace = "/ws",
  currentSessionId = null,
  workspaces,
  localWorkspaceIcons,
  onChoose = () => {},
}: {
  query: string;
  workspace?: string | null;
  currentSessionId?: string | null;
  workspaces?: readonly SessionWorkspaceMeta[];
  localWorkspaceIcons?: Readonly<Record<string, string | undefined>>;
  onChoose?: (option: MentionOption) => void;
}) {
  const picker = useMentionPicker(true, query, workspace, currentSessionId, workspaces);
  return (
    <MentionPicker
      picker={picker}
      query={query}
      onChoose={onChoose}
      onKeyDown={() => {}}
      localWorkspaceIcons={localWorkspaceIcons}
    />
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
  mocks.invoke.mockResolvedValue({ items: [], complete: true });
  mocks.sessions.mockResolvedValue([]);
});

afterEach(() => vi.clearAllMocks());

describe("cascading mention picker (Plan A: Teams -> Agents)", () => {
  it("renders a 2-column cascading Team -> Agent layout with current team first, no legacy Agent/任务 labels, and zero agent discovery calls", async () => {
    const workspaces: SessionWorkspaceMeta[] = [
      { path: "/other/advisor", name: "顾问团队", agentId: "agent-advisor", icon: "clay-sky" },
      { path: "/ws", name: "项目执行团队", agentId: "agent-current", icon: "oil-violet" },
      { path: "/other/empty", name: "设计团队", agentId: "agent-design" },
      { path: "/other/archived", name: "已归档团队", agentId: "agent-archived", archived: true },
    ];
    mocks.sessions.mockResolvedValue([
      sessionItem("s-current", "当前自己", "/ws", { lastActiveAt: "2026-12-06T09:00:00.000Z" }),
      sessionItem("s-lead", "项目负责人", "/ws", {
        lastActiveAt: "2026-12-06T01:00:00.000Z",
        pinnedAt: "2026-12-06T08:00:00.000Z",
      }),
      sessionItem("s-dev", "前端开发", "/ws", { lastActiveAt: "2026-12-06T05:00:00.000Z" }),
      sessionItem("s-advisor", "架构顾问", "/other/advisor", { lastActiveAt: "2026-12-06T06:00:00.000Z" }),
      sessionItem("s-archived", "归档旧智能体", "/other/archived", { lastActiveAt: "2026-12-06T07:00:00.000Z" }),
    ]);

    const onChoose = vi.fn();
    render(
      <PickerView
        query=""
        currentSessionId="s-current"
        workspaces={workspaces}
        onChoose={onChoose}
      />,
    );

    const panel = await waitFor(() => {
      const el = document.querySelector('[data-mention-picker-panel][data-mention-mode="cascading"]') as HTMLElement | null;
      expect(el).toBeInTheDocument();
      return el!;
    });

    // Never invokes legacy Agent discovery or renders old Agent / 任务 / @Agent-id labels
    expect(mocks.invoke).not.toHaveBeenCalledWith("cmd_agent_discovery", expect.anything());
    expect(screen.queryByText("Agent")).not.toBeInTheDocument();
    expect(screen.queryByText("任务")).not.toBeInTheDocument();

    // Left column lists teams with current team first and archived team excluded
    const tablist = within(panel).getByRole("tablist", { name: "团队" });
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "项目执行团队2",
      "顾问团队1",
      "设计团队0",
    ]);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(tabs[0].querySelector('[data-workspace-icon="oil-violet"]')).toBeInTheDocument();
    expect(tabs[1].querySelector('[data-workspace-icon="clay-sky"]')).toBeInTheDocument();
    expect(screen.queryByText("已归档团队")).not.toBeInTheDocument();

    // Right column lists agents of the active team, pinned first, without repeating team name on each row
    const listbox = within(panel).getByRole("listbox", { name: "提及选项" });
    const options = within(listbox).getAllByRole("option");
    expect(options.map((opt) => opt.textContent)).toEqual(["项目负责人", "前端开发"]);
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    expect(within(listbox).queryByText("当前自己")).not.toBeInTheDocument();
    expect(within(listbox).queryByText("架构顾问")).not.toBeInTheDocument();

    // Hovering another team immediately switches the right column without changing panel width
    fireEvent.mouseEnter(tabs[1]);
    expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    const advisorOptions = within(listbox).getAllByRole("option");
    expect(advisorOptions.map((opt) => opt.textContent)).toEqual(["架构顾问"]);
    expect(advisorOptions[0]).toHaveAttribute("aria-selected", "true");

    // Clicking an agent emits a session pick (for `@Session-id:` insertion)
    fireEvent.click(advisorOptions[0]);
    expect(onChoose).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "session",
        key: "session:s-advisor",
        value: expect.objectContaining({
          id: "s-advisor",
          title: "架构顾问",
          workspaceName: "顾问团队",
          sameWorkspace: false,
          agentId: "agent-advisor",
        }),
      }),
    );

    // Switching to an empty team shows the minimal empty state
    fireEvent.click(tabs[2]);
    expect(within(listbox).getByText("暂无智能体")).toBeInTheDocument();
  });

  it("splits the cascading panel 45/55 so ordinary team names fit", async () => {
    mocks.sessions.mockResolvedValue([sessionItem("a", "智能体一号")]);
    render(<PickerView query="" />);
    const teams = await screen.findByRole("tablist");
    const panel = teams.closest<HTMLElement>("[data-mention-picker-panel]")!;
    expect(panel).toHaveClass("w-[480px]", "max-w-[calc(100vw-2rem)]");
    expect(teams.parentElement).toHaveClass("w-[45%]", "shrink-0");
  });

  it("localizes cascading headings and empty state in English", async () => {
    await i18n.changeLanguage("en-US");
    mocks.sessions.mockResolvedValue([]);
    render(
      <PickerView
        query=""
        workspaces={[{ path: "/ws", name: "Core Team", agentId: "a1" }]}
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole("tablist", { name: "Teams" })).toBeInTheDocument(),
    );
    expect(screen.getByText("Agents")).toBeInTheDocument();
    expect(screen.getByText("No agents yet")).toBeInTheDocument();
  });

  it("switches to a flat cross-team search list when typing @keyword with team attribution and no-match empty state", async () => {
    const workspaces: SessionWorkspaceMeta[] = [
      { path: "/ws", name: "项目执行团队", agentId: "agent-current" },
      { path: "/other/advisor", name: "顾问团队", agentId: "agent-advisor" },
    ];
    mocks.sessions.mockResolvedValue([
      sessionItem("s-dev", "前端开发", "/ws", { lastActiveAt: "2026-12-06T01:00:00.000Z" }),
      sessionItem("s-advisor", "架构顾问", "/other/advisor", { lastActiveAt: "2026-12-06T02:00:00.000Z" }),
    ]);

    const onChoose = vi.fn();
    const view = render(
      <PickerView query="顾问" workspaces={workspaces} onChoose={onChoose} />,
    );

    await waitFor(() =>
      expect(document.querySelector('[data-mention-mode="search"]')).toBeInTheDocument(),
    );
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();

    const listbox = screen.getByRole("listbox", { name: "提及选项" });
    const options = within(listbox).getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("架构顾问");
    expect(options[0]).toHaveTextContent("顾问团队");

    fireEvent.click(options[0]);
    expect(onChoose).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "session",
        value: expect.objectContaining({ id: "s-advisor", workspaceName: "顾问团队" }),
      }),
    );

    // Unmatched query renders compact no-matches state
    view.rerender(<PickerView query="不存在的关键词" workspaces={workspaces} onChoose={onChoose} />);
    await waitFor(() => expect(screen.getByText("没有匹配结果")).toBeInTheDocument());
  });

  it("supports keyboard navigation between left teams pane and right agents pane", async () => {
    const workspaces: SessionWorkspaceMeta[] = [
      { path: "/ws", name: "当前团队", agentId: "a-cur" },
      { path: "/other/b", name: "二号团队", agentId: "a-b" },
    ];
    mocks.sessions.mockResolvedValue([
      sessionItem("a1", "智能体一", "/ws", { lastActiveAt: "2026-12-06T05:00:00.000Z" }),
      sessionItem("a2", "智能体二", "/ws", { lastActiveAt: "2026-12-06T04:00:00.000Z" }),
      sessionItem("b1", "二号负责人", "/other/b", { lastActiveAt: "2026-12-06T03:00:00.000Z" }),
    ]);

    const { result } = renderHook(() =>
      useMentionPicker(true, "", "/ws", null, workspaces),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.activePane).toBe("agents");
    expect(result.current.selectedKey).toBe("session:a1");

    // ArrowDown moves in agents pane
    act(() => result.current.move(1));
    expect(result.current.selectedKey).toBe("session:a2");

    // ArrowLeft switches focus to teams pane; ArrowDown moves to second team and auto-selects its first agent
    act(() => result.current.switchPane("teams"));
    expect(result.current.activePane).toBe("teams");
    act(() => result.current.move(1));
    expect(result.current.activeTeam?.name).toBe("二号团队");
    expect(result.current.selectedKey).toBe("session:b1");

    // ArrowRight moves back to agents pane
    act(() => result.current.switchPane("agents"));
    expect(result.current.activePane).toBe("agents");
  });

  it("bounds a stalled session load at 2s and recovers cleanly on retry while rejecting stale responses", async () => {
    vi.useFakeTimers();
    try {
      let resolveStalled!: (value: RawMentionSession[]) => void;
      mocks.sessions.mockImplementationOnce(
        () =>
          new Promise<RawMentionSession[]>((resolve) => {
            resolveStalled = resolve;
          }),
      );

      const { result } = renderHook(() => useMentionPicker(true, "", "/ws"));
      expect(result.current.loading).toBe(true);

      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(result.current.loading).toBe(false);
      expect(result.current.error).toBe(true);
      expect(result.current.allOptions).toEqual([{ kind: "retry", key: "session:retry" }]);

      mocks.sessions.mockResolvedValueOnce([sessionItem("fresh", "新智能体")]);
      await act(async () => {
        result.current.activateControl({ kind: "retry", key: "session:retry" });
      });
      await act(async () => resolveStalled([sessionItem("stale", "过期智能体")]));
      expect(result.current.error).toBe(false);
      expect(result.current.allOptions.map((item) => item.key)).toEqual(["session:fresh"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("orders current team first and sorts sessions within each team by pinnedAt then lastActiveAt", () => {
    const groups = buildMentionTeamGroups(
      [
        sessionItem("normal-new", "最新普通", "/ws", { lastActiveAt: "2026-12-06T09:00:00.000Z" }),
        sessionItem("pinned-old", "置顶负责人", "/ws", {
          lastActiveAt: "2026-12-05T01:00:00.000Z",
          pinnedAt: "2026-12-06T01:00:00.000Z",
        }),
      ],
      "/ws",
      null,
      [{ path: "/ws", name: "主力团队", icon: "clay-sky" }],
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].sessions.map((s) => s.id)).toEqual(["pinned-old", "normal-new"]);
  });

  it("never offers deleted-team orphan sessions when a new blank team reuses the workspace path", () => {
    const workspaces: SessionWorkspaceMeta[] = [
      { path: "/ws/AAA", name: "AAA", agentId: "agent-new" },
    ];
    const employees = [
      {
        id: "emp-old-lead",
        teamAgentId: "agent-old-AAA",
        activeSessionId: "s-old-lead",
        archivedSessionIds: ["s-old-archived"],
      },
      {
        id: "emp-live",
        teamAgentId: "agent-new",
        activeSessionId: "s-live",
        archivedSessionIds: [],
      },
    ];
    const groups = buildMentionTeamGroups(
      [
        sessionItem("s-old-lead", "旧项目负责人", "/ws/AAA", { employeeId: "emp-old-lead" }),
        sessionItem("s-old-archived", "旧归档会话", "/ws/AAA"),
        sessionItem("s-old-explicit", "旧团队成员", "/ws/AAA", { agentId: "agent-old-AAA" }),
        sessionItem("s-live", "在线负责人", "/ws/AAA", { employeeId: "emp-live" }),
        sessionItem("s-new-ordinary", "新团队普通会话", "/ws/AAA"),
      ],
      "/ws/AAA",
      null,
      workspaces,
      employees,
    );
    const ids = groups.flatMap((group) => group.sessions.map((session) => session.id)).sort();
    expect(ids).toEqual(["s-live", "s-new-ordinary"]);
  });

  it("matches legacy project.id aliases, retains missing teamAgentId records, and blocks explicit dead teams", () => {
    const workspaces: SessionWorkspaceMeta[] = [
      { path: "/ws", name: "项目团队", id: "proj-old-id", agentId: "agent-new-id" },
    ];
    const employees = [
      { id: "emp-old-id", teamAgentId: "proj-old-id", activeSessionId: "s-old-id", archivedSessionIds: [] },
      { id: "emp-missing", activeSessionId: "s-missing", archivedSessionIds: [] },
      { id: "emp-dead", teamAgentId: "dead-team", activeSessionId: "s-dead", archivedSessionIds: [] },
    ];
    const groups = buildMentionTeamGroups(
      [
        sessionItem("s-old-id", "旧ID会话", "/ws", { agentId: "proj-old-id", employeeId: "emp-old-id" }),
        sessionItem("s-missing", "缺字段会话", "/ws", { employeeId: "emp-missing" }),
        sessionItem("s-dead", "死团队会话", "/ws", { agentId: "dead-team", employeeId: "emp-dead" }),
      ],
      "/ws",
      null,
      workspaces,
      employees,
    );
    const ids = groups.flatMap((group) => group.sessions.map((session) => session.id)).sort();
    expect(ids).toEqual(["s-missing", "s-old-id"]);
  });

  it("recomputes immediately without stale cache when employees or deletedSessions update", async () => {
    const workspaces: SessionWorkspaceMeta[] = [
      { path: "/ws", name: "主力团队", id: "proj-1", agentId: "agent-1" },
    ];
    mocks.sessions.mockResolvedValue([
      sessionItem("s-active", "新会话", "/ws", { lastActiveAt: "2026-12-23T10:00:00.000Z", employeeId: "emp-1" }),
      sessionItem("s-old", "旧换轮会话", "/ws", { lastActiveAt: "2026-12-23T09:00:00.000Z", employeeId: "emp-1" }),
      sessionItem("s-fired", "待解雇会话", "/ws", { lastActiveAt: "2026-12-23T08:00:00.000Z" }),
    ]);

    const { result, rerender } = renderHook(
      ({
        employees,
        deletedSessions,
      }: {
        employees: Array<{
          id: string;
          name?: string;
          teamAgentId?: string;
          activeSessionId?: string;
          archivedSessionIds?: string[];
        }>;
        deletedSessions: ReadonlySet<string>;
      }) => useMentionPicker(true, "", "/ws", null, workspaces, employees, deletedSessions),
      {
        initialProps: {
          employees: [
            {
              id: "emp-1",
              name: "研发一号",
              teamAgentId: "agent-1",
              activeSessionId: "s-active",
              archivedSessionIds: [] as string[],
            },
          ],
          deletedSessions: new Set<string>(),
        },
      },
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.teamGroups[0]?.sessions.map((s) => s.id)).toEqual([
      "s-active",
      "s-old",
      "s-fired",
    ]);

    // After employee reset archives s-old and firing tombstones s-fired, picker updates immediately
    rerender({
      employees: [
        {
          id: "emp-1",
          name: "研发一号（改名）",
          teamAgentId: "agent-1",
          activeSessionId: "s-active",
          archivedSessionIds: ["s-old"],
        },
      ],
      deletedSessions: new Set<string>(["s-fired"]),
    });

    expect(result.current.teamGroups[0]?.sessions.map((s) => ({ id: s.id, title: s.title }))).toEqual([
      { id: "s-active", title: "研发一号（改名）" },
    ]);
  });
});
