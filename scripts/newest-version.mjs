// Prints the newest published version of a release line that is old enough for
// `minimumReleaseAge` in pnpm-workspace.yaml.
//
//   node scripts/newest-version.mjs drizzle-1
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const LINES = {
  "prisma-7": { name: "@prisma/client", versions: /^7\.\d+\.\d+$/ },
  "prisma-7-dev": { name: "@prisma/client", versions: /^7\.\d+\.\d+-dev\.\d+$/ },
  "drizzle-0": { name: "drizzle-orm", versions: /^0\.\d+\.\d+$/ },
  "drizzle-1": { name: "drizzle-orm", versions: /^1\.\d+\.\d+(?:-rc\.\d+)?$/ },
};

const line = process.argv[2] ?? "";
if (!Object.hasOwn(LINES, line)) {
  throw new Error(`usage: node scripts/newest-version.mjs ${Object.keys(LINES).join("|")}`);
}
const { name, versions } = LINES[line];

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
const newest = Object.entries(times)
  .map(([version, time]) => ({ version, time: Date.parse(time) }))
  .filter(({ version, time }) => versions.test(version) && time <= newestAllowed)
  .sort((a, b) => a.time - b.time)
  .at(-1);
if (newest === undefined) {
  throw new Error(`${name} has no version for ${line}`);
}
console.log(newest.version);
