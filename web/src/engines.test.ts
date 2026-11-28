import assert from "node:assert/strict";
import { test } from "node:test";
import { ENGINES } from "./engines.ts";

test("preview queries quote names", () => {
  assert.equal(ENGINES.postgres.preview('public.we"ird'), 'SELECT * FROM "public"."we""ird" LIMIT 100;');
  assert.equal(ENGINES.mysql.preview("shop.items"), "SELECT * FROM `shop`.`items` LIMIT 100;");
  assert.equal(ENGINES.redis.preview("a*b"), 'SCAN 0 MATCH "a\\*b:*" COUNT 100');
});

test("destructive requests are detected per database", () => {
  const cases: [keyof typeof ENGINES, string, string][] = [
    ["redis", "GET a\nFLUSHALL", "GET deleted"],
    ["mongodb", "db.t.drop()", 'db.t.find({"drop": 1})'],
    ["qdrant", "DELETE /collections/a", "GET /collections"],
    ["cassandra", "TRUNCATE t", "SELECT * FROM t"],
  ];
  for (const [engine, bad, fine] of cases) {
    assert.equal(ENGINES[engine].destructive(bad), true, bad);
    assert.equal(ENGINES[engine].destructive(fine), false, fine);
  }
});
