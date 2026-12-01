import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createTestDatabase, stopTestCluster, type TestDatabase } from "@auditstream/test-utils";
import knex from "knex";
import { Kysely, PostgresDialect } from "kysely";
import { Kysely as Kysely028, PostgresDialect as PostgresDialect028 } from "kysely-v028";
import pg from "pg";
import { DataSource, EntitySchema } from "typeorm";
import { DataSource as DataSource03, EntitySchema as EntitySchema03 } from "typeorm-v03";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, audit } from "../../src/index.js";
import { wrapPgPool } from "../../src/pg.js";

// Written by scripts/engine-fixtures.mjs with the CLI that engine.json names.
const MIGRATION_SQL = readFileSync(
  fileURLToPath(new URL("fixtures/engine.sql", import.meta.url)),
  "utf8",
);

const CONCURRENT = 40;
/** Smaller than the number of concurrent requests, so that checkouts queue. */
const POOL_SIZE = 2;

interface Writer {
  insert(id: number, status: string): Promise<unknown>;
  update(id: number, status: string): Promise<unknown>;
  /** Updates the rows in one transaction, and rejects at the end if `fail` is set. */
  transaction(ids: readonly number[], status: string, fail?: boolean): Promise<unknown>;
  close(): Promise<unknown>;
}

interface Tables {
  invoice: { id: number; status: string | null };
}

const pool = (url: string): pg.Pool =>
  wrapPgPool(new pg.Pool({ connectionString: url, max: POOL_SIZE }));

function kyselyWriter(db: Kysely<Tables>): Writer {
  const update = (on: Pick<Kysely<Tables>, "updateTable">, id: number, status: string) =>
    on.updateTable("invoice").set({ status }).where("id", "=", id).execute();
  return {
    insert: (id, status) => db.insertInto("invoice").values({ id, status }).execute(),
    update: (id, status) => update(db, id, status),
    transaction: (ids, status, fail) =>
      db.transaction().execute(async (trx) => {
        for (const id of ids) {
          await update(trx, id, status);
        }
        if (fail) {
          throw new Error("rolled back");
        }
      }),
    close: () => db.destroy(),
  };
}

function knexWriter(url: string): Writer {
  const connectionPool = pool(url);
  const db = knex({ client: "pg", connectionPool });
  return {
    insert: async (id, status) => await db("invoice").insert({ id, status }),
    update: async (id, status) => await db("invoice").where({ id }).update({ status }),
    transaction: (ids, status, fail) =>
      db.transaction(async (trx) => {
        for (const id of ids) {
          await trx("invoice").where({ id }).update({ status });
        }
        if (fail) {
          throw new Error("rolled back");
        }
      }),
    close: async () => {
      await db.destroy();
      await connectionPool.end();
    },
  };
}

class AuditedPool extends pg.Pool {
  public constructor(config?: pg.PoolConfig) {
    super(config);
    wrapPgPool(this);
  }
}

const invoiceEntity = {
  name: "invoice",
  columns: { id: { type: Number, primary: true }, status: { type: String, nullable: true } },
} as const;

function typeormOptions(url: string) {
  return {
    type: "postgres",
    url,
    poolSize: POOL_SIZE,
    driver: { ...pg, Pool: AuditedPool },
  } as const;
}

function typeormWriter(source: DataSource): Writer {
  const repository = source.getRepository("invoice");
  return {
    insert: (id, status) => repository.insert({ id, status }),
    update: (id, status) => repository.update({ id }, { status }),
    transaction: (ids, status, fail) =>
      source.transaction(async (manager) => {
        for (const id of ids) {
          await manager.getRepository("invoice").update({ id }, { status });
        }
        if (fail) {
          throw new Error("rolled back");
        }
      }),
    close: () => source.destroy(),
  };
}

