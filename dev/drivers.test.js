// Every non-Postgres driver against a real server. See servers.js.
// Run ./setup-servers.sh, scripts/build-wasm.sh and `cargo build` first.
// ONLY=redis,mysql limits which databases are tested.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Connection, run, startBridge } from "./harness.js";
import { SERVERS, startServers } from "./servers.js";

const names = process.env.ONLY?.split(",") ?? Object.keys(SERVERS);
let bridge, options, stopServers;

before(async () => {
  stopServers = await startServers(names);
  ({ bridge, options } = await startBridge(7497));
}, { timeout: 600_000 });
after(async () => {
  bridge?.kill();
  await stopServers?.();
});

const connect = (engine, extra) => Connection.connect(options(engine, SERVERS[engine], extra));
const suite = (name, body) => describe(name, { skip: !names.includes(name) }, body);

suite("redis", () => {
  test("commands, replies, schema and guards", async () => {
    const c = await connect("redis");
    await run(c, 'SET user:1 "Ada Lovelace"\nRPUSH queue:jobs a b c\nHSET user:2 name Bo age 7');
    assert.deepEqual((await run(c, "GET user:1")).rows, [["Ada Lovelace"]]);
    assert.deepEqual((await run(c, "GET nothing")).rows, [[null]]);
    assert.deepEqual((await run(c, "LRANGE queue:jobs 0 -1")).rows, [["1", "a"], ["2", "b"], ["3", "c"]]);
    const limited = await run(c, "LRANGE queue:jobs 0 -1", 2);
    assert.equal(limited.rows.length, 2);
    assert.equal(limited.done[0].truncated, true);
    await assert.rejects(run(c, "NOSUCH"), /unknown command/);
    await assert.rejects(run(c, "BLPOP queue:jobs 0"), /not supported/);
    assert.deepEqual((await run(c, "SET big " + "x".repeat(200_000) + "\nSTRLEN big")).rows.at(-1), ["200000"]);
    const schema = await c.schema();
    assert.ok(schema.some((f) => f.container === "user" && f.name === "user:2" && f.kind === "hash"));
    const ro = await connect("redis", { readOnly: true });
    await assert.rejects(run(ro, "DEL user:1"), /read-only/);
    await assert.rejects(connect("redis", { password: "wrong" }), /WRONGPASS|invalid/i);
  });
});

suite("mysql", () => {
  test("TLS login with caching_sha2_password, then without TLS from the cache", async () => {
    // The first login of a user needs the full exchange, which requires TLS.
    await assert.rejects(connect("mysql"), /needs TLS/);
    const secure = await connect("mysql", { tls: "no-verify" });
    const cipher = await run(secure, "SHOW STATUS LIKE 'Ssl_cipher'");
    assert.ok(cipher.rows[0][1].length > 0, "connection is encrypted");
    const plain = await connect("mysql");
    assert.deepEqual((await run(plain, "SELECT 1")).rows, [["1"]]);
    await assert.rejects(connect("mysql", { tls: "verify" }), /certificate/i);
    await assert.rejects(connect("mysql", { tls: "no-verify", password: "wrong" }), /Access denied/);
  });

  test("queries, types, limits, errors, schema, cancel, read-only", async () => {
    const c = await connect("mysql", { tls: "no-verify" });
    await run(c, "CREATE TABLE items (id int primary key auto_increment, name varchar(40), price decimal(8,2), raw varbinary(8), at datetime)");
    const inserted = await run(c, "INSERT INTO items (name, price, raw, at) VALUES ('héllo', 9.50, X'00ff', '2026-01-02 03:04:05'), (NULL, NULL, NULL, NULL)");
    assert.equal(Number(inserted.done[0].affected), 2);
    const r = await run(c, "SELECT * FROM items ORDER BY id");
    assert.deepEqual(r.columns, ["id", "name", "price", "raw", "at"]);
    assert.deepEqual(r.rows, [["1", "héllo", "9.50", "0x00ff", "2026-01-02 03:04:05"], ["2", null, null, null, null]]);
    const many = await run(c, "SELECT 1; SELECT 2 UNION SELECT 3");
    assert.deepEqual(many.rows, [["1"], ["2"], ["3"]]);
    const big = await run(c, "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) SELECT repeat('x', 100) FROM n", 700);
    assert.equal(big.rows.length, 700);
    assert.equal(big.done[0].truncated, true);
    await assert.rejects(run(c, "SELECT nope"), /Unknown column/);
    assert.deepEqual((await run(c, "SELECT 5")).rows, [["5"]], "usable after an error");
    assert.ok((await c.schema()).some((f) => f.container === "shop.items" && f.name === "price" && f.kind === "decimal(8,2)"));
    const started = Date.now();
    const slow = run(c, "SELECT SLEEP(20)");
    await new Promise((resolve) => setTimeout(resolve, 400));
    await c.cancel();
    await slow.catch(() => {});
    assert.ok(Date.now() - started < 10_000, "cancel interrupts the statement");
    const ro = await connect("mysql", { tls: "no-verify", readOnly: true });
    await assert.rejects(run(ro, "DELETE FROM items"), /READ ONLY/i);
  });
});

