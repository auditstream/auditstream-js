// Writes through every adapter to a real PostgreSQL with the engine migration, and compares the
// recorded actors. Runs on Node.js, Bun and Deno; see "smoke-runtimes" in .github/workflows/ci.yml.
// Needs a build, the Prisma client (`pnpm smoke:generate`) and DATABASE_URL (a superuser).
import process from "node:process";
import { run as drizzle } from "../packages/drizzle/smoke/database/database.mjs";
import { withDatabase } from "../packages/node/smoke/database/harness.mjs";
import { run as prisma } from "../packages/prisma/smoke/database/database.mjs";

const runtime =
  process.versions.bun !== undefined
    ? `Bun ${process.versions.bun}`
    : globalThis.Deno !== undefined
      ? `Deno ${globalThis.Deno.version.deno}`
      : `Node.js ${process.versions.node}`;
const url = process.env.DATABASE_URL;
if (!url) {
  throw new Error("DATABASE_URL is not set");
}
await withDatabase(url, async (urls) => {
  await drizzle(urls);
  await prisma(urls);
});
console.log(`\nDatabase smoke tests passed on ${runtime}.`);
process.exit(0);
