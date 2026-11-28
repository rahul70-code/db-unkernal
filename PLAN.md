# db-unkernal: browser database workbench (WASM)

**First pass after approval:** milestone 0 (spike), then milestone 1 if the spike passes.

## Context
You want people to open a browser, connect to a local or live database, and start querying, in the spirit of unkernel.dev (real software running client-side in WASM). The databases are Postgres, MySQL, Redis, MongoDB, Cassandra and vector DBs. It is open source and free, with no accounts or backend.

Your decisions: local bridge plus optional self-hostable relay; native query UI first and an unkernel terminal later; all database families in v1.

**Key constraint:** browsers cannot open raw TCP sockets, and WASM does not change that. A small program must forward bytes between a WebSocket and the database.

## Architecture
```
Browser: React UI ── Web Worker (Rust→WASM: protocols, auth, TLS)
                              │ WebSocket (1 per DB connection)
                      dbtab-bridge (Rust binary; moves bytes only)
                              │ TCP
                          Database
```
- Database protocol, authentication and TLS run in WASM. With TLS on, a relay sees only ciphertext and never sees passwords.
- The same binary has two modes: `local` (default) and `relay`.
- The bridge also serves the UI at `http://127.0.0.1:<port>`. This works offline and avoids browser blocks on HTTPS pages reaching localhost. A static hosted copy of the UI is optional; Chrome shows a Local Network Access prompt there, and Safari behaviour is unverified.

## Repository layout (new, `~/dbtab`)
| Path | Contents |
|---|---|
| `crates/core` | `Driver` trait (connect, execute, cancel, introspect), common result and value model, errors |
| `crates/transport` | WebSocket as `AsyncRead`/`AsyncWrite`, TLS via `rustls` |
| `crates/drivers/{postgres,mysql,redis,mongodb,cassandra,vector}` | one crate each |
| `crates/wasm` | `wasm-bindgen` API used by the Web Worker |
| `crates/bridge` | `tokio` + `axum`, embeds the built UI |
| `web/` | Vite, React, TypeScript, CodeMirror editor, virtualized result grid |
| `dev/compose.yml` | test databases |

## Drivers
Candidate libraries. Their browser WASM support must be proven in milestone 0.

| Database | Approach | Main risk |
|---|---|---|
| Postgres, pgvector | `tokio-postgres` with `connect_raw` | low |
| Redis | `redis-protocol` codec, own session layer | low |
| MySQL | `mysql_common`, own handshake and auth | `caching_sha2_password`, C dependencies |
| Cassandra | `scylla-cql` or `cassandra-protocol` frames | node discovery, type decoding |
| MongoDB | `bson` plus own `OP_MSG` and SCRAM (official driver won't run in a browser) | Atlas SRV lookup needs a bridge DNS endpoint; replica sets |
| Qdrant, Chroma, Weaviate | HTTP/1.1 over the same tunnel | per-product APIs |

## Security (required from the first bridge release)
**Local mode**
- Bind to loopback only.
- Require a random pairing token, passed in the URL fragment when the bridge opens the browser.
- Check `Origin` and `Host` on every request, so other websites and DNS rebinding cannot use the bridge.

**Relay mode**
- Require authentication and TLS.
- Block loopback, private, link-local and cloud metadata addresses, checking the resolved IP and connecting to that same IP.
- Use a port allowlist, rate limits and connection caps.
- Ship no public default relay.

**Browser**
- Do not save passwords by default. If saved, encrypt them with a passphrase (WebCrypto).
- Set a strict CSP, render all database values as text, and load no third-party scripts.
- Connections default to read-only where the database can enforce it. Confirm destructive commands.

## Milestones
Each one ends usable. All of 1–5 make up v1.

0. **Spike:** install the `wasm32-unknown-unknown` target and `wasm-pack`; run `SELECT 1` against Postgres with TLS from a browser through a minimal bridge. Check that every candidate library compiles to WASM. If this fails, stop and revisit running drivers natively in the bridge.
1. **Foundation + Postgres:** bridge with local-mode security, connection manager, editor, schema tree, result grid with streaming, cancel and row limit, CSV/JSON export, pgvector.
2. **MySQL and Redis:** Redis gets a command console and a key browser using `SCAN`.
3. **MongoDB and Cassandra:** document tree view, keyspace browser, paging.
4. **Vector DBs:** Qdrant, then Chroma and Weaviate; collection browser and similarity search.
5. **Release:** relay mode, bridge binaries for macOS, Linux and Windows, one-line install, README with threat model.
6. **Later:** unkernel-powered CLI tab (`psql`, `redis-cli`). It needs a recent browser (JSPI) and guest networking through the bridge, which is not yet verified. unkernel's kernel is GPL-2.0, so check licensing before bundling.

## Verification
- `dev/compose.yml` runs each database, with TLS and password auth variants. Docker is not installed on this Mac, so install Docker Desktop, OrbStack or Colima first.
- Driver integration tests run natively over TCP and again as WASM in a headless browser through the bridge.
- Playwright end to end: connect, introspect, query, cancel, export, for each database.
- Security tests: wrong `Origin`, `Host` or token is rejected; the relay refuses private and metadata targets, including by DNS name.
- Manual check in Chrome, Firefox and Safari, using both the bridge-served and hosted UI.

## Needs your machine
Rust 1.100 and Node 20 are installed. Still needed: the wasm target, `wasm-pack`, Docker or similar, and possibly a newer Node for the current Vite.
