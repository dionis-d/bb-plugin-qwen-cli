import type { AcpDialect } from "@get-bb/plugin-sdk/provider-bridge/acp";

type Params = {
  toolCall?: { _meta?: { qwenQuestions?: Question[] } };
  options?: { kind: string; optionId: string }[];
};
type Question = { question: string; options?: { label: string; description?: string }[]; multiSelect?: boolean };

// The SDK reserves "other" for the free-text companion.
function optionValue(label: string, index: number) {
  return label === "other" || label.startsWith("qwen-option:") ? `qwen-option:${index}` : label;
}

export const nativeQuestion: NonNullable<AcpDialect["nativeQuestion"]> = {
  method: "qwen/user_question",
  toElicitation(raw) {
    const questions = (raw as Params)?.toolCall?._meta?.qwenQuestions;
    if (!Array.isArray(questions) || !questions.length) return null;
    const properties: Record<string, unknown> = {};
    for (const [index, question] of questions.entries()) {
      if (!question || typeof question.question !== "string") return null;
      const options = question.options ?? [];
      if (!Array.isArray(options) || options.some(option => typeof option?.label !== "string")) return null;
      const choices = options.map(({ label, description }, i) => ({ const: optionValue(label, i), title: label, description }));
      if (choices.length) {
        choices.push({ const: "other", title: "Other", description: undefined });
        properties[`${index}__other`] = { type: "string", title: "Other" };
      }
      properties[index] = { title: question.question, ...(choices.length && question.multiSelect
        ? { type: "array", items: { anyOf: choices } }
        : { type: "string", ...(choices.length ? { oneOf: choices } : {}) }) };
    }
    return { mode: "form", message: "Answer every question to submit. An incomplete or empty card cancels the request.", requestedSchema: { type: "object", properties } };
  },
  toResponse(raw, response) {
    const params = raw as Params;
    const submit = params.options?.find(option => option.kind === "allow_once");
    const cancelled = { outcome: { outcome: "cancelled" } };
    const questions = params.toolCall?._meta?.qwenQuestions;
    if (response.action !== "accept" || !submit || !questions?.length) return cancelled;
    const answers: Record<string, string> = {};
    for (const [index, question] of questions.entries()) {
      const value = response.content[index];
      const typed = response.content[`${index}__other`];
      const picked = Array.isArray(value) && question.multiSelect ? value : [value];
      const parts: string[] = [];
      for (const selection of picked) {
        if (typeof selection !== "string") continue;
        if (!question.options?.length) parts.push(selection);
        else {
          const option = question.options.find((entry, i) => optionValue(entry.label, i) === selection);
          if (option) parts.push(option.label);
        }
      }
      const custom = typeof typed === "string" && typed.trim() ? typed : undefined;
      if (custom) parts.push(custom);
      const answer = question.multiSelect ? parts.join(", ") : custom ?? parts[0];
      if (!answer?.trim()) return cancelled;
      answers[index] = answer;
    }

    return { outcome: { outcome: "selected", optionId: submit.optionId }, answers };
  },
};
