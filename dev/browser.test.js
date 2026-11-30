// Drives the built UI in the installed Google Chrome, served by the bridge with its real CSP.
// Build first: scripts/build-wasm.sh, `npm run build` in web/, then `cargo build`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { CA, PG, start, stop } from "./postgres.js";

const PORT = 7498;
const SHOTS = process.env.SHOTS ?? ".pg";
let bridge, browser, page;
const problems = [];

before(async () => {
  start();
  bridge = spawn(fileURLToPath(new URL("../target/debug/db-unkernal-bridge", import.meta.url)),
    ["--port", String(PORT), "--token", "browser-token", "--no-open"], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => bridge.stdout.once("data", resolve));
  browser = await chromium.launch({ channel: "chrome" });
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on("console", (m) => m.type() === "error" && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(e.message));
  page.setDefaultTimeout(10_000);
});
after(async () => {
  await browser?.close();
  bridge?.kill();
  stop({ onlyIfStartedHere: true });
});

async function runSql(sql) {
  await page.locator(".cm-content").fill(sql);
  await page.getByRole("button", { name: /^Run/ }).click();
}

test("connect, browse schema, query, cancel, export", async () => {
  await page.goto(`http://127.0.0.1:${PORT}/#token=browser-token`);
  assert.equal(new URL(page.url()).hash, "", "token is removed from the address bar");
  await page.getByLabel("Host").fill(PG.host);
  await page.getByLabel("Port").fill(String(PG.port));
  await page.getByLabel("User").fill(PG.user);
  await page.getByLabel("Password", { exact: true }).fill(PG.password);
  await page.getByLabel("CA certificate").fill(readFileSync(CA, "utf8"));
  await page.getByLabel(/Read-only/).uncheck();
  await page.getByRole("button", { name: "Save connection" }).click();
  const stored = await page.evaluate(() => JSON.stringify(localStorage));
  assert.ok(!stored.includes(PG.password), "password is not persisted");
  await page.getByRole("button", { name: "Connect", exact: true }).click();

  await runSql("DROP TABLE IF EXISTS people");
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: /^Run/ }).click();
  await page.getByText(/Finished in/).waitFor();

  await runSql("CREATE TABLE people (id int, name text); INSERT INTO people SELECT g, 'person ' || g FROM generate_series(1, 5000) g");
  await page.locator("nav summary", { hasText: "public.people" }).waitFor();

  await runSql("SELECT * FROM people ORDER BY id");
  await page.getByText("1000 rows (limit reached; more were discarded)").waitFor();
  await page.locator(".grid").getByText("person 1", { exact: true }).waitFor();

  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "CSV" }).click()]);
  assert.match(readFileSync(await file.path(), "utf8"), /^id,name\r\n1,person 1\r\n/);

  await runSql("SELECT pg_sleep(20)");
  await page.getByRole("progressbar", { name: "Query running" }).waitFor();
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${SHOTS}/loading.png` });
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("alert").getByText(/canceling statement/).waitFor();
  assert.equal(await page.getByRole("progressbar").count(), 0, "loader is gone once the query ends");

  await runSql("SELECT id, name FROM people ORDER BY id LIMIT 12");
  await page.getByText("Got 12 rows back.").waitFor();
  await page.screenshot({ path: `${SHOTS}/results.png` });
  await page.getByRole("button", { name: "Console", exact: true }).click();
  const prompt = page.getByLabel("Console command");
  await prompt.fill("\\clear");
  await prompt.press("Enter");
  for (const command of ["\\d people", "SELECT id, name FROM people ORDER BY id LIMIT 3;", "SELECT nope;"]) {
    await prompt.fill(command);
    await prompt.press("Enter");
    // Enter is ignored while a statement runs, so wait for the console to be idle.
    await page.locator(".prompt span", { hasText: "=#" }).waitFor();
  }
  await page.locator(".console").getByText(/column "nope" does not exist/).waitFor();
  await page.locator(".console").getByText("(3 rows)").waitFor();
  await prompt.press("ArrowUp");
  assert.equal(await prompt.inputValue(), "SELECT nope;");
  await page.screenshot({ path: `${SHOTS}/console.png` });

  await page.getByRole("button", { name: "Query public.people" }).click({ force: true });
  assert.match(await page.locator(".cm-content").innerText(), /FROM "public"\."people" LIMIT 100/);

  await page.getByRole("button", { name: "Disconnect" }).click();
  await page.screenshot({ path: `${SHOTS}/connect.png` });
  await page.getByRole("button", { name: "Connect", exact: true }).waitFor();
  assert.deepEqual(problems, [], "no console errors or CSP violations");
});

test("two connections in separate tabs, and the table list collapses", async () => {
  const panel = page.locator(".tabpanel:not([hidden])");
  const open = async (name) => {
    await panel.getByLabel("Name").fill(name);
    await panel.getByLabel("Host").fill(PG.host);
    await panel.getByLabel("Port").fill(String(PG.port));
    await panel.getByLabel("User").fill(PG.user);
    await panel.getByLabel("Password", { exact: true }).fill(PG.password);
    await panel.getByLabel("TLS").selectOption("disable");
    await panel.getByRole("button", { name: "Connect", exact: true }).click();
    await panel.locator(".cm-content").waitFor();
  };
  const query = async (sql) => {
    await panel.locator(".cm-content").fill(sql);
    await panel.getByRole("button", { name: /^Run/ }).click();
  };

  await open("first");
  await query("SELECT 'from-first' AS who");
  await panel.locator(".grid").getByText("from-first").waitFor();

  await page.getByRole("button", { name: "New connection tab" }).click();
  await open("second");
  await query("SELECT pg_sleep(1), 'from-second' AS who");
  // The first tab stays usable, with its results, while the second is busy.
  await page.getByRole("tab", { name: "first" }).click();
  await panel.locator(".grid").getByText("from-first").waitFor();
  await page.getByRole("tab", { name: "second" }).click();
  await panel.locator(".grid").getByText("from-second").waitFor();
  await page.screenshot({ path: `${SHOTS}/tabs.png` });

  const width = () => panel.locator("nav").evaluate((n) => n.getBoundingClientRect().width);
  await panel.getByRole("button", { name: "Tables", exact: false }).first().click();
  await page.waitForTimeout(500);
  assert.ok((await width()) < 1, "table list is hidden");
  await page.screenshot({ path: `${SHOTS}/collapsed.png` });
  await page.keyboard.press(process.platform === "darwin" ? "Meta+b" : "Control+b");
  await page.waitForTimeout(500);
  assert.ok((await width()) > 200, "table list is back");

  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Close second" }).click();
  assert.equal(await page.getByRole("tab").count(), 1);
  await panel.locator(".grid").getByText("from-first").waitFor();
  assert.deepEqual(problems, [], "no console errors or CSP violations");
});

test("tabs, SQL and history survive a reload, without passwords", async () => {
  const panel = page.locator(".tabpanel:not([hidden])");
  await panel.locator(".cm-content").fill("SELECT 'remember me' AS note");
  await panel.getByRole("button", { name: /^Run/ }).click();
  await panel.locator(".grid").getByText("remember me").waitFor();
  await panel.locator(".cm-content").fill("ALTER USER nobody PASSWORD 'hunter2'");

  await page.reload();
  await page.getByRole("tab", { name: "first" }).waitFor();
  let stored = await page.evaluate(() => JSON.stringify(localStorage));
  assert.ok(!stored.includes(PG.password) && !stored.includes("hunter2"), "no credentials on disk");

  await panel.getByLabel("Password", { exact: true }).fill(PG.password);
  await panel.getByRole("button", { name: "Connect", exact: true }).click();
  await panel.getByRole("button", { name: "History", exact: true }).click();
  await panel.locator(".history").getByText("SELECT 'remember me' AS note").click();
  assert.match(await panel.locator(".cm-content").innerText(), /remember me/);
  await panel.locator(".history").getByText("opened in editor").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("cm-content")), true, "editor has focus");
  await page.screenshot({ path: `${SHOTS}/history.png` });

  await page.reload();
  await panel.getByLabel("Password", { exact: true }).fill(PG.password);
  await panel.getByRole("button", { name: "Connect", exact: true }).click();
  assert.match(await panel.locator(".cm-content").innerText(), /remember me/, "editor text is restored");
  assert.deepEqual(problems, [], "no console errors or CSP violations");
});

test("remembered password is encrypted, and the side panel opens the database", async () => {
  const panel = page.locator(".tabpanel:not([hidden])");
  const list = page.getByRole("complementary", { name: "Saved databases" });
  const storage = () => page.evaluate(() => JSON.stringify(localStorage));

  await panel.getByRole("button", { name: "Disconnect" }).click();
  await panel.getByLabel("Name").fill("keeper");
  await panel.getByLabel("TLS").selectOption("disable");
  await panel.getByLabel("Password", { exact: true }).fill(PG.password);
  await panel.getByLabel(/Remember password/).check();
  await panel.getByRole("button", { name: "Connect", exact: true }).click();
  await list.getByText(/saved/).last().waitFor();
  await page.waitForFunction(() => (localStorage.getItem("dbu.secrets") ?? "{}") !== "{}");
  assert.ok(!(await storage()).includes(PG.password), "password is not stored in clear text");

  // The tab is connected, so picking a saved database opens a new tab and logs in.
  await page.reload();
  await list.getByRole("button", { name: /^keeper/ }).click();
  await panel.locator(".cm-content").waitFor();
  const count = await page.getByRole("tab").count();
  await list.getByRole("button", { name: /^keeper/ }).click();
  await page.waitForFunction((n) => document.querySelectorAll('[role="tab"]').length === n + 1, count);
  await panel.locator(".cm-content").waitFor();
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${SHOTS}/saved.png` });

  await list.getByRole("listitem").filter({ hasText: "keeper" }).getByRole("button", { name: "Forget password" }).click();
  assert.equal(await page.evaluate(() => localStorage.getItem("dbu.secrets")), "{}");
  page.once("dialog", (d) => d.accept());
  await list.getByRole("button", { name: "Delete keeper" }).click();
  assert.equal(await list.getByRole("button", { name: /^keeper/ }).count(), 0);
  assert.deepEqual(problems, [], "no console errors or CSP violations");
});

