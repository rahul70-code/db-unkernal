#!/bin/sh
# Builds the Rust drivers into web/src/pkg.
set -eu
cd "$(dirname "$0")/.."
if [ -x "$PWD/.toolchain/wasi-sdk/bin/clang" ]; then
  export CC_wasm32_unknown_unknown="$PWD/.toolchain/wasi-sdk/bin/clang"
  export AR_wasm32_unknown_unknown="$PWD/.toolchain/wasi-sdk/bin/llvm-ar"
fi
cargo build -p dbu-wasm --target wasm32-unknown-unknown --release
wasm-bindgen --target web --out-dir web/src/pkg target/wasm32-unknown-unknown/release/dbu_wasm.wasm
