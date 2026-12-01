// Run by scripts/smoke-database.mjs on Node.js, Bun and Deno.
import { auditComment } from "@auditstream/drizzle";
import { audit } from "@auditstream/node";
import { wrapPgPool } from "@auditstream/node/pg";
import { wrapPostgresJs } from "@auditstream/node/postgres-js";
import { eq as eq045 } from "drizzle-orm";
import { drizzle as pg045 } from "drizzle-orm/node-postgres";
import { integer as integer045, pgTable as pgTable045, text as text045 } from "drizzle-orm/pg-core";
import { drizzle as postgresJs045 } from "drizzle-orm/postgres-js";
import { eq as eqV1 } from "drizzle-orm-v1";
import { drizzle as pgV1 } from "drizzle-orm-v1/node-postgres";
import { integer as integerV1, pgTable as pgTableV1, text as textV1 } from "drizzle-orm-v1/pg-core";
import { drizzle as postgresJsV1 } from "drizzle-orm-v1/postgres-js";
import pg from "pg";
import postgres from "postgres";
import { checkWriter, POOL_SIZE } from "../../../node/smoke/database/harness.mjs";

const invoice045 = pgTable045("invoice", {
  id: integer045("id").primaryKey(),
  status: text045("status"),
});
const invoiceV1 = pgTableV1("invoice", {
  id: integerV1("id").primaryKey(),
  status: textV1("status"),
});

const pgPool = (url) => new pg.Pool({ connectionString: url, max: POOL_SIZE });
const postgresClient = (url) => postgres(url, { max: POOL_SIZE, onnotice: () => {} });

function drizzleWriter(db, table, eq, close, comment = (query) => query) {
  const update = (on, id) =>
    comment(on.update(table).set({ status: "paid" }).where(eq(table.id, id)));
  return {
    insert: async (id) => await comment(db.insert(table).values({ id, status: "new" })),
    update: async (id) => await update(db, id),
    transaction: (ids) =>
      db.transaction(async (tx) => {
        for (const id of ids) {
          await update(tx, id);
        }
      }),
    close,
  };
}

export async function run(urls) {
  await checkWriter(urls, "wrapPgPool() on pg", (url) => {
    const pool = wrapPgPool(pgPool(url));
    return {
      insert: (id) => pool.query("INSERT INTO invoice (id) VALUES ($1)", [id]),
      update: (id) => pool.query("UPDATE invoice SET status = 'paid' WHERE id = $1", [id]),
      transaction: async (ids) => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          for (const id of ids) {
            await client.query("UPDATE invoice SET status = 'paid' WHERE id = $1", [id]);
          }
          await client.query("COMMIT");
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  });
  await checkWriter(urls, "wrapPostgresJs() on postgres.js", (url) => {
    const sql = wrapPostgresJs(postgresClient(url));
    const update = (on, id) => on.unsafe("UPDATE invoice SET status = 'paid' WHERE id = $1", [id]);
    return {
      insert: (id) => sql.unsafe("INSERT INTO invoice (id) VALUES ($1)", [id]),
      update: (id) => update(sql, id),
      transaction: (ids) =>
        sql.begin(async (tx) => {
          for (const id of ids) {
            await update(tx, id);
          }
        }),
      close: () => sql.end(),
    };
  });
  for (const [label, driver, table, eq] of [
    ["Drizzle 0.45 on pg", pg045, invoice045, eq045],
    ["Drizzle 1.x on pg", pgV1, invoiceV1, eqV1],
  ]) {
    await checkWriter(urls, label, (url) => {
      const pool = wrapPgPool(pgPool(url));
      return drizzleWriter(driver({ client: pool }), table, eq, () => pool.end());
    });
  }
  for (const [label, driver, table, eq] of [
    ["Drizzle 0.45 on postgres.js", postgresJs045, invoice045, eq045],
    ["Drizzle 1.x on postgres.js", postgresJsV1, invoiceV1, eqV1],
  ]) {
    await checkWriter(urls, label, (url) => {
      const sql = wrapPostgresJs(postgresClient(url));
      return drizzleWriter(driver({ client: sql }), table, eq, () => sql.end());
    });
  }
  await checkWriter(urls, "auditComment() of Drizzle 1.x, without a wrapper", (url) => {
    const pool = pgPool(url);
    return drizzleWriter(
      pgV1({ client: pool }),
      invoiceV1,
      eqV1,
      () => pool.end(),
      (query) => (audit.current() === undefined ? query : query.comment(auditComment())),
    );
  });
}