test("editor and output can be resized by mouse and keyboard", async () => {
  const panel = page.locator(".tabpanel:not([hidden])");
  const handle = panel.getByRole("separator", { name: "Resize editor and results" });
  await panel.locator(".cm-content").waitFor();
  const heights = async () => {
    await page.waitForTimeout(500);
    const of = async (selector) => (await panel.locator(selector).boundingBox()).height;
    return { editor: await of(".editor-panel"), output: await of(".output-panel") };
  };
  const dragTo = async (y) => {
    const box = await handle.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, y, { steps: 8 });
    await page.mouse.up();
  };

  const start = await heights();
  await dragTo(600);
  const taller = await heights();
  assert.ok(taller.editor > start.editor + 100 && taller.output < start.output - 100, JSON.stringify({ start, taller }));
  await dragTo(200);
  const shorter = await heights();
  assert.ok(shorter.editor < start.editor && shorter.output > start.output, JSON.stringify({ start, shorter }));
  await page.screenshot({ path: `${SHOTS}/resized.png` });
  await dragTo(5000);
  assert.ok((await heights()).output >= 129, "output never collapses");

  await handle.dblclick();
  const reset = await heights();
  assert.ok(Math.abs(reset.editor - start.editor) < 2, "double-click resets");
  await handle.press("ArrowDown");
  const nudged = await heights();
  assert.ok(nudged.editor > reset.editor, "arrow keys resize");
  assert.equal(await page.evaluate(() => localStorage.getItem("dbu.split")), "48");
  assert.deepEqual(problems, [], "no console errors or CSP violations");
});

test("about popup shows the author and a mail template", async () => {
  await page.getByRole("button", { name: "About" }).click();
  const dialog = page.getByRole("dialog", { name: "About" });
  await dialog.getByRole("link", { name: "github.com/rahul70-code", exact: true }).waitFor();
  const notices = await page.evaluate(async () => {
    const reply = await fetch("/third-party-notices.txt");
    return [reply.status, reply.headers.get("content-type"), (await reply.text()).includes("PostgreSQL Global Development Group")];
  });
  assert.deepEqual(notices, [200, "text/plain; charset=utf-8", true]);
  await dialog.getByRole("link", { name: "third-party notices" }).waitFor();
  const source = dialog.getByRole("link", { name: "github.com/rahul70-code/db-unkernal" });
  assert.equal(await source.getAttribute("href"), "https://github.com/rahul70-code/db-unkernal");
  await dialog.getByLabel("Your name").fill("Sam");
  assert.match(await dialog.getByLabel("Message").inputValue(), /^Hi Rahul,[\s\S]*Sam$/);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/about.png` });
  await page.keyboard.press("Escape");
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.deepEqual(problems, [], "no console errors or CSP violations");
});
