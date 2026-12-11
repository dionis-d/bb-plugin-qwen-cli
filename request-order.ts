// Preparing a launch can await model discovery. Keep later requests for the
// same thread behind it, while interaction replies and other threads run.
export function orderedDispatcher() {
  const pending = new Map<string, Promise<void>>();
  return (threadId: string | undefined, send: () => void | Promise<void>) => {
    const previous = threadId ? pending.get(threadId) : undefined;
    const task = previous ? previous.then(send, send) : send();
    if (!task || !threadId) return;
    pending.set(threadId, task);
    const clear = () => {
      if (pending.get(threadId) === task) pending.delete(threadId);
    };
    void task.then(clear, clear);
  };
}
