// Usage: node npm/make-packages.mjs <binaries-dir> <out-dir> [--allow-missing]
// Expects <binaries-dir>/<platform>/db-unkernal-bridge[.exe]
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [binaries, out, flag] = process.argv.slice(2);
if (!binaries || !out) throw new Error("usage: make-packages.mjs <binaries-dir> <out-dir> [--allow-missing]");

const here = fileURLToPath(new URL(".", import.meta.url));
const version = readFileSync(join(here, "../Cargo.toml"), "utf8").match(/^version = "(.+)"/m)[1];
// "win32-x64" is left out until npm lifts its spam block on db-unkernal-win32-x64.
const platforms = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"];
const common = {
  version,
  license: "MIT",
  repository: { type: "git", url: "git+https://github.com/rahul70-code/db-unkernal.git" },
  homepage: "https://github.com/rahul70-code/db-unkernal#readme",
};

function write(folder, manifest) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  const license = join(here, "../LICENSE");
  if (existsSync(license)) copyFileSync(license, join(folder, "LICENSE"));
  copyFileSync(join(here, "../web/public/third-party-notices.txt"), join(folder, "THIRD_PARTY_NOTICES.txt"));
}

for (const platform of platforms) {
  const [os, cpu] = platform.split("-");
  const exe = os === "win32" ? "db-unkernal-bridge.exe" : "db-unkernal-bridge";
  const source = join(binaries, platform, exe);
  if (!existsSync(source)) {
    if (flag === "--allow-missing") continue;
    throw new Error(`missing ${source}`);
  }
  const folder = join(out, `db-unkernal-${platform}`);
  write(folder, { name: `db-unkernal-${platform}`, ...common, os: [os], cpu: [cpu], files: ["bin", "THIRD_PARTY_NOTICES.txt"] });
  mkdirSync(join(folder, "bin"), { recursive: true });
  copyFileSync(source, join(folder, "bin", exe));
  chmodSync(join(folder, "bin", exe), 0o755); // CI artifacts lose the executable bit
}

const main = join(out, "db-unkernal");
write(main, {
  name: "db-unkernal",
  description: "Query your databases from the browser",
  ...common,
  bin: { "db-unkernal": "cli.js" },
  files: ["cli.js", "THIRD_PARTY_NOTICES.txt"],
  engines: { node: ">=18" },
  optionalDependencies: Object.fromEntries(platforms.map((p) => [`db-unkernal-${p}`, version])),
});
copyFileSync(join(here, "cli.js"), join(main, "cli.js"));
writeFileSync(join(main, "README.md"), "# db-unkernal\n\nQuery your databases from the browser.\n\n```sh\nnpx db-unkernal@latest\n```\n\nFor macOS and Linux. Keep the terminal open while you use it. Ctrl+C stops it.\n\nSource, security notes and limits: https://github.com/rahul70-code/db-unkernal\n");
console.log(`packages for ${version} written to ${out}`);
