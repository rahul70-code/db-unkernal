// End to end: the real WASM driver, through the real bridge, into a real Postgres.
// Run scripts/build-wasm.sh and `cargo build` first.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import init, { Connection, schemaSql } from "../web/src/pkg/dbu_wasm.js";
import { CA, PG, start, stop } from "./postgres.js";

const PORT = 7499;
const TOKEN = "e2e-token";
const ORIGIN = `http://127.0.0.1:${PORT}`;
const Native = globalThis.WebSocket;
let origin = ORIGIN;
// Node sends no Origin header; browsers always do.
globalThis.WebSocket = class extends Native {
  constructor(url, protocols) {
    super(url, { protocols, headers: { Origin: origin } });
  }
};

let bridge;
before(async () => {
  start();
  bridge = spawn(fileURLToPath(new URL("../target/debug/db-unkernal-bridge", import.meta.url)),
    ["--port", String(PORT), "--token", TOKEN, "--no-open"], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => bridge.stdout.once("data", resolve));
  await init({ module_or_path: readFileSync(new URL("../web/src/pkg/dbu_wasm_bg.wasm", import.meta.url)) });
});
after(() => {
  bridge?.kill();
  stop({ onlyIfStartedHere: true });
});

const options = (extra = {}) => ({
  bridgeUrl: `ws://127.0.0.1:${PORT}/tunnel?host=${PG.host}&port=${extra.port ?? PG.port}`,
  token: TOKEN,
  host: PG.host,
  user: PG.user,
  password: PG.password,
  database: PG.database,
  tls: "verify",
  caPem: readFileSync(CA, "utf8"),
  readOnly: false,
  ...extra,
});

async function run(conn, sql, limit = 1000) {
  const events = [];
  await conn.query(sql, limit, (e) => events.push(e));
  return {
    columns: events.find((e) => e.type === "columns")?.names,
    rows: events.flatMap((e) => (e.type === "rows" ? e.rows : [])),
    done: events.filter((e) => e.type === "done"),
  };
}

test("verified TLS, SCRAM login, query, NULLs and types", async () => {
  const c = await Connection.connect(options());
  const r = await run(c, "SELECT 1 AS one, NULL AS nothing, ARRAY[1,2] AS list, 'héllo' AS text");
  assert.deepEqual(r.columns, ["one", "nothing", "list", "text"]);
  assert.deepEqual(r.rows, [["1", null, "{1,2}", "héllo"]]);
  const ssl = await run(c, "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()");
  assert.deepEqual(ssl.rows, [["t"]]);
});

test("large result is truncated at the limit, and writes still commit", async () => {
  const c = await Connection.connect(options());
  const r = await run(c, "SELECT generate_series(1, 50000)", 1200);
  assert.equal(r.rows.length, 1200);
  assert.equal(r.done[0].truncated, true);
  await run(c, "DROP TABLE IF EXISTS t; CREATE TABLE t (n int)");
  await run(c, "INSERT INTO t SELECT generate_series(1, 100) RETURNING n", 5);
  assert.deepEqual((await run(c, "SELECT count(*) FROM t")).rows, [["100"]]);
  assert.ok((await run(c, schemaSql())).rows.some((row) => row[1] === "t" && row[2] === "n"));
});

test("cancel stops a running statement", async () => {
  const c = await Connection.connect(options());
  const slow = assert.rejects(run(c, "SELECT pg_sleep(20)"), /canceling statement/);
  await new Promise((r) => setTimeout(r, 300));
  await c.cancel();
  await slow;
  assert.deepEqual((await run(c, "SELECT 2")).rows, [["2"]]);
});

test("read-only mode refuses writes", async () => {
  const c = await Connection.connect(options({ readOnly: true }));
  await assert.rejects(run(c, "CREATE TABLE nope (n int)"), /read-only transaction/);
});

test("TLS modes", async () => {
  // The dev CA is not a public root, so verification without it must fail.
  await assert.rejects(Connection.connect(options({ caPem: undefined })), /certificate|UnknownIssuer/i);
  await Connection.connect(options({ tls: "no-verify", caPem: undefined }));
  await Connection.connect(options({ tls: "disable" }));
});

test("clear errors for bad password and unreachable target", async () => {
  await assert.rejects(Connection.connect(options({ password: "wrong" })), /password authentication failed/);
  await assert.rejects(Connection.connect(options({ port: 1 })), /cannot reach/);
});

test("bridge refuses a bad token or foreign origin", async () => {
  await assert.rejects(Connection.connect(options({ token: "guess" })), /refused/);
  origin = "https://evil.example";
  try {
    await assert.rejects(Connection.connect(options()), /refused/);
  } finally {
    origin = ORIGIN;
  }
});
