// Prints the newest published version of a package that matches a pattern and that is old enough
// for `minimumReleaseAge` in pnpm-workspace.yaml.
//
//   node scripts/newest-version.mjs drizzle-orm '^1\.\d+\.\d+-rc\.\d+$'
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [name, pattern] = process.argv.slice(2);
if (!name || !pattern) {
  throw new Error("usage: node scripts/newest-version.mjs <package> <pattern>");
}

const workspace = readFileSync(
  fileURLToPath(new URL("../pnpm-workspace.yaml", import.meta.url)),
  "utf8",
);
const minutes = Number(/^minimumReleaseAge: (\d+)$/m.exec(workspace)?.[1]);
if (!Number.isSafeInteger(minutes)) {
  throw new Error("pnpm-workspace.yaml has no minimumReleaseAge");
}
// One more hour, because the packages of one release are not published at the same moment.
const newestAllowed = Date.now() - (minutes + 60) * 60_000;

const times = JSON.parse(
  execFileSync("npm", ["view", name, "time", "--json"], { encoding: "utf8" }),
);
const matches = new RegExp(pattern);
const versions = Object.entries(times)
  .map(([version, time]) => [version, Date.parse(time)])
  .filter(([version, time]) => matches.test(version) && time <= newestAllowed)
  .sort((a, b) => a[1] - b[1]);
const newest = versions.at(-1);
if (newest === undefined) {
  throw new Error(`${name} has no version that matches ${pattern}`);
}
console.log(newest[0]);
