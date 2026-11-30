# The relay image. See "Run a private relay" in README.md.
FROM node:24-bookworm-slim AS node

FROM rust:1-bookworm AS build
# clang compiles the C parts of the `ring` crypto crate to WebAssembly.
RUN apt-get update && apt-get install -y --no-install-recommends clang llvm
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
WORKDIR /src
COPY . .
RUN rustup target add wasm32-unknown-unknown \
 && cargo install wasm-bindgen-cli --locked --version \
      "$(awk '/^name = "wasm-bindgen"$/ { getline; gsub(/[^0-9.]/, "", $3); print $3 }' Cargo.lock)"
ENV CC_wasm32_unknown_unknown=clang AR_wasm32_unknown_unknown=llvm-ar
RUN ./scripts/build-wasm.sh \
 && (cd web && npm ci && npm run build) \
 && cargo build --release -p db-unkernal-bridge

FROM debian:bookworm-slim
COPY --from=build /src/target/release/db-unkernal-bridge /usr/local/bin/
COPY --from=build /src/LICENSE /src/web/public/third-party-notices.txt /usr/share/doc/db-unkernal/
USER nobody
EXPOSE 8080
# TLS must be terminated in front of this container.
ENTRYPOINT ["/bin/sh", "-c", "exec db-unkernal-bridge --relay --behind-tls-proxy --listen 0.0.0.0:${PORT:-8080} --public-url \"$DBU_PUBLIC_URL\" \"$@\"", "--"]
