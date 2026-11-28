// Throwaway servers for development, listening on loopback only.
// Usage: node servers.js [name …]   (default: all). Ctrl+C stops them.
//
// MySQL and MongoDB are downloaded and cached by npm packages on first use. Redis, Qdrant,
// Cassandra and Java are fetched by setup-servers.sh.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./.servers", import.meta.url));
const run = `${root}/run`;
export const PASSWORD = "dev-password";

export const SERVERS = {
  redis: { port: 56379, user: "", password: PASSWORD, database: "0" },
  mysql: { port: 53306, user: "dev", password: PASSWORD, database: "shop" },
  mongodb: { port: 57017, user: "dev", password: PASSWORD, database: "shop" },
  cassandra: { port: 59042, user: "cassandra", password: "cassandra", database: "" },
  qdrant: { port: 56333, user: "", password: PASSWORD, database: "" },
};

const listening = (port) =>
  new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => (socket.destroy(), resolve(true)));
    socket.on("error", () => resolve(false));
  });

async function waitFor(port, child, name, seconds = 180) {
  for (let i = 0; i < seconds * 2; i++) {
    if (await listening(port)) return;
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${name} did not start; see ${run}/${name}.log`);
}

async function launch(name, command, args, env = {}) {
  const log = openSync(`${run}/${name}.log`, "w");
  const child = spawn(command, args, { cwd: run, env: { ...process.env, ...env }, stdio: ["ignore", log, log] });
  await waitFor(SERVERS[name].port, child, name);
  return () =>
    new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", resolve);
      child.kill();
    });
}

/** Waits for a line in the server's log, for work that finishes after the port opens. */
async function logged(name, text, stop, seconds = 180) {
  for (let i = 0; i < seconds; i++) {
    if (readFileSync(`${run}/${name}.log`, "utf8").includes(text)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  await stop();
  throw new Error(`${name} did not finish starting; see ${run}/${name}.log`);
}

function need(path) {
  if (!existsSync(path)) throw new Error(`${path} is missing: run ./setup-servers.sh`);
  return path;
}

const starters = {
  redis: () =>
    launch("redis", need(`${root}/redis-stable/src/redis-server`),
      ["--port", `${SERVERS.redis.port}`, "--bind", "127.0.0.1", "--requirepass", PASSWORD, "--save", "", "--appendonly", "no"]),

  qdrant: () =>
    launch("qdrant", need(`${root}/qdrant/qdrant`), [], {
      QDRANT__SERVICE__HOST: "127.0.0.1",
      QDRANT__SERVICE__HTTP_PORT: `${SERVERS.qdrant.port}`,
      QDRANT__SERVICE__GRPC_PORT: "56334",
      QDRANT__SERVICE__API_KEY: PASSWORD,
      QDRANT__STORAGE__STORAGE_PATH: `${run}/qdrant-data`,
      QDRANT__STORAGE__SNAPSHOTS_PATH: `${run}/qdrant-snapshots`,
      QDRANT__TELEMETRY_DISABLED: "true",
    }),

  cassandra: () => {
    // Cassandra's shell scripts break on spaces in paths, so run it from a space-free folder.
    const work = mkdtempSync(`${tmpdir()}/dbu-cassandra-`);
    const home = `${work}/home`;
    const java = `${work}/java`;
    symlinkSync(need(`${root}/cassandra`), home);
    symlinkSync(need(`${root}/jre/Contents/Home`), java);
    const conf = `${work}/conf`;
    cpSync(`${root}/cassandra/conf`, conf, { recursive: true });
    const yaml = readFileSync(`${conf}/cassandra.yaml`, "utf8")
      .replace(/^native_transport_port: .*/m, `native_transport_port: ${SERVERS.cassandra.port}`)
      .replace(/^storage_port: .*/m, "storage_port: 57000")
      .replace(/- seeds: .*/, "- seeds: \"127.0.0.1:57000\"")
      .replace(/^authenticator: .*/m, "authenticator: PasswordAuthenticator");
    // The start script overrides cassandra.storagedir, so name each folder.
    const folders = `
data_file_directories: ["${work}/data"]
commitlog_directory: ${work}/commitlog
saved_caches_directory: ${work}/saved_caches
hints_directory: ${work}/hints
cdc_raw_directory: ${work}/cdc
`;
    writeFileSync(`${conf}/cassandra.yaml`, yaml + folders);
    return launch("cassandra", `${home}/bin/cassandra`, ["-f"], {
      JAVA_HOME: java,
      CASSANDRA_HOME: home,
      CASSANDRA_CONF: conf,
      CASSANDRA_LOG_DIR: `${work}/logs`,
      MAX_HEAP_SIZE: "512M",
      HEAP_NEWSIZE: "128M",
      JVM_EXTRA_OPTS: "-Dcassandra.jmx.local.port=57199",
    }).then(async (stop) => (await logged("cassandra", "Created default superuser role", stop), stop)).then((stop) => () => stop().then(() => rmSync(work, { recursive: true, force: true })));
  },

  mysql: async () => {
    const { createDB } = await import("mysql-memory-server");
    const db = await createDB({
      port: SERVERS.mysql.port,
      dbName: SERVERS.mysql.database,
      ignoreUnsupportedSystemVersion: true,
      initSQLString: `CREATE USER 'dev'@'%' IDENTIFIED BY '${PASSWORD}'; GRANT ALL ON *.* TO 'dev'@'%';`,
    });
    return () => db.stop();
  },

  mongodb: async () => {
    const { MongoMemoryServer } = await import("mongodb-memory-server-core");
    process.env.MONGOMS_DOWNLOAD_DIR = `${root}/mongodb`;
    const server = await MongoMemoryServer.create({
      instance: { port: SERVERS.mongodb.port, ip: "127.0.0.1", auth: true },
      auth: { enable: true, customRootName: SERVERS.mongodb.user, customRootPwd: PASSWORD },
    });
    return () => server.stop();
  },
};

/** Starts the named servers and returns a function that stops them. */
export async function startServers(names = Object.keys(SERVERS)) {
  const stops = [];
  const stopAll = () => Promise.all(stops.map((stop) => stop()));
  mkdirSync(run, { recursive: true });
  try {
    for (const name of names) {
      if (!starters[name]) throw new Error(`unknown server: ${name}`);
      if (await listening(SERVERS[name].port)) throw new Error(`port ${SERVERS[name].port} (${name}) is already in use`);
      // Each run starts empty.
      for (const suffix of ["data", "snapshots", "conf", "logs"]) rmSync(`${run}/${name}-${suffix}`, { recursive: true, force: true });
      stops.push(await starters[name]());
    }
  } catch (e) {
    await stopAll();
    throw e;
  }
  return stopAll;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const names = process.argv.length > 2 ? process.argv.slice(2) : undefined;
  const stop = await startServers(names);
  for (const name of names ?? Object.keys(SERVERS)) {
    const s = SERVERS[name];
    console.log(`${name.padEnd(10)} 127.0.0.1:${s.port}  user=${s.user || "(none)"}  password=${s.password}  database=${s.database || "(none)"}`);
  }
  console.log("Ctrl+C to stop. Data is discarded.");
  const quit = async () => {
    await stop();
    process.exit(0);
  };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
  setInterval(() => {}, 60_000);
}
