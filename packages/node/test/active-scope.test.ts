import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type Actor, audit, decodeScope } from "../src/index.js";
import { type NeonHttpClientLike, wrapNeonHttp } from "../src/neon-http.js";
import { type PgPoolLike, wrapPgPool } from "../src/pg.js";
import { type PostgresJsLike, wrapPostgresJs } from "../src/postgres-js.js";

interface ActiveScopeCase {
  readonly name: string;
  readonly input: { readonly sql: string; readonly active_actor: Actor | null };
  readonly expected: {
    readonly actor: Record<string, unknown> | null;
    readonly actor_source: "comment" | "invalid" | null;
    readonly auditstream_keys: number;
    readonly kept_pairs: readonly string[];
    readonly may_send_unchanged: boolean;
  };
}

const { cases } = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../conformance/transport/active-scope.json", import.meta.url)),
    "utf8",
  ),
) as { readonly cases: readonly ActiveScopeCase[] };

/** Sends one statement through a driver wrapper and returns the text the driver received. */
type Send = (sql: string) => Promise<string>;

function onlyText(texts: readonly string[]): string {
  expect(texts).toHaveLength(1);
  return texts[0] ?? "";
}

/** The wrappers rewrite the first argument: a text or a query config. */
function textOf(query: unknown): string {
  return typeof query === "string" ? query : String((query as { text: unknown }).text);
}

class RecordingClient {
  public constructor(private readonly texts: string[]) {}

  public query(query: unknown): Promise<{ rows: unknown[] }> {
    this.texts.push(textOf(query));
    return Promise.resolve({ rows: [] });
  }
}

class RecordingPool extends EventEmitter {
  public readonly texts: string[] = [];
  private readonly client = new RecordingClient(this.texts);

  public query(query: unknown): Promise<{ rows: unknown[] }> {
    return this.client.query(query);
  }

  public connect(): Promise<RecordingClient> {
    this.emit("connect", this.client);
    return Promise.resolve(this.client);
  }
}

function recordingPool(): { readonly pool: PgPoolLike & RecordingPool; readonly texts: string[] } {
  const pool = new RecordingPool();
  return { pool: wrapPgPool(pool as unknown as PgPoolLike & RecordingPool), texts: pool.texts };
}

function recordingPostgresJs(): { readonly sql: PostgresJsLike; readonly texts: string[] } {
  const texts: string[] = [];
  const unsafe = (text: string): Promise<unknown[]> => {
    texts.push(text);
    return Promise.resolve([]);
  };
  const reserved = Object.assign(() => Promise.resolve([]), { unsafe, release: () => undefined });
  const client = Object.assign(() => Promise.resolve([]), {
    unsafe,
    begin: (callback: (tx: typeof reserved) => unknown) => Promise.resolve(callback(reserved)),
    reserve: () => Promise.resolve(reserved),
  });
  return { sql: wrapPostgresJs(client as unknown as PostgresJsLike), texts };
}

function recordingNeon(): { readonly sql: NeonHttpClientLike; readonly texts: string[] } {
  const texts: string[] = [];
  const query = (text: string): Promise<unknown[]> => {
    texts.push(text);
    return Promise.resolve([]);
  };
  const client = Object.assign((text: string) => query(text), {
    query,
    transaction: (callback: (txn: unknown) => Promise<unknown[]>[]) =>
      Promise.all(callback(client)),
  });
  return { sql: wrapNeonHttp(client as unknown as NeonHttpClientLike), texts };
}

const ADAPTERS: ReadonlyArray<readonly [name: string, send: Send]> = [
  [
    "wrapPgPool pool.query(text)",
    async (sql) => {
      const { pool, texts } = recordingPool();
      await pool.query(sql);
      return onlyText(texts);
    },
  ],
  [
    "wrapPgPool pool.query(config)",
    async (sql) => {
      const { pool, texts } = recordingPool();
      await pool.query({ text: sql, values: [] });
      return onlyText(texts);
    },
  ],
  [
    "wrapPgPool client.query(text)",
    async (sql) => {
      const { pool, texts } = recordingPool();
      const client = (await pool.connect()) as RecordingClient;
      await client.query(sql);
      return onlyText(texts);
    },
  ],
  [
    "wrapPostgresJs unsafe(text)",
    async (text) => {
      const { sql, texts } = recordingPostgresJs();
      await (sql as unknown as { unsafe: Send }).unsafe(text);
      return onlyText(texts);
    },
  ],
  [
    "wrapPostgresJs begin() unsafe(text)",
    async (text) => {
      const { sql, texts } = recordingPostgresJs();
      const { begin } = sql as unknown as {
        begin: (callback: (tx: { unsafe: Send }) => unknown) => Promise<unknown>;
      };
      await begin((tx) => tx.unsafe(text));
      return onlyText(texts);
    },
  ],
  [
    "wrapPostgresJs reserve() unsafe(text)",
    async (text) => {
      const { sql, texts } = recordingPostgresJs();
      const { reserve } = sql as unknown as { reserve: () => Promise<{ unsafe: Send }> };
      await (await reserve()).unsafe(text);
      return onlyText(texts);
    },
  ],
  [
    "wrapNeonHttp query(text)",
    async (text) => {
      const { sql, texts } = recordingNeon();
      await (sql as unknown as { query: Send }).query(text);
      return onlyText(texts);
    },
  ],
  [
    "wrapNeonHttp transaction(callback) query(text)",
    async (text) => {
      const { sql, texts } = recordingNeon();
      const { transaction } = sql as unknown as {
        transaction: (callback: (txn: { query: Send }) => Promise<unknown>[]) => Promise<unknown>;
      };
      await transaction((txn) => [txn.query(text)]);
      return onlyText(texts);
    },
  ],
  [
    "wrapNeonHttp call(text)",
    async (text) => {
      const { sql, texts } = recordingNeon();
      await (sql as unknown as Send)(text);
      return onlyText(texts);
    },
  ],
];

/** The block comments, separated only by white space, that end the statement. */
function trailingCommentRun(sql: string): string {
  return /(?:\s*\/\*[^/]*\*\/)+\s*$/.exec(sql)?.[0] ?? "";
}

describe("transport/active-scope.json", () => {
  it("has cases", () => {
    expect(cases.length).toBeGreaterThanOrEqual(7);
  });

  for (const [adapter, send] of ADAPTERS) {
    it.each(cases)(`${adapter}: $name`, async ({ input, expected }) => {
      const sent =
        input.active_actor === null
          ? await send(input.sql)
          : await audit.as(input.active_actor, () => send(input.sql));

      const decoded = decodeScope(sent);
      expect(decoded.actor).toEqual(expected.actor);
      expect(decoded.actorSource).toBe(expected.actor_source);

      const run = trailingCommentRun(sent);
      expect(run.match(/auditstream='/g) ?? []).toHaveLength(expected.auditstream_keys);
      for (const pair of expected.kept_pairs) {
        expect(run).toContain(pair);
      }
      if (!expected.may_send_unchanged) {
        expect(sent).not.toBe(input.sql);
      }
    });
  }
});
