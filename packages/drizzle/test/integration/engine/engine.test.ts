import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { audit, encodeScope, setConfigValue, tagSql } from "@auditstream/node";
import {
  createTestDatabase,
  type NeonProxyInstance,
  type PgBouncerInstance,
  startNeonProxy,
  startPgBouncer,
  stopTestCluster,
  type TestDatabase,
} from "@auditstream/test-utils";
import { Pool as NeonPool, neonConfig } from "@neondatabase/serverless";
import { eq as eq045, sql as sql045 } from "drizzle-orm";
import { drizzle as drizzleNeon045 } from "drizzle-orm/neon-serverless";
import { drizzle as drizzlePg045 } from "drizzle-orm/node-postgres";
import { migrate as migrate045 } from "drizzle-orm/node-postgres/migrator";
import { drizzle as drizzlePostgresJs045 } from "drizzle-orm/postgres-js";
import { eq as eqV1, sql as sqlV1 } from "drizzle-orm-v1";
import { drizzle as drizzleNeonV1 } from "drizzle-orm-v1/neon-serverless";
import { drizzle as drizzlePgV1 } from "drizzle-orm-v1/node-postgres";
import { migrate as migrateV1 } from "drizzle-orm-v1/node-postgres/migrator";
import { drizzle as drizzlePostgresJsV1 } from "drizzle-orm-v1/postgres-js";
import pg from "pg";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditComment } from "../../../src/index.js";
import { wrapPgPool } from "../../../src/pg.js";
import { wrapPostgresJs } from "../../../src/postgres-js.js";
import { invoice as invoiceV1, lineItem as lineItemV1 } from "../../fixtures/engine/v1/schema.js";
import {
  invoice as invoice045,
  lineItem as lineItem045,
} from "../../fixtures/engine/v045/schema.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(__dirname, "../../fixtures/engine");
const V045_MIGRATIONS = resolve(FIXTURES_DIR, "v045/migrations");
const V1_MIGRATIONS = resolve(FIXTURES_DIR, "v1/migrations");

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type DrizzleVersion = "0.45" | "1.x";

interface AuditRow {
  table_name: string;
  op: string;
  pk: number;
  actor_id: string | null;
  actor_source: string | null;
  has_password_hash: boolean;
}

async function prepareMigratedDatabase(version: DrizzleVersion): Promise<TestDatabase> {
  const db = await createTestDatabase();

  // Strip prototype tables/schema without dropping cluster-wide roles (`app_user`, `auditstream_owner`).
  const admin = new pg.Client({ connectionString: db.adminUrl });
  await admin.connect();
  try {
    await admin.query("DROP SCHEMA IF EXISTS auditstream CASCADE;");
    await admin.query("DROP SCHEMA IF EXISTS drizzle CASCADE;");
    await admin.query("DROP TABLE IF EXISTS public.line_item, public.invoice CASCADE;");
  } finally {
    await admin.end();
  }

  const migratePool = new pg.Pool({ connectionString: db.adminUrl, max: 1 });
  try {
    if (version === "0.45") {
      await migrate045(drizzlePg045({ client: migratePool }), {
        migrationsFolder: V045_MIGRATIONS,
      });
    } else {
      await migrateV1(drizzlePgV1({ client: migratePool }), {
        migrationsFolder: V1_MIGRATIONS,
      });
    }
  } finally {
    await migratePool.end();
  }

  return db;
}

async function resetDataAndGetCursor(adminClient: pg.Client): Promise<string> {
  await adminClient.query("DELETE FROM public.line_item; DELETE FROM public.invoice;");
  const res = await adminClient.query<{ m: string }>(
    "SELECT coalesce(max(id), 0)::text AS m FROM auditstream.changes",
  );
  return res.rows[0]?.m ?? "0";
}

async function fetchAuditRows(adminClient: pg.Client, startId: string): Promise<AuditRow[]> {
  const res = await adminClient.query<AuditRow>(
    `SELECT table_name,
            op,
            (record_id->>'id')::int AS pk,
            actor->>'id' AS actor_id,
            actor_source,
            (coalesce(after ? 'password_hash', false) OR coalesce(before ? 'password_hash', false)) AS has_password_hash
       FROM auditstream.changes
      WHERE id > $1 AND table_name IN ('invoice', 'line_item')
      ORDER BY id ASC`,
    [startId],
  );
  return res.rows;
}

