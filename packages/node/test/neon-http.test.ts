import { describe, expect, it } from "vitest";
import { audit, decodeScope, encodeScope, isTagged, tagSql } from "../src/index.js";
import { type NeonHttpClientLike, wrapNeonHttp } from "../src/neon-http.js";

interface LazyQuery {
  readonly text: string;
  readonly params: unknown[] | undefined;
  readonly opts: unknown;
}

interface FakeNeonHttpClient extends NeonHttpClientLike {
  (text: string, params?: unknown[], opts?: unknown): LazyQuery;
  (strings: TemplateStringsArray, ...values: unknown[]): string;
  query(text: string, params?: unknown[], opts?: unknown): LazyQuery;
  transaction(
    queries: readonly LazyQuery[] | ((txn: FakeNeonHttpClient) => readonly LazyQuery[]),
    opts?: unknown,
  ): Promise<readonly LazyQuery[]>;
  readonly queryCalls: LazyQuery[];
  readonly templateCalls: string[];
  readonly txCalls: Array<{ readonly queries: readonly LazyQuery[]; readonly opts: unknown }>;
}

function createFakeNeonHttp(): FakeNeonHttpClient {
  const queryCalls: LazyQuery[] = [];
  const templateCalls: string[] = [];
  const txCalls: Array<{ readonly queries: readonly LazyQuery[]; readonly opts: unknown }> = [];

  const query = (text: string, params?: unknown[], opts?: unknown): LazyQuery => {
    const entry: LazyQuery = { text, params, opts };
    queryCalls.push(entry);
    return entry;
  };

  const fn = ((first: unknown, ...rest: unknown[]) => {
    if (typeof first === "string") {
      return query(first, rest[0] as unknown[] | undefined, rest[1]);
    }
    const strings = first as TemplateStringsArray;
    templateCalls.push(`${strings.join("?")}:${rest.join(",")}`);
    return "template-result";
  }) as FakeNeonHttpClient;

  Object.assign(fn, {
    query,
    queryCalls,
    templateCalls,
    txCalls,
    // Mirrors @neondatabase/serverless: the callback runs synchronously and gets the raw client.
    transaction(
      queriesOrCallback: readonly LazyQuery[] | ((txn: FakeNeonHttpClient) => readonly LazyQuery[]),
      opts?: unknown,
    ) {
      const queries =
        typeof queriesOrCallback === "function" ? queriesOrCallback(fn) : queriesOrCallback;
      txCalls.push({ queries, opts });
      return Promise.resolve(queries);
    },
  });

  return fn;
}

