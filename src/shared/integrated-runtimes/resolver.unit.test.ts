import { describe, expect, it } from "vitest";

import { AGENT_RUNTIME_DISTRIBUTION_POLICY } from "./distribution-policy";
import {
  createClaudeSdkBinding,
  createManagedCodexBinding,
} from "./identity";
import {
  resolveEffectiveRuntimeBinding,
  type RuntimeReadinessCatalog,
  type RuntimeResolutionInput,
} from "./resolver";

function readiness(): RuntimeReadinessCatalog {
  return {
    integrated: {
      "claude-agent-sdk": { state: "ready" },
    },
    external: {
      antigravity: { state: "ready", implementationVersion: "1.5.13" },
      "claude-code": { state: "ready", implementationVersion: "1.0.0" },
      codex: { state: "ready", implementationVersion: "2.0.0" },
    },
    managedCodex: { state: "ready" },
    platformTarget: "darwin-arm64",
  };
}

function input(
  overrides: Partial<RuntimeResolutionInput> = {},
): RuntimeResolutionInput {
  return {
    policy: AGENT_RUNTIME_DISTRIBUTION_POLICY,
    providerConstraint: {
      kind: "portable",
      apiFamily: "anthropic-messages",
      credentialKind: "api-key",
    },
    readiness: readiness(),
    ...overrides,
  };
}

describe("central Runtime resolver", () => {
  it("returns an existing frozen binding without consulting Agent preference", () => {
    const existingBinding = createClaudeSdkBinding();
    expect(
      resolveEffectiveRuntimeBinding(
        input({
          existingBinding,
          agentPreference: { family: "external", id: "codex" },
        }),
      ),
    ).toEqual({
      status: "resolved",
      binding: existingBinding,
      decision: "existing-session",
      readiness: "ready",
    });
  });

  it("uses the distribution default for an Agent without a Runtime choice", () => {
    expect(
      resolveEffectiveRuntimeBinding(
        input({
        }),
      ),
    ).toEqual({
      status: "resolved",
      binding: createClaudeSdkBinding(),
      decision: "distribution-default",
      readiness: "ready",
    });
  });

  it("ignores a retired DSH configured default", () => {
    expect(
      resolveEffectiveRuntimeBinding(
        input({
          configuredDefaultIntegratedRuntime: "dsh",
        }),
      ),
    ).toMatchObject({
      status: "resolved",
      binding: createClaudeSdkBinding(),
      decision: "distribution-default",
    });
  });

  it("keeps an explicit SDK choice", () => {
    expect(resolveEffectiveRuntimeBinding(input({
      agentPreference: { family: "integrated", id: "claude-agent-sdk" },
    }))).toMatchObject({
      status: "resolved", binding: createClaudeSdkBinding(), decision: "selected-integrated",
    });
  });

  it("lets an explicit External preference win over dormant Provider fields", () => {
    expect(
      resolveEffectiveRuntimeBinding(
        input({
          agentPreference: { family: "external", id: "claude-code" },
          providerConstraint: {
            kind: "requires-managed-runtime",
            runtimeId: "managed-codex",
            providerId: "codex-sub",
          },
        }),
      ),
    ).toMatchObject({
      status: "resolved",
      binding: { family: "external", id: "claude-code" },
      decision: "explicit-external",
    });
  });

  it("fails closed for invalid authoritative or unknown legacy preferences", () => {
    expect(
      resolveEffectiveRuntimeBinding(
        input({ agentPreference: { family: "integrated", id: "pi" } }),
      ),
    ).toMatchObject({
      status: "failed",
      code: "runtime-preference-invalid",
    });
    expect(
      resolveEffectiveRuntimeBinding(
        input({
          legacyAgentRuntime: "future-runtime",
          legacyAgentRuntimeSource: "managed-provider",
        }),
      ),
    ).toMatchObject({
      status: "failed",
      code: "runtime-preference-invalid",
    });
  });

  it("applies subscription Provider constraints after Integrated preference", () => {
    expect(
      resolveEffectiveRuntimeBinding(
        input({
          agentPreference: { family: "integrated", id: "claude-agent-sdk" },
          providerConstraint: {
            kind: "requires-integrated-runtime",
            runtimeId: "claude-agent-sdk",
            providerId: "anthropic-sub",
          },
        }),
      ),
    ).toEqual({
      status: "resolved",
      binding: createClaudeSdkBinding(),
      decision: "provider-required-integrated",
      readiness: "ready",
    });
    expect(
      resolveEffectiveRuntimeBinding(
        input({
          providerConstraint: {
            kind: "requires-managed-runtime",
            runtimeId: "managed-codex",
            providerId: "codex-sub",
          },
        }),
      ),
    ).toEqual({
      status: "resolved",
      binding: createManagedCodexBinding(),
      decision: "provider-required-managed",
      readiness: "ready",
    });
  });

});
