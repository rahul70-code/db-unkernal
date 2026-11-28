// The built UI on a plain static server, as a public site would serve it: no bridge,
// no token, and the headers from web/public/_headers. Run `npm run build` in web/ first.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const dist = fileURLToPath(new URL("../web/dist", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
let server, browser, page;
const problems = [];

before(async () => {
  const headers = Object.fromEntries((await readFile(join(dist, "_headers"), "utf8")).split("\n")
    .filter((l) => l.startsWith("  ")).map((l) => [l.slice(2, l.indexOf(":")), l.slice(l.indexOf(":") + 2)]));
  server = createServer(async (request, response) => {
    const path = normalize(new URL(request.url, "http://x").pathname).replace(/^\/$/, "/index.html");
    try {
      const body = await readFile(join(dist, path));
      response.writeHead(200, { ...headers, "Content-Type": types[extname(path)] ?? "application/octet-stream" });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  browser = await chromium.launch({ channel: "chrome" });
  page = await browser.newPage({ viewport: { width: 1440, height: 850 } });
  page.on("console", (m) => m.type() === "error" && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(e.message));
  page.setDefaultTimeout(40_000);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
});
after(async () => {
  await browser?.close();
  server?.close();
});

const panel = () => page.locator(".tabpanel:not([hidden])");
async function query(sql) {
  await panel().locator(".cm-content").fill(sql);
  await panel().getByRole("button", { name: "Run query" }).click();
}

test("try in browser: sample data, queries and errors with nothing installed", async () => {
  await panel().getByRole("link", { name: /Download helper/ }).waitFor();
  assert.equal(await panel().getByRole("button", { name: "Connect", exact: true }).isDisabled(), true);
  await page.waitForTimeout(800);
  const top = (await panel().locator(".card").boundingBox()).y;
  assert.ok(top >= 42, `the card starts below the tab bar (${top})`);
  await page.screenshot({ path: `${process.env.SHOTS ?? ".pg"}/demo-start.png` });
  await panel().getByRole("button", { name: /Try in browser/ }).click();
  await panel().locator("nav summary", { hasText: "instagram.users" }).waitFor();

  await panel().getByRole("button", { name: "Run query" }).click();
  await panel().getByText("10 rows", { exact: true }).waitFor();
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${process.env.SHOTS ?? ".pg"}/demo.png` });

  await query("SELECT count(*) AS n, ARRAY['a b', 'c'] AS list, NULL AS nothing FROM users");
  await panel().locator(".grid").getByText("3000", { exact: true }).waitFor();
  await panel().locator(".grid").getByText('{"a b",c}').waitFor();
  await query("CREATE TABLE public.notes (id int); INSERT INTO public.notes VALUES (1), (2)");
  await panel().locator("nav summary", { hasText: "public.notes" }).waitFor();
  await query("SELECT * FROM users");
  await panel().getByText("1000 rows (limit reached; more were discarded)").waitFor();
  await query("SELECT nope");
  await panel().getByRole("alert").getByText(/column "nope" does not exist/).waitFor();

  await page.getByRole("button", { name: "New connection tab" }).click();
  await panel().getByRole("button", { name: /Try in browser/ }).click();
  await panel().locator("nav summary", { hasText: "public.notes" }).waitFor();
  assert.deepEqual(problems, [], "no console errors or CSP violations");
});
