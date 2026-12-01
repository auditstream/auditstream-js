import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTestDatabase, stopTestCluster, type TestDatabase } from "@auditstream/test-utils";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The cases of the specification that the database answers, against SQL written by
// scripts/engine-fixtures.mjs with the CLI that engine.json names.

const FIXTURES = fileURLToPath(new URL("fixtures", import.meta.url));
const CONFORMANCE = resolve(fileURLToPath(new URL("../../../../conformance", import.meta.url)));

interface Event {
  actor: unknown;
  context: unknown;
  actor_source: string | null;
}

interface TransportCase {
  name: string;
  input: { sql: string; set_config?: string | null; jwt_claims?: string | null };
  expected: Event;
}

interface CaptureRow {
  table_name: string;
  op: string;
  record_id: unknown;
  changed: string[] | null;
  actor: unknown;
  actor_source: string | null;
  before_keys: string[] | null;
  after_keys: string[] | null;
}

interface CaptureCase {
  name: string;
  input: {
    schema_sql: string;
    steps: {
      sql: string;
      role: "app" | "admin";
      set_config?: string | null;
      jwt_claims?: string | null;
    }[];
  };
  expected: { rows: CaptureRow[]; step_errors?: { step_index: number; sqlstate: string }[] };
}

function cases<T>(file: string): T[] {
  return (JSON.parse(readFileSync(resolve(CONFORMANCE, file), "utf8")) as { cases: T[] }).cases;
}

/** The `CREATE` statements of all cases, without repetitions. */
function schemaOf(captureCases: readonly CaptureCase[]): string {
  const statements = captureCases.flatMap(({ input }) => input.schema_sql.split(/;\s*(?:\n|$)/));
  return [...new Set(statements.filter(Boolean))].join(";\n");
}

const KIT = cases<CaptureCase>("capture/kit-t1-t9.json");
const EDGE = cases<CaptureCase>("capture/edge-tables.json");
const CAPTURE = [
  ...KIT.map((testCase) => ({ testCase, schema: schemaOf(KIT), migration: "engine.sql" })),
  ...EDGE.map((testCase) => ({ testCase, schema: schemaOf(EDGE), migration: "engine-edge.sql" })),
];
const TRANSPORT = [
  ...cases<TransportCase>("transport/decode.json").map((testCase) => ({
    kind: "decode",
    testCase,
  })),
  ...cases<TransportCase>("transport/precedence.json").map((testCase) => ({
    kind: "precedence",
    testCase,
  })),
];

async function connect(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

async function migrated(schema: string, migration: string): Promise<TestDatabase> {
  const db = await createTestDatabase();
  const admin = await connect(db.adminUrl);
  try {
    await admin.query("DROP SCHEMA IF EXISTS auditstream CASCADE");
    await admin.query("DROP TABLE IF EXISTS line_item, invoice CASCADE");
    await admin.query(schema);
    await admin.query(
      "GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO app_user",
    );
    await admin.query(readFileSync(resolve(FIXTURES, migration), "utf8"));
  } finally {
    await admin.end();
  }
  return db;
}

async function setLocal(client: pg.Client, name: string, value: string | null | undefined) {
  if (typeof value === "string") {
    await client.query("SELECT pg_catalog.set_config($1, $2, true)", [name, value]);
  }
}

describe("transport conformance in the database", () => {
  let db: TestDatabase;
  let app: pg.Client;

  beforeAll(async () => {
    db = await migrated(schemaOf(KIT), "engine.sql");
    app = await connect(db.appUrl);
    await app.query(
      "INSERT INTO invoice VALUES (1, 'open', 100, 's1'), (2, 'open', 50, 's2'), (3, 'open', 10, 's3')",
    );
  });

  afterAll(async () => {
    await app?.end();
    await db?.drop();
  });

  it.each(TRANSPORT)("$kind: $testCase.name", async ({ testCase: { input, expected } }) => {
    if (input.set_config === "") {
      // After the transaction that set it, the setting reads as an empty string.
      await app.query("BEGIN");
      await setLocal(app, "auditstream.actor", '{"type":"user","id":"earlier"}');
      await app.query("COMMIT");
    }
    await app.query("BEGIN");
    try {
      if (/^\s*INSERT INTO invoice/i.test(input.sql)) {
        await app.query("DELETE FROM invoice WHERE id = 1");
      }
      await setLocal(app, "request.jwt.claims", input.jwt_claims);
      await setLocal(app, "auditstream.actor", input.set_config || null);
      await app.query(input.sql);
      const { rows } = await app.query<Event>(
        `SELECT actor, context, actor_source FROM auditstream.changes
          WHERE xact_id = pg_catalog.pg_current_xact_id() ORDER BY id DESC LIMIT 1`,
      );
      expect(rows).toEqual([
        {
          actor: expected.actor,
          context: expected.context,
          actor_source: expected.actor_source,
        },
      ]);
    } finally {
      await app.query("ROLLBACK");
    }
  });
});

describe("capture conformance in the database", () => {
  afterAll(async () => {
    await stopTestCluster();
  });

  it.each(CAPTURE)("$testCase.name", async ({ testCase, schema, migration }) => {
    const db = await migrated(schema, migration);
    try {
      const errors: { step_index: number; sqlstate: string | undefined }[] = [];
      for (const [index, step] of testCase.input.steps.entries()) {
        const client = await connect(step.role === "app" ? db.appUrl : db.adminUrl);
        try {
          await client.query("BEGIN");
          await setLocal(client, "request.jwt.claims", step.jwt_claims);
          await setLocal(client, "auditstream.actor", step.set_config);
          await client.query(step.sql);
          await client.query("COMMIT");
        } catch (error: unknown) {
          errors.push({ step_index: index, sqlstate: (error as { code?: string }).code });
        } finally {
          await client.end();
        }
      }
      expect(errors).toEqual(testCase.expected.step_errors ?? []);

      const admin = await connect(db.adminUrl);
      try {
        const { rows } = await admin.query<CaptureRow>(
          `SELECT table_name, op, record_id, changed, actor, actor_source,
                  (SELECT array_agg(k ORDER BY k COLLATE "C") FROM jsonb_object_keys(before) k) AS before_keys,
                  (SELECT array_agg(k ORDER BY k COLLATE "C") FROM jsonb_object_keys(after) k) AS after_keys
             FROM auditstream.changes ORDER BY id`,
        );
        const sorted = (keys: string[] | null): string[] | null => keys && [...keys].sort();
        expect(rows).toEqual(
          testCase.expected.rows.map((row) => ({
            ...row,
            before_keys: sorted(row.before_keys),
            after_keys: sorted(row.after_keys),
          })),
        );
      } finally {
        await admin.end();
      }
    } finally {
      await db.drop();
    }
  });
});
