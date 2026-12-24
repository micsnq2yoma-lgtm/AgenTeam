import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readInboxRequestRecord } from './delivery-guard';
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cancellableFetch: vi.fn(),
  getSessionMetadata: vi.fn(),
  getSessionData: vi.fn(),
  isSessionDeleted: vi.fn(),
}));

vi.mock("../utils/cancellation", () => ({
  cancellableFetch: mocks.cancellableFetch,
}));
vi.mock("../SessionStore", () => ({
  getSessionMetadata: mocks.getSessionMetadata,
  getSessionData: mocks.getSessionData,
}));
vi.mock("../employees/employee-store", () => ({
  isSessionDeleted: mocks.isSessionDeleted,
}));

import { buildTurnMeta } from "./drain-handler";
import { handleAdminInbox } from "./admin-handler";

describe("handleAdminInbox delivery acknowledgement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.AGENTEAM_MANAGEMENT_PORT = "43123";
    mocks.getSessionMetadata.mockReturnValue({ agentDir: "/target/workspace" });
    mocks.isSessionDeleted.mockReturnValue(false);
  });

  it("binds the requested mode to the serialized request ID through admission", async () => {
    mocks.cancellableFetch.mockResolvedValueOnce(Response.json({ ok: true, outcome: { status: "delivered" } }));
    await handleAdminInbox("source", {
      toSessionId: "target", prompt: "work", replyBack: true, resultMode: "receipt",
    }, "internal-session");
    const { message } = JSON.parse(mocks.cancellableFetch.mock.calls[0][1].body);
    expect(buildTurnMeta(message)).toMatchObject({
      originalMessageId: message.messageId, fromSessionId: "source", resultMode: "receipt",
    });
  });

  it("returns admission_unconfirmed with the request id on transport failure", async () => {
    mocks.cancellableFetch.mockRejectedValue(new Error("timeout"));

    const result = await handleAdminInbox(
      "",
      {
        toSessionId: "target-session",
        prompt: "Do the work",
        replyBack: true,
      },
      "external-cli",
    );

    expect(result).toMatchObject({
      status: 502,
      response: {
        delivered: false,
        unconfirmed: true,
        messageId: expect.any(String),
        error: { code: "admission_unconfirmed" },
      },
    });
    expect(mocks.cancellableFetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/inbox/deliver"),
      expect.any(Object),
      { timeoutMs: 35_000 },
    );
  });

  it("does not turn an invalid management response into a definitive failure", async () => {
    mocks.cancellableFetch.mockResolvedValue(
      new Response("not-json", { status: 200 }),
    );

    const result = await handleAdminInbox(
      "",
      {
        toSessionId: "target-session",
        prompt: "Do the work",
        replyBack: false,
      },
      "external-cli",
    );

    expect(result.response).toMatchObject({
      unconfirmed: true,
      error: { code: "admission_unconfirmed" },
    });
  });

  it("does not turn an unknown management outcome into a definitive failure", async () => {
    mocks.cancellableFetch.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, outcome: { status: "mystery" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const result = await handleAdminInbox(
      "",
      { toSessionId: "target-session", prompt: "Do the work", replyBack: false },
      "external-cli",
    );

    expect(result.response).toMatchObject({
      unconfirmed: true,
      error: { code: "admission_unconfirmed" },
    });
  });

  it("does not confirm delivery when the admitted message id is missing", async () => {
    mocks.cancellableFetch.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, outcome: { status: "delivered" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const result = await handleAdminInbox(
      "",
      { toSessionId: "target-session", prompt: "Do the work", replyBack: false },
      "external-cli",
    );

    expect(result.response).toMatchObject({
      unconfirmed: true,
      error: { code: "admission_unconfirmed" },
    });
  });

  it("preserves an explicit target rejection and its reason", async () => {
    mocks.cancellableFetch.mockResolvedValue(
      new Response(JSON.stringify({
        ok: true,
        outcome: { status: "rejected", reason: "runtime busy" },
      }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );

    const result = await handleAdminInbox(
      "",
      { toSessionId: "target-session", prompt: "Do the work", replyBack: false },
      "external-cli",
    );

    expect(result).toMatchObject({
      status: 409,
      response: { error: { code: "rejected", message: "runtime busy" } },
    });
  });

  it("hard-rejects delivery to a deleted session without calling management API", async () => {
    mocks.isSessionDeleted.mockReturnValue(true);

    const result = await handleAdminInbox(
      "",
      { toSessionId: "deleted-ghost-session", prompt: "Do the work", replyBack: false },
      "external-cli",
    );

    expect(result).toMatchObject({
      status: 410,
      response: {
        delivered: false,
        error: { code: "SESSION_DELETED" },
      },
    });
    expect(mocks.cancellableFetch).not.toHaveBeenCalled();
  });
});

it("keeps ambiguous delivery unconfirmed on replay", async () => {
  const root = mkdtempSync(join(tmpdir(), "admin-guard-"));
  vi.stubEnv("AGENTEAM_DATA_DIR", root);
  try {
    vi.clearAllMocks();
    process.env.AGENTEAM_MANAGEMENT_PORT = "43123";
    mocks.getSessionMetadata.mockReturnValue({ agentDir: "/target/workspace" });
    mocks.isSessionDeleted.mockReturnValue(false);
    mocks.cancellableFetch.mockResolvedValueOnce(Response.json({ ok: true,
      outcome: { status: "delivery_failed", ambiguous: true, reason: "timeout" } }));
    const send = () => handleAdminInbox("source", {
      messageId: "amb", toSessionId: "target", prompt: "work", replyBack: true,
    }, "internal-session");
    const first = await send();
    expect(readInboxRequestRecord("amb")).toMatchObject({ admission: "admission_unconfirmed" });
    for (const result of [first, await send()]) {
      expect(result.response).toMatchObject({ delivered: false, unconfirmed: true, error: { code: "admission_unconfirmed" } });
    }
    expect(mocks.cancellableFetch).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
