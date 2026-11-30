// Relay mode end to end, with the real UI in Chrome and the dev Postgres.
// A relay refuses loopback targets by design, so the test reaches Postgres through a forwarder
// on this machine's network address that accepts only connections from this machine.
// Run `npm run build` in web/ and `cargo build` first.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { PG, start, stop } from "./postgres.js";

const PORT = 8099;
const URL_ = `http://localhost:${PORT}`;
const TOKEN = "t".repeat(40);
const LAN = Object.values(networkInterfaces()).flat()
  .find((i) => i.family === "IPv4" && !i.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address))?.address;
const binary = fileURLToPath(new URL("../target/debug/db-unkernal-bridge", import.meta.url));
let forwarder, relay, browser, page, forwardPort;
let log = "";
const problems = [];

before(async () => {
  if (!LAN) return;
  start();
  forwarder = createServer((client) => {
    if (client.remoteAddress !== LAN) return client.destroy();
    const database = connect(PG.port, PG.host);
    client.pipe(database).pipe(client);
    client.on("error", () => database.destroy());
    database.on("error", () => client.destroy());
  });
  await new Promise((resolve) => forwarder.listen(0, LAN, resolve));
  forwardPort = forwarder.address().port;
  relay = spawn(binary, ["--relay", "--public-url", URL_, "--listen", `127.0.0.1:${PORT}`, "--allow-private",
    "--allow-target", `${LAN}:${forwardPort}`, "--allow-target", `127.0.0.1:${PG.port}`],
    { env: { ...process.env, DBU_RELAY_TOKENS: `sam:${TOKEN}` }, stdio: ["ignore", "pipe", "inherit"] });
  relay.stdout.on("data", (d) => (log += d));
  await new Promise((resolve) => relay.stdout.once("data", resolve));
  browser = await chromium.launch({ channel: "chrome" });
  page = await browser.newPage({ viewport: { width: 1440, height: 850 } });
  page.on("console", (m) => m.type() === "error" && !m.text().includes("401") && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(e.message));
  page.setDefaultTimeout(15_000);
});
after(async () => {
  await browser?.close();
  relay?.kill();
  forwarder?.close();
  if (LAN) stop({ onlyIfStartedHere: true });
});

async function fill(host, port) {
  await page.getByLabel("Host").fill(host);
  await page.getByLabel("Port").fill(String(port));
  await page.getByLabel("User").fill(PG.user);
  await page.getByLabel("Password", { exact: true }).fill(PG.password);
  await page.getByLabel("TLS").selectOption("no-verify");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
}
const refused = (reason) => page.getByRole("alert").getByText(reason).waitFor();

test("sign in, query an allowed database, and be refused everything else", { skip: !LAN }, async () => {
  await page.goto(URL_);
  await page.getByLabel("Access token").fill("w".repeat(40));
  await page.getByRole("button", { name: "Sign in" }).click();
  await refused("not accepted");
  await page.getByLabel("Access token").fill(TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByText("Connections go through this relay").waitFor();

  await fill("127.0.0.1", PG.port); // listed, but loopback is never allowed
  await refused(/resolves to an address this relay blocks/);
  await fill("example.com", 5432);
  await refused(/does not allow that database/);
  await fill(LAN, PG.port); // right host, port not listed
  await refused(/does not allow that database/);

  await fill(LAN, forwardPort);
  await page.locator(".cm-content").fill("SELECT 'through the relay' AS how");
  await page.getByRole("button", { name: "Run query" }).click();
  await page.locator(".grid").getByText("through the relay").waitFor();
  await page.getByText("private relay").waitFor();
  assert.deepEqual(problems, [], "no console errors or CSP violations");

  await page.getByRole("button", { name: "About" }).click();
  assert.equal(await page.getByRole("button", { name: "Stop helper" }).count(), 0);
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByLabel("Access token").waitFor();

  assert.match(log, /open user=sam target=/);
  assert.match(log, /closed user=sam target=.*sent=\d+ received=\d+/);
  assert.match(log, /denied user=sam target=example\.com:5432/);
  assert.ok(!log.includes(TOKEN) && !log.includes(PG.password), "logs hold no secrets");
});

test("the tunnel needs the right token, origin and host", { skip: !LAN }, async () => {
  const attempt = (path, { token = TOKEN, origin = URL_ } = {}) =>
    new Promise((resolve) => {
      const socket = new WebSocket(`ws://localhost:${PORT}${path}`, { protocols: ["dbu.v1", `token.${token}`], headers: { Origin: origin } });
      socket.onmessage = () => (resolve("open"), socket.close());
      socket.onclose = () => resolve("refused");
    });
  const tunnel = `/tunnel?host=${LAN}&port=${forwardPort}`;
  assert.equal(await attempt(tunnel), "open");
  assert.equal(await attempt(tunnel, { token: "x".repeat(40) }), "refused");
  assert.equal(await attempt(tunnel, { origin: "https://evil.example" }), "refused");
  assert.equal(await attempt("/quit"), "refused", "a relay cannot be stopped from outside");
  assert.equal(relay.exitCode, null);
});

test("unsafe relay settings are refused at startup", { skip: !LAN }, async () => {
  const exits = (args, tokens = `sam:${TOKEN}`) =>
    new Promise((resolve) => {
      let errors = "";
      const child = spawn(binary, ["--relay", "--public-url", "https://db.example.com", ...args],
        { env: { ...process.env, DBU_RELAY_TOKENS: tokens, DBU_ALLOW_TARGETS: "" } });
      child.stderr.on("data", (d) => (errors += d));
      child.on("exit", (code) => resolve({ code, errors }));
    });
  const target = ["--allow-target", "db.example.com:5432"];
  assert.match((await exits(["--listen", "0.0.0.0:8098", ...target])).errors, /HTTPS proxy/);
  assert.match((await exits([])).errors, /allow-target/);
  assert.match((await exits(target, "")).errors, /access tokens/);
  assert.match((await exits(target, "sam:short")).errors, /at least 32/);
});
