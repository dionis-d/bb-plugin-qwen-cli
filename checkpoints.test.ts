import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { checkpointState } from "./checkpoints.ts";
import { checkpointTransport } from "./checkpoint-transport.ts";

const source = randomUUID();
const checkpoint = randomUUID();
const branch = randomUUID();
const threadId = "source";
const fork = (point: string | undefined = checkpoint, target = "stage") => ({
  id: 12, method: "thread/fork", params: {
    sourceProviderThreadId: source, sourceProviderCheckpointId: point, threadId: target,
  },
});

function fixture(version = "0.29.9") {
  const state = checkpointState();
  const agent: any[] = [];
  const bridge: any[] = [];
  const proxy = checkpointTransport(message => {
    if (message.method === "bb/qwen/checkpoint") {
      const outcome = state.handleClientRequest(message.method, message.params);
      proxy.fromBridge({ id: message.id, ...outcome });
    } else bridge.push(message);
  }, message => agent.push(message));
  proxy.fromBridge({ id: 1, method: "initialize" });
  proxy.fromAgent({ id: 1, result: { agentInfo: { name: "qwen-code", version },
    agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  const capabilities = bridge[0].result.agentCapabilities.sessionCapabilities;
  state.before({ id: 1, method: "thread/resume", params: { threadId, providerThreadId: source } });
  proxy.fromBridge({ id: 2, method: "session/resume", params: { sessionId: source } });
  proxy.fromAgent({ id: 2, result: {} });
  state.after({ id: 1, result: { providerThreadId: source } });
  function prompt() {
    assert.equal(state.before({ id: 2, method: "turn/start", params: { threadId } }), undefined);
    state.after({ id: 2, result: {} });
    proxy.fromBridge({ id: 3, method: "session/prompt", params: { sessionId: source } });
  }
  function boundary(status = "completed") {
    const delta: Record<string, string> = { kind: "turn.boundary", status };
    state.after({ params: { threadId, deltas: [delta] } });
    return delta.providerCheckpointId;
  }
  function handoff() {
    proxy.fromBridge({ id: 4, method: "session/fork", params: { sessionId: source } });
  }
  return { state, proxy, capabilities, agent, bridge, prompt, boundary, handoff };
}

test("only the matching successful prompt's checkpoint reaches its completed boundary once", () => {
  const { proxy, prompt, boundary } = fixture();
  for (const [reason, status, id, expected] of [
    ["end_turn", "completed", checkpoint, checkpoint],
    ["end_turn", "completed", undefined, undefined],
    ["cancelled", "completed", checkpoint, undefined],
    ["end_turn", "failed", checkpoint, undefined],
    ["end_turn", "completed", "bad", undefined],
  ]) {
    prompt();
    const result = { stopReason: reason, _meta: { "qwen.branchPoint": {
      assistantRecordUuid: randomUUID(), checkpointUuid: id,
    } } };
    proxy.fromAgent({ id: 3, result });
    assert.equal(boundary(status), expected);
    assert.equal(boundary(), undefined);
  }
});

test("resume permits one idle handoff, never a busy fork or same-thread overwrite", () => {
  const { state, proxy, capabilities, agent, bridge, prompt, boundary, handoff } = fixture();
  assert.deepEqual(capabilities.fork, {});
  assert.deepEqual(capabilities.close, {});
  prompt();
  assert.match(state.before(fork())!, /idle/);
  handoff();
  assert.match(bridge.at(-1).error.message, /idle/);
  proxy.fromAgent({ id: 3, result: { stopReason: "end_turn" } });
  boundary();
  assert.match(state.before(fork(checkpoint, threadId))!, /new target/);
  assert.match(state.before(fork(""))!, /UUID/);
  const request = fork();
  assert.equal(state.before(request), undefined);
  assert.equal("sourceProviderCheckpointId" in request.params, false);
  assert.match(state.before(fork(checkpoint, "second"))!, /idle/);
  assert.match(state.before({ id: 9, method: "turn/start", params: { threadId } })!, /progress/);
  handoff();
  assert.deepEqual(agent.at(-1), { id: 4, jsonrpc: "2.0", method: "qwen/control/session/branch",
    params: { sessionId: source, atRecordId: checkpoint } });
  proxy.fromAgent({ id: 4, result: { newSessionId: branch } });
  assert.deepEqual(bridge.at(-1).result, { sessionId: branch });
  proxy.fromBridge({ id: 5, method: "session/close", params: { sessionId: branch } });
  assert.deepEqual(bridge.at(-1).result, {});
  handoff();
  assert.match(bridge.at(-1).error.message, /No pending/);
  state.after({ id: 12, error: { message: "target restore failed" } });
  assert.equal(state.before(fork()), undefined);
});

test("native errors and invalid branch IDs never become successful forks", () => {
  for (const reply of [{ error: { code: -32009, message: "branch_point_invalid" } },
    { error: { code: -32601, message: "not supported" } },
    { result: { newSessionId: source } }, { result: { newSessionId: "" } }]) {
    const { state, proxy, bridge, handoff } = fixture();
    state.before(fork());
    handoff();
    proxy.fromAgent({ id: 4, ...reply });
    assert.ok(bridge.at(-1).error);
    if (reply.error) assert.deepEqual(bridge.at(-1).error, reply.error);
  }
});

test("unsupported versions and released sources cannot be forked", () => {
  for (const version of ["0.29.8", "0.30.0", "unknown"]) {
    const { capabilities, state, handoff, bridge } = fixture(version);
    assert.equal(capabilities.fork, undefined);
    assert.match(state.before(fork())!, /idle/);
    handoff();
    assert.ok(bridge.at(-1).error);
  }
  const { state } = fixture();
  state.before({ id: 13, method: "thread/stop", params: { threadId, intent: "release" } });
  assert.match(state.before(fork())!, /idle/);
});

test("a failed restore cannot fall through to session/new and discard releases the staging connection", () => {
  const { state, proxy, agent, bridge } = fixture();
  proxy.fromBridge({ id: 10, method: "session/resume", params: { sessionId: branch } });
  proxy.fromAgent({ id: 10, error: { code: -1, message: "not found" } });
  proxy.fromBridge({ id: 11, method: "session/new", params: {} });
  assert.match(bridge.at(-1).error.message, /fresh session/);
  assert.equal(agent.at(-1).method, "session/resume");
  const discard = { id: 20, method: "thread/discard", params: { threadId, providerThreadId: source } };
  state.before(discard);
  assert.equal(discard.method, "thread/stop");
  assert.deepEqual(discard.params, { threadId, providerThreadId: source, intent: "release", activeTurnId: null });
  assert.match(state.before(fork())!, /idle/);
});

test("an explicit tip fork omits atRecordId and a stale private request cannot start another fork", () => {
  const { state, handoff, agent, bridge, proxy } = fixture();
  const request = fork();
  Reflect.deleteProperty(request.params, "sourceProviderCheckpointId");
  state.before(request);
  handoff();
  assert.deepEqual(agent.at(-1).params, { sessionId: source });
  proxy.fromAgent({ id: 4, result: { newSessionId: branch } });
  state.after({ id: request.id, result: { providerThreadId: branch } });
  handoff();
  assert.ok(bridge.at(-1).error);
});

test("provider registration gates editing on the first installed npm CLI", async t => {
  const { supportsLocalCheckpoints } = await import("./server.ts");
  const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "qwen-checkpoint-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(await supportsLocalCheckpoints(dir), false);
  await writeFile(join(dir, process.platform === "win32" ? "qwen.cmd" : "qwen"), "");
  const root = join(dir, "node_modules", "@qwen-code", "qwen-code");
  await mkdir(root, { recursive: true });
  for (const version of ["0.29.8", "0.29.9", "0.30.0"]) {
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "@qwen-code/qwen-code", version }));
    assert.equal(await supportsLocalCheckpoints(dir), version === "0.29.9");
  }
});

