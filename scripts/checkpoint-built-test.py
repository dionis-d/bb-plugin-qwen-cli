"""Run the built host's detached edit handoff against an offline ACP fixture."""
import json
import os
from pathlib import Path
import subprocess
import shutil
import tempfile
import uuid

# The launcher serializes functions from a minified bundle. A TypeScript-only
# test would miss references to helpers that are unavailable in the child.
HOST = """
import { experimental_providerBridge as bridge } from './dist/host.js';
import { createInterface } from 'node:readline';
bridge.start();
createInterface({ input: process.stdin }).on('line', line => bridge.handleLine(line))
  .on('close', () => process.exit());
"""
AGENT = """
import { createInterface } from 'node:readline';
const [source, target] = process.argv.slice(2);
const steps = [
  ["session/resume", source, {}],
  ["qwen/control/session/branch", source, { newSessionId: target }],
  ["session/resume", target, { configOptions: [] }],
];
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", id, ...value }));
  if (method === "initialize") return send({ result: {
    protocolVersion: 1, agentInfo: { name: "qwen-code", version: "0.29.9" },
    agentCapabilities: { sessionCapabilities: { resume: {} } }
  } });
  const step = steps.shift();
  if (!step || method !== step[0] || params.sessionId !== step[1] || "atRecordId" in params) {
    return send({ error: { code: -32601, message: "Unexpected step " + method } });
  }
  send({ result: step[2] });
});
"""


def check():
    source, target = str(uuid.uuid4()), str(uuid.uuid4())
    with tempfile.TemporaryDirectory() as directory:
        agent = Path(directory, "agent.mjs")
        agent.write_text(AGENT, encoding="utf8")
        launch = dict(command=shutil.which("node"), args=[str(agent), source, target],
                      displayName="Qwen test", env={"QWEN_HOME": directory})
        options = dict(permissionMode="accept-edits", permissionScope="workspace",
                       approvalReviewer="user", permissionEscalation="ask",
                       providerOptions=dict(acpLaunchSpec=launch))
        params = dict(threadId="edited", cwd=directory, instructionMode="append",
                      sourceProviderThreadId=source, options=options)
        with subprocess.Popen(["node", "--input-type=module", "-e", HOST],
                              cwd=Path(__file__).resolve().parents[1],
                              env={**os.environ, "QWEN_HOME": directory},
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf8") as proc:
            def rpc(seq, method, payload):
                proc.stdin.write(json.dumps(dict(jsonrpc="2.0", id=seq, method=method, params=payload)) + "\n")
                proc.stdin.flush()
                for line in proc.stdout:
                    msg = json.loads(line)
                    if msg.get("id") == seq and "method" not in msg:
                        if "error" in msg:
                            raise RuntimeError(msg["error"])
                        return msg["result"]
                raise RuntimeError("Bridge exited early")
            result = rpc(1, "thread/fork", params)
            if result.get("providerThreadId") != target:
                raise RuntimeError("Target was not restored")
            rpc(2, "thread/stop", dict(threadId="edited", providerThreadId=target,
                                       intent="release", activeTurnId=None))
            print("Built launcher restored the staged tip, branched and restored the new ID.")


if __name__ == "__main__":
    check()
