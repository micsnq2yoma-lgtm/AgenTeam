import type {
  ElicitationContentValue,
  ElicitationSchema,
} from "@agentclientprotocol/sdk/unstable";
import type {
  AskUserQuestion,
  AskUserQuestionAnswers,
} from "../../shared/types/askUserQuestion";
import { mergePairedOtherQuestions } from "./ask-question-other";

export function antigravityForm(schema: ElicitationSchema, message: string) {
  const fields = Object.entries(schema.properties ?? {});
  if (!fields.length) return null;
  const schemaQuestions: AskUserQuestion[] = [];
  const choices = new Map<string, Map<string, ElicitationContentValue>>();
  for (const [id, field] of fields) {
    // Only advertise shapes for which the existing question card can round-trip
    // every answer. Defer constrained text, URL and array forms to the agent.
    if (field.type !== "string" && field.type !== "boolean") return null;
    if (
      Object.keys(field).some(
        (key) =>
          ![
            "type",
            "title",
            "description",
            "enum",
            "oneOf",
            "_meta",
            "default",
          ].includes(key),
      )
    )
      return null;
    const values = new Map<string, ElicitationContentValue>();
    const options: AskUserQuestion["options"] = [];
    if (field.type === "boolean") {
      for (const value of [true, false]) {
        values.set(String(value), value);
        options.push({ label: String(value), description: "" });
      }
    } else if ("oneOf" in field && Array.isArray(field.oneOf)) {
      for (const option of field.oneOf) {
        if (
          !option ||
          typeof option.const !== "string" ||
          typeof option.title !== "string" ||
          values.has(option.title)
        )
          return null;
        values.set(option.title, option.const);
        options.push({
          label: option.title,
          description: option.description ?? "",
        });
      }
    } else if ("enum" in field && Array.isArray(field.enum)) {
      for (const value of field.enum) {
        if (typeof value !== "string") return null;
        values.set(value, value);
        options.push({ label: value, description: "" });
      }
    }
    const title = typeof field.title === "string" ? field.title : id;
    schemaQuestions.push({
      id,
      header: title,
      question:
        typeof field.description === "string"
          ? field.description
          : title === id
            ? message
            : title,
      options,
      multiSelect: false,
      allowCustom: options.length === 0,
      required: schema.required?.includes(id) ?? false,
    });
    choices.set(id, values);
  }
  // agy sends each choice question together with an `_other` free-form field
  // ("Optional free-form answer to: ..."). Display them as ONE question with an
  // inline free-text option instead of an extra page; decode() below still
  // writes the original two protocol fields.
  const { questions, otherIdByQuestionId, mergedOtherIds } =
    mergePairedOtherQuestions(schemaQuestions);
  return {
    questions,
    decode(answers: AskUserQuestionAnswers) {
      const content: Record<string, ElicitationContentValue> =
        Object.create(null);
      for (const q of schemaQuestions) {
        const id = q.id!;
        // A paired Other field is answered through its base question.
        if (mergedOtherIds.has(id)) continue;
        const answer = answers[id];
        const otherId = otherIdByQuestionId.get(id);
        let selected: string[] = [];
        let custom: string | undefined;
        if (typeof answer === "string") {
          if (answer.trim()) selected = [answer.trim()];
        } else if (answer) {
          selected = Array.isArray(answer.selected) ? answer.selected : [];
          custom = answer.custom?.trim() || undefined;
        }
        // Legacy callers may still answer the free-form field directly.
        if (otherId) {
          const paired = answers[otherId];
          const pairedValue =
            typeof paired === "string"
              ? paired.trim()
              : paired?.custom?.trim() || paired?.selected?.[0]?.trim();
          if (pairedValue && !custom) custom = pairedValue;
        }
        const value = selected.find((entry) => entry !== "") ?? "";
        const options = choices.get(id)!;
        if (otherId) {
          if (custom) content[otherId] = custom;
          if (value) {
            if (options.size && !options.has(value)) {
              // Free text typed into the merged option must land in the
              // companion field, never in the enum field.
              content[otherId] = custom ?? value;
            } else {
              content[id] = options.get(value) ?? value;
            }
          }
          if (id in content || otherId in content) continue;
          if (q.required) throw new Error("请回答必填问题");
          continue;
        }
        if (!value && !custom) {
          if (q.required) throw new Error("请回答必填问题");
          continue;
        }
        const resolved = custom ?? value;
        if (options.size && !options.has(resolved))
          throw new Error("请选择 Antigravity 提供的选项");
        content[id] = options.get(resolved) ?? resolved;
      }
      return content;
    },
  };
}
