import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginCompression } from "./compaction.ts";

test("manual compression requires verified Qwen and a new session checkpoint", t => {
  const home = mkdtempSync(join(tmpdir(), "qwen-compact-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, "projects", "example", "chats");
  mkdirSync(dir, { recursive: true });
  const sessionId = randomUUID();
  const file = join(dir, sessionId + ".jsonl");
  const checkpoint = (id: string) => JSON.stringify({ sessionId: id, subtype: "chat_compression" }) + "\n";
  writeFileSync(file, checkpoint(sessionId));
  assert.throws(() => beginCompression("0.30.0", sessionId, home), /0.29.9/);
  const verify = beginCompression("0.29.9", sessionId, home);
  assert.equal(verify("Context compressed (~123 -> 123)").status, "skipped");
  const reduced = "Context compressed (123 -> ~45)";
  assert.equal(verify(reduced).status, "failed");
  appendFileSync(file, checkpoint(randomUUID()));
  assert.equal(verify(reduced).status, "failed");
  appendFileSync(file, checkpoint(sessionId));
  assert.equal(verify("No compression").status, "failed");
  assert.equal(verify(reduced).status, "completed");
});
