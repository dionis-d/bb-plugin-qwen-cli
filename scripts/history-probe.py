"""Probe native history controls using a disposable, Flash-only ACP session on Windows."""
import json
import os
from pathlib import Path
import queue
import subprocess
import tempfile
import threading
import uuid

MODEL = "qwen3.8-flash(openai)"
PREFIX = "PREFIX_" + uuid.uuid4().hex[:12]
SUFFIX = "SUFFIX_" + uuid.uuid4().hex[:12]


def probe(cwd):
    provider = "qwen-history-probe-" + uuid.uuid4().hex[:10]
    cli = Path(os.environ["APPDATA"], "npm/node_modules/@qwen-code/qwen-code/cli-entry.js")
    proc = subprocess.Popen(["node", cli, "--acp", "--channel", "ACP", "--model", "qwen3.8-flash"], cwd=cwd,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf8")
    inbox = queue.Queue()

    def read():
        for line in proc.stdout:
            inbox.put(json.loads(line))
        inbox.put(None)

    threading.Thread(target=read, daemon=True).start()
    seq = 0
    updates = []

    def rpc(method, **params):
        nonlocal seq
        seq += 1
        def send(value):
            proc.stdin.write(json.dumps(dict(jsonrpc="2.0", **value)) + "\n")
            proc.stdin.flush()
        send(dict(method=method, params=params, id=seq))
        while True:
            msg = inbox.get(timeout=120)
            if msg is None:
                raise RuntimeError("ACP exited")
            if "method" in msg:
                if "id" in msg:
                    send(dict(id=msg["id"], error=dict(code=-32601, message="Unavailable")))
                elif msg["method"] == "session/update":
                    updates.append(msg["params"]["update"])
            elif msg.get("id") == seq:
                if "error" in msg:
                    print(method, msg["error"], flush=True)
                    return None
                return msg["result"]

    try:
        init = rpc("initialize", protocolVersion=1, clientCapabilities={}, clientInfo=dict(name=provider, version="1"))
        print(provider, init.get("agentInfo"), flush=True)
        session = rpc("session/new", cwd=cwd, mcpServers=[])
        sid = session["sessionId"]
        models = session["models"]
        assert MODEL in [m["modelId"] for m in models["availableModels"]], "Flash unavailable"
        if models["currentModelId"] != MODEL:
            result = rpc("session/set_model", sessionId=sid, modelId=MODEL)
            assert result is not None, "Start with Flash selected"
        print("session", sid, "model", MODEL, flush=True)
        def prompt(value):
            updates.clear()
            result = rpc("session/prompt", sessionId=sid, prompt=[dict(type="text", text=value)])
            assert result and result["stopReason"] == "end_turn", result
            reply = "".join(u["content"].get("text", "") for u in updates
                            if u.get("sessionUpdate") == "agent_message_chunk")
            print(reply, flush=True)
            return reply
        prompt("/compress")
        prompt("The first receipt is " + PREFIX + ". Reply OK. Use no tools.")
        prompt("The second receipt is " + SUFFIX + ". Reply OK. Use no tools.")
        transcript = rpc("_qwen/status/session/transcript", sessionId=sid, limit=8)
        print("transcript extension available", transcript is not None)
        projects = Path(os.getenv("QWEN_HOME", Path.home() / ".qwen"), "projects")
        journal, = projects.glob(f"*/chats/{sid}.jsonl")
        records = [json.loads(line) for line in journal.read_text("utf8").splitlines()]
        selected, = [r for r in records if r["type"] == "user" and SUFFIX in json.dumps(r.get("message"))]
        checkpoint = selected["parentUuid"]
        assert any(r["uuid"] == checkpoint for r in records)
        for anchor in (checkpoint, str(uuid.uuid4())):
            print("branch", anchor, rpc("_qwen/control/session/branch", sessionId=sid, atRecordId=anchor))
        prompt("/compress")
        assert PREFIX in prompt("Repeat the first receipt verbatim. Use no tools.")
    finally:
        proc.kill()
        proc.wait()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        probe(directory)
