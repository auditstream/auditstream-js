// Shared by the database smoke tests that scripts/smoke-database.mjs runs on Node.js, Bun and
// Deno. Uses only what the three runtimes have in common.
import { readFileSync } from "node:fs";
import { audit } from "@auditstream/node";
import pg from "pg";

const MIGRATION_SQL = readFileSync(
  new URL("../../test/integration/fixtures/engine.sql", import.meta.url),
  "utf8",
);

const CONCURRENT = 40;
/** Smaller than the number of concurrent requests, so that checkouts queue. */
export const POOL_SIZE = 3;

const user = (id) => ({ type: "user", id });

async function connect(url) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

/** Creates a database with the engine migration and calls `fn` with its two URLs. */
export async function withDatabase(adminUrl, fn) {
  const name = `auditstream_smoke_${Date.now()}`;
  const server = await connect(adminUrl);
  try {
    await server.query(
      "DO $$ BEGIN CREATE ROLE app_user LOGIN PASSWORD 'app'; EXCEPTION WHEN duplicate_object THEN END $$",
    );
    await server.query("ALTER ROLE app_user PASSWORD 'app'");
    await server.query(`CREATE DATABASE ${name}`);
    const admin = new URL(adminUrl);
    admin.pathname = `/${name}`;
    const app = new URL(admin);
    app.username = "app_user";
    app.password = "app";
    const setup = await connect(admin.href);
    try {
      await setup.query(
        `CREATE TABLE invoice (id int PRIMARY KEY, status text, total numeric, password_hash text);
         CREATE TABLE line_item (id int PRIMARY KEY, invoice_id int REFERENCES invoice(id) ON DELETE CASCADE, qty int);
         GRANT SELECT, INSERT, UPDATE, DELETE ON invoice, line_item TO app_user`,
      );
      await setup.query(MIGRATION_SQL);
    } finally {
      await setup.end();
    }
    return await fn({ adminUrl: admin.href, appUrl: app.href });
  } finally {
    await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await server.end();
  }
}

/**
 * Runs the same writes through a writer and compares the actors that the triggers recorded.
 *
 * `open(appUrl)` returns `{ insert(id), update(id), transaction(ids), close() }`.
 * `transactionSource` is the expected `actor_source` of writes in `transaction()`.
 */
export async function checkWriter(urls, label, open, transactionSource = "comment") {
  const admin = await connect(urls.adminUrl);
  let writer;
  try {
    await admin.query("TRUNCATE invoice CASCADE");
    await admin.query(
      "INSERT INTO invoice (id, status) SELECT n, 'open' FROM generate_series(100, 199) n",
    );
    await admin.query("TRUNCATE auditstream.changes");
    writer = await open(urls.appUrl);

    const expected = [];
    const write = async (actor, op, ids, source, fn) => {
      for (const id of ids) {
        expected.push(`${op} ${id} ${actor ?? "-"} ${actor === undefined ? "-" : source}`);
      }
      await (actor === undefined ? fn() : audit.as(user(actor), fn));
    };
    await write(undefined, "INSERT", [1], "comment", () => writer.insert(1));
    await write("alice", "INSERT", [2], "comment", () => writer.insert(2));
    await write("bob", "UPDATE", [2], "comment", () => writer.update(2));
    await write("carol", "UPDATE", [100, 101], transactionSource, () =>
      writer.transaction([100, 101]),
    );
    await Promise.all(
      Array.from({ length: CONCURRENT }, async (_, index) => {
        const id = 110 + index * 2;
        // Every fourth write has no actor.
        const actor = index % 4 === 3 ? undefined : `usr_${index}`;
        await new Promise((resolve) => setTimeout(resolve, index % 5));
        await (index % 2 === 0
          ? write(actor, "UPDATE", [id, id + 1], transactionSource, () =>
              writer.transaction([id, id + 1]),
            )
          : write(actor, "UPDATE", [id], "comment", () => writer.update(id)));
      }),
    );

    const { rows } = await admin.query(
      `SELECT op || ' ' || (record_id->>'id') || ' ' || coalesce(actor->>'id', '-') || ' '
              || coalesce(actor_source, '-') AS event
         FROM auditstream.changes WHERE table_name = 'invoice'`,
    );
    const actual = rows.map((row) => row.event).sort();
    expected.sort();
    const missing = expected.filter((event) => !actual.includes(event));
    const unexpected = actual.filter((event) => !expected.includes(event));
    if (actual.length !== expected.length || missing.length > 0 || unexpected.length > 0) {
      throw new Error(
        `${label}: ${actual.length} events instead of ${expected.length}; missing ${JSON.stringify(missing.slice(0, 5))}, unexpected ${JSON.stringify(unexpected.slice(0, 5))}`,
      );
    }
    console.log(`ok: ${label} (${actual.length} events)`);
  } finally {
    await writer?.close();
    await admin.end();
  }
}
