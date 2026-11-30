#!/usr/bin/env node
// Starts the prebuilt helper that matches this computer.
const { spawn } = require("node:child_process");

const platform = `${process.platform}-${process.arch}`;
const exe = process.platform === "win32" ? "db-unkernal-bridge.exe" : "db-unkernal-bridge";

let binary;
try {
  binary = require.resolve(`db-unkernal-${platform}/bin/${exe}`);
} catch {
  console.error(
    `db-unkernal: no helper installed for ${platform}.\n` +
      "If your platform is supported, reinstall without --omit=optional or --no-optional.",
  );
  process.exit(1);
}

// Keep the same token between runs, so running the command again reopens the page.
const args = ["--remember-token", ...process.argv.slice(2).filter((a) => a !== "--remember-token")];
const child = spawn(binary, args, { stdio: "inherit" });

// Wait for the helper to exit rather than leaving it behind.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("error", (e) => {
  console.error(`db-unkernal: could not start the helper: ${e.message}`);
  process.exit(1);
});
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
