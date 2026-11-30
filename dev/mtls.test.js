// A throwaway Postgres that requires a client certificate, and whose server certificate names
// only "db.internal", reached through the real bridge by the real UI in Chrome.
// Run scripts/build-wasm.sh, `npm run build` in web/ and `cargo build` first.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const DB = 54330;
const PORT = 7495;
const bin = fileURLToPath(new URL(`./node_modules/@embedded-postgres/${process.platform}-${process.arch}/native/bin`, import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "dbu-mtls-"));
const data = join(dir, "data");
const file = (name) => readFileSync(join(dir, name), "utf8");
const run = (cmd, args) => execFileSync(cmd, args, { stdio: "ignore", cwd: dir });
const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve", "-nodes", "-sha256"];

function certificate(name, subject, extensions) {
  writeFileSync(join(dir, `${name}.ext`), `basicConstraints=CA:FALSE\n${extensions}\n`);
  run("openssl", ["req", ...ec, "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", subject]);
  run("openssl", ["x509", "-req", "-sha256", "-in", `${name}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key", "-CAserial", "ca.srl",
    "-CAcreateserial", "-out", `${name}.crt`, "-days", "2", "-extfile", `${name}.ext`]);
}

let bridge, browser, page;
let started = false;
const problems = [];

before(async () => {
  run("openssl", ["req", "-x509", ...ec, "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=mtls test CA"]);
  certificate("server", "/CN=db.internal", "subjectAltName=DNS:db.internal\nextendedKeyUsage=serverAuth");
  certificate("client", "/CN=dev", "extendedKeyUsage=clientAuth");
  certificate("other", "/CN=someone-else", "extendedKeyUsage=clientAuth");
  writeFileSync(join(dir, "pw"), "dev-password");
  run(`${bin}/initdb`, ["-D", data, "-U", "dev", `--pwfile=${join(dir, "pw")}`, "--auth=scram-sha-256", "-E", "UTF8", "--locale=C"]);
  for (const name of ["server.crt", "server.key", "ca.crt"]) writeFileSync(join(data, name), file(name));
  chmodSync(join(data, "server.key"), 0o600);
  appendFileSync(join(data, "postgresql.conf"),
    `\nport=${DB}\nlisten_addresses='127.0.0.1'\nssl=on\nssl_ca_file='ca.crt'\nunix_socket_directories=''\n`);
  // Password AND a certificate whose name matches the user.
  writeFileSync(join(data, "pg_hba.conf"), "hostssl all all 127.0.0.1/32 scram-sha-256 clientcert=verify-full\n");
  run(`${bin}/pg_ctl`, ["-D", data, "-l", join(dir, "log"), "-w", "start"]);
  started = true;

  bridge = spawn(fileURLToPath(new URL("../target/debug/db-unkernal-bridge", import.meta.url)),
    ["--port", String(PORT), "--token", "mtls-token", "--no-open"], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => bridge.stdout.once("data", resolve));
  browser = await chromium.launch({ channel: "chrome" });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("console", (m) => m.type() === "error" && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(e.message));
  page.setDefaultTimeout(15_000);
  await page.goto(`http://127.0.0.1:${PORT}/#token=mtls-token`);
});
after(async () => {
  await browser?.close();
  bridge?.kill();
  if (started) run(`${bin}/pg_ctl`, ["-D", data, "-w", "-m", "fast", "stop"]);
  rmSync(dir, { recursive: true, force: true });
});

const panel = () => page.locator(".tabpanel:not([hidden])");
const connect = () => panel().getByRole("button", { name: "Connect", exact: true }).click();
const refused = (reason) => panel().getByRole("alert").getByText(reason).waitFor();
const certs = async (cert, key) => {
  await panel().getByLabel("Client certificate").fill(cert);
  await panel().getByLabel("Client private key").fill(key);
};

test("client certificate and server name, refusals, and a remembered key", async () => {
  await panel().getByLabel("Name").fill("mtls");
  await panel().getByLabel("Host").fill("127.0.0.1");
  await panel().getByLabel("Port").fill(String(DB));
  await panel().getByLabel("User").fill("dev");
  await panel().getByLabel("Password", { exact: true }).fill("dev-password");
  await panel().getByLabel("CA certificate").fill(file("ca.crt"));
  await panel().getByText("Advanced TLS: client certificate").click();

  await connect(); // the certificate says db.internal, not 127.0.0.1
  await refused(/certificate/i);
  await panel().getByLabel("Certificate is issued to").fill("db.internal");
  await connect();
  await refused(/requires a valid client certificate/);
  await certs(file("client.crt"), "");
  await connect();
  await refused(/needs both/);
  await certs(file("client.crt"), file("other.key"));
  await connect();
  await refused(/cannot be used|invalid|private key/i);
  await certs(file("other.crt"), file("other.key")); // a valid certificate for another person
  await connect();
  await refused(/authentication failed/i);

  await certs(file("client.crt"), file("client.key"));
  await panel().getByLabel(/Remember password and key/).check();
  await connect();
  await panel().locator(".cm-content").fill("SELECT ssl, client_dn FROM pg_stat_ssl WHERE pid = pg_backend_pid()");
  await panel().getByRole("button", { name: "Run query" }).click();
  await panel().locator(".grid").getByText("/CN=dev").waitFor();
  // Cancelling opens a second connection, which needs the certificate too.
  await panel().locator(".cm-content").fill("SELECT pg_sleep(20)");
  await panel().getByRole("button", { name: "Run query" }).click();
  await page.waitForTimeout(400);
  await panel().getByRole("button", { name: "Cancel" }).click();
  await refused(/canceling statement/);

  const body = file("client.key").split("\n")[1];
  const stored = await page.evaluate(() => JSON.stringify(localStorage));
  assert.ok(!stored.includes(body) && !stored.includes("PRIVATE KEY"), "the key is not stored in clear text");

  // The saved entry reconnects with the remembered key after a reload.
  await page.reload();
  await page.getByRole("complementary", { name: "Saved databases" }).getByRole("button", { name: /^mtls/ }).click();
  await panel().locator(".cm-content").waitFor();
  assert.deepEqual(problems, [], "no console errors or CSP violations");
});