function assertExpectedMultiset(rows: readonly AuditRow[], expected: readonly string[]): void {
  const got = rows.map(
    (r) => `${r.table_name} ${r.op} ${r.pk} ${r.actor_id ?? "-"} ${r.actor_source ?? "-"}`,
  );
  const left = [...got];
  const missing: string[] = [];

  for (const exp of expected) {
    const idx = left.indexOf(exp);
    if (idx >= 0) {
      left.splice(idx, 1);
    } else {
      missing.push(exp);
    }
  }

  expect({ missing, unexpected: left }).toEqual({ missing: [], unexpected: [] });
  for (const row of rows) {
    expect(row.has_password_hash).toBe(false);
  }
}

interface ScenarioOptions {
  readonly version: DrizzleVersion;
  readonly runPreparedStatement: boolean;
}

async function runKitScenarios045(
  // biome-ignore lint/suspicious/noExplicitAny: shared helper across Drizzle 0.45 node-postgres, postgres.js, and neon-serverless drivers
  orm: any,
  opts: ScenarioOptions,
): Promise<string[]> {
  const expected: string[] = [];

  // 1. Multi-row INSERT (statement-level trigger + excluded password_hash)
  await audit.as({ type: "user", id: "d_insert" }, async () => {
    await orm.insert(invoice045).values([
      { id: 1, status: "a", total: "100", passwordHash: "secret_1" },
      { id: 2, status: "b", total: "50", passwordHash: "secret_2" },
    ]);
    await orm.insert(lineItem045).values([{ id: 10, invoiceId: 2, qty: 3 }]);
  });
  expected.push(
    "invoice INSERT 1 d_insert comment",
    "invoice INSERT 2 d_insert comment",
    "line_item INSERT 10 d_insert comment",
  );

  // 2. Interactive transaction with nested savepoint + cascade delete
  await audit.as({ type: "user", id: "d_tx" }, () =>
    // biome-ignore lint/suspicious/noExplicitAny: Drizzle transaction callback type varies by driver
    orm.transaction(async (tx: any) => {
      await tx.update(invoice045).set({ status: "tx" }).where(eq045(invoice045.id, 1));
      await sleep(10);
      // biome-ignore lint/suspicious/noExplicitAny: nested savepoint transaction
      await tx.transaction(async (sp: any) => {
        await sp.delete(invoice045).where(eq045(invoice045.id, 2));
      });
    }),
  );
  expected.push(
    "invoice UPDATE 1 d_tx comment",
    "invoice DELETE 2 d_tx comment",
    "line_item DELETE 10 d_tx comment",
  );

  // 3. Prepared statement
  if (opts.runPreparedStatement) {
    const prepared = orm
      .update(invoice045)
      .set({ status: sql045`${sql045.placeholder("status")}` })
      .where(eq045(invoice045.id, 1))
      .prepare("upd_engine_045");
    await audit.as({ type: "user", id: "d_prepared" }, () => prepared.execute({ status: "prep" }));
    expected.push("invoice UPDATE 1 d_prepared comment");
  }

  // 4. Actor-less seed of 40 rows
  const ids = Array.from({ length: 40 }, (_, i) => i);
  await orm
    .insert(invoice045)
    .values(ids.map((i) => ({ id: 100 + i, status: "new", passwordHash: `seed_pw_${i}` })));
  for (const i of ids) {
    expected.push(`invoice INSERT ${100 + i} - -`);
  }

  // 5. 40 concurrent requests with distinct actors through pool of 5
  await Promise.all(
    ids.map((i) =>
      audit.as({ type: "user", id: `k${i}` }, async () => {
        await sleep((i * 7) % 19);
        await orm
          .update(invoice045)
          .set({ status: `k${i}` })
          .where(eq045(invoice045.id, 100 + i));
      }),
    ),
  );
  for (const i of ids) {
    expected.push(`invoice UPDATE ${100 + i} k${i} comment`);
  }

  return expected;
}

