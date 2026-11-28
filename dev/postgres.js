// Throwaway Postgres for development: TLS plus SCRAM password auth, data in dev/.pg.
// Usage: node postgres.js [start|stop]
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./.pg", import.meta.url));
const data = `${root}/data`;
const bin = fileURLToPath(
  new URL(`./node_modules/@embedded-postgres/${process.platform}-${process.arch}/native/bin`, import.meta.url),
);
export const PG = { host: "127.0.0.1", port: 54329, user: "dev", password: "dev-password", database: "postgres" };
export const CA = `${root}/ca.crt`;

const run = (cmd, args) => execFileSync(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
const openssl = (...args) => run("openssl", args);

function init() {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  writeFileSync(`${root}/pw`, PG.password);
  run(`${bin}/initdb`, ["-D", data, "-U", PG.user, `--pwfile=${root}/pw`, "--auth=scram-sha-256", "-E", "UTF8", "--locale=C"]);

  writeFileSync(`${root}/ext`, "subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n");
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve", "-nodes", "-sha256"];
  openssl("req", "-x509", ...ec, "-keyout", `${root}/ca.key`, "-out", CA, "-days", "365", "-subj", "/CN=db-unkernal dev CA");
  openssl("req", ...ec, "-keyout", `${data}/server.key`, "-out", `${root}/server.csr`, "-subj", "/CN=localhost");
  openssl("x509", "-req", "-sha256", "-in", `${root}/server.csr`, "-CA", CA, "-CAkey", `${root}/ca.key`, "-CAserial", `${root}/ca.srl`, "-CAcreateserial",
    "-out", `${data}/server.crt`, "-days", "365", "-extfile", `${root}/ext`);
  chmodSync(`${data}/server.key`, 0o600);
  appendFileSync(`${data}/postgresql.conf`,
    `\nport=${PG.port}\nlisten_addresses='127.0.0.1'\nssl=on\nunix_socket_directories=''\n`);
}

function running() {
  try {
    run(`${bin}/pg_ctl`, ["-D", data, "status"]);
    return true;
  } catch {
    return false;
  }
}

let startedHere = false;

export function start() {
  if (!existsSync(data)) init();
  if (running()) return;
  run(`${bin}/pg_ctl`, ["-D", data, "-l", `${root}/log`, "-w", "start"]);
  startedHere = true;
}

/** Tests pass `onlyIfStartedHere` so they never stop a database you are using. */
export function stop({ onlyIfStartedHere = false } = {}) {
  if (onlyIfStartedHere && !startedHere) return;
  if (running()) run(`${bin}/pg_ctl`, ["-D", data, "-w", "-m", "fast", "stop"]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "stop") stop();
  else {
    start();
    console.log(`Postgres on ${PG.host}:${PG.port}, user ${PG.user}, password ${PG.password}\nCA certificate: ${CA}`);
  }
}