const BUILDERS: readonly { name: string; open: (url: string) => Writer | Promise<Writer> }[] = [
  {
    name: "Kysely 0.29",
    open: (url) =>
      kyselyWriter(new Kysely<Tables>({ dialect: new PostgresDialect({ pool: pool(url) }) })),
  },
  {
    name: "Kysely 0.28",
    open: (url) =>
      kyselyWriter(
        new Kysely028<Tables>({
          dialect: new PostgresDialect028({ pool: pool(url) }),
        }) as unknown as Kysely<Tables>,
      ),
  },
  { name: "Knex 3.3", open: knexWriter },
  {
    name: "TypeORM 1.1",
    open: async (url) =>
      typeormWriter(
        await new DataSource({
          ...typeormOptions(url),
          entities: [new EntitySchema(invoiceEntity)],
        }).initialize(),
      ),
  },
  {
    name: "TypeORM 0.3",
    open: async (url) =>
      typeormWriter(
        (await new DataSource03({
          ...typeormOptions(url),
          entities: [new EntitySchema03(invoiceEntity)],
        }).initialize()) as unknown as DataSource,
      ),
  },
];

const user = (id: string): Actor => ({ type: "user", id });

afterAll(async () => {
  await stopTestCluster();
});

describe.each(BUILDERS)("$name on a wrapped pg.Pool", ({ open }) => {
  let db: TestDatabase;
  let admin: pg.Client;
  let writer: Writer;

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query("DROP SCHEMA IF EXISTS auditstream CASCADE");
    await admin.query(MIGRATION_SQL);
  });

  afterAll(async () => {
    await admin?.end();
    await db?.drop();
  });

  beforeEach(async () => {
    await admin.query("TRUNCATE invoice CASCADE");
    await admin.query(
      "INSERT INTO invoice (id, status) SELECT n, 'open' FROM generate_series(100, 199) n",
    );
    await admin.query("TRUNCATE auditstream.changes");
    writer = await open(db.appUrl);
  });

  afterEach(async () => {
    await writer.close();
  });

  async function events(): Promise<string[]> {
    const { rows } = await admin.query<{ op: string; id: string; actor: string; source: string }>(
      `SELECT op, record_id->>'id' AS id, coalesce(actor->>'id', '-') AS actor,
              coalesce(actor_source, '-') AS source
         FROM auditstream.changes ORDER BY changes.id`,
    );
    return rows.map((row) => `${row.op} ${row.id} ${row.actor} ${row.source}`);
  }

  it("records the actor of scoped writes, and none for unscoped writes", async () => {
    await writer.insert(1, "unscoped");
    await audit.as(user("alice"), () => writer.insert(2, "scoped"));
    await audit.as(user("bob"), () => writer.update(2, "paid"));
    await writer.update(2, "unscoped");
    expect(await events()).toEqual([
      "INSERT 1 - -",
      "INSERT 2 alice comment",
      "UPDATE 2 bob comment",
      "UPDATE 2 - -",
    ]);
  });

  it("records the actor of every statement of a transaction", async () => {
    await audit.as(user("carol"), () => writer.transaction([100, 101, 102], "paid"));
    await expect(
      audit.as(user("dave"), () => writer.transaction([103, 104], "void", true)),
    ).rejects.toThrow("rolled back");
    await writer.transaction([105], "unscoped");
    expect(await events()).toEqual([
      "UPDATE 100 carol comment",
      "UPDATE 101 carol comment",
      "UPDATE 102 carol comment",
      "UPDATE 105 - -",
    ]);
  });

  it(`keeps ${CONCURRENT} concurrent actors apart on a pool of ${POOL_SIZE}`, async () => {
    const expected: string[] = [];
    await Promise.all(
      Array.from({ length: CONCURRENT }, async (_, index) => {
        const id = 100 + index * 2;
        // Every fourth write has no actor.
        const run = (fn: () => Promise<unknown>): Promise<unknown> =>
          index % 4 === 3 ? fn() : audit.as(user(`usr_${index}`), fn);
        const actor = index % 4 === 3 ? "- -" : `usr_${index} comment`;
        expected.push(`UPDATE ${id} ${actor}`);
        await new Promise((resolve) => setTimeout(resolve, index % 5));
        if (index % 2 === 0) {
          expected.push(`UPDATE ${id + 1} ${actor}`);
          await run(() => writer.transaction([id, id + 1], `by ${index}`));
        } else {
          await run(() => writer.update(id, `by ${index}`));
        }
      }),
    );
    expect((await events()).sort()).toEqual(expected.sort());
  });
});
