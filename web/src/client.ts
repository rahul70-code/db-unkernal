import type { Command, QueryEvent, Response } from "./protocol.ts";

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onEvent?: (event: QueryEvent) => void;
};

let nextId = 1;

/** A worker that answers `Command`s, restarted after a crash. */
function channel(create: () => Worker) {
  let worker: Worker | undefined;
  const pending = new Map<number, Pending>();

  function start() {
    const w = create();
    w.onmessage = ({ data }: MessageEvent<Response>) => {
      const call = pending.get(data.id);
      if (!call) return;
      if ("event" in data) return call.onEvent?.(data.event);
      pending.delete(data.id);
      if (data.ok) call.resolve(data.result);
      else call.reject(new Error(data.error));
    };
    // A WASM panic poisons the module: fail everything and start a fresh worker next time.
    w.onerror = (e) => {
      for (const call of pending.values()) call.reject(new Error(e.message || "driver crashed; reconnect"));
      pending.clear();
      w.terminate();
      worker = undefined;
    };
    return w;
  }

  return <T>(command: Command, onEvent?: (event: QueryEvent) => void) => {
    worker ??= start();
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject, onEvent });
      worker!.postMessage({ ...command, id });
    });
  };
}

// The drivers that go through the bridge, and the self-contained demo database.
const drivers = channel(() => new Worker(new URL("./worker.ts", import.meta.url), { type: "module" }));
const demo = channel(() => new Worker(new URL("./demoWorker.ts", import.meta.url), { type: "module" }));

export function call<T = void>(command: Command, onEvent?: (event: QueryEvent) => void): Promise<T> {
  // Demo handles are negative.
  const isDemo = command.method === "connect" ? command.options.engine === "demo" : command.handle < 0;
  return (isDemo ? demo : drivers)<T>(command, onEvent);
}
