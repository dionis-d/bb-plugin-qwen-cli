import { openSync, closeSync, fstatSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function beginCompression(version: string, sessionId: string, home = join(homedir(), ".qwen")) {
  if (version !== "0.29.9") throw new Error("Manual compression requires Qwen Code 0.29.9.");
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(sessionId)) throw new Error("Invalid Qwen session ID.");
  const projects = join(home, "projects");
  const paths = readdirSync(projects, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => join(projects, entry.name, "chats", sessionId + ".jsonl"))
    .filter(path => statSync(path, { throwIfNoEntry: false })?.isFile());
  if (paths.length !== 1) throw new Error("Could not identify the Qwen session journal.");
  const before = statSync(paths[0]);
  return (reply: string) => {
    const metrics = /Context compressed \(~?(\d+) -> ~?(\d+)\)/.exec(reply);
    if (metrics && Number(metrics[1]) === Number(metrics[2])) {
      return { status: "skipped", detail: "Qwen left the context size unchanged." };
    }
    const fd = openSync(paths[0], "r");
    try {
      const after = fstatSync(fd);
      const length = after.size - before.size;
      if (metrics && Number(metrics[1]) > Number(metrics[2]) && after.ino === before.ino &&
          after.dev === before.dev && length > 0 && length <= 16 * 1024 * 1024) {
        const buffer = Buffer.alloc(length);
        if (readSync(fd, buffer, 0, length, before.size) === length &&
            buffer.toString("utf8").split("\n").some(line => {
              try {
                const row = JSON.parse(line);
                return row.sessionId === sessionId && row.subtype === "chat_compression";
              } catch { return false; }
            })) return { status: "completed" };
      }
      return { status: "failed", error: "Qwen did not confirm a new native compression checkpoint." };
    } finally { closeSync(fd); }
  };
}
