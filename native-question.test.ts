import test from "node:test";
import assert from "node:assert/strict";
import { transformQwenLine } from "./acp-transport.ts";
import { nativeQuestion } from "./native-question.ts";

const questions = [
  { question: "Color?", options: [{ label: "Blue" }, { label: "other" }] },
  { question: "Receipt?" },
  { question: "Sizes?", options: [{ label: "Small" }, { label: "Large" }], multiSelect: true },
];
const params = {
  toolCall: { _meta: { qwenInteractionKind: "user_question", qwenQuestions: questions } },
  options: [{ kind: "allow_once", optionId: "submit-id" }],
};

test("only marked Qwen permission requests bypass the ordinary approval dispatcher", () => {
  const request = { jsonrpc: "2.0", id: 0, method: "session/request_permission", params };
  assert.deepEqual(JSON.parse(transformQwenLine(JSON.stringify(request))!), { ...request, method: nativeQuestion.method });
  for (const other of [{ ...request, params: { options: params.options } }, { ...request, id: undefined }]) {
    const line = JSON.stringify(other);
    assert.equal(transformQwenLine(line), line);
  }
});

test("native answers keep option labels, typed text and positional indices", () => {
  assert.ok(nativeQuestion.toElicitation(params));
  assert.deepEqual(nativeQuestion.toResponse(params, { action: "accept", content: {
    "0": "qwen-option:1", "1": "receipt", "2": ["Small", "other"], "2__other": "Custom",
  } }), { outcome: { outcome: "selected", optionId: "submit-id" }, answers: { 0: "other", 1: "receipt", 2: "Small, Custom" } });
});

test("dismiss, stop and empty submissions return no answers", () => {
  const cancelled = { outcome: { outcome: "cancelled" } };
  assert.deepEqual(nativeQuestion.toResponse(params, { action: "cancel" }), cancelled);
  assert.deepEqual(nativeQuestion.toResponse(params, { action: "decline" }), cancelled);
  assert.deepEqual(nativeQuestion.toResponse(params, { action: "accept", content: {} }), cancelled);
  assert.equal(nativeQuestion.toElicitation({}), null);
});

test("a two-question card requires both answers before submit", () => {
  const pair = { ...params, toolCall: { _meta: { qwenQuestions: questions.slice(0, 2) } } };
  for (const content of [{}, { 0: "Blue" }, { 1: "receipt" }]) {
    assert.deepEqual(nativeQuestion.toResponse(pair, { action: "accept", content }), { outcome: { outcome: "cancelled" } });
  }
  assert.deepEqual(nativeQuestion.toResponse(pair, { action: "accept", content: { 0: "Blue", 1: "receipt" } }),
    { outcome: { outcome: "selected", optionId: "submit-id" }, answers: { 0: "Blue", 1: "receipt" } });
});

test("custom text overrides a single choice and extends a multi-selection", () => {
  const result = nativeQuestion.toResponse(params, { action: "accept", content: {
    "0": "Blue", "0__other": "Green", "1": "receipt", "2": ["Small", "Large"], "2__other": "Custom",
  } });
  assert.deepEqual(result, {
    outcome: { outcome: "selected", optionId: "submit-id" },
    answers: { 0: "Green", 1: "receipt", 2: "Small, Large, Custom" },
  });
});
