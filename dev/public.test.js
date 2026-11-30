// Public relay mode in Chrome. Release builds only reach public addresses; this uses the debug
// build's hidden --test-allow-private to reach the dev Postgres through a forwarder on this
// machine's network address. Run `npm run build` in web/ and `cargo build` first.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { PG, start, stop } from "./postgres.js";

const PORT = 8097;
const SITE = `http://localhost:${PORT}`;
// Reached as a name, so the page does not treat it as a private address typed by the user.
const LAN = Object.values(networkInterfaces()).flat()
  .find((i) => i.family === "IPv4" && !i.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address))?.address;
const binary = fileURLToPath(new URL("../target/debug/db-unkernal-bridge", import.meta.url));
let forwarder, relay, strict, browser, page, forwardPort;
let log = "";
const problems = [];

const launch = (port, extra) => {
  const child = spawn(binary, ["--relay", "--public", "--public-url", `http://localhost:${port}`, "--listen", `127.0.0.1:${port}`,
    "--max-databases-per-hour", "3", ...extra], { stdio: ["ignore", "pipe", "inherit"] });
  child.stdout.on("data", (d) => (log += d));
  return new Promise((resolve) => child.stdout.once("data", () => resolve(child)));
};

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
  relay = await launch(PORT, ["--test-allow-private", "--allow-port", String(forwardPort)]);
  strict = await launch(PORT + 1, ["--allow-port", String(forwardPort)]);
  browser = await chromium.launch({ channel: "chrome" });
  page = await browser.newPage({ viewport: { width: 1440, height: 850 } });
  page.on("console", (m) => m.type() === "error" && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(e.message));
  page.setDefaultTimeout(15_000);
});
after(async () => {
  await browser?.close();
  relay?.kill();
  strict?.kill();
  forwarder?.close();
  if (LAN) stop({ onlyIfStartedHere: true });
});

test("no sign-in: caveats, helpful refusal of local hosts, and a real query", { skip: !LAN }, async () => {
  await page.goto(SITE);
  await page.getByText("Cloud databases with a public address").waitFor();
  assert.equal(await page.getByLabel("Access token").count(), 0);
  assert.deepEqual(await page.getByLabel("TLS").locator("option").allInnerTexts(),
    ["Verify certificate", "Encrypt, don't verify (unsafe)"], "unencrypted is not offered");
  await page.screenshot({ path: `${process.env.SHOTS ?? ".pg"}/public.png` });

  await page.getByLabel("User").fill(PG.user);
  await page.getByLabel("Password", { exact: true }).fill(PG.password);
  await page.getByLabel("TLS").selectOption("no-verify");
  await page.getByLabel("Host").fill("localhost");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("alert").getByText(/cannot reach localhost[\s\S]*Download the helper/).waitFor();

  await page.getByLabel("Host").fill(LAN.replaceAll(".", "-") + ".sslip.invalid");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("alert").getByText(/cannot resolve/).waitFor();

  // The LAN address is private, so type it the way the relay will see it.
  const result = await page.evaluate(async ([host, port]) => {
    const pass = await (await fetch("/pass")).text();
    return new Promise((resolve) => {
      const socket = new WebSocket(`ws://${location.host}/tunnel?host=${host}&port=${port}`, ["dbu.v1", `token.${pass}`]);
      socket.onmessage = () => (socket.close(), resolve("connected"));
      socket.onclose = (e) => resolve(e.reason || "refused");
    });
  }, [LAN, forwardPort]);
  assert.equal(result, "connected");
  assert.match(log, /open user=127\.0\.0\.1 target=/);

  // The same address in its IPv6 form gets past the page's friendly check (the relay's own
  // check is the real one), so the UI's path of fetching a pass and querying can be exercised.
  await page.getByLabel("Host").fill(`::ffff:${LAN}`);
  await page.getByLabel("Port").fill(String(forwardPort));
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.locator(".cm-content").fill("SELECT 'through the public relay' AS how");
  await page.getByRole("button", { name: "Run query" }).click();
  await page.locator(".grid").getByText("through the public relay").waitFor();
  await page.getByText("public relay", { exact: false }).last().waitFor();
  assert.deepEqual(problems, [], "no console errors or CSP violations");
});

test("passes, other websites, ports, private addresses and scanning", { skip: !LAN }, async () => {
  const get = (port, headers = {}) => fetch(`http://localhost:${port}/pass`, { headers });
  assert.equal((await get(PORT, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await get(PORT, { Origin: "https://evil.example" })).status, 403);
  const attempt = async (port, host, dbPort, pass) => {
    const token = pass ?? (await (await get(port)).text());
    return new Promise((resolve) => {
      const socket = new WebSocket(`ws://localhost:${port}/tunnel?host=${host}&port=${dbPort}`,
        { protocols: ["dbu.v1", `token.${token}`], headers: { Origin: `http://localhost:${port}` } });
      socket.onmessage = () => (resolve("connected"), socket.close());
      socket.onclose = (e) => resolve(e.reason || "refused");
    });
  };
  // As deployed: nothing private or local is reachable, whatever the port.
  assert.match(await attempt(PORT + 1, LAN, forwardPort), /address this relay blocks/);
  assert.match(await attempt(PORT + 1, "127.0.0.1", 5432), /address this relay blocks/);
  assert.match(await attempt(PORT + 1, "8.8.8.8", 22), /only common database ports/);
  assert.match(await attempt(PORT + 1, "203.0.113.9", 5432), /too many different databases/, "fourth destination");
  assert.equal(await attempt(PORT, LAN, forwardPort, "p-9999999999-" + "0".repeat(64)), "refused");
  assert.equal(await attempt(PORT, LAN, forwardPort, await (await get(PORT + 1)).text()), "refused", "another relay's pass");
});

test("a public relay cannot be given private access or an allowlist", { skip: !LAN }, async () => {
  for (const flag of [["--allow-private"], ["--allow-target", "db.example.com:5432"]]) {
    const child = spawn(binary, ["--relay", "--public", "--public-url", "https://db.example.com", ...flag]);
    assert.notEqual(await new Promise((resolve) => child.on("exit", resolve)), 0, flag[0]);
  }
});
