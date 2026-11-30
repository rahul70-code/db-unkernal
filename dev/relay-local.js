// Try relay mode on one machine: node relay-local.js   (Ctrl+C stops it)
// A relay never connects to loopback, so the dev Postgres is made reachable on this machine's
// private network address through a forwarder that accepts only connections from this machine.
// Run scripts/build-wasm.sh, `npm run build` in web/ and `cargo build` first.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { PG, start, stop } from "./postgres.js";

const PORT = 8088;
const FORWARD = 55432;
const lan = Object.values(networkInterfaces()).flat()
  .find((i) => i.family === "IPv4" && !i.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address))?.address;
if (!lan) throw new Error("no private network address found: connect to a network first");

start();
const forwarder = createServer((client) => {
  if (client.remoteAddress !== lan) return client.destroy();
  const database = connect(PG.port, PG.host);
  client.pipe(database).pipe(client);
  client.on("error", () => database.destroy());
  database.on("error", () => client.destroy());
});
await new Promise((resolve, reject) => forwarder.once("error", reject).listen(FORWARD, lan, resolve));

const token = randomBytes(24).toString("hex");
const relay = spawn(fileURLToPath(new URL("../target/debug/db-unkernal-bridge", import.meta.url)),
  ["--relay", "--public-url", `http://localhost:${PORT}`, "--listen", `127.0.0.1:${PORT}`,
    "--allow-private", "--allow-target", `${lan}:${FORWARD}`],
  { env: { ...process.env, DBU_RELAY_TOKENS: `tester:${token}` }, stdio: "inherit" });

console.log(`
1. Open       http://localhost:${PORT}
2. Sign in    ${token}
3. Connect    Host ${lan}   Port ${FORWARD}
              User ${PG.user}   Password ${PG.password}   Database ${PG.database}   TLS Off
Connections are logged below. Ctrl+C stops the relay.
`);

const quit = () => {
  relay.kill();
  forwarder.close();
  stop({ onlyIfStartedHere: true });
  process.exit(0);
};
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
relay.on("exit", quit);
