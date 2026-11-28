// Shared by the driver tests: the real WASM module talking through the real bridge.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import init, { Connection } from "../web/src/pkg/dbu_wasm.js";

export { Connection };
const TOKEN = "e2e-token";
export const state = { origin: undefined };
const Native = globalThis.WebSocket;
// Node sends no Origin header; browsers always do.
globalThis.WebSocket = class extends Native {
  constructor(url, protocols) {
    super(url, { protocols, headers: { Origin: state.origin } });
  }
};

export async function startBridge(port) {
  state.origin = `http://127.0.0.1:${port}`;
  const bridge = spawn(fileURLToPath(new URL("../target/debug/db-unkernal-bridge", import.meta.url)),
    ["--port", String(port), "--token", TOKEN, "--no-open"], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => bridge.stdout.once("data", resolve));
  await init({ module_or_path: readFileSync(new URL("../web/src/pkg/dbu_wasm_bg.wasm", import.meta.url)) });
  const options = (engine, target, extra = {}) => ({
    engine,
    bridgeUrl: `ws://127.0.0.1:${port}/tunnel?host=127.0.0.1&port=${extra.port ?? target.port}`,
    token: TOKEN,
    host: "127.0.0.1",
    user: target.user,
    password: target.password,
    database: target.database,
    tls: "disable",
    readOnly: false,
    ...extra,
  });
  return { bridge, options };
}

/** Runs text and gathers the streamed events. */
export async function run(connection, text, limit = 1000) {
  const events = [];
  await connection.query(text, limit, (e) => events.push(e));
  const columns = events.find((e) => e.type === "columns")?.names;
  return {
    columns,
    rows: events.flatMap((e) => (e.type === "rows" ? e.rows : [])),
    done: events.filter((e) => e.type === "done"),
  };
}
