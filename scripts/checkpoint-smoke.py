"""Exercise BB's staged edit RPCs against the built plugin with disposable Flash history."""
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import tempfile
import threading
import time
import uuid

MODEL = "qwen3.8-flash(openai)"
HOST = """
import { experimental_providerBridge as bridge } from './dist/host.js';
import { createInterface } from 'node:readline';
bridge.start();
createInterface({ input: process.stdin }).on('line', line => bridge.handleLine(line))
  .on('close', () => process.exit());
"""


def exercise(proc, cwd, state):
    inbox = queue.Queue()
    def read():
        for line in proc.stdout:
            inbox.put(json.loads(line))
        inbox.put(None)
    threading.Thread(target=read, daemon=True).start()
    seq = 0
    boundaries = {}
    def wait(key):
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            if key in boundaries:
                return boundaries.pop(key)
            msg = inbox.get(timeout=deadline - time.monotonic())
            if msg is None:
                raise RuntimeError("Plugin exited")
            if "method" not in msg and msg.get("id") == key:
                return msg
            if "method" in msg and "id" in msg:
                raise RuntimeError(f"Unexpected interaction {msg['method']}")
            params = msg.get("params", {})
            for delta in params.get("deltas", []):
                if delta["kind"] == "turn.boundary":
                    print(params["threadId"], delta, flush=True)
                    boundaries[params["threadId"]] = delta
        raise TimeoutError(key)

    def rpc(method, reject=False, retries=1, **params):
        nonlocal seq
        seq += 1
        print(method, params.get("threadId", ""), flush=True)
        proc.stdin.write(json.dumps(dict(jsonrpc="2.0", method=method, params=params, id=seq)) + "\n")
        proc.stdin.flush()
        response = wait(seq)
        error = response.get("error", {}).get("message", "")
        if retries and "did not answer initialize" in error:
            print("Retrying timed-out ACP initialization", flush=True)
            return rpc(method, reject=reject, retries=0, **params)
        if reject:
            assert reject in error, error
            assert "error" in response, response
            print("rejected", response["error"]["message"], flush=True)
            return
        if "error" in response:
            raise RuntimeError(response["error"])
        return response["result"]

    init = rpc("initialize", protocolVersion=2, client=dict(name="bb", version="1.0.0"))
    assert init["capabilities"]["fork"] == "checkpoint"
    cli = Path(os.environ["APPDATA"], "npm/node_modules/@qwen-code/qwen-code/cli-entry.js")
    launch = dict(command=shutil.which("node"), args=[str(cli), "--acp", "--channel", "ACP",
                  "--model", "qwen3.8-flash"], displayName="Qwen Code CLI", env={"QWEN_HOME": str(state)})
    options = dict(permissionMode="accept-edits", permissionScope="workspace", approvalReviewer="user",
                   permissionEscalation="ask", model=MODEL, providerOptions=dict(acpLaunchSpec=launch))
    setup = dict(cwd=str(cwd), instructionMode="append", options=options)
    thread = "source"
    source = rpc("thread/start", threadId=thread, **setup)["providerThreadId"]
    print("Flash", source, flush=True)
    def prompt(sid, text):
        rpc("turn/start", threadId=thread, providerThreadId=sid, options=options,
            clientRequestId="creq_" + uuid.uuid4().hex[:10].translate(str.maketrans("01", "gh")),
            input=[dict(type="text", text=text + ". Reply OK. Use no tools.", mentions=[])])
        boundary = wait(thread)
        assert boundary["status"] == "completed"
        return boundary["providerCheckpointId"]

    def journal(sid):
        path, = (state / "projects").glob(f"*/chats/{sid}.jsonl")
        return [json.loads(row) for row in path.read_bytes().splitlines()]

    def stop(tid, sid):
        rpc("thread/stop", threadId=tid, providerThreadId=sid, intent="release", activeTurnId=None)

    def resume(sid):
        restored = rpc("thread/resume", threadId=thread, providerThreadId=sid, **setup)
        assert restored["providerThreadId"] == sid, "Fresh session fallback"

    prefix, suffix, revised = [uuid.uuid4().hex[:16] for _ in range(3)]
    first = prompt(source, "First receipt " + prefix)
    second = prompt(source, "Obsolete receipt " + suffix)
    original = journal(source)
    selected, = [r for r in original if r["type"] == "user" and suffix in json.dumps(r["message"])]
    by_id = {r["uuid"]: r for r in original}
    assert first != second and by_id[first].get("subtype") == "branch_checkpoint"
    # BB can reapply the ACP mode between turns, appending control records.
    cursor = selected["parentUuid"]
    seen = set()
    while cursor != first:
        assert cursor not in seen
        seen.add(cursor)
        row = by_id[cursor]
        print("intervening", cursor, row["type"], row.get("subtype"), flush=True)
        assert row["type"] == "system" and row.get("subtype") in (
            "session_approval_mode", "ui_telemetry", "permission_context_snapshot")
        cursor = row["parentUuid"]
    assert any(r.get("uuid") == second and r.get("subtype") == "branch_checkpoint" for r in original)
    stop(thread, source)
    stage = thread + ":rewind:lease"
    def fork(point, reject=False):
        return rpc("thread/fork", threadId=stage, sourceProviderThreadId=source,
                   sourceProviderCheckpointId=point, reject=reject, **setup)
    fork(first, reject="live idle")
    resume(source)
    invalid = str(uuid.uuid4())
    fork(invalid, reject=invalid)
    branch = fork(first)["providerThreadId"]
    assert branch != source
    print("branch", branch, flush=True)
    rpc("thread/discard", threadId=stage, providerThreadId=branch)
    stop(thread, source)
    # BB starts the replacement via a second fork at the staged tip. Release
    # the staging connection first to simulate dispatch in a fresh bridge.
    target = rpc("thread/fork", threadId=thread, sourceProviderThreadId=branch, **setup)["providerThreadId"]
    assert target not in (branch, source)
    print("edited target", target, flush=True)
    third = prompt(target, "Replacement receipt " + revised)
    assert third not in (first, second)
    def users(sid):
        return json.dumps([r["message"] for r in journal(sid) if r["type"] == "user"])
    old, new = users(source), users(target)
    assert prefix in old and suffix in old and revised not in old
    assert prefix in new and suffix not in new and revised in new
    print("Verified both boundaries, release/resume, rejection, edited branch and intact source", flush=True)
    stop(thread, target)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Disable Python optimization to run assertions.")
    with tempfile.TemporaryDirectory() as directory:
        state = Path(directory, "state")
        cwd = Path(directory, "workspace")
        state.mkdir()
        cwd.mkdir()
        settings = Path(os.getenv("QWEN_HOME", Path.home() / ".qwen"), "settings.json")
        if settings.exists():
            shutil.copyfile(settings, state / "settings.json")
        proc = subprocess.Popen(["node", "--input-type=module", "-e", HOST],
                                cwd=Path(__file__).resolve().parents[1], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, encoding="utf8", env={**os.environ, "QWEN_HOME": str(state),
                                "NODE_COMPILE_CACHE": str(state / "node-cache")})
        try:
            exercise(proc, cwd, state)
        finally:
            proc.stdin.close()
            proc.wait(timeout=15)
            time.sleep(2)  # Let Windows release child working directories.
