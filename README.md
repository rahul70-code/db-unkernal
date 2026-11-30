# db-unkernal

Query databases from the browser. The database protocols, logins and TLS run in the browser as
Rust compiled to WebAssembly. A small local bridge forwards bytes, because browsers cannot open
TCP connections.

```
Browser (UI + Web Worker/WASM) ──WebSocket──> bridge on 127.0.0.1 ──TCP──> database
```

![The db-unkernal workbench: table cards, SQL editor and results](docs/screenshots/workbench.png)

| Connect to your database | Console with `\d` and history |
|---|---|
| ![The connect screen](docs/screenshots/connect.png) | ![The console showing a table description and a query](docs/screenshots/console.png) |

<sub>Screenshots use the built-in demo data. Regenerate them with `node dev/screenshots.js`.</sub>

## Try it without a database

**Try in browser** on the connect screen starts real Postgres inside the tab
([PGlite](https://pglite.dev)) with generated Instagram-like sample data. It needs no bridge, so
`web/dist` can be served by any static host (`_headers` carries the security headers for
Cloudflare Pages). Changes are lost when the page closes. The demo adds about 16 MB, downloaded
only when first used, and it cannot cancel a running query.

## Quick start

With [Node.js](https://nodejs.org) 18 or newer, on macOS or Linux:

```sh
npx db-unkernal@latest
```

It opens the app in your browser. Keep the terminal open while you use it; Ctrl+C stops it. Your
database traffic goes from the helper on your computer to the database. The link it prints is
private. Add `--port 7500` if port 7432 is busy. Windows is not available from npm yet. Run so far
on an Apple Silicon Mac only.

## Mac app (Apple Silicon, no terminal)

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

## Run a private relay

A relay is the bridge on a server, so your users open one web address and install nothing. It can
only reach databases that server can reach.

```sh
db-unkernal-bridge --new-token          # once per user
export DBU_RELAY_TOKENS="sam:<token>,kim:<token>"
db-unkernal-bridge --relay --public-url https://db.example.com \
  --allow-target mydb.postgres.database.azure.com:5432
```

It listens on `127.0.0.1:8080`; put an HTTPS proxy in front, for example Caddy:
`db.example.com { reverse_proxy 127.0.0.1:8080 }`. The proxy must pass the `Host` header through
and allow WebSockets.

| Option | Meaning |
|---|---|
| `--allow-target host:port` | A permitted database; repeat it. `*.domain:port` covers subdomains. Also `DBU_ALLOW_TARGETS`, comma separated |
| `--allow-private` | Allow listed databases on private networks (needed for on-premises) |
| `--listen`, `--behind-tls-proxy` | Listen beyond this machine; the flag confirms HTTPS is handled in front |
| `--max-per-user`, `--max-connections`, `--max-per-minute`, `--idle-minutes` | Limits (20, 200, 60, 30) |

### Public mode

`--relay --public` lets **anyone** use the relay with no token or install:

```sh
db-unkernal-bridge --relay --public --public-url https://db.example.com
```

Built in: public addresses only (never loopback, private or metadata addresses); database ports
only (5432, 5433, 6432, 3306, 6379, 6380, 9042, 27017, 6333, plus `--allow-port`); per visitor,
5 open connections, 20 attempts a minute and 5 different databases an hour; connections end after
an hour, 10 idle minutes or 200 MB; passes tied to the visitor's address; unencrypted TLS "Off" is
not offered; and a log of visitor address, destination and byte counts. `--block-host` refuses a
host name. To switch it off, stop the process.

**Caveats. You are the operator.**

- These limits slow abuse, they do not prevent it. A script can obtain a pass, and someone with many
  addresses can get around per-visitor limits. There is no human check.
- People could use it to try passwords against other people's databases. Expect to handle abuse
  reports, check that your hosting provider allows this, and publish a privacy notice and terms.
- The TLS requirement is applied by the web page only; a custom client can send unencrypted traffic.
- It cannot reach databases on a visitor's computer, private network or VPN.
- Behind your HTTPS proxy, the visitor address is the last `X-Forwarded-For` entry, so the proxy
  must be the only way in. A CDN in front of the proxy would make all visitors look alike.

### Docker

With Docker (**the image has not been built or tested yet**; add `--public` at the end for public mode):

```sh
docker build -t db-unkernal-relay .
docker run -p 127.0.0.1:8080:8080 -e DBU_PUBLIC_URL=https://db.example.com \
  -e DBU_RELAY_TOKENS -e DBU_ALLOW_TARGETS db-unkernal-relay
```

**What protects it:** an access token per user; the allowlist; loopback, link-local and cloud
metadata addresses are always refused, and private ones unless you allow them; the checked address
is the one connected to; limits; and a log line for every connection with the user, target and
byte counts (never queries or passwords).

**What it does not do:** no single sign-on, no token expiry (change `DBU_RELAY_TOKENS` and restart
to revoke), and no limit on failed sign-ins beyond the tokens being too long to guess. With
database TLS off, the relay and the network beyond it can read passwords and data. Users must
trust whoever runs it, since it also serves the app. Private mode is not meant to be open to the public; see below for that.

## Databases

| Database | You type | Cards show | Cancel | Not supported yet |
|---|---|---|---|---|
| PostgreSQL (and pgvector) | SQL | tables | yes | SCRAM channel binding; pgvector is untested |
| MySQL | SQL | tables | yes | login without TLS before the server has cached it; MariaDB is untested |
| Redis | commands, one per line | key groups (first 500 keys) | no | Cluster, pub/sub, blocking commands |
| MongoDB | `db.coll.find({...})` or a command document, strict JSON | collections | no | `mongodb+srv://`, replica set discovery |
| Cassandra | CQL | tables | no | multi-node routing; ScyllaDB is untested |
| Qdrant | `METHOD /path` then a JSON body | collections | no | other vector databases are untested |

Every driver talks to one server address. See [PLAN.md](PLAN.md). The project does not use any unkernel code.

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
node --test mtls.test.js       # client certificates against a Postgres that requires one
node --test demo.test.js       # the in-browser demo on a plain static server
node --test relay.test.js      # private relay (needs a private network address)
node --test public.test.js     # public relay (same requirement)
../scripts/package-mac.sh https://db-unkernal.test:8443 && node --test hosted.test.js   # website + helper
```

## Security

- Run locally (the default), the bridge listens on loopback only and requires a pairing token. It checks `Host` and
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
- Client certificates (mutual TLS) need TLS set to Verify and an unencrypted PEM key. The key is
  kept in memory, or encrypted like a password if you choose to remember it. Tested with
  PostgreSQL only; it does not add certificate-only logins such as MongoDB's `MONGODB-X509`.
- TLS does not use SCRAM channel binding.

## Known limits

- Results show values as text, without column types.
- Rows beyond the limit are still transferred, then discarded, so writes are never cancelled.
- Incoming data has no backpressure: a very large result is buffered in the browser.
- Firefox and Safari are untested.

## Inspiration: unkernel

[unkernel](https://unkernel.dev) by Pooya Parsa runs a real Linux kernel, compiled to
WebAssembly, inside a browser tab. Seeing that is what led to db-unkernal.

The two are separate projects. db-unkernal compiles only database drivers to WebAssembly, not an
operating system, and uses none of unkernel's code. Source:
[pithings/unkernel](https://github.com/pithings/unkernel).

![unkernel booted into Debian in a browser tab](docs/screenshots/unkernel.png)

<sub>Screenshot of unkernel.dev, which belongs to the unkernel project.</sub>

## License

MIT, see [LICENSE](LICENSE). Not affiliated with the unkernel project, and it uses no unkernel code.
Bundled dependencies keep their own licenses, listed in
[third-party-notices.txt](web/public/third-party-notices.txt), which ships with every download.
Regenerate it with `node scripts/notices.mjs` after changing dependencies.
