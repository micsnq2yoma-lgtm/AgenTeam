import {
  act,
  fireEvent,
  render,
  screen,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  sessions: vi.fn(),
  snapshot: {
    authGeneration: 0,
    principalId: null as string | null,
    networkId: null as string | null,
    state: "signedOut",
    revision: 0,
  },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@/api/sessionClient", () => ({ getSessions: mocks.sessions }));
vi.mock("@/features/agent-network/store", () => ({
  useAgentNetworkSnapshot: () => mocks.snapshot,
  useAgentNetworkDirectoryVersion: () =>
    JSON.stringify([
      mocks.snapshot.authGeneration,
      mocks.snapshot.principalId,
      mocks.snapshot.networkId,
    ]),
}));
import { useMentionPicker, type MentionOption, type SessionWorkspaceMeta } from "./useMentionPicker";
import { MentionPicker } from "../components/MentionPicker";
function PickerView({
  query,
  workspaces,
  onChoose = () => {},
}: {
  query: string;
  workspaces?: readonly SessionWorkspaceMeta[];
  onChoose?: (option: MentionOption) => void;
}) {
  const picker = useMentionPicker(true, query, "/ws", null, workspaces);
  return (
    <MentionPicker
      picker={picker}
      query={query}
      onChoose={onChoose}
      onKeyDown={() => {}}
    />
  );
}
const sessionItem = (id: string, title = id, agentDir = "/ws") => ({
  id,
  title,
  agentDir,
  lastActiveAt: "2026-12-06T00:00:00.000Z",
});
const discovery = {
  items: [
    {
      selector: "local",
      name: "Local Agent",
      isLocal: true,
      deviceId: null,
      deviceName: null,
      platform: null,
      description: null,
      source: null,
    },
  ],
  complete: true,
  networkStatus: "signedOut",
  authGeneration: 0,
  principalId: null,
  networkId: null,
};
beforeEach(() => {
  mocks.snapshot = {
    authGeneration: 0,
    principalId: null,
    networkId: null,
    state: "signedOut",
    revision: 0,
  };
  mocks.invoke.mockResolvedValue(discovery);
  mocks.sessions.mockResolvedValue([]);
});
afterEach(() => vi.clearAllMocks());
describe("unified mention picker", () => {
  it("offers Agents and tasks only (never thoughts or files), renders separator between groups, and renames session group to 任务", async () => {
    mocks.sessions.mockResolvedValue([sessionItem("s1", "重构账号系统")]);
    const { result, rerender } = renderHook(
      ({ query }) => useMentionPicker(true, query, "/ws"),
      { initialProps: { query: "" } },
    );
    await waitFor(() =>
      expect(result.current.groups.every((group) => !group.loading)).toBe(true),
    );
    expect(result.current.groups.map((group) => group.kind)).toEqual([
      "agent",
      "session",
    ]);

    const view = render(<PickerView query="" />);
    await waitFor(() =>
      expect(screen.getByRole("group", { name: "Agent" })).toBeInTheDocument(),
    );
    expect(screen.getByRole("group", { name: "任务" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "想法" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "会话" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("separator")).toHaveLength(1);

    // When only one group matches a search query, no leading separator is rendered.
    view.rerender(<PickerView query="重构" />);
    await waitFor(() => expect(screen.getAllByRole("group")).toHaveLength(1));
    expect(screen.getByRole("group", { name: "任务" })).toBeInTheDocument();
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();

    rerender({ query: "txt" });
    await waitFor(() =>
      expect(result.current.groups.every((group) => !group.loading)).toBe(true),
    );
    expect(result.current.groups.map((group) => group.kind)).toEqual([
      "agent",
      "session",
    ]);
  });

  it("reveals at most five more tasks per click and preserves other groups", async () => {
    mocks.sessions.mockResolvedValue(
      Array.from({ length: 17 }, (_, i) =>
        sessionItem(`session-${i}`, `Task ${i}`),
      ),
    );
    function View() {
      const picker = useMentionPicker(true, "", "/ws");
      return (
        <MentionPicker
          picker={picker}
          query=""
          onChoose={(option) => {
            if (["expand", "collapse", "retry"].includes(option.kind))
              picker.activateControl(
                option as Parameters<typeof picker.activateControl>[0],
              );
          }}
          onKeyDown={() => {}}
          localWorkspaceIcons={{ local: "clay-sky" }}
        />
      );
    }
    render(<View />);
    await waitFor(() =>
      expect(screen.getAllByText(/^Task /)).toHaveLength(5),
    );
    expect(document.querySelector('[data-workspace-icon="clay-sky"]')).toBeInTheDocument();
    for (const count of [10, 15, 17]) {
      fireEvent.click(screen.getByText("展开更多"));
      expect(screen.getAllByText(/^Task /)).toHaveLength(count);
      expect(screen.getByText("Local Agent")).toBeInTheDocument();
      expect(
        screen.queryByRole("group", { name: "想法" }),
      ).not.toBeInTheDocument();
    }
    expect(screen.queryByText("展开更多")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("收起"));
    expect(screen.getAllByText(/^Task /)).toHaveLength(5);
  });

  it("publishes first pages together and keeps every choice hidden until then", async () => {
    let resolve!: (value: typeof discovery) => void;
    mocks.invoke.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    mocks.sessions.mockResolvedValue(
      Array.from({ length: 8 }, (_, i) => sessionItem(`s${i}`, `alpha-${i}`)),
    );
    const { result } = renderHook(() =>
      useMentionPicker(true, "a", "/ws"),
    );
    await waitFor(() => expect(result.current.groups[1].loading).toBe(false));
    expect(result.current.loading).toBe(true);
    expect(result.current.allOptions).toEqual([]);
    expect(result.current.selectedKey).toBeUndefined();
    await act(async () => resolve(discovery));
    expect(result.current.loading).toBe(false);
    expect(result.current.selectedKey).toBe("agent:local");
    act(() => result.current.select("session:s2"));
    const expand = result.current.allOptions.find(
      (item) => item.kind === "expand",
    )!;
    act(() => {
      if (expand.kind === "expand") result.current.activateControl(expand);
    });
    expect(result.current.selectedKey).toBe("session:s2");
    expect(
      result.current.groups.map((group) => group.visibleCount > 5),
    ).toEqual([false, true]);
  });

  it.each(["oil-violet", "watercolor-rose"])("uses one loading view, then renders the remote workspace icon %s", async (icon) => {
    let resolve!: (value: unknown) => void;
    mocks.invoke.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    mocks.sessions.mockResolvedValue([sessionItem("s-ready", "Ready task")]);
    render(<PickerView query="" />);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalled());
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.queryByText("Ready task")).not.toBeInTheDocument();
    await act(async () =>
      resolve({
        ...discovery,
        items: [
          {
            ...discovery.items[0],
            selector: "remote",
            name: "Remote Agent",
            isLocal: false,
            icon,
          },
        ],
      }),
    );
    expect(screen.getByText("Ready task")).toBeInTheDocument();
    expect(
      screen
        .getByText("Remote Agent")
        .closest("button")
        ?.querySelector(`[data-workspace-icon="${icon}"]`),
    ).toBeInTheDocument();
  });

  it.each([undefined, null, "future-icon", "lightning", "⚡", "constructor"])(
    "shows the default avatar for unsupported remote icon %s",
    async (icon) => {
      mocks.invoke.mockResolvedValue({
        ...discovery,
        items: [
          {
            ...discovery.items[0],
            selector: "remote",
            name: "Remote Agent",
            isLocal: false,
            icon,
          },
        ],
      });
      render(<PickerView query="" />);
      await waitFor(() =>
        expect(
          screen
            .getByText("Remote Agent")
            .closest("button")
            ?.querySelector('[data-workspace-icon="pixel-lead"]'),
        ).toBeInTheDocument(),
      );
    },
  );

  it("shows staged local results at two seconds and ignores late cloud completion until retry", async () => {
    vi.useFakeTimers();
    try {
      const context = {
        authGeneration: 2,
        principalId: "account",
        networkId: "network",
      };
      mocks.snapshot = { ...mocks.snapshot, ...context, state: "ready" };
      const local = {
        ...discovery,
        ...context,
        complete: false,
        networkStatus: "ready",
      };
      let resolve!: (value: unknown) => void;
      mocks.invoke.mockResolvedValueOnce(local).mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolve = r;
          }),
      );
      const { result, rerender } = renderHook(() =>
        useMentionPicker(true, "", "/ws"),
      );
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(mocks.invoke).toHaveBeenNthCalledWith(1, "cmd_agent_discovery", {
        localOnly: true,
      });
      expect(mocks.invoke).toHaveBeenNthCalledWith(2, "cmd_agent_discovery", {
        localOnly: false,
      });
      expect(result.current.allOptions).toEqual([]);
      await act(async () => vi.advanceTimersByTimeAsync(1999));
      expect(result.current.loading).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(result.current.loading).toBe(false);
      expect(result.current.groups[0]).toMatchObject({
        partial: true,
        loading: false,
        error: false,
      });
      expect(result.current.allOptions.map((item) => item.key)).toEqual([
        "agent:local",
        "agent:retry",
      ]);
      const remote = {
        ...local,
        complete: true,
        items: [
          ...local.items,
          { ...local.items[0], selector: "remote", name: "Remote" },
        ],
      };
      await act(async () => resolve(remote));
      expect(result.current.groups[0].items).toHaveLength(1);
      mocks.snapshot = { ...mocks.snapshot, revision: 1, state: "connecting" };
      rerender();
      expect(result.current.loading).toBe(false);
      expect(mocks.invoke).toHaveBeenCalledTimes(2);
      mocks.invoke.mockResolvedValueOnce(local).mockResolvedValueOnce(remote);
      await act(async () =>
        result.current.activateControl({
          kind: "retry",
          key: "agent:retry",
          group: "agent",
        }),
      );
      expect(result.current.groups[0].items).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a stalled task source and rejects its late first page after a retry", async () => {
    vi.useFakeTimers();
    try {
      let resolve!: (value: unknown) => void;
      mocks.sessions.mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolve = r;
          }),
      );
      const { result } = renderHook(() =>
        useMentionPicker(true, "", "/ws"),
      );
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(result.current.loading).toBe(false);
      expect(result.current.groups[1]).toMatchObject({
        loading: false,
        error: true,
      });
      mocks.sessions.mockResolvedValueOnce([sessionItem("new", "New Task")]);
      await act(async () =>
        result.current.activateControl({
          kind: "retry",
          key: "session:retry",
          group: "session",
        }),
      );
      await act(async () => resolve([sessionItem("old", "Old Task")]));
      expect(result.current.groups[1].items.map((item) => item.key)).toEqual([
        "session:new",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects late results from another workspace/query and resets expansion on reopening", async () => {
    let resolve!: (value: ReturnType<typeof sessionItem>[]) => void;
    mocks.sessions.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    mocks.sessions.mockResolvedValue(
      Array.from({ length: 8 }, (_, i) =>
        sessionItem(`n${i}`, `new-task-${i}`, "/new"),
      ),
    );
    const { result, rerender } = renderHook(
      ({ workspace, query, open }) =>
        useMentionPicker(open, query, workspace),
      { initialProps: { workspace: "/old", query: "a", open: true } },
    );
    await waitFor(() => expect(mocks.sessions).toHaveBeenCalled());
    rerender({ workspace: "/new", query: "new", open: true });
    await waitFor(() => expect(result.current.groups[1].loading).toBe(false));
    await act(async () => resolve([sessionItem("old", "old-task", "/old")]));
    expect(
      result.current.groups[1].items.some((item) => item.key === "session:old"),
    ).toBe(false);
    const expand = result.current.allOptions.find(
      (item) => item.kind === "expand",
    )!;
    act(() => {
      if (expand.kind === "expand") result.current.activateControl(expand);
    });
    rerender({ workspace: "/new", query: "new", open: false });
    rerender({ workspace: "/new", query: "new", open: true });
    await waitFor(() => expect(result.current.groups[1].loading).toBe(false));
    expect(
      result.current.groups.every((group) => group.visibleCount === 5),
    ).toBe(true);
  });

  it("keeps initial empty groups but shows one unified successful search miss", async () => {
    mocks.invoke.mockResolvedValue({ ...discovery, items: [] });
    const view = render(<PickerView query="" />);
    await waitFor(() => expect(screen.getAllByRole("group")).toHaveLength(2));
    view.rerender(<PickerView query="missing" />);
    await waitFor(() => expect(screen.queryAllByRole("group")).toHaveLength(0));
    await waitFor(() =>
      expect(screen.getAllByText("没有匹配结果")).toHaveLength(1),
    );
  });

  it("keeps a failed search group visible independently", async () => {
    mocks.invoke.mockResolvedValue({ ...discovery, items: [] });
    mocks.sessions.mockRejectedValue(new Error("offline"));
    render(<PickerView query="missing" />);
    await waitFor(() => expect(screen.getAllByRole("group")).toHaveLength(1));
    expect(screen.getByText("暂时无法加载")).toBeInTheDocument();
    expect(screen.queryByText("没有匹配结果")).not.toBeInTheDocument();
  });

  it("shows cross-project tasks immediately with workspace attribution, filters by Chinese query, and selects with agentId", async () => {
    const workspaces: SessionWorkspaceMeta[] = [
      { path: "/ws", name: "当前项目", agentId: "agent-current" },
      { path: "/other/advisor", name: "顾问团队", agentId: "agent-advisor" },
      { path: "/other/archived", name: "已归档项目", agentId: "agent-archived", archived: true },
    ];
    mocks.sessions.mockResolvedValue([
      { id: "local-1", title: "日常开发", agentDir: "/ws", lastActiveAt: "2026-12-06T01:00:00.000Z" },
      { id: "advisor-lead", title: "顾问团队负责人", agentDir: "/other/advisor", lastActiveAt: "2026-12-06T02:00:00.000Z" },
      { id: "archived-1", title: "归档旧任务", agentDir: "/other/archived", lastActiveAt: "2026-12-06T03:00:00.000Z" },
    ]);
    const onChoose = vi.fn();
    const view = render(<PickerView query="" workspaces={workspaces} onChoose={onChoose} />);
    await waitFor(() => expect(screen.getByText("日常开发")).toBeInTheDocument());
    expect(screen.getByText("顾问团队负责人")).toBeInTheDocument();
    expect(screen.queryByText("归档旧任务")).not.toBeInTheDocument();

    const taskGroup = screen.getByRole("group", { name: "任务" });
    const options = Array.from(taskGroup.querySelectorAll('[role="option"]'));
    expect(options).toHaveLength(2);
    expect(options[0]).toHaveTextContent("日常开发");
    expect(options[0]).toHaveTextContent("本工作区");
    expect(options[1]).toHaveTextContent("顾问团队负责人");
    expect(options[1]).toHaveTextContent("顾问团队");

    view.rerender(<PickerView query="顾问团队负责人" workspaces={workspaces} onChoose={onChoose} />);
    await waitFor(() => {
      const filtered = screen.getByRole("group", { name: "任务" }).querySelectorAll('[role="option"]');
      expect(filtered).toHaveLength(1);
    });
    const matchOption = screen.getByRole("group", { name: "任务" }).querySelector('[role="option"]')!;
    fireEvent.click(matchOption);
    expect(onChoose).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "session",
        value: expect.objectContaining({
          id: "advisor-lead",
          title: "顾问团队负责人",
          workspaceName: "顾问团队",
          sameWorkspace: false,
          agentId: "agent-advisor",
        }),
      }),
    );
  });
});
