// This function also runs inside both generated ACP launchers. Keep it self-contained.
// The SDK hands session/fork to the live source if it offers fork + close. Qwen
// creates an already detached journal, so only the target needs to resume it.
export function checkpointTransport(
  toBridge: (message: any) => void,
  toAgent: (message: any) => void,
) {
  const requests = new Map<string | number, { method: string; sessionId?: string }>();
  const callbacks = new Map<string, (result: any) => void>();
  let supported = false;
  let active: string | undefined;
  let detached: string | undefined;
  let branching = false;
  let detachedStep: { id: string; next: (reply: any) => void } | undefined;
  let restoreFailed = false;

  // Object methods avoid capturing the bundler's function-name helper
  // when this factory is serialized into the generated launcher.
  const rpc = {
    uuid(id: unknown): id is string {
      return typeof id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
    },
    fail(id: string | number, reason: string) {
      toBridge({ jsonrpc: "2.0", id, error: { code: -32003, message: reason } });
    },
    consult(params: object, done: (result: any) => void) {
      const id = "bb-checkpoint-" + crypto.randomUUID();
      callbacks.set(id, done);
      toBridge({ jsonrpc: "2.0", id, method: "bb/qwen/checkpoint", params });
    },

    // A tip fork can arrive on a new connection. Restore the source only
    // for branching, then bind the target to the new session before replying.
    forkDetached(id: string | number, params: any) {
      const { sessionId, cwd } = params;
      const flow = {
        request(method: string, payload: object, next: (result: any) => void) {
          const internalId = "bb-rewind-" + crypto.randomUUID();
          detachedStep = { id: internalId, next(reply: any) {
            if (reply.error || !("result" in reply)) {
              branching = false;
              if (reply.error) return toBridge({ jsonrpc: "2.0", id, error: reply.error });
              return rpc.fail(id, "Missing Qwen restore result.");
            }
            next(reply.result);
          } };
          toAgent({ jsonrpc: "2.0", id: internalId, method, params: payload });
        },
      };
      flow.request("session/resume", { sessionId, cwd, mcpServers: [] }, () => {
        flow.request("qwen/control/session/branch", { sessionId }, result => {
          const branch = result?.newSessionId;
          if (!rpc.uuid(branch) || branch === sessionId) {
            branching = false;
            return rpc.fail(id, "Invalid Qwen branch ID.");
          }
          flow.request("session/resume", { ...params, sessionId: branch }, config => {
            active = branch;
            branching = false;
            rpc.consult({ kind: "ready", sessionId: branch }, () =>
              toBridge({ jsonrpc: "2.0", id, result: { ...config, sessionId: branch } }));
          });
        });
      });
    },
    fromBridge(message: any) {
      const { id, method, params } = message;
      const callback = !method && callbacks.get(id);
      if (callback) {
        callbacks.delete(id);
        callback(message.result);
        return;
      }
      const sessionId = params?.sessionId;
      if (method === "session/new" && restoreFailed) {
        return rpc.fail(id, "Qwen restore failed. Refusing to replace history with a fresh session.");
      }
      if (method === "session/fork") {
        if (!supported || !rpc.uuid(sessionId) || (active && active !== sessionId) || branching || requests.size) {
          return rpc.fail(id, "Qwen fork requires a live idle source with checkpoint support.");
        }
        branching = true;
        rpc.consult({ kind: "fork", sessionId }, result => {
          if (!active && result?.detached === true && result.atRecordId === null) {
            return rpc.forkDetached(id, params);
          }
          if (!active || !result || result.detached || !(result.atRecordId === null || rpc.uuid(result.atRecordId))) {
            branching = false;
            return rpc.fail(id, "No pending Qwen fork for this session.");
          }
          requests.set(id, { method, sessionId });
          toAgent({ jsonrpc: "2.0", id, method: "qwen/control/session/branch",
            params: { sessionId, ...(result.atRecordId === null ? {} : { atRecordId: result.atRecordId }) } });
        });
        return;
      }
      if (method === "session/close" && supported) {
        if (!sessionId || (sessionId !== detached && sessionId !== active)) return rpc.fail(id, "Unknown Qwen session.");
        if (sessionId === detached) detached = undefined;
        else active = undefined;
        return toBridge({ jsonrpc: "2.0", id, result: {} });
      }
      if (method === "session/prompt" && branching) return rpc.fail(id, "Qwen fork in progress.");
      if (id != null && ["initialize", "session/new", "session/resume", "session/load", "session/prompt"].includes(method)) {
        requests.set(id, { method, sessionId });
      }
      toAgent(message);
    },

    fromAgent(message: any) {
      const { id, result, method } = message;
      // Only the launcher may originate the private dialect request.
      if (method === "bb/qwen/checkpoint") return;
      if (detachedStep && !method && detachedStep.id === id) {
        const step = detachedStep;
        detachedStep = undefined;
        return step.next(message);
      }
      if (detachedStep && method === "session/update") return;
      const pending = !method && requests.get(id);
      if (!pending) return toBridge(message);
      requests.delete(id);
      if (pending.method === "initialize") {
        const capabilities = result?.agentCapabilities?.sessionCapabilities;
        supported = result?.agentInfo?.name === "qwen-code" && result.agentInfo.version === "0.29.9" &&
          capabilities?.resume != null && capabilities.resume !== false;
        if (supported) {
          capabilities.fork = {};
          capabilities.close = {};
        } else if (capabilities) {
          delete capabilities.fork;
        }
      } else if (pending.method === "session/fork") {
        branching = false;
        if (!message.error) {
          if (!rpc.uuid(result?.newSessionId) || result.newSessionId === active) {
            return toBridge({ jsonrpc: "2.0", id, error: { code: -32003, message: "Invalid Qwen branch ID." } });
          }
          detached = result.newSessionId;
          message.result = { sessionId: detached };
        }
      } else if (supported && message.error && ["session/resume", "session/load"].includes(pending.method)) {
        restoreFailed = true;
      } else if (supported && !message.error) {
        if (pending.method === "session/prompt") {
          const checkpoint = result?._meta?.["qwen.branchPoint"]?.checkpointUuid;
          if (active && active === pending.sessionId && result?.stopReason === "end_turn" && rpc.uuid(checkpoint)) {
            // The host must receive the exact record before translating this response to a boundary.
            return rpc.consult({ kind: "completed", sessionId: active, checkpoint }, () => toBridge(message));
          }
        } else {
          active = pending.method === "session/new" ? result?.sessionId : pending.sessionId;
          if (rpc.uuid(active)) return rpc.consult({ kind: "ready", sessionId: active }, () => toBridge(message));
        }
      }
      toBridge(message);
    }
  };
  return rpc;
}
