// Drives the UI in Google Chrome against every non-Postgres database. See servers.js.
// Build first: scripts/build-wasm.sh, `npm run build` in web/, then `cargo build`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { SERVERS, startServers } from "./servers.js";

const PORT = 7496;
const SHOTS = process.env.SHOTS ?? ".pg";
let bridge, browser, page, stopServers;
const problems = [];

// ONLY=mysql,qdrant limits which databases are tested.
const only = process.env.ONLY?.split(",") ?? Object.keys(SERVERS);

before(async () => {
  stopServers = await startServers(only);
  bridge = spawn(fileURLToPath(new URL("../target/debug/db-unkernal-bridge", import.meta.url)),
    ["--port", String(PORT), "--token", "engines-token", "--no-open"], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => bridge.stdout.once("data", resolve));
  browser = await chromium.launch({ channel: "chrome" });
  page = await browser.newPage({ viewport: { width: 1440, height: 850 } });
  page.on("console", (m) => m.type() === "error" && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(e.message));
  page.setDefaultTimeout(15_000);
  await page.goto(`http://127.0.0.1:${PORT}/#token=engines-token`);
}, { timeout: 600_000 });
after(async () => {
  await browser?.close();
  bridge?.kill();
  await stopServers?.();
});

const panel = () => page.locator(".tabpanel:not([hidden])");

async function connect(engine, tls = "disable") {
  const server = SERVERS[engine];
  await panel().getByLabel("Database type").selectOption(engine);
  await panel().getByLabel("Name").fill(engine);
  await panel().getByLabel("Host").fill("127.0.0.1");
  await panel().getByLabel("Port").fill(String(server.port));
  if (server.user) await panel().getByLabel(/^User/).fill(server.user);
  await panel().getByLabel(/^(Password|API key)$/).fill(server.password);
  const database = panel().getByLabel(/^(Database|Database number|Keyspace)$/);
  if (await database.count()) await database.fill(server.database);
  await panel().getByLabel("TLS").selectOption(tls);
  await panel().getByLabel(/Read-only/).uncheck();
  await panel().getByRole("button", { name: "Connect", exact: true }).click();
  await panel().locator(".cm-content").waitFor();
}

async function query(text) {
  await panel().locator(".cm-content").fill(text);
  await panel().getByRole("button", { name: "Run query" }).click();
  await panel().locator(".outcome").getByText(/successfully|failed/).waitFor();
  const failed = await panel().getByRole("alert").count();
  assert.equal(failed, 0, failed ? await panel().getByRole("alert").innerText() : "");
}

/** Refreshes the cards, uses a card's ▶ button and runs the query it wrote. */
async function browse(card, expected) {
  await panel().getByRole("button", { name: "Refresh schema" }).click();
  await panel().getByRole("button", { name: `Query ${card}` }).click({ force: true });
  await panel().getByRole("button", { name: "Run query" }).click();
  await panel().locator(".grid").getByText(expected, { exact: true }).first().waitFor();
}

const cases = {
  mysql: { tls: "no-verify", setup: ["CREATE TABLE people (id int primary key, name varchar(20))", "INSERT INTO people VALUES (1, 'Ada')"], card: "shop.people", expect: "Ada" },
  redis: { setup: ['SET user:1 "Ada"\nSET user:2 "Bo"'], card: "user", expect: "user:2" },
  mongodb: { setup: ['db.people.insertOne({"name": "Ada"})'], card: "people", expect: "Ada" },
  cassandra: {
    setup: ["CREATE KEYSPACE IF NOT EXISTS ui WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}",
      "CREATE TABLE ui.people (id int PRIMARY KEY, name text)", "INSERT INTO ui.people (id, name) VALUES (1, 'Ada')"],
    card: "ui.people", expect: "Ada",
  },
  qdrant: {
    setup: ['PUT /collections/docs\n{"vectors": {"size": 2, "distance": "Dot"}}',
      'PUT /collections/docs/points?wait=true\n{"points": [{"id": 7, "vector": [1, 0], "payload": {"name": "Ada"}}]}'],
    card: "docs", expect: "7",
  },
};

const chosen = Object.entries(cases).filter(([engine]) => only.includes(engine));
for (const [engine, c] of chosen) {
  test(`${engine}: connect, write, browse a card`, async () => {
    if (engine !== chosen[0][0]) await page.getByRole("button", { name: "New connection tab" }).click();
    await connect(engine, c.tls);
    // Redis starter text runs two commands; every other starter is one request.
    await panel().getByRole("button", { name: "Run query" }).click();
    await panel().locator(".outcome").getByText("successfully").waitFor();
    for (const statement of c.setup) await query(statement);
    await browse(c.card, c.expect);
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${SHOTS}/engine-${engine}.png` });
    assert.deepEqual(problems, [], "no console errors or CSP violations");
  });
}
