import { audit, decodeScope, encodeScope, setConfigValue, tagSql } from "@auditstream/node";
import {
  createTestDatabase,
  type NeonProxyInstance,
  startNeonProxy,
  stopTestCluster,
  type TestDatabase,
} from "@auditstream/test-utils";
import { neon, neonConfig } from "@neondatabase/serverless";
import { eq as eq045 } from "drizzle-orm";
import { drizzle as drizzle045 } from "drizzle-orm/neon-http";
import { integer as int045, pgTable as pgTable045, text as text045 } from "drizzle-orm/pg-core";
import { eq as eqV1, sql as sqlV1 } from "drizzle-orm-v1";
import { drizzle as drizzleV1 } from "drizzle-orm-v1/neon-http";
import { integer as intV1, pgTable as pgTableV1, text as textV1 } from "drizzle-orm-v1/pg-core";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditComment } from "../../src/index.js";
import { wrapNeonHttp } from "../../src/neon-http.js";

const invoice045 = pgTable045("invoice", {
  id: int045("id").primaryKey(),
  status: text045("status"),
});

const invoiceV1 = pgTableV1("invoice", {
  id: intV1("id").primaryKey(),
  status: textV1("status"),
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("wrapNeonHttp() + Drizzle 0.45 and 1.x Neon HTTP integration", () => {
  let db: TestDatabase;
  let proxy: NeonProxyInstance;
  let adminClient: pg.Client;

  beforeAll(async () => {
    db = await createTestDatabase();
    proxy = await startNeonProxy({ database: db.database });
    neonConfig.fetchEndpoint = proxy.fetchEndpoint;

    adminClient = new pg.Client({ connectionString: db.adminUrl });
    await adminClient.connect();
  });

  afterAll(async () => {
    await adminClient?.end();
    await proxy?.stop();
    await db?.drop();
    await stopTestCluster();
  });

  async function resetAuditState(): Promise<string> {
    await adminClient.query("DELETE FROM line_item; DELETE FROM invoice;");
    const res = await adminClient.query<{ m: string }>(
      "SELECT coalesce(max(id), 0)::text AS m FROM auditstream.changes",
    );
    return res.rows[0]?.m ?? "0";
  }

  async function fetchInvoiceRows(startId: string) {
    return (
      await adminClient.query<{
        op: string;
        pk: number;
        actor_id: string | null;
        actor_source: string | null;
      }>(
        `SELECT op, (record_id->>'id')::int AS pk, actor->>'id' AS actor_id, actor_source
           FROM auditstream.changes
          WHERE id > $1 AND table_name = 'invoice'
          ORDER BY id ASC`,
        [startId],
      )
    ).rows;
  }

  it("captures insert, update, delete, and db.batch([update, delete]) with Drizzle 0.45", async () => {
    const startId = await resetAuditState();
    const sql = wrapNeonHttp(neon(proxy.urlFor(db.database)));
    const orm = drizzle045({ client: sql });

    await audit.as({ type: "user", id: "nh45_insert" }, () =>
      orm.insert(invoice045).values([
        { id: 1, status: "a" },
        { id: 2, status: "b" },
      ]),
    );
    await audit.as({ type: "user", id: "nh45_update" }, () =>
      orm.update(invoice045).set({ status: "u1" }).where(eq045(invoice045.id, 1)),
    );
    await audit.as({ type: "user", id: "nh45_batch" }, () =>
      orm.batch([
        orm.update(invoice045).set({ status: "batched" }).where(eq045(invoice045.id, 1)),
        orm.delete(invoice045).where(eq045(invoice045.id, 2)),
      ]),
    );
    await audit.as({ type: "user", id: "nh45_delete" }, () =>
      orm.delete(invoice045).where(eq045(invoice045.id, 1)),
    );

    const rows = await fetchInvoiceRows(startId);
    expect(rows).toEqual([
      { op: "INSERT", pk: 1, actor_id: "nh45_insert", actor_source: "comment" },
      { op: "INSERT", pk: 2, actor_id: "nh45_insert", actor_source: "comment" },
      { op: "UPDATE", pk: 1, actor_id: "nh45_update", actor_source: "comment" },
      { op: "UPDATE", pk: 1, actor_id: "nh45_batch", actor_source: "comment" },
      { op: "DELETE", pk: 2, actor_id: "nh45_batch", actor_source: "comment" },
      { op: "DELETE", pk: 1, actor_id: "nh45_delete", actor_source: "comment" },
    ]);
  });

  it("captures insert, update, delete, and db.batch([update, delete]) with Drizzle 1.x", async () => {
    const startId = await resetAuditState();
    const sql = wrapNeonHttp(neon(proxy.urlFor(db.database)));
    const orm = drizzleV1({ client: sql });

    await audit.as({ type: "user", id: "nhv1_insert" }, () =>
      orm.insert(invoiceV1).values([
        { id: 10, status: "a" },
        { id: 11, status: "b" },
      ]),
    );
    await audit.as({ type: "user", id: "nhv1_update" }, () =>
      orm.update(invoiceV1).set({ status: "u1" }).where(eqV1(invoiceV1.id, 10)),
    );
    await audit.as({ type: "user", id: "nhv1_batch" }, () =>
      orm.batch([
        orm.update(invoiceV1).set({ status: "batched" }).where(eqV1(invoiceV1.id, 10)),
        orm.delete(invoiceV1).where(eqV1(invoiceV1.id, 11)),
      ]),
    );
    await audit.as({ type: "user", id: "nhv1_delete" }, () =>
      orm.delete(invoiceV1).where(eqV1(invoiceV1.id, 10)),
    );

    const rows = await fetchInvoiceRows(startId);
    expect(rows).toEqual([
      { op: "INSERT", pk: 10, actor_id: "nhv1_insert", actor_source: "comment" },
      { op: "INSERT", pk: 11, actor_id: "nhv1_insert", actor_source: "comment" },
      { op: "UPDATE", pk: 10, actor_id: "nhv1_update", actor_source: "comment" },
      { op: "UPDATE", pk: 10, actor_id: "nhv1_batch", actor_source: "comment" },
      { op: "DELETE", pk: 11, actor_id: "nhv1_batch", actor_source: "comment" },
      { op: "DELETE", pk: 10, actor_id: "nhv1_delete", actor_source: "comment" },
    ]);
  });

  it("leak check: HTTP transaction with set_config followed by a plain query stores set_config then NULL", async () => {
    const startId = await resetAuditState();
    const sql = wrapNeonHttp(neon(proxy.urlFor(db.database)));

    await sql.query("INSERT INTO invoice (id, status) VALUES ($1, $2)", [50, "seed"]);

    const actorPayload = setConfigValue({ actor: { type: "user", id: "nh_setcfg" } });
    await sql.transaction([
      sql.query("SELECT set_config('auditstream.actor', $1, true)", [actorPayload]),
      sql.query("UPDATE invoice SET status = $1 WHERE id = $2", ["in_tx", 50]),
    ]);

    await sql.query("UPDATE invoice SET status = $1 WHERE id = $2", ["after_tx", 50]);

    const rows = await fetchInvoiceRows(startId);
    expect(rows).toEqual([
      { op: "INSERT", pk: 50, actor_id: null, actor_source: null },
      { op: "UPDATE", pk: 50, actor_id: "nh_setcfg", actor_source: "set_config" },
      { op: "UPDATE", pk: 50, actor_id: null, actor_source: null },
    ]);
  });

  it("40 concurrent requests with distinct actors over Neon HTTP produce zero wrong actors", async () => {
    const startId = await resetAuditState();
    const sql = wrapNeonHttp(neon(proxy.urlFor(db.database)));
    const orm = drizzle045({ client: sql });

    const ids = Array.from({ length: 40 }, (_, i) => i);
    await orm.insert(invoice045).values(ids.map((i) => ({ id: 100 + i, status: "seed" })));

    await Promise.all(
      ids.map((i) =>
        audit.as({ type: "user", id: `nhc_${i}` }, async () => {
          await sleep((i * 7) % 19);
          await orm
            .update(invoice045)
            .set({ status: `nhc_${i}` })
            .where(eq045(invoice045.id, 100 + i));
        }),
      ),
    );

    const rows = await fetchInvoiceRows(startId);
    const updates = rows.filter((r) => r.op === "UPDATE");
    expect(updates).toHaveLength(40);
    for (const row of updates) {
      expect(row.actor_source).toBe("comment");
      expect(row.actor_id).toBe(`nhc_${row.pk - 100}`);
    }
  });

  it("inside a scope, the active actor replaces an existing tag for sql.query(), array-form sql.transaction([...]), and a prepared Drizzle 1.x query", async () => {
    const startId = await resetAuditState();
    const sql = wrapNeonHttp(neon(proxy.urlFor(db.database)));
    const orm = drizzleV1({ client: sql });
    const user = (id: string) => ({ type: "user" as const, id });
    const update = "UPDATE invoice SET status = $1 WHERE id = $2";
    const otherTag = encodeScope({ actor: user("nhr_other") });
    const mergedFor = (id: number) =>
      `UPDATE invoice SET status = 'merged' WHERE id = ${id} /*traceparent='00-ab-cd-01',auditstream='${otherTag}'*/`;

    await sql.query(
      "INSERT INTO invoice (id, status) SELECT g, 'open' FROM generate_series(200, 209) g",
    );

    // Text tagged for another actor, sent with sql.query() inside bob's scope.
    await audit.as(user("nhr_bob"), () =>
      sql.query(tagSql(update, { actor: user("nhr_alice") }), ["paid", 200]),
    );
    // Built in carol's scope, sent from a nested ai_agent scope acting on her behalf.
    await audit.as(user("nhr_carol"), async () => {
      const builtAsCarol = tagSql(update);
      await audit.as({ type: "ai_agent", id: "nhr_agent", onBehalfOf: user("nhr_carol") }, () =>
        sql.query(builtAsCarol, ["approved", 201]),
      );
    });
    // A merged sqlcommenter comment that names another actor.
    await audit.as(user("nhr_dave"), () => sql.query(mergedFor(202)));
    // Array-form transaction mixing a tag for another actor, the scope's own tag, and a merged comment.
    await audit.as(user("nhr_erin"), () =>
      sql.transaction([
        sql.query(tagSql(update, { actor: user("nhr_alice") }), ["tx", 203]),
        sql.query(tagSql(update), ["tx", 204]),
        sql.query(mergedFor(205)),
      ]),
    );
    // Drizzle 1.x: a lazily prepared .comment(auditComment()) query built by frank, reused by grace.
    // biome-ignore lint/suspicious/noExplicitAny: Drizzle 1.x prepared query
    let markPaid: any;
    const pay = (id: number): Promise<unknown> => {
      markPaid ??= orm
        .update(invoiceV1)
        .set({ status: "paid" })
        .where(eqV1(invoiceV1.id, sqlV1.placeholder("id")))
        .comment(auditComment())
        .prepare("nhr_mark_paid");
      return markPaid.execute({ id });
    };
    await audit.as(user("nhr_frank"), () => pay(206));
    await audit.as(user("nhr_grace"), () => pay(207));
    // Outside any scope an explicit tag is kept.
    await sql.query(tagSql(update, { actor: user("nhr_svc") }), ["kept", 208]);

    // What the server ran: the scope's own tag unchanged; a retagged merged comment keeps traceparent.
    const currentQuery = async (text: string): Promise<string> =>
      ((await sql.query(text)) as Array<{ q: string }>)[0]?.q ?? "";
    const own = tagSql("SELECT current_query() AS q", { actor: user("nhr_heidi") });
    expect(await audit.as(user("nhr_heidi"), () => currentQuery(own))).toBe(own);
    const ran = await audit.as(user("nhr_ivan"), () =>
      currentQuery(
        `SELECT current_query() AS q /*traceparent='00-ab-cd-01',auditstream='${otherTag}'*/`,
      ),
    );
    expect(ran.match(/auditstream='/g)).toHaveLength(1);
    expect(ran).toContain("/*traceparent='00-ab-cd-01'*/");
    expect(decodeScope(ran).actor).toEqual(user("nhr_ivan"));

    const rows = await adminClient.query(
      `SELECT (record_id->>'id')::int AS pk, actor->>'id' AS actor_id,
              actor->'onBehalfOf'->>'id' AS obo, actor_source
         FROM auditstream.changes
        WHERE id > $1 AND table_name = 'invoice' AND op = 'UPDATE'
        ORDER BY id ASC`,
      [startId],
    );
    expect(rows.rows).toEqual([
      { pk: 200, actor_id: "nhr_bob", obo: null, actor_source: "comment" },
      { pk: 201, actor_id: "nhr_agent", obo: "nhr_carol", actor_source: "comment" },
      { pk: 202, actor_id: "nhr_dave", obo: null, actor_source: "comment" },
      { pk: 203, actor_id: "nhr_erin", obo: null, actor_source: "comment" },
      { pk: 204, actor_id: "nhr_erin", obo: null, actor_source: "comment" },
      { pk: 205, actor_id: "nhr_erin", obo: null, actor_source: "comment" },
      { pk: 206, actor_id: "nhr_frank", obo: null, actor_source: "comment" },
      { pk: 207, actor_id: "nhr_grace", obo: null, actor_source: "comment" },
      { pk: 208, actor_id: "nhr_svc", obo: null, actor_source: "comment" },
    ]);
  });

  it("captures the actor of each query in a callback-form transaction", async () => {
    const startId = await resetAuditState();
    const sql = wrapNeonHttp(neon(proxy.urlFor(db.database)));
    const user = (id: string) => ({ type: "user" as const, id });
    const update = "UPDATE invoice SET status = $1 WHERE id = $2";

    await sql.query(
      "INSERT INTO invoice (id, status) SELECT g, 'open' FROM generate_series(500, 504) g",
    );
    await audit.as(user("nhtx_alice"), () =>
      sql.transaction(
        (txn) => [
          txn.query(update, ["a", 500]),
          txn.query(tagSql(update, { actor: user("nhtx_other") }), ["b", 501]),
          txn`UPDATE invoice SET status = 'template' WHERE id = 502`,
        ],
        { isolationLevel: "Serializable" },
      ),
    );
    // Concurrent transactions keep their own actors.
    await Promise.all([
      audit.as(user("nhtx_bob"), () => sql.transaction((txn) => [txn.query(update, ["c", 503])])),
      audit.as(user("nhtx_carol"), () => sql.transaction((txn) => [txn.query(update, ["d", 504])])),
    ]);
    // A failing transaction leaves no event.
    await expect(
      audit.as(user("nhtx_dave"), () =>
        sql.transaction((txn) => [txn.query(update, ["e", 500]), txn.query("SELECT 1 / 0")]),
      ),
    ).rejects.toThrow();

    const rows = (await fetchInvoiceRows(startId)).filter((row) => row.op === "UPDATE");
    expect(rows.map((row) => [row.pk, row.actor_id]).sort()).toEqual([
      [500, "nhtx_alice"],
      [501, "nhtx_alice"],
      [502, null],
      [503, "nhtx_bob"],
      [504, "nhtx_carol"],
    ]);
  });

  it("36 concurrent scopes sending text tagged for another actor, alone and in array-form transactions, produce zero wrong actors", async () => {
    const startId = await resetAuditState();
    const sql = wrapNeonHttp(neon(proxy.urlFor(db.database)));
    const ids = Array.from({ length: 36 }, (_, i) => i);
    // Built once, outside any request scope, for an actor that never runs it.
    const tagged = tagSql("UPDATE invoice SET status = $1 WHERE id = $2", {
      actor: { type: "service", id: "nhrc_builder" },
    });

    await sql.query(
      "INSERT INTO invoice (id, status) SELECT g, 'seed' FROM generate_series(300, 399) g",
    );
    await Promise.all(
      ids.map((i) =>
        audit.as({ type: "user", id: `nhrc_${i}` }, async () => {
          await sleep((i * 7) % 13);
          await sql.query(tagged, [`single_${i}`, 300 + i]);
          await sleep((i * 5) % 7);
          await sql.transaction([sql.query(tagged, [`tx_${i}`, 350 + i])]);
        }),
      ),
    );

    const rows = (await fetchInvoiceRows(startId)).filter((r) => r.op === "UPDATE");
    expect(rows).toHaveLength(72);
    const wrong = rows.filter(
      (r) =>
        r.actor_source !== "comment" ||
        r.actor_id !== `nhrc_${r.pk >= 350 ? r.pk - 350 : r.pk - 300}`,
    );
    expect(wrong).toEqual([]);
  });
});
