// Regenerates the README screenshots from the in-browser demo (generated sample data only).
// Build first: scripts/build-wasm.sh, `npm run build` in web/, `cargo build`. Then: node screenshots.js
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const PORT = 7494;
const out = (name) => fileURLToPath(new URL(`../docs/screenshots/${name}.png`, import.meta.url));
const bridge = spawn(fileURLToPath(new URL("../target/debug/db-unkernal-bridge", import.meta.url)),
  ["--port", String(PORT), "--token", "screenshots", "--no-open"], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise((resolve) => bridge.stdout.once("data", resolve));
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 850 }, deviceScaleFactor: 1.5 });
  const settle = () => page.waitForTimeout(1200); // let the entry animations finish
  await page.goto(`http://127.0.0.1:${PORT}/#token=screenshots`);
  await settle();
  await page.screenshot({ path: out("connect") });

  await page.getByRole("button", { name: /Try in browser/ }).click();
  await page.locator("nav summary", { hasText: "instagram.users" }).waitFor({ timeout: 60_000 });
  await page.locator(".cm-content").fill(`SELECT u.username, u.country, count(*) AS likes
FROM likes l
JOIN posts p ON p.id = l.post_id
JOIN users u ON u.id = p.user_id
GROUP BY u.username, u.country
ORDER BY likes DESC, u.username
LIMIT 12;`);
  await page.getByRole("button", { name: "Run query" }).click();
  await page.getByText("12 rows", { exact: true }).waitFor();
  await settle();
  await page.screenshot({ path: out("workbench") });

  await page.getByRole("button", { name: "Console", exact: true }).click();
  const prompt = page.getByLabel("Console command");
  for (const command of ["\\clear", "\\d instagram.posts", "SELECT media_type, count(*) FROM posts GROUP BY 1 ORDER BY 2 DESC;"]) {
    await prompt.fill(command);
    await prompt.press("Enter");
    await page.locator(".prompt span", { hasText: "=#" }).waitFor();
    await page.waitForTimeout(300);
  }
  await settle();
  await page.screenshot({ path: out("console") });
} finally {
  await browser.close();
  bridge.kill();
}
