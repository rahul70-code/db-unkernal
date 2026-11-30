# Relay guide

## How it works

```
Browser                              Your server                      Database
UI + database driver (WASM) ──HTTPS/WSS──> relay ──TCP──> Postgres, MySQL, …
```

1. The browser loads the app from the relay and you sign in with an access token.
2. You enter database details. The browser opens a WebSocket to the relay naming the host and port.
3. The relay checks the token, the website's origin, the allowlist and the resolved address.
4. It opens a TCP connection and copies bytes both ways.
5. Login, queries and (if enabled) TLS happen in the browser. The relay does not read them.

## A. On your Mac, without Docker

From the project folder:

```sh
./scripts/build-wasm.sh
(cd web && npm install && npm run build)
cargo build
cd dev && npm install && node relay-local.js
```

It prints the address, token and database details. Check that a wrong token is rejected, your
query works, and any other host or port is refused. Each connection is logged in the terminal.

## B. On a Linux VM with Docker (recommended for a real test)

Needs: a VM (2 GB memory or more to build the image), Docker, a DNS name pointing at the VM, and
ports 80 and 443 open. **The Dockerfile has not been built or tested yet.**

1. Add a DNS `A` record, for example `db.example.com`, pointing to the VM's public IP.
2. Put the code on the VM (`git clone https://github.com/rahul70-code/db-unkernal`).
3. Start a throwaway test database on a private Docker network:
   ```sh
   docker network create dbu
   export PGPASS=$(openssl rand -hex 16); echo "database password: $PGPASS"
   docker run -d --name testdb --network dbu -e POSTGRES_PASSWORD="$PGPASS" postgres:17
   ```
4. Build and start the relay:
   ```sh
   docker build -t db-unkernal-relay .
   export DBU_RELAY_TOKENS="me:$(openssl rand -hex 24)"; echo "$DBU_RELAY_TOKENS"
   docker run -d --name relay --restart unless-stopped --network dbu -p 127.0.0.1:8080:8080 \
     -e DBU_PUBLIC_URL=https://db.example.com -e DBU_ALLOW_TARGETS=testdb:5432 \
     -e DBU_RELAY_TOKENS db-unkernal-relay --allow-private
   ```
5. [Install Caddy](https://caddyserver.com/docs/install) for HTTPS, set `/etc/caddy/Caddyfile` to
   ```
   db.example.com {
       reverse_proxy 127.0.0.1:8080
   }
   ```
   and run `sudo systemctl reload caddy`.
6. Open `https://db.example.com`, sign in with the part after `me:`, and connect with host
   `testdb`, port `5432`, user `postgres`, the password from step 3, database `postgres`,
   TLS **Off** (this test database has no TLS, and the traffic stays on the VM).
7. Watch connections with `docker logs -f relay`.

Clean up: `docker rm -f relay testdb && docker network rm dbu`.

## Public mode (anyone, no token)

Read "Public mode" in the README first, including the caveats. On the VM from section B, skip the
test database and tokens:

```sh
docker build -t db-unkernal-relay .
docker run -d --name relay --restart unless-stopped -p 127.0.0.1:8080:8080 \
  -e DBU_PUBLIC_URL=https://db.example.com db-unkernal-relay --public
```

Keep the Caddy setup above. To switch it off: `docker stop relay`.

## Using a real database

List it in `DBU_ALLOW_TARGETS`, allow the VM's IP in its firewall, and set TLS to
**Verify certificate**. Add `--allow-private` only if it is on a private network. Remove the test
database. See the README for limits and what the relay does not protect against.
