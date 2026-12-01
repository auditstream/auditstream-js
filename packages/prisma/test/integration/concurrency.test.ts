import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Actor, audit } from "@auditstream/node";
import { createTestDatabase, stopTestCluster, type TestDatabase } from "@auditstream/test-utils";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  auditstream,
  auditTransaction,
  type PrismaTransactionRunner,
  type SqlCommenterPlugin,
  wrapPrisma,
} from "../../src/index.js";

// Written by scripts/engine-fixtures.mjs with the CLI that engine.json names.
const MIGRATION_SQL = readFileSync(
  fileURLToPath(new URL("../../../node/test/integration/fixtures/engine.sql", import.meta.url)),
  "utf8",
);

interface Queries {
  readonly invoice: {
    update(args: { where: { id: number }; data: { status: string } }): Promise<unknown>;
    findUnique(args: { where: { id: number } }): Promise<unknown>;
  };
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
}

interface Client extends Queries {
  $transaction<T>(fn: (tx: Queries) => Promise<T>): Promise<T>;
  $transaction(operations: readonly Promise<unknown>[]): Promise<unknown>;
  $extends(extension: object): Client;
  $disconnect(): Promise<void>;
}

type ClientCtor = new (options: {
  adapter: unknown;
  comments?: readonly SqlCommenterPlugin[];
}) => Client;

/** Concurrent transactions, each with its own actor and row. */
const CONCURRENT = 8;
const ROUNDS = 5;

const user = (id: string): Actor => ({ type: "user", id });

/** Resolves for all callers once `count` of them wait, so that they continue in the same tick. */
function barrier(count: number): () => Promise<void> {
  let left = count;
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return () => {
    left -= 1;
    if (left === 0) {
      open();
    }
    return opened;
  };
}

