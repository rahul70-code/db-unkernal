// Writes web/public/third-party-notices.txt: the licenses of everything bundled in a release.
// Run after changing dependencies (needs `npm install` in web/ and the Cargo registry).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const LICENSE_FILE = /^(licen[cs]e|copying|notice|copyright|unlicense)/i;

function texts(folder) {
  return readdirSync(folder)
    .filter((f) => LICENSE_FILE.test(f) && statSync(join(folder, f)).isFile())
    .sort()
    .map((f) => readFileSync(join(folder, f), "utf8").replace(/\r\n/g, "\n").trim());
}

// Rust: every crate reachable through normal (not dev or build) dependencies.
function crates() {
  const m = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked"], { cwd: root, maxBuffer: 1 << 28 }));
  const packages = new Map(m.packages.map((p) => [p.id, p]));
  const nodes = new Map(m.resolve.nodes.map((n) => [n.id, n]));
  const own = new Set(m.workspace_members);
  const seen = new Set();
  const todo = [...own];
  while (todo.length) {
    for (const dep of nodes.get(todo.pop()).deps) {
      if (dep.dep_kinds.some((k) => k.kind === null) && !seen.has(dep.pkg)) {
        seen.add(dep.pkg);
        todo.push(dep.pkg);
      }
    }
  }
  return [...seen].filter((id) => !own.has(id)).map((id) => {
    const p = packages.get(id);
    return { name: p.name, version: p.version, license: p.license, source: p.repository, texts: texts(dirname(p.manifest_path)) };
  });
}

// JavaScript: the web app's production dependencies and theirs.
function modules() {
  const web = join(root, "web");
  const found = new Map();
  const visit = (name, from) => {
    let folder = from;
    while (!existsSync(join(folder, "node_modules", name, "package.json"))) {
      if (folder === dirname(folder)) return; // an optional peer that is not installed
      folder = dirname(folder);
    }
    const at = join(folder, "node_modules", name);
    const p = JSON.parse(readFileSync(join(at, "package.json"), "utf8"));
    const key = `${p.name}@${p.version}`;
    if (found.has(key)) return;
    found.set(key, { name: p.name, version: p.version, license: p.license, source: p.repository?.url ?? p.repository, texts: texts(at) });
    for (const dep of Object.keys({ ...p.dependencies, ...p.peerDependencies })) visit(dep, at);
  };
  for (const name of Object.keys(JSON.parse(readFileSync(join(web, "package.json"), "utf8")).dependencies)) visit(name, web);
  return [...found.values()];
}

// PGlite (the in-browser demo) is PostgreSQL compiled to WebAssembly; its package does not carry this text.
const POSTGRESQL = `PostgreSQL Database Management System
(formerly known as Postgres, then as Postgres95)

Portions Copyright (c) 1996-2026, PostgreSQL Global Development Group
Portions Copyright (c) 1994, The Regents of the University of California

Permission to use, copy, modify, and distribute this software and its documentation for any purpose,
without fee, and without a written agreement is hereby granted, provided that the above copyright
notice and this paragraph and the following two paragraphs appear in all copies.

IN NO EVENT SHALL THE UNIVERSITY OF CALIFORNIA BE LIABLE TO ANY PARTY FOR DIRECT, INDIRECT, SPECIAL,
INCIDENTAL, OR CONSEQUENTIAL DAMAGES, INCLUDING LOST PROFITS, ARISING OUT OF THE USE OF THIS SOFTWARE
AND ITS DOCUMENTATION, EVEN IF THE UNIVERSITY OF CALIFORNIA HAS BEEN ADVISED OF THE POSSIBILITY OF
SUCH DAMAGE.

THE UNIVERSITY OF CALIFORNIA SPECIFICALLY DISCLAIMS ANY WARRANTIES, INCLUDING, BUT NOT LIMITED TO,
THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE. THE SOFTWARE PROVIDED
HEREUNDER IS ON AN "AS IS" BASIS, AND THE UNIVERSITY OF CALIFORNIA HAS NO OBLIGATIONS TO PROVIDE
MAINTENANCE, SUPPORT, UPDATES, ENHANCEMENTS, OR MODIFICATIONS.`;

const all = [...crates(), ...modules()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
// Identical texts are printed once, listing every package they cover.
const byText = new Map();
const without = [];
for (const p of all) {
  if (!p.texts.length) without.push(p);
  for (const text of p.texts) byText.set(text, [...(byText.get(text) ?? []), `${p.name} ${p.version}`]);
}
const line = "=".repeat(80);
let out = `Third-party notices for db-unkernal

db-unkernal itself is MIT licensed (see LICENSE). Its releases include the software below, which keeps
its own licenses. The list covers all platforms, so a given download may not contain every entry.
Programs built with Rust also include the Rust standard library (MIT OR Apache-2.0).

${line}
Packages
${line}
${all.map((p) => `${p.name} ${p.version} — ${p.license ?? "see text"}${p.source ? ` — ${p.source}` : ""}`).join("\n")}
`;
if (without.length) {
  out += `
No license file is shipped inside these packages; they are offered under the license named:
${without.map((p) => `  ${p.name} ${p.version}: ${p.license}`).join("\n")}
`;
}
out += `\n${line}\nPostgreSQL (inside @electric-sql/pglite)\n${line}\n${POSTGRESQL}\n`;
for (const [text, names] of byText) out += `\n${line}\nApplies to: ${[...new Set(names)].join(", ")}\n${line}\n${text}\n`;

writeFileSync(join(root, "web/public/third-party-notices.txt"), out);
console.log(`${all.length} packages, ${byText.size} distinct license texts, ${without.length} without a file, ${(out.length / 1024).toFixed(0)} KB`);