async function runKitScenariosV1(
  // biome-ignore lint/suspicious/noExplicitAny: shared helper across Drizzle 1.x node-postgres, postgres.js, and neon-serverless drivers
  orm: any,
  opts: ScenarioOptions,
): Promise<string[]> {
  const expected: string[] = [];

  await audit.as({ type: "user", id: "d_insert" }, async () => {
    await orm.insert(invoiceV1).values([
      { id: 1, status: "a", total: "100", passwordHash: "secret_1" },
      { id: 2, status: "b", total: "50", passwordHash: "secret_2" },
    ]);
    await orm.insert(lineItemV1).values([{ id: 10, invoiceId: 2, qty: 3 }]);
  });
  expected.push(
    "invoice INSERT 1 d_insert comment",
    "invoice INSERT 2 d_insert comment",
    "line_item INSERT 10 d_insert comment",
  );

  await audit.as({ type: "user", id: "d_tx" }, () =>
    // biome-ignore lint/suspicious/noExplicitAny: Drizzle transaction callback type varies by driver
    orm.transaction(async (tx: any) => {
      await tx.update(invoiceV1).set({ status: "tx" }).where(eqV1(invoiceV1.id, 1));
      await sleep(10);
      // biome-ignore lint/suspicious/noExplicitAny: nested savepoint transaction
      await tx.transaction(async (sp: any) => {
        await sp.delete(invoiceV1).where(eqV1(invoiceV1.id, 2));
      });
    }),
  );
  expected.push(
    "invoice UPDATE 1 d_tx comment",
    "invoice DELETE 2 d_tx comment",
    "line_item DELETE 10 d_tx comment",
  );

  if (opts.runPreparedStatement) {
    const prepared = orm
      .update(invoiceV1)
      .set({ status: sqlV1`${sqlV1.placeholder("status")}` })
      .where(eqV1(invoiceV1.id, 1))
      .prepare("upd_engine_v1");
    await audit.as({ type: "user", id: "d_prepared" }, () => prepared.execute({ status: "prep" }));
    expected.push("invoice UPDATE 1 d_prepared comment");
  }

  const ids = Array.from({ length: 40 }, (_, i) => i);
  await orm
    .insert(invoiceV1)
    .values(ids.map((i) => ({ id: 100 + i, status: "new", passwordHash: `seed_pw_${i}` })));
  for (const i of ids) {
    expected.push(`invoice INSERT ${100 + i} - -`);
  }

  await Promise.all(
    ids.map((i) =>
      audit.as({ type: "user", id: `k${i}` }, async () => {
        await sleep((i * 7) % 19);
        await orm
          .update(invoiceV1)
          .set({ status: `k${i}` })
          .where(eqV1(invoiceV1.id, 100 + i));
      }),
    ),
  );
  for (const i of ids) {
    expected.push(`invoice UPDATE ${100 + i} k${i} comment`);
  }

  return expected;
}

function runKitScenarios(
  // biome-ignore lint/suspicious/noExplicitAny: shared dispatcher
  orm: any,
  opts: ScenarioOptions,
): Promise<string[]> {
  return opts.version === "0.45" ? runKitScenarios045(orm, opts) : runKitScenariosV1(orm, opts);
}

interface QueryablePool {
  query(sql: string): Promise<{ rows: Array<{ name: string; statement: string }> }>;
}

async function assertNoTaggedPreparedStatementsPg(pool: QueryablePool): Promise<void> {
  const res = await pool.query("SELECT name, statement FROM pg_prepared_statements");
  const leaked = res.rows.filter((r) => r.statement.includes("auditstream="));
  expect(leaked).toEqual([]);
}

async function assertNoTaggedPreparedStatementsPostgresJs(
  sqlClient: ReturnType<typeof postgres>,
): Promise<void> {
  const rows = await sqlClient.unsafe<Array<{ name: string; statement: string }>>(
    "SELECT name, statement FROM pg_prepared_statements",
  );
  const leaked = rows.filter((r) => r.statement.includes("auditstream="));
  expect(leaked).toEqual([]);
}

