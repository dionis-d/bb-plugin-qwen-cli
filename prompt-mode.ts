// Maps BB's promptMode to Qwen Code ACP session options.
// Qwen Code uses the same ACP mode convention as Gemini CLI / Antigravity.

export function mapPromptMode(line: string, parsedLine?: unknown): string {
  let request: any = parsedLine;
  if (arguments.length < 2) {
    try {
      request = JSON.parse(line);
    } catch {
      return line;
    }
  }
  if (request?.method !== "turn/start" || !request.params?.options) return line;
  const options = request.params.options;
  const first = request.params.input?.[0];
  const planCommand = first?.type === "text" && /^\/plan(?:\s|$)/.test(first.text) &&
    first.mentions?.some((mention: any) => mention.start === 0 && mention.end === 5 &&
      mention.resource?.kind === "command" && mention.resource.origin === "builtin" &&
      mention.resource.name === "plan");
  if (planCommand) {
    const remaining = first.text.slice(5).trimStart();
    const removed = first.text.length - remaining.length;
    first.text = remaining || "Propose a plan.";
    first.mentions = first.mentions.filter((mention: any) => mention.start >= removed)
      .map((mention: any) => ({ ...mention, start: mention.start - removed, end: mention.end - removed }));
    options.promptMode = "plan";
  }
  options.sessionOptions = {
    ...options.sessionOptions,
    mode:
      planCommand || options.sessionOptions?.mode === "plan" ||
      (options.sessionOptions?.mode !== "accept-edits" &&
        options.promptMode === "plan")
        ? "plan"
        : "accept-edits",
  };
  return JSON.stringify(request);
}