suite("mongodb", () => {
  test("SCRAM login, shell syntax, cursors, schema and guards", async () => {
    const c = await connect("mongodb");
    const docs = Array.from({ length: 450 }, (_, i) => ({ n: i, tag: i % 2 ? "odd" : "even" }));
    const inserted = await run(c, `db.numbers.insertMany(${JSON.stringify(docs)})`);
    assert.equal(Number(inserted.done[0].affected), 450);
    const all = await run(c, 'db.numbers.find({}).sort({"n": 1})', 1000);
    assert.equal(all.rows.length, 450, "follows the cursor past the first batch");
    assert.deepEqual(all.columns, ["_id", "n", "tag"]);
    assert.match(all.rows[0][0], /^[0-9a-f]{24}$/);
    const limited = await run(c, "db.numbers.find({})", 120);
    assert.equal(limited.rows.length, 120);
    assert.equal(limited.done[0].truncated, true);
    assert.deepEqual((await run(c, 'db.numbers.countDocuments({"tag": "odd"})')).rows, [["225"]]);
    await run(c, 'db.numbers.updateOne({"n": 0}, {"$set": {"tag": "zero"}})');
    assert.equal((await run(c, 'db.numbers.findOne({"n": 0})')).rows[0][2], "zero");
    assert.ok((await c.schema()).some((f) => f.container === "numbers" && f.name === "tag" && f.kind === "string"));
    await assert.rejects(run(c, 'db.numbers.find({"$bad": 1})'), /unknown|bad/i);
    const ro = await connect("mongodb", { readOnly: true });
    await assert.rejects(run(ro, "db.numbers.deleteMany({})"), /read-only/);
    await assert.rejects(connect("mongodb", { password: "wrong" }), /Authentication failed/);
  });
});

suite("cassandra", () => {
  test("login, types, paging, schema and guards", async () => {
    const c = await connect("cassandra");
    await run(c, "CREATE KEYSPACE shop WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}; USE shop; " +
      "CREATE TABLE events (id int PRIMARY KEY, name text, ok boolean, price decimal, big varint, at timestamp, day date, " +
      "tags set<text>, attrs map<text, int>, uid uuid, ip inet, pair tuple<int, text>)");
    await run(c, "INSERT INTO events (id, name, ok, price, big, at, day, tags, attrs, uid, ip, pair) VALUES (1, 'héllo', true, -12.050, " +
      "123456789012345678901234, '2026-01-02T03:04:05.006Z', '2026-03-04', {'a','b'}, {'x': 1}, 123e4567-e89b-12d3-a456-426614174000, '10.0.0.1', (7, 'p'))");
    const r = await run(c, "SELECT id, name, ok, price, big, at, day, tags, attrs, uid, ip, pair FROM events");
    assert.deepEqual(r.rows, [["1", "héllo", "true", "-12.050", "123456789012345678901234", "2026-01-02T03:04:05.006Z",
      "2026-03-04", "[a, b]", "{x: 1}", "123e4567-e89b-12d3-a456-426614174000", "10.0.0.1", "(7, p)"]]);
    for (let i = 2; i <= 40; i++) await run(c, `INSERT INTO events (id) VALUES (${i})`);
    await run(c, "CREATE TABLE wide (k int, v int, PRIMARY KEY (k, v))");
    for (let i = 0; i < 6; i++)
      await run(c, "BEGIN BATCH " + Array.from({ length: 200 }, (_, j) => `INSERT INTO wide (k, v) VALUES (1, ${i * 200 + j});`).join(" ") + " APPLY BATCH");
    const paged = await run(c, "SELECT v FROM wide WHERE k = 1", 1000);
    assert.equal(paged.rows.length, 1000, "follows paging");
    assert.equal(paged.done[0].truncated, true);
    assert.ok((await c.schema()).some((f) => f.container === "shop.events" && f.name === "tags" && f.kind === "set<text>"));
    await assert.rejects(run(c, "SELECT * FROM nope"), /nope/);
    const ro = await connect("cassandra", { readOnly: true, database: "shop" });
    assert.equal((await run(ro, "SELECT id FROM events WHERE id = 1")).rows.length, 1);
    await assert.rejects(run(ro, "DELETE FROM events WHERE id = 1"), /read-only/);
    await assert.rejects(connect("cassandra", { password: "wrong" }), /incorrect|credentials/i);
  });
});

suite("qdrant", () => {
  test("API key, collections, similarity search and guards", async () => {
    const c = await connect("qdrant");
    await run(c, 'PUT /collections/items\n{"vectors": {"size": 3, "distance": "Cosine"}}');
    await run(c, 'PUT /collections/items/points?wait=true\n{"points": [{"id": 1, "vector": [1, 0, 0], "payload": {"name": "x"}}, {"id": 2, "vector": [0, 1, 0], "payload": {"name": "y"}}]}');
    const found = await run(c, 'POST /collections/items/points/search\n{"vector": [0.9, 0.1, 0], "limit": 2, "with_payload": true}');
    assert.equal(found.rows[0][found.columns.indexOf("id")], "1");
    assert.match(found.rows[0][found.columns.indexOf("payload")], /"x"/);
    assert.deepEqual((await run(c, "GET /collections")).rows, [["items"]]);
    const schema = await c.schema();
    assert.ok(schema.some((f) => f.container === "items" && f.name === "vector" && f.kind === "3 Cosine"), JSON.stringify(schema));
    await assert.rejects(run(c, "GET /collections/none"), /HTTP 404/);
    const ro = await connect("qdrant", { readOnly: true });
    assert.equal((await run(ro, 'POST /collections/items/points/scroll\n{}')).rows.length, 2);
    await assert.rejects(run(ro, "DELETE /collections/items"), /read-only/);
    await assert.rejects(connect("qdrant", { password: "wrong" }), /HTTP 40[13]/);
  });
});
