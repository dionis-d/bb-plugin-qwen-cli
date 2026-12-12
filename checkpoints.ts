type Session = {
  id: string;
  busy: boolean;
  checkpoint?: string;
  stagedFrom?: { threadId: string; sessionId: string };
};
type Fork = { checkpoint: string | null; taken: boolean; detached: boolean };
type Rpc = Record<string, any>;

export function checkpointState() {
  const sessions = new Map<string, Session>();
  const ready = new Set<string>();
  const forks = new Map<string, Fork>();
  const pending = new Map<number | string, (result: any) => void>();
  const opening = new Set<string>();
  const source = (id: string) => [...sessions.values()].find(session => session.id === id);

  function handleClientRequest(method: string, params: unknown) {
    if (method !== "bb/qwen/checkpoint") return;
    const { kind, sessionId, checkpoint } = (params ?? {}) as Rpc;
    if (kind === "ready" && opening.size && !source(sessionId)) ready.add(sessionId);
    if (kind === "completed") {
      const session = source(sessionId);
      if (session?.busy) session.checkpoint = checkpoint;
    }
    if (kind === "fork") {
      const fork = forks.get(sessionId);
      const session = source(sessionId);
      if (fork && !fork.taken && !session?.busy && (session || fork.detached)) {
        fork.taken = true;
        return { result: { atRecordId: fork.checkpoint, detached: fork.detached } };
      }
    }
    return { result: {} };
  }

  // Called synchronously before any asynchronous launch preparation. Reserve
  // the source until the SDK replies, including while the target is starting.
  function before(request: Rpc): string | undefined {
    const { method, params, id } = request;
    if (!method || id == null || !params) return;
    const { threadId, sourceProviderThreadId: sid, sourceProviderCheckpointId: point } = params;
    const session = sessions.get(threadId);
    if (method === "initialize") {
      pending.set(id, result => {
        if (result?.capabilities) result.capabilities.fork = "checkpoint";
      });
    } else if (method === "thread/stop" || method === "thread/discard") {
      if (method === "thread/discard" && session && session.id === params.providerThreadId) {
        // The stock ACP discard is a no-op. Drop the staging connection
        // before BB resumes this branch under its original thread ID.
        request.method = "thread/stop";
        params.intent = "release";
        params.activeTurnId = null;
      }
      if (params.intent === "release") sessions.delete(threadId);
    } else if (method === "turn/start" && session) {
      if (forks.has(session.id)) return "Qwen fork in progress.";
      if (session.busy) return "Qwen source is busy.";
      session.busy = true;
      delete session.checkpoint;
      pending.set(id, result => { if (!result) session.busy = false; });
    } else if (["thread/start", "thread/resume", "thread/fork"].includes(method)) {
      if (session && forks.has(session.id)) return "Qwen fork in progress.";
      if (opening.has(threadId)) return "Qwen thread is already starting.";
      const fork = method === "thread/fork";
      let stagedFrom: Session["stagedFrom"];
      if (fork) {
        const current = source(sid);
        // A warm BB edit replaces the original thread with a fork of its
        // own staged history. Never allow an unrelated fork to evict it.
        if (session && (point !== undefined || session.busy ||
            current?.stagedFrom?.threadId !== threadId || current?.stagedFrom?.sessionId !== session.id)) {
          return "Qwen fork requires a new target thread or its own idle rewind stage.";
        }
        // BB can launch the second, tip-only fork in a different bridge
        // process after preparing a rewind. Never downgrade a checkpoint.
        const detached = !current && point === undefined;
        if ((!current && !detached) || current?.busy || forks.has(sid)) {
          return "Qwen fork requires a live idle source. Resume it first.";
        }
        if (point !== undefined && (typeof point !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(point))) {
          return "Invalid Qwen checkpoint UUID.";
        }
        if (point !== undefined && typeof threadId === "string") {
          const owner = [...sessions].find(([, value]) => value === current)?.[0];
          if (owner && threadId.startsWith(owner + ":rewind:")) {
            stagedFrom = { threadId: owner, sessionId: sid };
          }
        }
        forks.set(sid, { checkpoint: point ?? null, taken: false, detached });
        // The SDK handles session handoff but rejects native checkpoint fields.
        // The source launcher obtains this exact value once via the dialect.
        delete params.sourceProviderCheckpointId;
      }
      sessions.delete(threadId);
      opening.add(threadId);
      pending.set(id, result => {
        opening.delete(threadId);
        if (fork) forks.delete(sid);
        if (result && ready.delete(result.providerThreadId)) {
          sessions.set(threadId, { id: result.providerThreadId, busy: false, stagedFrom });
        }
        if (!opening.size) ready.clear();
      });
    }
  }

  function after(message: Rpc) {
    if (!message.method && pending.has(message.id)) {
      const done = pending.get(message.id)!;
      pending.delete(message.id);
      done(message.result);
    }
    const session = sessions.get(message.params?.threadId);
    if (!session || !Array.isArray(message.params?.deltas)) return;
    for (const delta of message.params.deltas) {
      if (delta.kind !== "turn.boundary") continue;
      if (session.busy && session.checkpoint && delta.status === "completed") {
        delta.providerCheckpointId = session.checkpoint;
      }
      delete session.checkpoint;
      session.busy = false;
    }
  }

  return { before, after, handleClientRequest };
}

export const checkpoints = checkpointState();
