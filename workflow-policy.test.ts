import { test } from "node:test";
import assert from "node:assert/strict";
import { enforceLaunchPolicy, filterWorkflowOptions } from "./workflow-policy.ts";

test("native workflows stay disabled for discovery, new threads, resumes and turns", () => {
  for (const method of ["provider/models", "model/list", "thread/start", "thread/resume", "thread/fork", "turn/start"]) {
    const providerOptions = { acpLaunchSpec: { env: { QWEN_CODE_ENABLE_WORKFLOWS: "1", QWEN_CODE_DISABLE_WORKFLOWS: "0", KEEP: "yes" } } };
    const options = { providerOptions, sessionOptions: { workflow_mode: "on", mode: "plan" } };
    const request = { method, params: { options, providerOptions } };
    enforceLaunchPolicy(request);
    assert.deepEqual(options.sessionOptions, { mode: "plan" });
    assert.deepEqual(providerOptions.acpLaunchSpec.env, {
      QWEN_CODE_ENABLE_WORKFLOWS: "1", QWEN_CODE_DISABLE_WORKFLOWS: "1", KEEP: "yes",
    });
  }
  enforceLaunchPolicy({ method: "thread/start", params: {} });
});

test("workflow control is removed from model discovery and live session updates", () => {
  const options = [{ id: "workflow_mode", value: "on" }, { id: "mode", value: "plan" }];
  const session = { kind: "extension.state", extensionKind: "bb/session-options", payload: { options } };
  const unrelated = { kind: "extension.state", extensionKind: "other", payload: { options } };
  const message = { result: { models: [{ id: "qwen", sessionOptions: options }], sessionOptions: options }, params: { deltas: [session, unrelated] } };
  filterWorkflowOptions(message);
  assert.deepEqual(message.result.models[0].sessionOptions, [options[1]]);
  assert.deepEqual(message.result.sessionOptions, [options[1]]);
  assert.deepEqual(session.payload.options, [options[1]]);
  assert.deepEqual(unrelated.payload.options, options);
  filterWorkflowOptions({ result: {} });
});
import { mapPromptMode } from "./prompt-mode.ts";

test("built-in Plan invokes native mode and preserves remaining mentions", () => {
  const command = { start: 0, end: 5, resource: { kind: "command", origin: "builtin", name: "plan" } };
  const reference = { start: 12, end: 16, resource: { kind: "thread" } };
  const params = { options: {}, input: [{ type: "text", text: "/plan Check @ref", mentions: [command, reference] }] };
  const request = JSON.stringify({ method: "turn/start", params });
  const result = JSON.parse(mapPromptMode(request)).params;
  assert.equal(result.options.sessionOptions.mode, "plan");
  assert.deepEqual(result.input[0], { type: "text", text: "Check @ref", mentions: [{ ...reference, start: 6, end: 10 }] });
  params.input[0].mentions = [];
  assert.equal(JSON.parse(mapPromptMode(JSON.stringify({ method: "turn/start", params }))).params.input[0].text, "/plan Check @ref");
});
import { orderedDispatcher } from "./request-order.ts";

test("a stop waits for its pending launch while replies and other threads proceed", async () => {
  const dispatch = orderedDispatcher();
  const events: string[] = [];
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  dispatch("worker", async () => { await ready; events.push("start"); });
  dispatch("worker", () => { events.push("stop"); });
  dispatch(undefined, () => { events.push("reply"); });
  dispatch("other", () => { events.push("other"); });
  assert.deepEqual(events, ["reply", "other"]);
  release();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["reply", "other", "start", "stop"]);
});

test("native delegation exclusion follows the provider setting on start and resume", () => {
  for (const method of ["thread/start", "thread/resume", "thread/fork", "turn/start"]) {
    for (const enabled of [true, false, undefined]) {
      const launch = { args: ["--acp", "--sandbox"] };
      const providerOptions = { providerSubagentsEnabled: enabled, acpLaunchSpec: launch };
      enforceLaunchPolicy({ method, params: { options: { providerOptions } } });
      const exclusions = enabled === false ? [
        "--exclude-tools", "agent", "create_sub_session", "list_agents", "team_create",
        "team_delete", "send_message", "request_shutdown", "team_plan_approval",
        "task_create", "task_update", "task_list",
      ] : [];
      assert.deepEqual(launch.args, ["--acp", "--sandbox", ...exclusions]);
    }
  }
});
