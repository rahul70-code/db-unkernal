# db-unkernal

Query databases from the browser. The database protocols, logins and TLS run in the browser as
Rust compiled to WebAssembly. A small local bridge forwards bytes, because browsers cannot open
TCP connections.

```
Browser (UI + Web Worker/WASM) ──WebSocket──> bridge on 127.0.0.1 ──TCP──> database
```

## Try it without a database

**Try in browser** on the connect screen starts real Postgres inside the tab
([PGlite](https://pglite.dev)) with generated Instagram-like sample data. It needs no bridge, so
`web/dist` can be served by any static host (`_headers` carries the security headers for
Cloudflare Pages). Changes are lost when the page closes. The demo adds about 16 MB, downloaded
only when first used, and it cannot cancel a running query.

## Install (macOS, Apple Silicon)

Download `db-unkernal-macos-arm64.zip` from
[Releases](https://github.com/rahul70-code/db-unkernal/releases), unzip it and open the app. No
terminal is needed. The app is not signed with an Apple developer identity, so macOS blocks the
first launch: allow it under System Settings → Privacy & Security. It has no window or Dock icon;
open it again to bring the page back, and stop it from **About → Stop helper**.

### Publishing a release, and using your own website

`scripts/package-mac.sh` builds the app into `dist/`. Given a site address
(`scripts/package-mac.sh https://example.com`), the app opens that website instead of its own
page. To host it: upload `web/dist`, and set the same address as the repository variable
`SITE_URL`. Pushing a `v*` tag then creates a draft release. A hosted site reaches the helper on
`127.0.0.1:7432`; browsers may ask permission, and Safari may refuse.

## Databases

| Database | You type | Cards show | Cancel | Not supported yet |
|---|---|---|---|---|
| PostgreSQL (and pgvector) | SQL | tables | yes | SCRAM channel binding; pgvector is untested |
| MySQL | SQL | tables | yes | login without TLS before the server has cached it; MariaDB is untested |
| Redis | commands, one per line | key groups (first 500 keys) | no | Cluster, pub/sub, blocking commands |
| MongoDB | `db.coll.find({...})` or a command document, strict JSON | collections | no | `mongodb+srv://`, replica set discovery |
| Cassandra | CQL | tables | no | multi-node routing; ScyllaDB is untested |
| Qdrant | `METHOD /path` then a JSON body | collections | no | other vector databases are untested |

Every driver talks to one server address. Relay mode (reaching a database without a local bridge)
is not built. See [PLAN.md](PLAN.md). The project does not use any unkernel code.

## Run

Needs Rust, Node 24, `rustup target add wasm32-unknown-unknown`, and
`cargo install wasm-bindgen-cli` (same version as the `wasm-bindgen` crate in `Cargo.lock`).

```sh
./scripts/setup-toolchain.sh     # macOS arm64: WASM-capable clang, kept in .toolchain/
./scripts/build-wasm.sh
(cd web && npm install && npm run build)
cargo run --release              # prints a private link and opens it
```

The UI is embedded into the bridge at compile time, so rebuild in that order after changes.

## Try it with a throwaway database

```sh
cd dev && npm install && node postgres.js start    # prints login and CA certificate path
node seed.js          # ~13 MB of generated Instagram-like data in the `instagram` schema
node postgres.js stop
```

## Try the other databases

macOS arm64. This downloads several hundred MB of server software (Redis, Qdrant and Java are
fetched from their latest releases).

```sh
cd dev && npm install && ./setup-servers.sh
node servers.js                 # or: node servers.js redis mongodb — prints logins; Ctrl+C stops
```

MySQL needs TLS (choose "Encrypt, don't verify") for the first login.

## Test

```sh
cargo test --workspace --exclude dbu-wasm
(cd web && npm test)
./scripts/build-wasm.sh && (cd web && npm run build) && cargo build
cd dev
node --test e2e.test.js        # WASM driver → bridge → Postgres
node --test drivers.test.js    # the other drivers, each against a real server
node --test browser.test.js    # UI with Postgres, in installed Google Chrome
node --test engines.test.js    # UI with the other databases
node --test demo.test.js       # the in-browser demo on a plain static server
../scripts/package-mac.sh https://db-unkernal.test:8443 && node --test hosted.test.js   # website + helper
```

## Security

- The bridge listens on loopback only and requires a pairing token. It checks `Host` and
  `Origin`, so other websites and DNS rebinding cannot use it.
- Anyone holding the printed link can reach any host and port your machine can.
- The helper app keeps its token in `~/Library/Application Support/db-unkernal/token` so a paired
  website keeps working, and that website keeps it in `localStorage`. Delete the file to unpair.
- A website given with `--site` is fully trusted: whoever controls it can reach your databases
  through the running helper.
- Passwords are saved only with "Remember password". They are encrypted with a non-exportable
  browser key, which keeps them unreadable in storage but does not protect against anyone who can
  use this browser profile, or against another program serving a page on the bridge's address.
- Result rows are not saved. `localStorage` keeps connection details (including CA
  certificates), open tabs, editor text and the last 200 statements, unencrypted. Statements that
  look like they contain a credential are skipped, which is a best-effort check only.
- With TLS off, traffic between the bridge and the database is unencrypted.
- "Read-only session" and the destructive-statement prompt prevent accidents only. For Redis,
  MongoDB, Cassandra and Qdrant the check is made in the browser. Use a restricted database user
  for real protection.
- TLS has been tested with PostgreSQL and MySQL. The other drivers share the same TLS code but
  have not been run against a TLS server.
- TLS does not use SCRAM channel binding.

## Known limits

- Results show values as text, without column types.
- Rows beyond the limit are still transferred, then discarded, so writes are never cancelled.
- Incoming data has no backpressure: a very large result is buffered in the browser.
- Firefox and Safari are untested.
