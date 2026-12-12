import { describe, expect, it } from "vitest";

import {
  AGENT_RUNTIME_DISTRIBUTION_POLICY,
  isRuntimeSelectorAvailable,
  parseAgentRuntimeDistributionPolicy,
  resolveConfiguredDefaultRuntime,
  resolveDefaultIntegratedRuntime,
} from "./distribution-policy";

describe("Agent Runtime distribution policy", () => {
  it("loads the shipped product policy with Integrated DSH retired", () => {
    expect(AGENT_RUNTIME_DISTRIBUTION_POLICY).toEqual({
      schemaVersion: 1,
      allowedIntegratedRuntimes: ["claude-agent-sdk"],
      allowedExternalRuntimes: ["claude-code", "codex", "antigravity"],
      defaultIntegratedRuntime: "claude-agent-sdk",
      selectorAvailability: "always",
    });
    expect(
      isRuntimeSelectorAvailable(AGENT_RUNTIME_DISTRIBUTION_POLICY),
    ).toBe(true);
  });

  it("accepts a valid SDK-only hidden distribution", () => {
    expect(
      parseAgentRuntimeDistributionPolicy({
        schemaVersion: 1,
        allowedIntegratedRuntimes: ["claude-agent-sdk"],
        allowedExternalRuntimes: [],
        defaultIntegratedRuntime: "claude-agent-sdk",
        selectorAvailability: "hidden",
      }),
    ).toMatchObject({
      allowedIntegratedRuntimes: ["claude-agent-sdk"],
      selectorAvailability: "hidden",
    });
  });

  it("refuses a policy that still names the retired DSH", () => {
    expect(() =>
      parseAgentRuntimeDistributionPolicy({
        schemaVersion: 1,
        allowedIntegratedRuntimes: ["dsh"],
        allowedExternalRuntimes: [],
        defaultIntegratedRuntime: "dsh",
        selectorAvailability: "hidden",
      }),
    ).toThrow();
  });

  it("accepts only an allowed default override", () => {
    expect(
      resolveDefaultIntegratedRuntime(
        AGENT_RUNTIME_DISTRIBUTION_POLICY,
        "dsh",
      ),
    ).toBe("claude-agent-sdk");
    expect(
      resolveDefaultIntegratedRuntime(
        AGENT_RUNTIME_DISTRIBUTION_POLICY,
        "future-runtime",
      ),
    ).toBe("claude-agent-sdk");
  });

  it("resolves a configured External default only when the distribution allows it", () => {
    expect(
      resolveConfiguredDefaultRuntime(
        AGENT_RUNTIME_DISTRIBUTION_POLICY,
        "antigravity",
      ),
    ).toBe("antigravity");
    expect(
      resolveConfiguredDefaultRuntime(
        AGENT_RUNTIME_DISTRIBUTION_POLICY,
        "claude-agent-sdk",
      ),
    ).toBe("builtin");
    expect(
      resolveConfiguredDefaultRuntime(AGENT_RUNTIME_DISTRIBUTION_POLICY, "dsh"),
    ).toBe("builtin");

    const sdkOnly = parseAgentRuntimeDistributionPolicy({
      schemaVersion: 1,
      allowedIntegratedRuntimes: ["claude-agent-sdk"],
      allowedExternalRuntimes: [],
      defaultIntegratedRuntime: "claude-agent-sdk",
      selectorAvailability: "hidden",
    });
    expect(resolveConfiguredDefaultRuntime(sdkOnly, "codex")).toBe("builtin");
  });

  it("rejects unknown, duplicate, empty, and inconsistent policy", () => {
    const base = {
      schemaVersion: 1,
      allowedIntegratedRuntimes: ["claude-agent-sdk"],
      allowedExternalRuntimes: ["codex"],
      defaultIntegratedRuntime: "claude-agent-sdk",
      selectorAvailability: "always",
    };
    expect(() =>
      parseAgentRuntimeDistributionPolicy({
        ...base,
        allowedIntegratedRuntimes: [],
      }),
    ).toThrow(/invalid Integrated/);
    expect(() =>
      parseAgentRuntimeDistributionPolicy({
        ...base,
        allowedExternalRuntimes: ["codex", "codex"],
      }),
    ).toThrow(/invalid External/);
    expect(() =>
      parseAgentRuntimeDistributionPolicy({
        ...base,
        allowedExternalRuntimes: ["gemini"],
      }),
    ).toThrow(/invalid External/);
    expect(() =>
      parseAgentRuntimeDistributionPolicy({
        ...base,
        defaultIntegratedRuntime: "dsh",
      }),
    ).toThrow(/must be allowed/);
    expect(() =>
      parseAgentRuntimeDistributionPolicy({
        ...base,
        allowedIntegratedRuntimes: ["pi"],
        defaultIntegratedRuntime: "pi",
      }),
    ).toThrow(/invalid Integrated/);
  });
});
