# db-unkernal

Query databases from the browser. The database protocol, login and TLS run in the browser as
Rust compiled to WebAssembly. A small local bridge forwards bytes, because browsers cannot open
TCP connections.

```
Browser (UI + Web Worker/WASM) ──WebSocket──> bridge on 127.0.0.1 ──TCP──> database
```

**Status:** Postgres works. MySQL, Redis, MongoDB, Cassandra, vector databases and relay mode
are planned; see [PLAN.md](PLAN.md). The project does not use any unkernel code.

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

## Test

```sh
cargo test                         # bridge access checks
(cd web && npm test)               # export and destructive-statement helpers
cargo build                        # the two tests below use target/debug
(cd dev && node --test e2e.test.js)      # WASM driver → bridge → Postgres
(cd dev && node --test browser.test.js)  # UI in installed Google Chrome
```

## Security

- The bridge listens on loopback only and requires a pairing token. It checks `Host` and
  `Origin`, so other websites and DNS rebinding cannot use it.
- Anyone holding the printed link can reach any host and port your machine can.
- Passwords are saved only with "Remember password". They are encrypted with a non-exportable
  browser key, which keeps them unreadable in storage but does not protect against anyone who can
  use this browser profile, or against another program serving a page on the bridge's address.
- Result rows are not saved. `localStorage` keeps connection details (including CA
  certificates), open tabs, editor text and the last 200 statements, unencrypted. Statements that
  look like they contain a credential are skipped, which is a best-effort check only.
- With TLS off, traffic between the bridge and the database is unencrypted.
- "Read-only session" and the destructive-statement prompt prevent accidents only. Use a
  restricted database user for real protection.
- TLS does not use SCRAM channel binding.

## Known limits

- The UI must be loaded from the bridge; a separately hosted copy is not supported yet.
- Results show values as Postgres text, without column types.
- Rows beyond the limit are still transferred, then discarded, so writes are never cancelled.
- Incoming data has no backpressure: a very large result is buffered in the browser.
- pgvector, Firefox and Safari are untested.
