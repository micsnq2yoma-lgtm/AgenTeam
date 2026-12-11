import { describe, expect, it } from "vitest";
import { antigravityForm } from "./antigravity-form";

describe("ACP form round-trip", () => {
  it("preserves opaque constants, false, and optional free text", () => {
    const form = antigravityForm(
      {
        required: ["q", "confirmed"],
        properties: {
          q: { type: "string", oneOf: [{ const: "2", title: "Blue" }] },
          confirmed: { type: "boolean" },
          other: { type: "string" },
        },
      },
      "Select a color",
    )!;
    expect(
      form.questions.map((q) => [q.id, q.required, q.allowCustom]),
    ).toEqual([
      ["q", true, false],
      ["confirmed", true, false],
      ["other", false, true],
    ]);
    expect(
      form.decode({
        q: { selected: ["Blue"] },
        confirmed: "false",
        other: { selected: [], custom: "sky" },
      }),
    ).toEqual({ q: "2", confirmed: false, other: "sky" });
    expect(() => form.decode({ q: "Yellow", confirmed: "true" })).toThrow();
  });
  it("declines ambiguous labels and constraints the composer cannot enforce", () => {
    expect(
      antigravityForm(
        { properties: { q: { type: "string", pattern: "[a-z]+" } } },
        "q",
      ),
    ).toBeNull();
    expect(
      antigravityForm(
        {
          properties: {
            q: {
              type: "string",
              oneOf: [
                { const: "1", title: "Blue" },
                { const: "2", title: "Blue" },
              ],
            },
          },
        },
        "q",
      ),
    ).toBeNull();
  });
});

describe("paired Other fields", () => {
  function threeQuestionForm() {
    return antigravityForm(
      {
        properties: {
          q1: {
            type: "string",
            title: "Where should the fields go?",
            description: "Where should the fields go?",
            oneOf: [
              { const: "a", title: "New section" },
              { const: "b", title: "Append to process factors" },
            ],
          },
          q1_other: {
            type: "string",
            title: "Other",
            description:
              "Optional free-form answer to: Where should the fields go?",
          },
          q2: {
            type: "string",
            title: "Record only?",
            description: "Record only?",
            oneOf: [
              { const: "yes", title: "Record only" },
              { const: "no", title: "Affects scoring" },
            ],
          },
          q2_other: {
            type: "string",
            title: "Other",
            description: "Optional free-form answer to: Record only?",
          },
          q3: {
            type: "string",
            title: "How far should the change go?",
            description: "How far should the change go?",
            oneOf: [
              { const: "code", title: "Code + tests" },
              { const: "release", title: "Also build release" },
            ],
          },
          q3_other: {
            type: "string",
            title: "Other",
            description:
              "Optional free-form answer to: How far should the change go?",
          },
        },
      },
      "Choose",
    )!;
  }

  it("folds each Other field into its question: three questions, not six", () => {
    const form = threeQuestionForm();
    expect(form.questions.map((q) => q.id)).toEqual(["q1", "q2", "q3"]);
    expect(form.questions.map((q) => q.options.length)).toEqual([2, 2, 2]);
    expect(form.questions.every((q) => q.allowCustom === true)).toBe(true);
  });

  it("restores the native two-field payload for presets and free text", () => {
    const form = threeQuestionForm();
    expect(
      form.decode({
        q1: { selected: ["New section"] },
        q2: { selected: [], custom: "Only a note, no scoring" },
        q3: { selected: ["Also build release"] },
      }),
    ).toEqual({
      q1: "a",
      q2_other: "Only a note, no scoring",
      q3: "release",
    });
  });

  it("accepts legacy answers keyed by the free-form field", () => {
    const form = threeQuestionForm();
    expect(
      form.decode({
        q1: { selected: [], custom: "Put it after the table" },
      }),
    ).toEqual({ q1_other: "Put it after the table" });
    expect(
      form.decode({ q2_other: { selected: [], custom: "Legacy note" } }),
    ).toEqual({ q2_other: "Legacy note" });
  });

  it("keeps unrelated free-text questions on their own page", () => {
    const form = antigravityForm(
      {
        properties: {
          note: { type: "string", title: "Anything else?", description: "Anything else?" },
        },
      },
      "Choose",
    )!;
    expect(form.questions.map((q) => q.id)).toEqual(["note"]);
    expect(form.questions[0].allowCustom).toBe(true);
  });
});
