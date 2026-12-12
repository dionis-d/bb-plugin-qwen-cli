"""Probe native history controls using a disposable, Flash-only ACP session on Windows."""
import json
import os
from pathlib import Path
import queue
import re
import shutil
import time
import subprocess
import tempfile
import threading
import uuid

MODEL = "qwen3.8-flash(openai)"
PREFIX = "PREFIX_" + uuid.uuid4().hex[:12]
SUFFIX = "SUFFIX_" + uuid.uuid4().hex[:12]


def probe(cwd, state):
    if not __debug__:
        raise SystemExit("History verification requires assertions. Disable Python optimization.")
    provider = "qwen-history-probe-" + uuid.uuid4().hex[:10]
    cli = Path(os.environ["APPDATA"], "npm/node_modules/@qwen-code/qwen-code/cli-entry.js")
    proc = subprocess.Popen(["node", cli, "--acp", "--channel", "ACP", "--model", "qwen3.8-flash"], cwd=cwd,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf8",
                            env={**os.environ, "QWEN_HOME": str(state)})
    inbox = queue.Queue()

    def read():
        for line in proc.stdout:
            inbox.put(json.loads(line))
        inbox.put(None)

    threading.Thread(target=read, daemon=True).start()
    seq = 0
    updates = []

    def rpc(method, *, expected_error=None, **params):
        nonlocal seq
        seq += 1
        def send(value):
            proc.stdin.write(json.dumps(dict(jsonrpc="2.0", **value)) + "\n")
            proc.stdin.flush()
        send(dict(method=method, params=params, id=seq))
        deadline = time.monotonic() + 120
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(method)
            msg = inbox.get(timeout=remaining)
            if msg is None:
                raise RuntimeError("ACP exited")
            if "method" in msg:
                if "id" in msg:
                    send(dict(id=msg["id"], error=dict(code=-32601, message="Unavailable")))
                elif msg["method"] == "session/update":
                    updates.append(msg["params"]["update"])
            elif msg.get("id") == seq:
                if "error" in msg:
                    error = msg["error"]
                    if expected_error is None or error["code"] != expected_error:
                        raise RuntimeError(f"{method}: {error}")
                    return error
                if expected_error is not None:
                    raise RuntimeError(f"{method} succeeded; expected RPC error {expected_error}")
                return msg["result"]

    try:
        init = rpc("initialize", protocolVersion=1, clientCapabilities={}, clientInfo=dict(name=provider, version="1"))
        print(provider, init.get("agentInfo"), flush=True)
        session = rpc("session/new", cwd=cwd, mcpServers=[])
        sid = session["sessionId"]
        models = session["models"]
        assert MODEL in [m["modelId"] for m in models["availableModels"]], "Flash unavailable"
        if models["currentModelId"] != MODEL:
            result = rpc("session/set_model", sessionId=sid, modelId=MODEL,
                         _meta={"qwen.session.modelPersistDefault": False})
            assert result is not None, "Start with Flash selected"
        print("session", sid, "model", MODEL, flush=True)
        def prompt(value, *, capture=False):
            updates.clear()
            result = rpc("session/prompt", sessionId=sid, prompt=[dict(type="text", text=value)])
            assert result and result["stopReason"] == "end_turn", result
            reply = "".join(u["content"].get("text", "") for u in updates
                            if u.get("sessionUpdate") == "agent_message_chunk")
            print(reply, flush=True)
            if capture:
                return result["_meta"]["qwen.branchPoint"]
            return reply
        def token_counts():
            reply = prompt("/compress")
            match = re.search(r"Context compressed \(~?(\d+) -> ~?(\d+)\)", reply)
            assert match, "Qwen did not report native compression metrics"
            return tuple(map(int, match.groups()))
        before, after = token_counts()
        assert before == after, "Expected no reduction on empty history"
        first = prompt("The first receipt is " + PREFIX + ". Reply OK. Use no tools.", capture=True)
        def completed_turn(marker, point):
            deadline = time.monotonic() + 5
            pattern = f"*/chats/{sid}.jsonl"
            while True:
                paths = list((state / "projects").glob(pattern))
                if len(paths) > 1:
                    raise AssertionError(f"Ambiguous session journal: {paths}")
                reason = "journal has not appeared"
                if paths:
                    journal = paths[0]
                    try:
                        records = [json.loads(line) for line in journal.read_bytes().splitlines()]
                    except (json.JSONDecodeError, UnicodeDecodeError) as error:
                        reason = f"incomplete or malformed journal: {error}"
                    else:
                        users = [row for row in records if row["type"] == "user"]
                        if (users and marker in json.dumps(users[-1].get("message"))
                                and any(row.get("subtype") == "branch_checkpoint"
                                        and row["uuid"] == point["checkpointUuid"]
                                        and row["parentUuid"] == point["assistantRecordUuid"]
                                        for row in records)):
                            return journal, records
                        reason = "waiting for the selected turn's branch checkpoint"
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"Session {sid}: {reason}")
                time.sleep(0.05)

        journal, _ = completed_turn(PREFIX, first)
        checkpoint = first["checkpointUuid"]
        assert checkpoint, "Completed turn has no record ID"
        second = prompt("The second receipt is " + SUFFIX + ". Reply OK. Use no tools.", capture=True)
        _, records = completed_turn(SUFFIX, second)
        assert second["checkpointUuid"] != checkpoint
        print("underscore transcript", rpc("_qwen/status/session/transcript", expected_error=-32601,
                                          sessionId=sid, limit=8))
        selected, = [r for r in records if r["type"] == "user" and SUFFIX in json.dumps(r.get("message"))]
        assert checkpoint == selected["parentUuid"], "Completed turn differs from replay boundary"
        print("boundary and next parent", checkpoint, "second", second["checkpointUuid"], flush=True)
        print("session capabilities", init.get("agentCapabilities", {}).get("sessionCapabilities"))
        print("standard fork", rpc("session/fork", expected_error=-32601,
                                   sessionId=sid, cwd=cwd, mcpServers=[], atRecordId=checkpoint))
        branch_method = "qwen/control/session/branch"
        branched = rpc(branch_method, sessionId=sid, atRecordId=checkpoint)
        assert branched and branched["newSessionId"] != sid
        def replay(target):
            updates.clear()
            assert rpc("session/load", sessionId=target, cwd=cwd, mcpServers=[]) is not None
            return "".join(u["content"].get("text", "") for u in updates
                           if u.get("sessionUpdate") == "user_message_chunk")
        branch_history = replay(branched["newSessionId"])
        assert PREFIX in branch_history and SUFFIX not in branch_history, "Unexpected branch history"
        source_history = replay(sid)
        assert PREFIX in source_history and SUFFIX in source_history, "Source suffix missing"
        print("branch", branched["newSessionId"], "prefix, excluded suffix, and original replay verified", flush=True)
        absent = str(uuid.uuid4())
        rejection = rpc(branch_method, expected_error=-32009, sessionId=sid, atRecordId=absent)
        detail = rejection.get("data") or {}
        if detail.get("errorKind") != "branch_point_invalid" or detail.get("recordId") != absent:
            raise RuntimeError(f"Unexpected checkpoint rejection: {rejection}")
        for anchor in (checkpoint, str(uuid.uuid4())):
            print("branch", anchor, rpc("_qwen/control/session/branch", expected_error=-32601,
                                        sessionId=sid, atRecordId=anchor))
        def compression_ids():
            rows = map(json.loads, journal.read_text("utf8").splitlines())
            return {r["uuid"] for r in rows if r.get("subtype") == "chat_compression"}
        old_ids = compression_ids()
        before, after = token_counts()
        assert after < before and compression_ids() - old_ids, "No new compression checkpoint"
        assert PREFIX in prompt("Repeat the first receipt verbatim. Use no tools.")
    finally:
        proc.kill()
        proc.wait()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        state = Path(directory, "state")
        cwd = Path(directory, "workspace")
        state.mkdir()
        cwd.mkdir()
        settings = Path(os.getenv("QWEN_HOME", Path.home() / ".qwen"), "settings.json")
        if settings.exists():
            shutil.copyfile(settings, state / "settings.json")
        probe(str(cwd), state)