function detachedFixture() {
  const state = checkpointState();
  const agent: any[] = [];
  const bridge: any[] = [];
  const proxy = checkpointTransport(message => {
    if (message.method === "bb/qwen/checkpoint") {
      proxy.fromBridge({ id: message.id, ...state.handleClientRequest(message.method, message.params) });
    } else bridge.push(message);
  }, message => agent.push(message));
  proxy.fromBridge({ id: 1, method: "initialize" });
  proxy.fromAgent({ id: 1, result: { agentInfo: { name: "qwen-code", version: "0.29.9" },
    agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  assert.match(state.before(fork())!, /live idle/);
  const request = fork();
  Reflect.deleteProperty(request.params, "sourceProviderCheckpointId");
  assert.equal(state.before(request), undefined);
  proxy.fromBridge({ id: 2, method: "session/fork", params: {
    sessionId: source, cwd: "/test", mcpServers: [{ name: "target" }],
  } });
  function respond(value: object) {
    proxy.fromAgent({ id: agent.at(-1).id, ...value });
  }
  return { state, agent, bridge, respond };
}

test("BB replacement in a fresh bridge restores the stage, forks its tip and restores the distinct result", () => {
  const { agent, bridge, respond, state } = detachedFixture();
  assert.equal(agent.at(-1).method, "session/resume");
  assert.deepEqual(agent.at(-1).params, { sessionId: source, cwd: "/test", mcpServers: [] });
  respond({ result: {} });
  assert.equal(agent.at(-1).method, "qwen/control/session/branch");
  assert.deepEqual(agent.at(-1).params, { sessionId: source });
  respond({ result: { newSessionId: branch } });
  assert.equal(agent.at(-1).method, "session/resume");
  assert.deepEqual(agent.at(-1).params, { sessionId: branch, cwd: "/test", mcpServers: [{ name: "target" }] });
  assert.equal(bridge.length, 1);
  respond({ result: { configOptions: [] } });
  assert.deepEqual(bridge.at(-1), { jsonrpc: "2.0", id: 2, result: { configOptions: [], sessionId: branch } });
  state.after({ id: 12, result: { providerThreadId: branch } });
  const next = fork(checkpoint, "next");
  next.params.sourceProviderThreadId = branch;
  assert.equal(state.before(next), undefined);
});

test("failure at any detached fork step cannot fall back to the source or a new session", () => {
  for (const step of [0, 1, 2, 3]) {
    const { agent, bridge, respond } = detachedFixture();
    if (step > 0) respond({ result: {} });
    if (step === 2) respond({ result: { newSessionId: branch } });
    if (step === 3) respond({ result: { newSessionId: source } });
    else respond({ error: { code: -1, message: "rejected" } });
    assert.ok(bridge.at(-1).error);
    assert.equal(bridge.at(-1).id, 2);
    assert.ok(!agent.some(message => message.method === "session/new"));
  }
});

test("a warm edit can replace only the idle owner of that exact BB staging session", () => {
  const { state } = fixture();
  const staged = fork(checkpoint, threadId + ":rewind:lease");
  assert.equal(state.before(staged), undefined);
  state.handleClientRequest("bb/qwen/checkpoint", { kind: "ready", sessionId: branch });
  state.after({ id: staged.id, result: { providerThreadId: branch } });
  const replacement = (sourceProviderThreadId: string) => ({
    id: 16, method: "thread/fork", params: { threadId, sourceProviderThreadId },
  });
  assert.match(state.before(replacement(source))!, /new target/);
  assert.match(state.before(replacement(randomUUID()))!, /new target/);
  state.before({ id: 14, method: "turn/start", params: { threadId } });
  assert.match(state.before(replacement(branch))!, /new target/);
  state.after({ id: 14, error: { message: "turn declined" } });
  assert.equal(state.before(replacement(branch)), undefined);
  const selected = state.handleClientRequest("bb/qwen/checkpoint", { kind: "fork", sessionId: branch });
  assert.deepEqual(selected?.result, { atRecordId: null, detached: false });
});
