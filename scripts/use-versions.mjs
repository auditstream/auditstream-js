// Replaces versions in the catalog of pnpm-workspace.yaml, for CI jobs that test other versions
// than the pinned ones. Run `pnpm install --no-frozen-lockfile` afterwards.
//
//   node scripts/use-versions.mjs drizzle-orm=0.45.2 drizzle-orm-v1=npm:drizzle-orm@1.0.0-rc.1
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const WORKSPACE = fileURLToPath(new URL("../pnpm-workspace.yaml", import.meta.url));
const VERSION = /^(?:npm:[a-z0-9@/._-]+@)?[0-9][0-9a-z.+-]*$/;

let text = readFileSync(WORKSPACE, "utf8");
const catalogStart = text.search(/^catalog:$/m);
if (catalogStart === -1 || process.argv.length < 3) {
  throw new Error("usage: node scripts/use-versions.mjs <package>=<version> ...");
}
for (const argument of process.argv.slice(2)) {
  const separator = argument.indexOf("=");
  const name = argument.slice(0, separator);
  const version = argument.slice(separator + 1);
  if (separator < 1 || !VERSION.test(version)) {
    throw new Error(`"${argument}" is not <package>=<version>`);
  }
  const entry = text.indexOf(`\n  "${name}": "`, catalogStart);
  if (entry === -1) {
    throw new Error(`${name} is not in the catalog`);
  }
  const end = text.indexOf("\n", entry + 1);
  text = `${text.slice(0, entry)}\n  "${name}": "${version}"${text.slice(end)}`;
  console.log(`${name} ${version}`);
}
writeFileSync(WORKSPACE, text);
