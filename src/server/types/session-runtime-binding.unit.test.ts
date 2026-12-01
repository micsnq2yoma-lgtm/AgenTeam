import { describe, expect, it } from "vitest";

import {
  createManagedCodexBinding,
} from "../../shared/integrated-runtimes/identity";
import { createSessionMetadata } from "./session";

describe("Session metadata Runtime binding birth", () => {
  it("never births a Session on the retired Integrated DSH", () => {
    const metadata = createSessionMetadata("/workspace", {
      runtimeBinding: { family: "integrated", id: "dsh", implementationVersion: "0.1.0" } as never,
    });

    expect(metadata.runtimeBinding).toBeUndefined();
    expect(metadata.runtimeBindingCompatibility).toMatchObject({
      state: "incompatible",
      code: "retired-runtime",
    });
  });

  it("projects managed and External bindings for legacy readers", () => {
    const managed = createSessionMetadata("/workspace", {
      runtimeBinding: createManagedCodexBinding(),
    });
    expect(managed).toMatchObject({
      runtime: "codex",
      runtimeSource: "managed-provider",
    });

    const external = createSessionMetadata("/workspace", {
      runtimeBinding: { family: "external", id: "claude-code" },
    });
    expect(external).toMatchObject({
      runtime: "claude-code",
      runtimeSource: "system-cli",
    });
  });

  it("quarantines an invalid authoritative binding without legacy fallback", () => {
    const metadata = createSessionMetadata("/workspace", {
      runtime: "builtin",
      runtimeBinding: {
        family: "integrated",
        id: "pi",
        implementationVersion: "incomplete",
      } as never,
    });
    expect(metadata.runtimeBinding).toBeUndefined();
    expect(metadata.runtimeBindingCompatibility).toMatchObject({
      state: "incompatible",
      code: "invalid-runtime-binding",
    });
  });
});
