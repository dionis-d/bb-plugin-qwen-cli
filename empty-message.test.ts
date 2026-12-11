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