describe("wrapNeonHttp()", () => {
  it("is idempotent when called twice", () => {
    const raw = createFakeNeonHttp();
    const wrappedOnce = wrapNeonHttp(raw);
    const wrappedTwice = wrapNeonHttp(wrappedOnce);
    expect(wrappedTwice).toBe(wrappedOnce);
  });

  it("tags query() and plain string calls inside a scope, and preserves params and opts", async () => {
    const raw = createFakeNeonHttp();
    const sql = wrapNeonHttp(raw);
    const opts = { arrayMode: true };

    await audit.as({ type: "user", id: "nh_1" }, () => {
      sql.query("UPDATE invoice SET status = $1 WHERE id = $2", ["paid", 1], opts);
      sql("DELETE FROM invoice WHERE id = $1", [2], opts);
    });

    expect(raw.queryCalls).toHaveLength(2);
    for (const call of raw.queryCalls) {
      expect(isTagged(call.text)).toBe(true);
      expect(decodeScope(call.text).actor).toEqual({ type: "user", id: "nh_1" });
      expect(call.opts).toBe(opts);
    }
    expect(raw.queryCalls[0]?.params).toEqual(["paid", 1]);
    expect(raw.queryCalls[1]?.params).toEqual([2]);
  });

  it("captures each query's actor at construction time for transaction([...])", async () => {
    const raw = createFakeNeonHttp();
    const sql = wrapNeonHttp(raw);

    const q1 = await audit.as({ type: "user", id: "actor_a" }, () =>
      sql.query("UPDATE invoice SET status = $1 WHERE id = $2", ["a", 1]),
    );
    const q2 = await audit.as({ type: "service", id: "actor_b" }, () =>
      sql.query("UPDATE invoice SET status = $1 WHERE id = $2", ["b", 2]),
    );
    const q3 = sql.query("UPDATE invoice SET status = $1 WHERE id = $2", ["c", 3]);

    // Execute outside any scope: each lazy query must keep the actor read when built.
    const executed = await sql.transaction([q1, q2, q3], { isolationLevel: "ReadCommitted" });
    expect(executed).toHaveLength(3);
    expect(decodeScope(executed[0]?.text ?? "").actor).toEqual({ type: "user", id: "actor_a" });
    expect(decodeScope(executed[1]?.text ?? "").actor).toEqual({ type: "service", id: "actor_b" });
    expect(isTagged(executed[2]?.text ?? "")).toBe(false);
    expect(raw.txCalls[0]?.opts).toEqual({ isolationLevel: "ReadCommitted" });
  });

  it("lets the active scope replace an existing tag, keeps its own tag unchanged, and leaves tagged-template calls untouched", async () => {
    const raw = createFakeNeonHttp();
    const sql = wrapNeonHttp(raw);
    const outer = { type: "user", id: "outer" } as const;

    const preTagged = tagSql("UPDATE invoice SET status = $1", {
      actor: { type: "service", id: "pre" },
    });

    await audit.as(outer, () => {
      sql.query(preTagged, ["done"]);
      sql(tagSql("SELECT 1"));
      const tpl = sql`SELECT ${99}`;
      expect(tpl).toBe("template-result");
    });
    // Outside any scope an explicit tag is kept.
    sql.query(preTagged, ["outside"]);

    expect(raw.queryCalls).toHaveLength(3);
    expect(raw.queryCalls[0]?.text).toBe(
      tagSql("UPDATE invoice SET status = $1", { actor: outer }),
    );
    expect(raw.queryCalls[1]?.text).toBe(tagSql("SELECT 1", { actor: outer }));
    expect(raw.queryCalls[2]?.text).toBe(preTagged);
    expect(raw.templateCalls).toEqual(["SELECT ?:99"]);
  });

  it("retags each query of an array-form transaction for the scope that builds it and keeps other keys", async () => {
    const raw = createFakeNeonHttp();
    const sql = wrapNeonHttp(raw);
    const erin = { type: "user", id: "erin" } as const;
    const carol = { type: "user", id: "carol" } as const;
    const agent = { type: "ai_agent", id: "billing-agent", onBehalfOf: carol } as const;
    const otherActor = { actor: { type: "service", id: "svc_other" } } as const;
    const merged = `UPDATE invoice SET status = $1 WHERE id = 3 /*traceparent='00-ab-cd-01',auditstream='${encodeScope(otherActor)}'*/`;

    const executed = await audit.as(erin, () =>
      sql.transaction([
        sql.query(tagSql("UPDATE invoice SET status = $1 WHERE id = 1", otherActor), ["a"]),
        sql.query(tagSql("UPDATE invoice SET status = $1 WHERE id = 2"), ["b"]),
        sql.query(merged, ["c"]),
      ]),
    );
    // Built in carol's scope, queued in a nested agent scope: the scope that calls query() wins.
    const nested = await audit.as(carol, () => {
      const builtAsCarol = tagSql("UPDATE invoice SET status = $1 WHERE id = 4");
      return audit.as(agent, () => sql.transaction([sql.query(builtAsCarol, ["d"])]));
    });

    expect(executed).toHaveLength(3);
    expect(executed[1]?.text).toBe(
      tagSql("UPDATE invoice SET status = $1 WHERE id = 2", { actor: erin }),
    );
    for (const query of [...executed, ...nested]) {
      expect(query.text.match(/auditstream='/g)).toHaveLength(1);
    }
    for (const query of executed) {
      expect(decodeScope(query.text).actor).toEqual(erin);
    }
    expect(executed[2]?.text).toContain("/*traceparent='00-ab-cd-01'*/");
    expect(decodeScope(nested[0]?.text ?? "").actor).toEqual(agent);
    expect(raw.txCalls).toHaveLength(2);
    expect(executed.map((query) => query.params)).toEqual([["a"], ["b"], ["c"]]);
  });

  it("tags query() and plain string calls of the client in a transaction callback", async () => {
    const raw = createFakeNeonHttp();
    const sql = wrapNeonHttp(raw);
    const alice = { type: "user", id: "alice" } as const;
    const bob = { type: "user", id: "bob" } as const;
    const carol = { type: "user", id: "carol" } as const;
    const opts = { isolationLevel: "Serializable" };

    const executed = await audit.as(alice, () =>
      sql.transaction(
        (txn) => [
          txn.query("UPDATE invoice SET status = $1 WHERE id = 1", ["a"]),
          txn("UPDATE invoice SET status = $1 WHERE id = 2", ["b"]),
          txn.query(tagSql("UPDATE invoice SET status = 'c' WHERE id = 3", { actor: bob })),
          sql.query("UPDATE invoice SET status = 'd' WHERE id = 4"),
        ],
        opts,
      ),
    );
    expect(executed.map((query) => decodeScope(query.text).actor)).toEqual([
      alice,
      alice,
      alice,
      alice,
    ]);
    for (const query of executed) {
      expect(query.text.match(/auditstream='/g)).toHaveLength(1);
    }
    expect(executed.map((query) => query.params)).toEqual([["a"], ["b"], undefined, undefined]);
    expect(raw.txCalls[0]?.opts).toBe(opts);

    // Each query takes the scope in which it is built; outside a scope nothing is added.
    const perQuery = await audit.as(alice, () => {
      let built: readonly LazyQuery[] = [];
      return sql.transaction((txn) => {
        built = [txn.query("SELECT 1")];
        void audit.as(carol, () => {
          built = [...built, txn.query("SELECT 2")];
        });
        return built;
      });
    });
    expect(perQuery.map((query) => decodeScope(query.text).actor?.id)).toEqual(["alice", "carol"]);
    const outside = await sql.transaction((txn) => [txn.query("SELECT 3")]);
    expect(outside[0]?.text).toBe("SELECT 3");

    // Templates stay untouched, also in the callback.
    await audit.as(alice, () =>
      sql.transaction((txn) => {
        expect(txn`SELECT ${7}`).toBe("template-result");
        return [];
      }),
    );
    expect(raw.templateCalls).toEqual(["SELECT ?:7"]);
  });

  it("propagates errors of a transaction callback and accepts clients without transaction()", async () => {
    const sql = wrapNeonHttp(createFakeNeonHttp());
    expect(() =>
      sql.transaction(() => {
        throw new Error("callback boom");
      }),
    ).toThrow("callback boom");

    const { query } = createFakeNeonHttp();
    const withoutTransaction = wrapNeonHttp(
      Object.assign(() => undefined, { query }) as unknown as NeonHttpClientLike,
    );
    expect(withoutTransaction.transaction).toBeUndefined();

    // A driver that passes something without query() to the callback gets it through unchanged.
    const templateOnly = (): string => "template-only";
    const old = wrapNeonHttp(
      Object.assign(() => undefined, {
        query,
        transaction: (callback: (txn: unknown) => unknown) => callback(templateOnly),
      }) as unknown as NeonHttpClientLike,
    );
    const seen = (old.transaction as unknown as (cb: (txn: unknown) => unknown) => unknown)(
      (txn) => txn,
    );
    expect(seen).toBe(templateOnly);
  });
});

describe("wrapNeonHttp() and SQL text that ends inside a token", () => {
  it("sends the text untagged, so PostgreSQL rejects it instead of running the tag as SQL", async () => {
    const raw = createFakeNeonHttp();
    const sql = wrapNeonHttp(raw);
    const open = ["SELECT 'abc", 'SELECT "abc', "SELECT $$abc", "SELECT 1 /* abc"];

    await audit.as({ type: "user", id: "௾" }, () => {
      for (const text of open) {
        sql.query(text);
        sql(text);
      }
    });

    expect(raw.queryCalls.map((call) => call.text)).toEqual(open.flatMap((text) => [text, text]));
  });
});
