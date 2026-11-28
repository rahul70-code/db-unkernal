#!/bin/sh
# Downloads a clang that can compile C to WASM (needed by the `ring` crypto crate).
# Installed inside the repository only. macOS arm64; elsewhere install LLVM yourself.
set -eu
cd "$(dirname "$0")/.."
VERSION=34.0
FILE=wasi-sdk-$VERSION-arm64-macos.tar.gz
SHA256=9c59398106b417f8f14913380fdf0097a8cc0ff4af9eb3ce0065a859e88d49e9
[ -x .toolchain/wasi-sdk/bin/clang ] && exit 0
mkdir -p .toolchain/wasi-sdk
curl -fSL -o ".toolchain/$FILE" "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-34/$FILE"
echo "$SHA256  .toolchain/$FILE" | shasum -a 256 -c -
tar -xzf ".toolchain/$FILE" -C .toolchain/wasi-sdk --strip-components=1
rm ".toolchain/$FILE"
