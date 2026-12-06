import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { NetworkRegistry } from "@/api/agentNetwork";
const calls = vi.hoisted(() => ({
  select: vi.fn(),
  join: vi.fn(),
  remove: vi.fn(),
  accept: vi.fn(),
}));
vi.mock("@/api/agentNetwork", async (original) => ({
  ...(await original<typeof import("@/api/agentNetwork")>()),
  selectNetworkConnection: calls.select,
  joinNetworkConnection: calls.join,
  removeNetworkConnection: calls.remove,
}));
vi.mock("./store", () => ({ acceptNetworkRegistry: calls.accept }));
import { NetworkSelector } from "./NetworkSelector";
const registry: NetworkRegistry = {
  selfhostEnabled: true,
  selected: "official",
  connections: ["official", "self-a", "self-b"].map((id) => ({
    id,
    name:
      id === "official" ? "AgenTeam" : id === "self-a" ? "Team A" : "Team B",
    official: id === "official",
    url: null,
    removing: false,
    snapshot: {
      connectionId: id,
      state: "ready",
      principalId: id,
      networkId: id,
      error: null,
      revision: 1,
      authGeneration: 1,
    },
  })),
};
beforeEach(() => {
  vi.resetAllMocks();
  calls.select.mockResolvedValue({ ...registry, selected: "self-a" });
  calls.join.mockRejectedValue({ code: "ENROLLMENT_KEY_EXPIRED" });
});
it("hides network controls when self-hosting is disabled", () => {
  render(<NetworkSelector registry={{ ...registry, selfhostEnabled: undefined }} />);
  expect(screen.queryByRole("button", {name: "选择网络"})).not.toBeInTheDocument();
});
it("disabling the gate unmounts an open join dialog and reopening starts clean", async () => {
  const view = render(<NetworkSelector registry={registry} />);
  fireEvent.click(screen.getByRole("button", {name: "选择网络"}));
  fireEvent.click(await screen.findByRole("menuitem", {name: "加入自部署网络"}));
  expect(screen.getByLabelText("设备 key")).toBeInTheDocument();
  view.rerender(<NetworkSelector registry={{...registry, selfhostEnabled: false}} />);
  expect(screen.queryByLabelText("设备 key")).not.toBeInTheDocument();
  view.rerender(<NetworkSelector registry={registry} />);
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  expect(screen.queryByLabelText("设备 key")).not.toBeInTheDocument();
});
it("switches only the selected view and never removes or reenrolls another connection", async () => {
  render(<NetworkSelector registry={registry} />);
  fireEvent.click(screen.getByRole("button", { name: "选择网络" }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /Team A/ }));
  await waitFor(() => expect(calls.select).toHaveBeenCalledWith("self-a"));
  expect(calls.remove).not.toHaveBeenCalled();
  expect(calls.join).not.toHaveBeenCalled();
  expect(calls.accept).toHaveBeenCalledWith(
    expect.objectContaining({
      selected: "self-a",
      connections: registry.connections,
    }),
  );
});
it("retains the URL but clears enrollment material after a refused join", async () => {
  render(<NetworkSelector registry={registry} />);
  fireEvent.click(screen.getByRole("button", { name: "选择网络" }));
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "加入自部署网络" }),
  );
  const url = screen.getByLabelText("服务 URL");
  const key = screen.getByLabelText("设备 key");
  fireEvent.change(url, { target: { value: "https://hub.example.test" } });
  fireEvent.change(key, { target: { value: "ephemeral-test-key" } });
  fireEvent.click(screen.getByRole("button", { name: "加入网络" }));
  await screen.findByRole("alert");
  expect(url).toHaveValue("https://hub.example.test");
  expect(key).toHaveValue("");
  expect(calls.join).toHaveBeenCalledWith(
    "https://hub.example.test",
    "ephemeral-test-key",
  );
  expect(calls.accept).not.toHaveBeenCalled();
});

it("uses semantic status dot tokens for ready, connecting, and offline connections", async () => {
  const mixedRegistry: NetworkRegistry = {
    ...registry,
    connections: [
      { ...registry.connections[0], snapshot: { ...registry.connections[0].snapshot, state: "ready" } },
      { ...registry.connections[1], snapshot: { ...registry.connections[1].snapshot, state: "connecting" } },
      { ...registry.connections[2], snapshot: { ...registry.connections[2].snapshot, state: "disconnected" } },
    ],
  };
  render(<NetworkSelector registry={mixedRegistry} />);
  fireEvent.click(screen.getByRole("button", { name: "选择网络" }));
  const items = await screen.findAllByRole("menuitemradio");
  expect(items[0].querySelector(".rounded-full")).toHaveClass("bg-[var(--success)]");
  expect(items[0].querySelector(".rounded-full")).not.toHaveClass("bg-emerald-600");
  expect(items[1].querySelector(".rounded-full")).toHaveClass("bg-[var(--status-running)]");
  expect(items[2].querySelector(".rounded-full")).toHaveClass("bg-[var(--ink-subtle)]");
});