describe("concurrent Prisma transactions that send queries in the same tick", () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let PrismaClient: ClientCtor;
  let plain: Client;
  let prisma: Client;

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query("DROP SCHEMA IF EXISTS auditstream CASCADE");
    await admin.query(MIGRATION_SQL);
    const clientPath = "./generated/prisma/client.ts";
    ({ PrismaClient } = (await import(clientPath)) as { PrismaClient: ClientCtor });
  });

  afterAll(async () => {
    await admin?.end();
    await db?.drop();
    await stopTestCluster();
  });

  const createClient = (): Client =>
    new PrismaClient({
      adapter: new PrismaPg({ connectionString: db.appUrl, max: CONCURRENT + 2 }),
      comments: [auditstream()],
    });

  beforeEach(async () => {
    await admin.query("TRUNCATE invoice CASCADE");
    await admin.query(
      "INSERT INTO invoice (id, status) SELECT n, 'open' FROM generate_series(1, 99) n",
    );
    await admin.query("TRUNCATE auditstream.changes");
    plain = createClient();
    prisma = wrapPrisma(plain);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  /** The events whose actor is not the owner of the row (`usr_<id % CONCURRENT>`). */
  async function events(): Promise<{ total: number; wrong: string[] }> {
    const { rows } = await admin.query<{ id: number; actor: string | null }>(
      "SELECT (record_id->>'id')::int AS id, actor->>'id' AS actor FROM auditstream.changes",
    );
    return {
      total: rows.length,
      wrong: rows
        .filter((row) => row.actor !== owner(row.id))
        .map((row) => `${row.id} by ${row.actor}`),
    };
  }

  /** Row 0 modulo CONCURRENT belongs to nobody. */
  function owner(id: number): string | null {
    return id % CONCURRENT === 0 ? null : `usr_${id % CONCURRENT}`;
  }

  async function concurrently(fn: (id: number, wait: () => Promise<void>) => Promise<unknown>) {
    for (let round = 0; round < ROUNDS; round += 1) {
      const wait = barrier(CONCURRENT);
      await Promise.all(
        Array.from({ length: CONCURRENT }, (_, index) => {
          const id = index + 1;
          const actor = owner(id);
          return actor === null ? fn(id, wait) : audit.as(user(actor), () => fn(id, wait));
        }),
      );
    }
  }

  // Each write changes the row, because an update without changes is not recorded.
  let version = 0;
  const write = (on: Queries, id: number): Promise<unknown> => {
    version += 1;
    return on.invoice.update({ where: { id }, data: { status: `v${version}` } });
  };

  it("records each actor in interactive transactions", async () => {
    await concurrently((id, wait) =>
      prisma.$transaction(async (tx) => {
        await wait();
        await write(tx, id);
        await write(tx, id);
      }),
    );
    expect(await events()).toEqual({ total: CONCURRENT * ROUNDS * 2, wrong: [] });
  });

  it("records each actor in array transactions", async () => {
    await concurrently((id) => prisma.$transaction([write(prisma, id), write(prisma, id)]));
    expect(await events()).toEqual({ total: CONCURRENT * ROUNDS * 2, wrong: [] });
  });

  it("records each actor for raw queries and after reads that Prisma merges", async () => {
    await concurrently((id, wait) =>
      prisma.$transaction(async (tx) => {
        await wait();
        await tx.invoice.findUnique({ where: { id } });
        version += 1;
        await tx.$executeRaw`UPDATE invoice SET status = ${`raw${version}`} WHERE id = ${id}`;
      }),
    );
    await concurrently(async (id) => {
      await prisma.invoice.findUnique({ where: { id } });
      await write(prisma, id);
    });
    expect(await events()).toEqual({ total: CONCURRENT * ROUNDS * 2, wrong: [] });
  });

  it("records the actor of a scope opened inside a transaction", async () => {
    const wait = barrier(CONCURRENT);
    await Promise.all(
      Array.from({ length: CONCURRENT }, (_, index) =>
        audit.as(user("outer"), () =>
          prisma.$transaction(async (tx) => {
            await wait();
            const actor = owner(index + 1);
            await (actor === null
              ? Promise.resolve()
              : audit.as(user(actor), () => write(tx, index + 1)));
          }),
        ),
      ),
    );
    expect(await events()).toEqual({ total: CONCURRENT - 1, wrong: [] });
  });

  it("records each actor for extended clients, wrapped before or after $extends()", async () => {
    const extension = { name: "noop", query: { $allOperations: passThrough } };
    const extendedAfter = prisma.$extends(extension);
    const wrappedExtended = wrapPrisma(createClient().$extends(extension));
    for (const client of [extendedAfter, wrappedExtended]) {
      await concurrently((id, wait) =>
        client.$transaction(async (tx) => {
          await wait();
          await write(tx, id);
        }),
      );
    }
    await wrappedExtended.$disconnect();
    expect(await events()).toEqual({ total: CONCURRENT * ROUNDS * 2, wrong: [] });
  });

  it("records each actor of auditTransaction()", async () => {
    await concurrently((id, wait) =>
      auditTransaction(prisma as PrismaTransactionRunner<Queries>, async (tx) => {
        await wait();
        await write(tx, id);
      }),
    );
    expect(await events()).toEqual({ total: CONCURRENT * ROUNDS, wrong: [] });
  });

  it("refuses scoped queries of a client that is not wrapped, and writes nothing", async () => {
    const unwrapped = createClient();
    try {
      for (const run of [
        () => write(unwrapped, 1),
        () => unwrapped.$transaction((tx) => write(tx, 1)),
        () => unwrapped.$transaction([write(unwrapped, 1)]),
      ]) {
        await expect(audit.as(user("usr_1"), run)).rejects.toThrow("wrapPrisma()");
      }
      expect(await events()).toEqual({ total: 0, wrong: [] });
      await write(unwrapped, CONCURRENT);
      expect(await events()).toEqual({ total: 1, wrong: [] });
    } finally {
      await unwrapped.$disconnect();
    }
  });

  it("returns the same client, and wrapping it twice changes nothing", async () => {
    expect(prisma).toBe(plain);
    expect(wrapPrisma(prisma)).toBe(prisma);
    await audit.as(user("usr_1"), () => write(prisma, 1));
    expect(await events()).toEqual({ total: 1, wrong: [] });
  });
});

function passThrough({
  args,
  query,
}: {
  args: unknown;
  query: (args: unknown) => Promise<unknown>;
}): Promise<unknown> {
  return query(args);
}
