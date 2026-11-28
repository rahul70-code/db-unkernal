// Runs the WASM drivers off the main thread.
import init, { Connection, schemaSql } from "./pkg/dbu_wasm.js";
import type { Request, Response } from "./protocol.ts";

const ready = init();
const connections = new Map<number, Connection>();
let nextConnection = 1;

const post = (message: Response) => self.postMessage(message);

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  const { id } = data;
  const get = (handle: number) => {
    const connection = connections.get(handle);
    if (!connection) throw new Error("not connected");
    return connection;
  };
  try {
    await ready;
    let result: unknown;
    switch (data.method) {
      case "connect": {
        const handle = nextConnection++;
        connections.set(handle, await Connection.connect(data.options));
        result = handle;
        break;
      }
      case "query":
        await get(data.handle).query(data.sql, data.limit, (event: unknown) => post({ id, event } as Response));
        break;
      case "schema":
        await get(data.handle).query(schemaSql(), 100_000, (event: unknown) => post({ id, event } as Response));
        break;
      case "cancel":
        await get(data.handle).cancel();
        break;
      case "disconnect":
        // Dropping our reference lets wasm-bindgen free it once no call is using it.
        connections.delete(data.handle);
        break;
    }
    post({ id, ok: true, result });
  } catch (e) {
    post({ id, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
};