interface SessionCheck {
  /** Backend PIDs of the sessions inspected, one per pooled connection. */
  readonly pids: number[];
  /** Backend PIDs that the server reports for the pool's application_name while all are held. */
  readonly serverPids: number[];
  /** Prepared statements carrying an auditstream tag, across all inspected sessions. */
  readonly tagged: string[];
}

async function listAppBackends(admin: pg.Client, applicationName: string): Promise<number[]> {
  const res = await admin.query<{ pid: number }>(
    "SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND datname = current_database()",
    [applicationName],
  );
  return res.rows.map((r) => r.pid);
}

/** Holds every pooled pg connection at once, so no session is missed, and reads its prepared statements. */
async function checkEveryPgSession(
  pool: pg.Pool,
  size: number,
  admin: pg.Client,
  applicationName: string,
): Promise<SessionCheck> {
  const clients = await Promise.all(Array.from({ length: size }, () => pool.connect()));
  try {
    const perSession = await Promise.all(
      clients.map(async (client) => ({
        pid: (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid,
        statements: (
          await client.query<{ statement: string }>("SELECT statement FROM pg_prepared_statements")
        ).rows,
      })),
    );
    return {
      pids: perSession.map((s) => Number(s.pid)),
      serverPids: await listAppBackends(admin, applicationName),
      tagged: perSession.flatMap((s) =>
        s.statements.map((r) => r.statement).filter((t) => t.includes("auditstream=")),
      ),
    };
  } finally {
    for (const client of clients) {
      client.release();
    }
  }
}

/** Reserves every pooled postgres.js connection at once and reads its prepared statements. */
async function checkEveryPostgresJsSession(
  sqlClient: ReturnType<typeof postgres>,
  size: number,
  admin: pg.Client,
  applicationName: string,
): Promise<SessionCheck> {
  const reserved = await Promise.all(Array.from({ length: size }, () => sqlClient.reserve()));
  try {
    const perSession = await Promise.all(
      reserved.map(async (conn) => ({
        pid: (await conn.unsafe<Array<{ pid: number }>>("SELECT pg_backend_pid() AS pid"))[0]?.pid,
        statements: await conn.unsafe<Array<{ statement: string }>>(
          "SELECT statement FROM pg_prepared_statements",
        ),
      })),
    );
    return {
      pids: perSession.map((s) => Number(s.pid)),
      serverPids: await listAppBackends(admin, applicationName),
      tagged: perSession.flatMap((s) =>
        s.statements.map((r) => r.statement).filter((t) => t.includes("auditstream=")),
      ),
    };
  } finally {
    for (const conn of reserved) {
      conn.release();
    }
  }
}

describe("@auditstream/drizzle on real engine-generated migrations (0.45 and 1.x)", () => {
  let db045: TestDatabase;
  let dbV1: TestDatabase;
  let admin045: pg.Client;
  let adminV1: pg.Client;
  let pgbouncer: PgBouncerInstance;

  beforeAll(async () => {
    db045 = await prepareMigratedDatabase("0.45");
    dbV1 = await prepareMigratedDatabase("1.x");

    admin045 = new pg.Client({ connectionString: db045.adminUrl });
    adminV1 = new pg.Client({ connectionString: dbV1.adminUrl });
    await Promise.all([admin045.connect(), adminV1.connect()]);

    pgbouncer = await startPgBouncer({
      poolMode: "transaction",
      defaultPoolSize: 3,
      maxPreparedStatements: 200,
    });
  });

  afterAll(async () => {
    await pgbouncer?.stop();
    await admin045?.end();
    await adminV1?.end();
    await db045?.drop();
    await dbV1?.drop();
    await stopTestCluster();
  });

  function envFor(version: DrizzleVersion): { db: TestDatabase; admin: pg.Client } {
    return version === "0.45" ? { db: db045, admin: admin045 } : { db: dbV1, admin: adminV1 };
  }

  for (const version of ["0.45", "1.x"] as const) {
    describe(`Drizzle ${version} layout`, () => {
      it(`installs 8 engine triggers cleanly via Drizzle ${version} migrator`, async () => {
        const { admin } = envFor(version);
        const trigRes = await admin.query<{ count: string }>(
          `SELECT count(*)::text AS count
             FROM pg_catalog.pg_trigger t
             JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public'
              AND c.relname IN ('invoice', 'line_item')
              AND t.tgname LIKE 'auditstream_%'
              AND NOT t.tgisinternal`,
        );
        expect(Number(trigRes.rows[0]?.count)).toBe(8);
      });

      it(`direct: wrapPgPool (${version}) passes kit scenarios, 40 concurrent writes, and zero leaked prepared statements`, async () => {
        const { db, admin } = envFor(version);
        const startId = await resetDataAndGetCursor(admin);
        const pool = wrapPgPool(new pg.Pool({ connectionString: db.appUrl, max: 5 }));
        const orm =
          version === "0.45" ? drizzlePg045({ client: pool }) : drizzlePgV1({ client: pool });

        try {
          const expected = await runKitScenarios(orm, { version, runPreparedStatement: true });
          const rows = await fetchAuditRows(admin, startId);
          assertExpectedMultiset(rows, expected);
          await assertNoTaggedPreparedStatementsPg(pool);
        } finally {
          await pool.end();
        }
      });

      for (const prepare of [true, false] as const) {
        it(`direct: wrapPostgresJs prepare=${String(prepare)} (${version}) passes kit scenarios, 40 concurrent writes, and zero leaked prepared statements`, async () => {
          const { db, admin } = envFor(version);
          const startId = await resetDataAndGetCursor(admin);
          const sqlClient = wrapPostgresJs(postgres(db.appUrl, { max: 5, prepare }));
          const orm =
            version === "0.45"
              ? drizzlePostgresJs045(sqlClient)
              : drizzlePostgresJsV1({ client: sqlClient });

          try {
            const expected = await runKitScenarios(orm, { version, runPreparedStatement: true });
            const rows = await fetchAuditRows(admin, startId);
            assertExpectedMultiset(rows, expected);
            await assertNoTaggedPreparedStatementsPostgresJs(sqlClient);
          } finally {
            await sqlClient.end();
          }
        });
      }

      it(`direct: Neon WebSocket Pool (${version}) passes kit scenarios, 40 concurrent writes, and zero leaked prepared statements`, async () => {
        const { db, admin } = envFor(version);
        const startId = await resetDataAndGetCursor(admin);
        let proxy: NeonProxyInstance | undefined;
        let pool: NeonPool | undefined;

        try {
          const activeProxy = await startNeonProxy({ database: db.database });
          proxy = activeProxy;
          neonConfig.wsProxy = () => activeProxy.wsProxy;
          neonConfig.useSecureWebSocket = false;
          neonConfig.pipelineTLS = false;
          neonConfig.pipelineConnect = false;

          pool = wrapPgPool(new NeonPool({ connectionString: proxy.urlFor(db.database), max: 5 }));
          // Suppress idle WebSocket disconnect 'error' events during pool teardown.
          pool.on("error", () => {});
          const orm =
            version === "0.45" ? drizzleNeon045({ client: pool }) : drizzleNeonV1({ client: pool });

          const expected = await runKitScenarios(orm, { version, runPreparedStatement: true });
          const rows = await fetchAuditRows(admin, startId);
          assertExpectedMultiset(rows, expected);
          await assertNoTaggedPreparedStatementsPg(pool);
        } finally {
          await pool?.end();
          await proxy?.stop();
        }
      });

      it(`PgBouncer (pool 3, clients 5): wrapPgPool (${version}) passes kit scenarios and 40 concurrent writes`, async () => {
        const { db, admin } = envFor(version);
        const startId = await resetDataAndGetCursor(admin);
        const pool = wrapPgPool(
          new pg.Pool({ connectionString: pgbouncer.urlFor(db.database, "app"), max: 5 }),
        );
        const orm =
          version === "0.45" ? drizzlePg045({ client: pool }) : drizzlePgV1({ client: pool });

        try {
          const expected = await runKitScenarios(orm, { version, runPreparedStatement: true });
          const rows = await fetchAuditRows(admin, startId);
          assertExpectedMultiset(rows, expected);
        } finally {
          await pool.end();
        }
      });

      for (const prepare of [true, false] as const) {
        it(`PgBouncer (pool 3, clients 5): wrapPostgresJs prepare=${String(prepare)} (${version}) passes kit scenarios and 40 concurrent writes`, async () => {
          const { db, admin } = envFor(version);
          const startId = await resetDataAndGetCursor(admin);
          const sqlClient = wrapPostgresJs(
            postgres(pgbouncer.urlFor(db.database, "app"), { max: 5, prepare }),
          );
          const orm =
            version === "0.45"
              ? drizzlePostgresJs045(sqlClient)
              : drizzlePostgresJsV1({ client: sqlClient });

          try {
            const expected = await runKitScenarios(orm, { version, runPreparedStatement: false });
            const rows = await fetchAuditRows(admin, startId);
            assertExpectedMultiset(rows, expected);
          } finally {
            await sqlClient.end();
          }
        });
      }
    });
  }

  for (const driver of ["pg", "postgres.js"] as const) {
    it(`${driver}: the active audit.as() scope replaces an existing auditstream tag (Drizzle 1.x)`, async () => {
      const startId = await resetDataAndGetCursor(adminV1);
      const user = (id: string) => ({ type: "user" as const, id });
      // One session per driver, so the prepared-statement check below reads the session that ran
      // every statement (pg_prepared_statements is per session).
      const pool = wrapPgPool(new pg.Pool({ connectionString: dbV1.appUrl, max: 1 }));
      const sqlJs = wrapPostgresJs(postgres(dbV1.appUrl, { max: 1, onnotice: () => {} }));
      // biome-ignore lint/suspicious/noExplicitAny: Drizzle 1.x node-postgres or postgres.js database
      const orm: any =
        driver === "pg" ? drizzlePgV1({ client: pool }) : drizzlePostgresJsV1({ client: sqlJs });
      const currentQuery = async (text: string): Promise<string> =>
        driver === "pg"
          ? ((await pool.query<{ q: string }>(text)).rows[0]?.q ?? "")
          : ((await sqlJs.unsafe<Array<{ q: string }>>(text))[0]?.q ?? "");

      try {
        await orm
          .insert(invoiceV1)
          .values([1, 2, 3, 4, 5, 6].map((id) => ({ id, status: "open" })));
        // Lazily prepared statement: built (and tagged by auditComment()) as alice, reused by bob.
        // biome-ignore lint/suspicious/noExplicitAny: Drizzle 1.x prepared query
        let markPaid: any;
        const pay = (id: number): Promise<unknown> => {
          markPaid ??= orm
            .update(invoiceV1)
            .set({ status: "paid" })
            .where(eqV1(invoiceV1.id, sqlV1.placeholder("id")))
            .comment(auditComment())
            .prepare("mark_paid");
          return markPaid.execute({ id });
        };
        await audit.as(user("alice"), () => pay(1));
        await audit.as(user("bob"), () => pay(2));
        // Query built as carol, awaited inside a nested ai_agent scope acting on her behalf.
        await audit.as(user("carol"), async () => {
          const q = orm
            .update(invoiceV1)
            .set({ status: "approved" })
            .where(eqV1(invoiceV1.id, 3))
            .comment(auditComment());
          await audit.as(
            { type: "ai_agent", id: "billing-agent", onBehalfOf: user("carol") },
            () => q,
          );
        });
        // A tag for another actor written into raw SQL and into a Drizzle 1.x string comment.
        const otherTag = `auditstream='${encodeScope({ actor: user("someone_else") })}'`;
        await audit.as(user("dave"), () =>
          orm.execute(sqlV1.raw(`UPDATE invoice SET status = 'void' WHERE id = 4 /*${otherTag}*/`)),
        );
        await audit.as(user("erin"), () =>
          orm
            .update(invoiceV1)
            .set({ status: "held" })
            .where(eqV1(invoiceV1.id, 5))
            .comment(otherTag),
        );
        // The scope's own tag written right after `RETURNING *`: readers skip a comment whose `/*`
        // directly follows `*`, so the wrapper re-appends the tag after a space.
        const graceTag = `auditstream='${encodeScope({ actor: user("grace") })}'`;
        await audit.as(user("grace"), () =>
          orm.execute(
            sqlV1.raw(`UPDATE invoice SET status = 'ret' WHERE id = 6 RETURNING */*${graceTag}*/`),
          ),
        );
        // Already tagged for the active scope: sent unchanged with exactly one auditstream key.
        const own = await audit.as(user("frank"), () =>
          currentQuery(tagSql("SELECT current_query() AS q")),
        );
        expect(own.match(/auditstream='/g)).toHaveLength(1);
        if (driver === "pg") {
          await assertNoTaggedPreparedStatementsPg(pool);
        } else {
          await assertNoTaggedPreparedStatementsPostgresJs(sqlJs);
        }
      } finally {
        await pool.end();
        await sqlJs.end();
      }

      const rows = await adminV1.query(
        `SELECT (record_id->>'id')::int AS pk, actor->>'id' AS actor_id,
                actor->'onBehalfOf'->>'id' AS obo, actor_source
           FROM auditstream.changes
          WHERE id > $1 AND table_name = 'invoice' AND op = 'UPDATE'
          ORDER BY id ASC`,
        [startId],
      );
      expect(rows.rows).toEqual([
        { pk: 1, actor_id: "alice", obo: null, actor_source: "comment" },
        { pk: 2, actor_id: "bob", obo: null, actor_source: "comment" },
        { pk: 3, actor_id: "billing-agent", obo: "carol", actor_source: "comment" },
        { pk: 4, actor_id: "dave", obo: null, actor_source: "comment" },
        { pk: 5, actor_id: "erin", obo: null, actor_source: "comment" },
        { pk: 6, actor_id: "grace", obo: null, actor_source: "comment" },
      ]);
    });
  }

  for (const driver of ["pg", "postgres.js"] as const) {
    it(`${driver}: 36 concurrent scopes over a pool of 4 record their own actor for a shared prepared query and a statement tagged for another actor, with no tagged prepared statement on any pooled session (Drizzle 1.x)`, async () => {
      const startId = await resetDataAndGetCursor(adminV1);
      const scopes = 36;
      const poolSize = 4;
      const applicationName = `retag_concurrent_${driver === "pg" ? "pg" : "postgres_js"}`;
      // Idle timeouts off: the sessions inspected after the run are the ones that ran it.
      const pool = wrapPgPool(
        new pg.Pool({
          connectionString: dbV1.appUrl,
          max: poolSize,
          idleTimeoutMillis: 0,
          application_name: applicationName,
        }),
      );
      const sqlJs = wrapPostgresJs(
        postgres(dbV1.appUrl, {
          max: poolSize,
          idle_timeout: 0,
          onnotice: () => {},
          connection: { application_name: applicationName },
        }),
      );
      // biome-ignore lint/suspicious/noExplicitAny: Drizzle 1.x node-postgres or postgres.js database
      const orm: any =
        driver === "pg" ? drizzlePgV1({ client: pool }) : drizzlePostgresJsV1({ client: sqlJs });
      // Lazily prepared: whichever scope gets here first builds it, tagged for that scope's actor.
      // biome-ignore lint/suspicious/noExplicitAny: Drizzle 1.x prepared query
      let markPaid: any;
      const pay = (id: number): Promise<unknown> => {
        markPaid ??= orm
          .update(invoiceV1)
          .set({ status: "paid" })
          .where(eqV1(invoiceV1.id, sqlV1.placeholder("id")))
          .comment(auditComment())
          .prepare("retag_concurrent_mark_paid");
        return markPaid.execute({ id });
      };
      // Built once, outside any request scope, for an actor that never runs it.
      const taggedForOther = tagSql("UPDATE invoice SET status = $1 WHERE id = $2", {
        actor: { type: "service", id: "retag_builder" },
      });
      const runTaggedForOther = (status: string, id: number): Promise<unknown> =>
        driver === "pg"
          ? pool.query({ text: taggedForOther, values: [status, id], name: "retag_concurrent_raw" })
          : sqlJs.unsafe(taggedForOther, [status, id], { prepare: true });
      let sessions: SessionCheck;

      try {
        await orm.insert(invoiceV1).values(
          Array.from({ length: scopes }, (_, i) => [
            { id: 1 + i, status: "open" },
            { id: 101 + i, status: "open" },
          ]).flat(),
        );
        await Promise.all(
          Array.from({ length: scopes }, (_, i) =>
            audit.as({ type: "user", id: `conc_${i}` }, async () => {
              await sleep((i * 7) % 11);
              await pay(1 + i);
              await sleep((i * 5) % 7);
              await runTaggedForOther(`raw_${i}`, 101 + i);
            }),
          ),
        );
        sessions =
          driver === "pg"
            ? await checkEveryPgSession(pool, poolSize, adminV1, applicationName)
            : await checkEveryPostgresJsSession(sqlJs, poolSize, adminV1, applicationName);
      } finally {
        await pool.end();
        await sqlJs.end();
      }

      const rows = await adminV1.query<{ pk: number; actor_id: string; actor_source: string }>(
        `SELECT (record_id->>'id')::int AS pk, actor->>'id' AS actor_id, actor_source
           FROM auditstream.changes
          WHERE id > $1 AND table_name = 'invoice' AND op = 'UPDATE'
          ORDER BY id ASC`,
        [startId],
      );
      expect(rows.rows).toHaveLength(scopes * 2);
      const wrong = rows.rows.filter(
        (r) =>
          r.actor_source !== "comment" ||
          r.actor_id !== `conc_${r.pk > 100 ? r.pk - 101 : r.pk - 1}`,
      );
      expect(wrong).toEqual([]);
      // Every pooled session was inspected (the pool held exactly these backends) and none holds a
      // prepared statement with an auditstream tag.
      expect(sessions.pids).toHaveLength(poolSize);
      expect(new Set(sessions.pids).size).toBe(poolSize);
      expect([...sessions.serverPids].sort()).toEqual([...sessions.pids].sort());
      expect(sessions.tagged).toEqual([]);
    });
  }

  it("PgBouncer leak test (server pool 3, clients 6): interleaved set_config transactions and actor-less statements never leak actors", async () => {
    const startId = await resetDataAndGetCursor(admin045);
    const pool = new pg.Pool({ connectionString: pgbouncer.urlFor(db045.database, "app"), max: 6 });
    const orm = drizzlePg045({ client: pool });

    const totalWrites = 200;
    const ids = Array.from({ length: totalWrites }, (_, i) => 5000 + i);

    try {
      await orm.insert(invoice045).values(ids.map((id) => ({ id, status: "seed" })));

      await Promise.all(
        ids.map((id, idx) => {
          if (idx % 2 === 0) {
            const actorJson = setConfigValue({ actor: { type: "user", id: `sc_${id}` } });
            return orm.transaction(async (tx) => {
              await tx.execute(
                sql045`SELECT pg_catalog.set_config('auditstream.actor', ${actorJson}, true)`,
              );
              await tx
                .update(invoice045)
                .set({ status: `tx_${id}` })
                .where(eq045(invoice045.id, id));
            });
          }
          return orm
            .update(invoice045)
            .set({ status: `plain_${id}` })
            .where(eq045(invoice045.id, id));
        }),
      );
    } finally {
      await pool.end();
    }

    const rows = (await fetchAuditRows(admin045, startId)).filter((r) => r.op === "UPDATE");
    expect(rows).toHaveLength(totalWrites);

    let setConfigCount = 0;
    let plainCount = 0;
    for (const row of rows) {
      const idx = row.pk - 5000;
      if (idx % 2 === 0) {
        expect(row.actor_source).toBe("set_config");
        expect(row.actor_id).toBe(`sc_${row.pk}`);
        setConfigCount += 1;
      } else {
        expect(row.actor_id).toBeNull();
        expect(row.actor_source).toBeNull();
        plainCount += 1;
      }
    }

    expect(setConfigCount).toBe(totalWrites / 2);
    expect(plainCount).toBe(totalWrites / 2);
  });
});
