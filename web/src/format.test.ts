import assert from "node:assert/strict";
import { test } from "node:test";
import { pgText } from "./demoFormat.ts";
import { isDestructive, metaCommand, textTable, toCsv, toJson } from "./format.ts";

const result = { columns: ["a", "a"], rows: [["=1+1", null], ['say "hi"', "-5"]], affected: 2, truncated: false };

test("csv quotes values and defuses formulas", () => {
  assert.equal(toCsv(result), "a,a\r\n'=1+1,\r\n\"say \"\"hi\"\"\",-5\r\n");
});

test("json keeps duplicate columns", () => {
  assert.deepEqual(JSON.parse(toJson(result))[1], { a: 'say "hi"', a_2: "-5" });
});

test("destructive statements are detected", () => {
  for (const sql of ["DROP TABLE t", "delete from t", "select 1; update t set a = 1", "truncate t"])
    assert.equal(isDestructive(sql), true, sql);
  for (const sql of ["select 'drop table t'", "delete from t where id = 1", "-- drop\nselect 1", "select * from t for update"])
    assert.equal(isDestructive(sql), false, sql);
});

test("console tables and backslash commands", () => {
  assert.equal(textTable({ columns: ["id"], rows: [["1"], [null]], affected: 0, truncated: false }),
    " id\n────\n 1\n ∅\n(2 rows)");
  const schema = { "public.people": [["id", "integer"]] as [string, string][] };
  assert.match(metaCommand("\\d people", schema), /id\s+│ integer/);
  assert.match(metaCommand("\\dt", schema), /public\.people/);
  assert.match(metaCommand("\\nope", schema), /Unknown command/);
});

test("demo arrays read like Postgres", () => {
  assert.equal(pgText([1, 2]), "{1,2}");
  assert.equal(pgText(["a b", null, 'q"', [""]]), '{"a b",NULL,"q\\"",{""}}');
  assert.equal(pgText(null), null);
});
