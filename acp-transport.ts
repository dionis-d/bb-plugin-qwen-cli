// Keep this function self-contained. Its source also runs in the generated ACP launcher.
export function transformQwenLine(line: string): string | null {
  if (!line.includes("executionLifecycle") && !line.includes("session/request_permission")) return line;
  try {
    const message = JSON.parse(line);
    if (message?.jsonrpc === "2.0" && message.method === "session/request_permission" && message.id != null &&
        message.params?.toolCall?._meta?.qwenInteractionKind === "user_question") {
      message.method = "qwen/user_question";
      return JSON.stringify(message);
    }
    const update = message?.params?.update;
    // Qwen reports request lifecycle transitions even after session/prompt
    // settles. The ACP bridge interprets their empty text as new agent work.
    if (message.jsonrpc === "2.0" && message.method === "session/update" &&
        !("id" in message) && update?.sessionUpdate === "agent_message_chunk" &&
        update.content?.type === "text" && update.content.text === "" &&
        update._meta?.executionLifecycle && Object.keys(update._meta).length === 1) {
      return null;
    }
  } catch { /* Preserve non-protocol output. */ }
  return line;
}

export const forwardQwenOutput = `
const transformQwenLine = ${transformQwenLine.toString()};
createInterface({input:child.stdout}).on('line', line => {
  const output = transformQwenLine(line);
  if (output !== null && !process.stdout.write(output+'\\n')) {
    child.stdout.pause();
    process.stdout.once('drain', () => child.stdout.resume());
  }
});
`;

// Stop reading requests once Qwen exits. Let Node flush any writes queued on stdout.
export const finishQwenProxy = `
child.once('error', error => {
  console.error('[qwen] failed to launch ACP child:', error.message);
  process.exitCode = 1;
});
child.once('close', code => {
  process.exitCode ??= code ?? 1;
  process.stdin.destroy();
});
process.on('SIGTERM', () => child.kill());
`;
