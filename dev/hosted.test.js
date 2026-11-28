// The website flow: the UI served over HTTPS from another host name, paired with the packaged
// helper on 127.0.0.1:7432, querying the dev Postgres. Port 7432 must be free.
// Run `scripts/package-mac.sh https://db-unkernal.test:8443` first.
// Both names resolve to this machine, so browser local-network prompts are NOT exercised.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { PG, start, stop } from "./postgres.js";

const SITE = "https://db-unkernal.test:8443";
const dist = fileURLToPath(new URL("../web/dist", import.meta.url));
const app = fileURLToPath(new URL("../dist/db-unkernal.app/Contents/MacOS/db-unkernal", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
let server, browser, page, helper, home;
const problems = [];

// A throwaway home folder, so the test never touches your saved token.
const launch = () => spawn(app, ["--no-open"], { env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "inherit"] });
const firstLine = (child) => new Promise((resolve) => child.stdout.once("data", (d) => resolve(String(d))));

before(async () => {
  start();
  home = mkdtempSync(join(tmpdir(), "dbu-hosted-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${home}/key`, "-out", `${home}/cert`,
    "-days", "1", "-subj", "/CN=db-unkernal.test"], { stdio: "ignore" });
  const headers = Object.fromEntries(readFileSync(join(dist, "_headers"), "utf8").split("\n")
    .filter((l) => l.startsWith("  ")).map((l) => [l.slice(2, l.indexOf(":")), l.slice(l.indexOf(":") + 2)]));
  server = createServer({ key: readFileSync(`${home}/key`), cert: readFileSync(`${home}/cert`) }, async (request, response) => {
    const path = normalize(new URL(request.url, SITE).pathname).replace(/^\/$/, "/index.html");
    try {
      const body = await readFile(join(dist, path));
      response.writeHead(200, { ...headers, "Content-Type": types[extname(path)] ?? "application/octet-stream" });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(8443, "127.0.0.1", resolve));
  browser = await chromium.launch({ channel: "chrome", args: ["--host-resolver-rules=MAP db-unkernal.test 127.0.0.1"] });
  page = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
  page.on("console", (m) => m.type() === "error" && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(e.message));
  page.setDefaultTimeout(15_000);
});
after(async () => {
  await browser?.close();
  server?.close();
  helper?.kill();
  stop({ onlyIfStartedHere: true });
  if (home) rmSync(home, { recursive: true, force: true });
});

test("download, pair, query, return later, stop", async () => {
  await page.goto(SITE);
  await page.getByRole("link", { name: /Download helper/ }).waitFor();

  helper = launch();
  const line = await firstLine(helper);
  const link = line.match(/https:\S+/)[0];
  assert.ok(link.startsWith(`${SITE}/#token=`), "the helper opens the website");

  await page.goto("about:blank");
  await page.goto(link);
  await page.getByText("● Helper connected.").waitFor();
  assert.equal(new URL(page.url()).hash, "");
  await page.getByLabel("Host").fill(PG.host);
  await page.getByLabel("Port").fill(String(PG.port));
  await page.getByLabel("User").fill(PG.user);
  await page.getByLabel("Password", { exact: true }).fill(PG.password);
  await page.getByLabel("TLS").selectOption("disable");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.locator(".cm-content").fill("SELECT 'through the helper' AS how");
  await page.getByRole("button", { name: "Run query" }).click();
  await page.locator(".grid").getByText("through the helper").waitFor();
  assert.deepEqual(problems, [], "no console errors or CSP violations");

  // A later visit, without the token link, is still paired.
  const later = await page.context().newPage();
  later.setDefaultTimeout(15_000);
  await later.goto(SITE);
  await later.locator(".tabpanel:not([hidden])").getByText("● Helper connected.").waitFor();
  await later.close();

  // Opening the app a second time finds the first and exits.
  const second = launch();
  assert.match(await firstLine(second), /already running/);

  const exited = new Promise((resolve) => helper.once("exit", resolve));
  await page.getByRole("button", { name: "About" }).click();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Stop helper" }).click();
  assert.equal(await exited, 0, "the helper stopped");
});
