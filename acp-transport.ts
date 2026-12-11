// Keep this function self-contained. Its source also runs in the generated ACP launcher.
export function transformQwenLine(line: string): string | null {
  if (!line.includes("executionLifecycle")) return line;
  try {
    const message = JSON.parse(line);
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
