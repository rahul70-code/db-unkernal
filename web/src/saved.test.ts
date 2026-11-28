import assert from "node:assert/strict";
import { test } from "node:test";
import { addEntry, looksSensitive, type HistoryEntry } from "./saved.ts";

const entry = (sql: string): HistoryEntry => ({ sql, at: 0, connection: "c", ok: true, summary: "" });

test("statements that may hold credentials are not kept", () => {
  for (const sql of ["ALTER USER a PASSWORD 'x'", "CREATE USER a IDENTIFIED BY 'x'", "select 'postgres://u:p@host/db'", "AUTH hunter2", 'db.createUser({"user": "a", "pwd": "x"})'])
    assert.equal(looksSensitive(sql), true, sql);
  assert.equal(addEntry([], entry("alter user a password 'x'")).length, 0);
  assert.equal(looksSensitive("SELECT * FROM users"), false);
});

test("history is newest first and capped", () => {
  let all: HistoryEntry[] = [];
  for (let i = 0; i < 250; i++) all = addEntry(all, entry(`SELECT ${i}`));
  assert.equal(all.length, 200);
  assert.equal(all[0].sql, "SELECT 249");
});
