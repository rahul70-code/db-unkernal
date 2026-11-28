// The demo database: real Postgres compiled to WASM (PGlite), running in this worker.
// Nothing leaves the browser, and everything is discarded when the page is closed.
import { PGlite } from "@electric-sql/pglite";
import seed from "../../dev/seed/instagram.sql?raw";
import { pgText } from "./demoFormat.ts";
import type { QueryEvent, Request, Response } from "./protocol.ts";

const BATCH = 500;
// bool, integers, floats, text, oid, json, dates and numeric: keep Postgres's own text.
const asText = Object.fromEntries(
  [16, 17, 20, 21, 23, 25, 26, 114, 700, 701, 1042, 1043, 1082, 1114, 1184, 1700, 3802].map((oid) => [oid, (v: string) => v]),
);
const options = { rowMode: "array" as const, parsers: asText };

// One database shared by every demo tab, as a server would be.
let database: Promise<PGlite> | undefined;
async function open() {
  const db = new PGlite();
  await db.exec(seed);
  await db.exec("SET search_path = instagram, public");
  return db;
}
const get = () => (database ??= open().catch((e) => ((database = undefined), Promise.reject(e))));

const SCHEMA = `SELECT n.nspname || '.' || c.relname, a.attname, format_type(a.atttypid, a.atttypmod)
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
WHERE c.relkind IN ('r','v','m','p') AND n.nspname NOT IN ('pg_catalog','information_schema','pg_toast')
ORDER BY 1, a.attnum`;

const post = (message: Response) => self.postMessage(message);
let nextHandle = -1;

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  const { id } = data;
  const event = (e: QueryEvent) => post({ id, event: e });
  try {
    let result: unknown;
    if (data.method === "connect") {
      await get();
      result = nextHandle--;
    } else if (data.method === "schema") {
      const [{ rows }] = await (await get()).exec(SCHEMA, options);
      result = (rows as unknown as string[][]).map(([container, name, kind]) => ({ container, name, kind }));
    } else if (data.method === "query") {
      for (const set of await (await get()).exec(data.sql, options)) {
        const rows = set.rows as unknown as unknown[][];
        if (set.fields.length) {
          event({ type: "columns", names: set.fields.map((f) => f.name) });
          const kept = rows.slice(0, data.limit).map((row) => row.map(pgText));
          for (let i = 0; i < kept.length; i += BATCH) event({ type: "rows", rows: kept.slice(i, i + BATCH) });
        }
        event({ type: "done", affected: set.affectedRows ?? 0, truncated: rows.length > data.limit });
      }
    }
    post({ id, ok: true, result });
  } catch (e) {
    post({ id, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
};
