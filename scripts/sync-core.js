// Copy the shared core into every server file.   Run: npm run sync
//
// The region between the marker lines of core/mcp-core.js replaces the region
// between the same marker lines of each servers/<name>/*.js. With --check
// nothing is written: the exit code says whether every copy is current (the
// test suite makes the same comparison through coreCopies()).

import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REGION = /^\/\/ >>> mcp-core[^\n]*\n[\s\S]*?^\/\/ <<< mcp-core <<<$/m;

export function coreRegion() {
  const match = REGION.exec(readFileSync(join(ROOT, "core/mcp-core.js"), "utf8"));
  if (!match) throw new Error("core/mcp-core.js has no mcp-core region");
  return match[0];
}

// Every server file that carries a core region: [{ file, text, region }].
export function coreCopies() {
  const copies = [];
  for (const dir of readdirSync(join(ROOT, "servers"), { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    for (const name of readdirSync(join(ROOT, "servers", dir.name))) {
      if (!name.endsWith(".js") || name.endsWith(".test.js")) continue;
      const file = join(ROOT, "servers", dir.name, name);
      const text = readFileSync(file, "utf8");
      const match = REGION.exec(text);
      if (match) copies.push({ file: relative(ROOT, file), text, region: match[0] });
    }
  }
  return copies;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const check = process.argv.includes("--check");
  const region = coreRegion();
  let stale = 0;
  for (const copy of coreCopies()) {
    if (copy.region === region) continue;
    stale++;
    if (check) {
      console.error("stale core copy: " + copy.file);
    } else {
      // A function as replacement: "$" in the core must not be read as a pattern.
      writeFileSync(join(ROOT, copy.file), copy.text.replace(REGION, () => region));
      console.log("updated " + copy.file);
    }
  }
  if (check && stale) process.exit(1);
  if (!stale) console.log("every core copy is current");
}
