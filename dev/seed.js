// Loads the sample data into the development Postgres (`node postgres.js start` first).
// Usage: node seed.js [--reset]   --reset drops and recreates the `instagram` schema.
import { readFileSync } from "node:fs";
import pg from "pg";
import { PG } from "./postgres.js";

const client = new pg.Client(PG);
await client.connect();
try {
  const exists = (await client.query("SELECT 1 FROM pg_namespace WHERE nspname = 'instagram'")).rowCount > 0;
  if (exists && !process.argv.includes("--reset")) {
    console.log("Schema `instagram` already exists. Use --reset to rebuild it (this discards your changes to it).");
  } else {
    await client.query("BEGIN");
    if (exists) await client.query("DROP SCHEMA instagram CASCADE");
    await client.query(readFileSync(new URL("./seed/instagram.sql", import.meta.url), "utf8"));
    await client.query("COMMIT");
  }
  const { rows } = await client.query(`
    SELECT c.relname AS table, c.reltuples::int AS rows, pg_size_pretty(pg_total_relation_size(c.oid)) AS size,
           pg_size_pretty(sum(pg_total_relation_size(c.oid)) OVER ()) AS total
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'instagram' AND c.relkind = 'r' ORDER BY pg_total_relation_size(c.oid) DESC`);
  console.table(rows);
  const top = await client.query(`
    SELECT u.username, count(*)::int AS likes FROM instagram.likes l
    JOIN instagram.posts p ON p.id = l.post_id JOIN instagram.users u ON u.id = p.user_id
    GROUP BY u.username ORDER BY likes DESC, u.username LIMIT 3`);
  console.table(top.rows);
} finally {
  await client.end();
}
