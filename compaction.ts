import { setTimeout as delay } from "node:timers/promises";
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
  const before = statSync(paths[0], { bigint: true });
  return async (reply: string) => {
    const failed = { status: "failed", error: "Qwen did not confirm a new native compression checkpoint." };
    const metrics = /Context compressed \(~?(\d+) -> ~?(\d+)\)/.exec(reply);
    if (!metrics || Number(metrics[1]) < Number(metrics[2])) return failed;
    if (Number(metrics[1]) === Number(metrics[2])) {
      return { status: "skipped", detail: "Qwen left the context size unchanged." };
    }
    // Qwen can acknowledge the reduction before it flushes the journal.
    let offset = Number(before.size);
    let partial = Buffer.alloc(0);
    const deadline = performance.now() + 3000;
    for (;;) {
      const fd = openSync(paths[0], "r");
      try {
        const after = fstatSync(fd, { bigint: true });
        const size = Number(after.size);
        if (after.ino !== before.ino || after.dev !== before.dev || size < offset ||
            size - Number(before.size) > 16 * 1024 * 1024) return failed;
        if (size > offset) {
          const chunk = Buffer.alloc(size - offset);
          const count = readSync(fd, chunk, 0, chunk.length, offset);
          if (count !== chunk.length) return failed;
          offset = size;
          const bytes = Buffer.concat([partial, chunk]);
          const end = bytes.lastIndexOf(10) + 1;
          partial = bytes.subarray(end);
          for (const line of bytes.toString("utf8", 0, end).split("\n")) {
            try {
              const row = JSON.parse(line);
              if (row.sessionId === sessionId && row.subtype === "chat_compression") return { status: "completed" };
            } catch { /* Ignore unrelated malformed journal records. */ }
          }
        }
      } finally { closeSync(fd); }
      const remaining = deadline - performance.now();
      if (remaining <= 0) return failed;
      await delay(Math.min(100, remaining));
    }
  };
}
