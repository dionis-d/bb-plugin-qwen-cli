import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { prepareQwenLaunch } from "./model-discovery.ts";

import assert from "node:assert/strict";
import test from "node:test";
import { transformQwenLine } from "./acp-transport.ts";

const notification = {
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: "session-1",
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "" },
      _meta: { executionLifecycle: { v: 1 } },
    },
  },
};

test("Qwen metadata-only text cannot start a second turn after a final message", () => {
  assert.equal(transformQwenLine(JSON.stringify(notification)), null);
});

test("preserves real text, whitespace, other update kinds and RPC requests", () => {
  const { params } = notification;
  const updates = [
    ...["ORCHID-71", " ", "\n"].map(text => ({
      ...params.update, content: { type: "text", text },
    })),
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "AA==" } },
    { ...params.update, _meta: { usage: {}, durationMs: 100 } },
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read file" },
  ];
  const messages = [
    ...updates.map(update => ({ ...notification, params: { ...params, update } })),
    { ...notification, id: 42 },
    { jsonrpc: "2.0", id: 41, result: { stopReason: "end_turn" } },
  ];
  for (const message of messages) {
    const line = JSON.stringify(message);
    assert.equal(transformQwenLine(line), line);
  }
});

for (const { overlay, backpressure } of [
  { overlay: false, backpressure: false },
  { overlay: true, backpressure: false },
  { overlay: false, backpressure: true },
]) {
  test(`drains final ACP line with open stdin (${overlay ? "overlay" : "direct"} launcher, backpressure=${backpressure})`, { timeout: 15000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), "qwen-drain-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const baseUrl = "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1";
    const env = { QWEN_HOME: dir, QWEN_CODE_SYSTEM_SETTINGS_PATH: join(dir, "system.json"),
      QWEN_DRAIN_TEST_KEY: "fixture" };
    await writeFile(join(dir, "settings.json"), JSON.stringify(overlay ? {
      modelProviders: { openai: [{ id: "test", baseUrl, envKey: "QWEN_DRAIN_TEST_KEY" }] },
    } : {}));
    t.mock.method(globalThis, "fetch", async () => new Response('{"data":[]}'));
    const line = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "x".repeat(4 * 1024 * 1024) }) + "\n";
    // Windows pipes may complete writes synchronously. Queue the proxy's final
    // write in a real Writable on every platform so forced exit loses the line.
    await writeFile(join(dir, "buffer-output.cjs"), `
      const { PassThrough } = require("node:stream");
      const destination = process.stdout;
      const buffered = new PassThrough({ highWaterMark: ${backpressure ? 1024 : 8 * 1024 * 1024} });
      buffered.once("drain", () => process.stderr.write("drained\\n"));
      Object.defineProperty(process, "stdout", { value: buffered });
      buffered.once("readable", () => setTimeout(() => buffered.pipe(destination), 300));
    `);
    await writeFile(join(dir, "emit.cjs"), `
      const line = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "x".repeat(4 * 1024 * 1024) }) + "\\n";
      process.stdout.write(line.repeat(${backpressure ? 2 : 1}));
      process.exitCode = 7;
    `);
    const request = { method: "provider/models", params: { cwd: dir, providerOptions: {
      acpLaunchSpec: { command: process.execPath, args: ["emit.cjs"], env },
    } } };
    const prepared = await prepareQwenLaunch(request);
    const spec = prepared.params.providerOptions.acpLaunchSpec;
    assert.equal(spec.env.QWEN_CODE_SYSTEM_SETTINGS_PATH !== env.QWEN_CODE_SYSTEM_SETTINGS_PATH, overlay);
    const proxy = spawn(spec.command, ["--require", "./buffer-output.cjs", ...spec.args], { cwd: dir, env: { ...process.env, ...spec.env } });
    t.after(() => { proxy.kill(); });
    let diagnostics = "";
    proxy.stderr.on("data", chunk => { diagnostics += chunk; });
    const closed = once(proxy, "close");
    await once(proxy.stdout, "readable");
    await delay(300);
    const chunks: Buffer[] = [];
    for await (const chunk of proxy.stdout) chunks.push(chunk);
    assert.deepEqual(await closed, [7, null]);
    if (backpressure) assert.match(diagnostics, /drained/);
    const received = Buffer.concat(chunks);
    const expected = line.repeat(backpressure ? 2 : 1);
    assert.equal(received.length, Buffer.byteLength(expected));
    assert.equal(received.toString(), expected);
  });
}
