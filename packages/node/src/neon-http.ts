import { audit } from "./context.js";
import { retagSql } from "./transport.js";

/** Subpath identifier exported by `@auditstream/node/neon-http`. */
export const SUBPATH: "@auditstream/node/neon-http" = "@auditstream/node/neon-http";

/**
 * Minimal interface compatible with a Neon HTTP SQL client (`neon(...)` from
 * `@neondatabase/serverless`).
 */
export interface NeonHttpClientLike {
  /** Callable entry point (string SQL query or tagged-template literal). */
  (...args: never[]): unknown;
  /** Builds a lazy parameterized HTTP SQL query. */
  query: (...args: never[]) => unknown;
  /** Executes an array of lazy queries inside a single non-interactive HTTP transaction. */
  transaction?: (...args: never[]) => unknown;
}

const wrappedClients = new WeakSet<object>();

type AnyFunction = (...args: unknown[]) => unknown;

function isNeonClient(value: unknown): value is NeonHttpClientLike {
  return typeof value === "function" && typeof (value as { query?: unknown }).query === "function";
}

/**
 * Wraps `transaction()` so the client that the driver passes to a callback tags its queries. The
 * queries themselves come from the driver, which rejects anything else in a transaction.
 */
function wrapTransaction(target: object, transaction: AnyFunction): AnyFunction {
  return (queriesOrCallback, ...rest) => {
    if (typeof queriesOrCallback !== "function") {
      return transaction.call(target, queriesOrCallback, ...rest);
    }
    const callback = queriesOrCallback as AnyFunction;
    const withWrappedClient: AnyFunction = (client, ...args) =>
      callback(isNeonClient(client) ? wrapNeonHttp(client) : client, ...args);
    return transaction.call(target, withWrappedClient, ...rest);
  };
}

function tagQueryText(text: string): string {
  const scope = audit.current();
  // Inside a scope the active actor replaces any existing tag; outside one an explicit tag is kept.
  return scope === undefined ? text : retagSql(text, scope);
}

/**
 * Wraps a Neon HTTP client (`neon(...)` from `@neondatabase/serverless`) so every SQL query
 * constructed via `sql.query()` or a plain string call `sql(text, params?, opts?)` carries the
 * active `audit.as()` actor as a trailing sqlcommenter tag per Auditstream Specification 0.2.0.
 *
 * Works with plain Neon HTTP, Drizzle, or any query builder executing through `sql.query()`
 * without requiring any ORM peer dependency.
 *
 * Key guarantees:
 * - **Idempotent:** calling `wrapNeonHttp()` on an already-wrapped client returns it unchanged.
 * - **Batches and HTTP transactions:** Neon HTTP queries are lazy and execute when awaited or
 *   passed to `sql.transaction([...])` / Drizzle `db.batch([...])`. The actor is read
 *   synchronously when `query()` is called, so every query in a batch or HTTP transaction
 *   retains the actor active where that query was built. The client passed to a
 *   `sql.transaction((txn) => [...])` callback is wrapped the same way.
 * - **Active scope wins:** inside an `audit.as()` scope, a tag for another actor (for example from a
 *   reused or prepared query) is replaced with the active scope's tag, keeping other sqlcommenter
 *   keys; a statement already tagged for the active scope is sent unchanged. Outside any scope a
 *   tag is kept.
 * - **Tagged-template calls untouched:** template-literal invocations, also of the client in a
 *   transaction callback, pass through untouched without tagging because the SQL text is constructed inside `@neondatabase/serverless`.
 */
export function wrapNeonHttp<TClient extends NeonHttpClientLike>(sql: TClient): TClient {
  if (wrappedClients.has(sql)) {
    return sql;
  }

  const rawQuery = sql.query as (text: string, params?: unknown[], opts?: unknown) => unknown;

  const wrappedQuery = (text: string, params?: unknown[], opts?: unknown): unknown => {
    const nextText = tagQueryText(text);
    if (opts !== undefined) {
      return rawQuery.call(sql, nextText, params, opts);
    }
    if (params !== undefined) {
      return rawQuery.call(sql, nextText, params);
    }
    return rawQuery.call(sql, nextText);
  };

  const rawTransaction = sql.transaction as AnyFunction | undefined;
  const wrappedTransaction =
    typeof rawTransaction === "function" ? wrapTransaction(sql, rawTransaction) : undefined;

  const proxy = new Proxy(sql, {
    apply(target, thisArg, args: unknown[]) {
      if (typeof args[0] === "string") {
        return wrappedQuery(args[0], args[1] as unknown[] | undefined, args[2]);
      }
      return Reflect.apply(target as unknown as (...a: unknown[]) => unknown, thisArg, args);
    },
    get(target, prop, receiver) {
      if (prop === "query") {
        return wrappedQuery;
      }
      if (prop === "transaction" && wrappedTransaction !== undefined) {
        return wrappedTransaction;
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  wrappedClients.add(proxy);
  return proxy;
}
