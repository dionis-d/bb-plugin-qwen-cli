// Backport the fork's operation-scoped command selection into the plugin bundle.
// Only the generated copy changes. A changed SDK must be reviewed before building.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
const source = import.meta.resolve("@get-bb/plugin-sdk/provider-bridge/acp");
let bridge = readFileSync(new URL(source), "utf8");
if (createHash("sha256").update(bridge).digest("hex") !== "0b1b3ef3b43f9c9ee9564221b195fc26d132b0caef04eb68d6d74e8a0be01a07") {
  throw new Error("Review the compaction backport before changing SDK versions.");
}
function replaceOnce(before, after) {
  if (!bridge.includes(before) || bridge.indexOf(before) !== bridge.lastIndexOf(before)) {
    throw new Error("Review the Qwen compaction backport against the installed SDK");
  }
  bridge = bridge.replace(before, () => after);
}
replaceOnce("function startCompaction(session, pending) {", `import { beginCompression } from "../compaction.ts";
function startCompaction(session, pending) {`);
replaceOnce('const promptResult = session.connection.request({\n    method: "session/prompt",\n    params: {\n      sessionId: session.providerThreadId,\n      prompt: [{ type: "text", text: "/compact" }]', `let verify;
  try {
    verify = beginCompression(session.capabilities?.agentInfo?.version, session.providerThreadId, session.qwenHome);
  } catch (error) {
    acceptTurnInput(session, pending);
    finish({ status: "failed", error: error.message });
    return;
  }
  const promptResult = session.connection.request({
    method: "session/prompt",
    params: {
      sessionId: session.providerThreadId,
      prompt: [{ type: "text", text: "/compress" }]`);
replaceOnce("session.capabilities = capabilities;", "session.capabilities = capabilities;\n    session.qwenHome = childEnv.QWEN_HOME;");
replaceOnce('session.turnSettled = promptResult.then((result) => {', 'session.turnSettled = promptResult.then(async (result) => {');
replaceOnce('session.compactionUpdateOutcome ?? compactionOutcomeForEndTurn(\n        session.dialect,\n        session.compactionAgentMessage\n      )', 'await verify(session.compactionAgentMessage)');
const dir = new URL("../generated/", import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL("bridge.js", dir), bridge);
writeFileSync(new URL("bridge.d.ts", dir), "export { experimental_acpProviderBridge, experimental_registerAcpDialect } from \"@get-bb/plugin-sdk/provider-bridge/acp\";\n");
