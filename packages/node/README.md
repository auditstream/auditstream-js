# @auditstream/node

[![npm version][npm-badge]][npm-url]
[![CI][ci-badge]][ci-url]
[![SonarCloud Quality Gate][sonar-badge]][sonar-url]
[![OpenSSF Scorecard][scorecard-badge]][scorecard-url]

Actor context propagation, PostgreSQL driver wrappers, application event logging, history helpers, and web framework integrations for [Auditstream](https://auditstream.dev).

`@auditstream/node` tracks who initiated each request with `AsyncLocalStorage`. Driver wrappers (`@auditstream/node/pg`, `@auditstream/node/postgres-js`, `@auditstream/node/neon-http`) and ORM adapters read that scope and attach it to outgoing SQL so database capture triggers record who acted — including delegated AI agents (`onBehalfOf`). Full guides and API reference live at **[auditstream.dev/docs/typescript](https://auditstream.dev/docs/typescript/)**.

## Install

```sh
pnpm add @auditstream/node
```

Framework subpaths use optional peer dependencies — install only the framework your app uses (`express`, `hono`, or `next`). PostgreSQL driver wrapper subpaths (`/pg`, `/postgres-js`, `/neon-http`) require no ORM or driver peer dependencies and work directly with plain `pg`, Kysely, TypeORM, Knex, `postgres.js`, Neon, or Drizzle.

> **Prerequisite:** Generate the capture migration with `auditstream init` from the [`auditstream` CLI](https://auditstream.dev/docs/getting-started/), then apply it on a direct (non-pooled) PostgreSQL connection with your migration tool (Prisma Migrate, Drizzle Kit, or `psql`). `auditstream init` only writes migration files; run `auditstream verify` to confirm the audit schema and capture triggers are installed.

## Quick start

### Actor scope (`audit.as` and `audit.current`)

Wrap request or job work in `audit.as()` and inspect the active scope with `audit.current()`:

```ts
import { audit } from "@auditstream/node";

export async function runBillingJob(): Promise<string | undefined> {
  return await audit.as(
    {
      type: "ai_agent",
      id: "billing-agent",
      onBehalfOf: { type: "user", id: "usr_42", tenant: "org_acme" },
    },
    async () => audit.current()?.actor.id,
    { context: { requestId: "req_123", source: "api" } },
  );
}
```

Actor and context strings must contain valid Unicode and be free of NUL characters. If a field violates this rule, `audit.as()` raises `INVALID_ACTOR` or `INVALID_CONTEXT` before entering the callback. An optional field set to `undefined` is the same as an omitted one; an empty string is invalid.

### Application events (`audit.log`)

Record domain events that do not modify a table through `auditstream.log_event()`. `audit.log()` passes the raw SQL string to your executor, so tag queries on raw pools with `tagSql(sql)` (or pass a pool already wrapped with `wrapPgPool()`, `wrapPostgresJs()`, or `wrapNeonHttp()`). `audit.log()` raises `INVALID_EVENT` before running SQL if `action`, `target`, or `data` contains NUL characters or unpaired surrogates:

```ts
import { audit, tagSql } from "@auditstream/node";
import pg from "pg";

const pool = new pg.Pool({ connectionString: "postgres://localhost/app" });

await audit.as({ type: "user", id: "usr_42" }, () =>
  audit.log((sql, values) => pool.query(tagSql(sql), values), {
    action: "invoice.exported",
    target: { invoice_id: 42 },
    data: { format: "csv" },
  }),
);
```

### PostgreSQL driver wrappers (`/pg`, `/postgres-js`, `/neon-http`)

Wrap your PostgreSQL driver directly without installing an ORM adapter — works with plain `pg`, Kysely, TypeORM, Knex, `postgres.js`, Neon WebSocket/HTTP, or Drizzle:

```ts
import { audit } from "@auditstream/node";
import { wrapPgPool } from "@auditstream/node/pg";
import pg from "pg";

const pool = wrapPgPool(new pg.Pool({ connectionString: "postgres://localhost/app" }));

await audit.as({ type: "user", id: "usr_42" }, async () => {
  await pool.query("UPDATE invoice SET status = $1 WHERE id = $2", ["paid", 42]);
  // Already-wrapped pools tag audit.log() automatically without calling tagSql():
  await audit.log((sql, values) => pool.query(sql, values), {
    action: "invoice.paid",
    target: { invoice_id: 42 },
  });
});
```

- `@auditstream/node/pg` — `wrapPgPool()` for `node-postgres` (`pg.Pool`) and Neon WebSocket (`@neondatabase/serverless` `Pool`); reads the actor at `pool.query()` entry, preserves `AsyncLocalStorage` across queued `pool.connect()` callbacks, and drops `name` on tagged queries to prevent prepared-statement cache leaks.
- `@auditstream/node/postgres-js` — `wrapPostgresJs()` for `postgres.js`; tags `sql.unsafe()` across `sql.begin()`, nested `savepoint()`, and `sql.reserve()`, forcing `prepare: false` on tagged queries. Tagged-template calls (`` sql`...` ``) pass through untouched, so they record `actor = NULL`, or the actor of a tag already in their text; use `sql.unsafe()` or a query builder that compiles to `unsafe()`.
- `@auditstream/node/neon-http` — `wrapNeonHttp()` for `@neondatabase/serverless` `neon()`; tags `sql.query()` and the queries of `sql.transaction([sql.query(...)])` and `sql.transaction((txn) => [txn.query(...)])`. Tagged-template calls (`` sql`...` `` and `` txn`...` ``) pass through untouched, so they record `actor = NULL`, or the actor of a tag already in their text; use `query()`.

#### Kysely, TypeORM and Knex

Give them a wrapped `pg.Pool`. Their transactions, and writes that wait for a connection, keep the actor of the code that started them.

Kysely:

```ts
import { wrapPgPool } from "@auditstream/node/pg";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";

interface Database {
  invoice: { id: number; status: string | null };
}

const pool = wrapPgPool(new pg.Pool({ connectionString: "postgres://localhost/app" }));
export const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
```

TypeORM creates its pool, so pass it a `pg` module whose `Pool` wraps itself:

```ts
import { wrapPgPool } from "@auditstream/node/pg";
import pg from "pg";
import { DataSource } from "typeorm";

class AuditedPool extends pg.Pool {
  constructor(config?: pg.PoolConfig) {
    super(config);
    wrapPgPool(this);
  }
}

export const dataSource = new DataSource({
  type: "postgres",
  url: "postgres://localhost/app",
  driver: { ...pg, Pool: AuditedPool },
});
```

Knex `3.3.0` or newer takes a pool in `connectionPool`. Older versions create each connection themselves and cannot use a wrapped pool, so they record `actor = NULL`:

```ts
import { wrapPgPool } from "@auditstream/node/pg";
import knex from "knex";
import pg from "pg";

const pool = wrapPgPool(new pg.Pool({ connectionString: "postgres://localhost/app" }));
export const db = knex({ client: "pg", connectionPool: pool });
```

#### Actor precedence: the active scope wins

- **Inside an `audit.as()` scope**, for every statement that the wrappers tag, exactly one valid `auditstream` key, for the active scope, ends the statement. The wrappers replace a tag written for another actor (for example by a Drizzle 1.x query prepared once with `.comment(auditComment())` and reused, or by a Drizzle query built before entering a nested `audit.as()`) and keep other sqlcommenter keys such as `traceparent`. A statement already tagged for the active scope, in a comment that follows whitespace, is sent unchanged.
- **The scope is read when the driver call is made.** A Drizzle query calls the driver when it is awaited, so it uses the scope it is awaited in; a lazy driver object such as `postgres.js` `sql.unsafe()` or Neon `sql.query()` reads the scope when it is created.
- **Outside any scope**, a statement that already carries a tag keeps it; the wrappers still drop `name` or force `prepare: false`. `tagSql()` used without a wrapper also keeps an existing tag.
- **To attribute a statement to another actor inside a scope**, run it in a nested `audit.as()` instead of writing your own comment.
- **A trailing SQL comment is an assertion by the application, not authentication.** The capture triggers record the actor that the final comment names, unless a transaction-local `set_config('auditstream.actor', ...)` actor is set, which takes priority; neither is verified by the database. Treat `actor_source = 'comment'` and `actor_source = 'set_config'` as the application's claim, and never build SQL comments from untrusted input.

### Record history and activity queries (`audit.history`, `audit.query`)

Read one record's timeline with `audit.history()`, or run filtered, keyset-paginated queries across database trigger rows (`source: "db"`) and application events (`source: "app"`) with `audit.query()`. Export parsing (`parseExportRecord()`) and transport codecs (`encodeScope()`, `decodeScope()`, `tagSql()`, `isTagged()`, `setConfigValue()`) are documented at [auditstream.dev/docs/typescript](https://auditstream.dev/docs/typescript/).

> **Backend-only API:** `audit.query()` returns raw `HistoryEntry` rows with internal database metadata and raw `before`/`after` snapshots. Enforce authentication and tenant authorization on the server, and project each entry to an allowlisted client DTO before sending data to browsers. For high-QPS tenant feeds, add the [opt-in tenant indexes](https://github.com/auditstream/auditstream/blob/main/docs/reference/cli/history.md#opt-in-tenant-indexes).

Both functions raise `INVALID_QUERY` before running SQL when a filter or record ID contains NUL or an unpaired surrogate, or when a pagination cursor is malformed, so client-supplied values do not reach PostgreSQL as invalid input.

```ts
import { audit } from "@auditstream/node";
import pg from "pg";

const pool = new pg.Pool({ connectionString: "postgres://localhost/app" });

export async function loadInvoiceActivity() {
  const history = await audit.history((sql, values) => pool.query(sql, values), {
    table: "invoice",
    recordId: { id: 42 },
  });
  const page = await audit.query((sql, values) => pool.query(sql, values), {
    tenant: "org_acme",
    source: "app",
    opPrefix: "invoice.",
    since: "2026-11-01T00:00:00Z",
    limit: 25,
  });
  return { history, page };
}
```

### Framework integrations

**Protected routes:** set `required: true` in Express, Hono, `withAudit()`, `auditAction()` or their factories to deny a request whose `actor` resolves to `undefined`, for example because the middleware is mounted before authentication. The route does not run. In Express and Hono, your error handler receives an `AuditstreamError` with the code `INVALID_ACTOR`, which you map to `401`. In Next.js, the wrapped handler or action rejects with that error: catch it around the call to answer `401`, because an uncaught error answers `500`. Without `required`, such a request runs with no actor and its writes are recorded with `actor = NULL`.

> **Security:** Always resolve `actor.id` and `actor.tenant` from a verified session, signed cookie, or validated JWT — never directly from unverified client headers. If a reverse proxy or Next.js `proxy` forwards identity in a header, it must strip or overwrite that header on every incoming request.

#### Express (`@auditstream/node/express`)

```ts
import { safeRequestId } from "@auditstream/node";
import { auditstream } from "@auditstream/node/express";
import express, { type Request } from "express";

interface AuthedRequest extends Request {
  user?: { id: string; tenantId?: string };
}

const app = express();
// Mount after authentication middleware populates `req.user` from a verified session or JWT.
app.use(
  auditstream<AuthedRequest>({
    actor: (req) => {
      const user = req.user;
      return user ? { type: "user", id: user.id, tenant: user.tenantId } : undefined;
    },
    context: (req) => ({ requestId: safeRequestId(req.header("x-request-id")) }),
  }),
);
```

`safeRequestId()` returns a client-supplied request ID when it has 1 to 64 characters from `A-Z a-z 0-9 . _ -`, and `undefined` otherwise; it never truncates. Change the limits with `safeRequestId(value, { maxLength: 128, pattern: /[A-Za-z0-9:-]+/ })`. Bound any other client-supplied value (such as an opt-in `userAgent`) before placing it in `context`: an oversized or malformed value makes `audit.as()` fail with `PAYLOAD_TOO_LARGE` (512 bytes for actor and context together) or `INVALID_CONTEXT`.

Resolvers also receive `res`. If your auth middleware stores the identity in `res.locals`, pass a second type parameter: `auditstream<Request, AuthLocals>({ actor: (_req, res) => ... })`.

**Denying a request:** the resolver names the actor; it does not replace your auth middleware. To stop a request, throw or reject: the error goes to your Express error handler and the route does not run. A resolver may also answer with a complete response, such as `res.status(401).json(...)`. A response that finishes later (`res.render()` with an asynchronous engine, `res.sendFile()`, a stream) is not detected, and the route runs. An error thrown after a response still reaches the error handler, so check `res.headersSent` there. Returning `undefined` runs the route with no actor, or denies the request with `required: true`.

#### Hono (`@auditstream/node/hono`)

```ts
import { auditstream } from "@auditstream/node/hono";
import { Hono } from "hono";

declare function verifySession(auth: string | undefined): Promise<{ id: string; tenantId?: string } | null>;

const app = new Hono();
app.use(
  "*",
  auditstream({
    actor: async (c) => {
      const s = await verifySession(c.req.header("authorization"));
      return s ? { type: "user", id: s.id, tenant: s.tenantId } : undefined;
    },
  }),
);
```

In a typed `Hono<AppEnv>` app, pass your `Env` (`auditstream<AppEnv>({ ... })`) or wrap with `createFactory<AppEnv>().createMiddleware(...)`, so `c.get(...)`, `c.var` and `c.env` are typed in the resolvers. Without it, `c.get("typo")` compiles, returns `undefined` and runs the request with no actor:

```ts
import { auditstream } from "@auditstream/node/hono";
import { Hono } from "hono";
import type { JwtVariables } from "hono/jwt";

type AppEnv = { Variables: JwtVariables<{ sub?: unknown } | undefined> };
const app = new Hono<AppEnv>();
app.use(
  "/api/*",
  auditstream<AppEnv>({
    actor: (c) => {
      const rawSub = c.get("jwtPayload")?.sub;
      const sub = typeof rawSub === "string" ? rawSub.trim() : "";
      return sub.length > 0 ? { type: "user", id: sub } : undefined;
    },
  }),
);
```

#### Next.js Route Handlers and Server Actions (`@auditstream/node/next`)

```ts
import { createAuditAction, createWithAudit } from "@auditstream/node/next";

declare function getVerifiedSession(req?: Request): Promise<{ userId: string; tenantId?: string } | null>;

// Configure the actor once, for example in lib/audit.ts.
export const withAppAudit = createWithAudit({
  required: true,
  actor: async (req) => {
    const s = await getVerifiedSession(req);
    return s ? { type: "user", id: s.userId, tenant: s.tenantId } : undefined;
  },
});
export const auditAppAction = createAuditAction({
  required: true,
  actor: async () => {
    const s = await getVerifiedSession();
    return s ? { type: "user", id: s.userId } : undefined;
  },
});

// Wrap each Route Handler and Server Action.
export const POST = withAppAudit(async (_req: Request) => new Response("ok"));
export const approveInvoice = auditAppAction(async (invoiceId: number) => invoiceId);

// A second argument replaces single options for one handler or action.
export const GET = withAppAudit(async () => new Response("public"), { required: false });
```

`withAudit(handler, options)` and `auditAction(action, options)` take all the options on each call. The wrappers infer the request, the route context, the arguments and the result. Use `createWithAudit<NextRequest>({ ... })` when the resolvers read `NextRequest` properties. The arguments of a Server Action come from the client, so never resolve the actor from them.

## Supported versions

| Dependency | Supported versions |
| --- | --- |
| Node.js | `22.12` or newer (CI tests `22.12.0` and the newest `22`, `24`, and `26`) |
| Engine ([`auditstream` CLI](https://auditstream.dev/docs/getting-started/)) | `0.2.0` or newer within `0.2.x` (tested with `0.2.4`) |
| PostgreSQL | `15` to `19` |
| Prisma | `@prisma/client` `7.1` or newer within `7.x` (via `@auditstream/prisma`) |
| Drizzle | `0.45` and `1.x` (via `@auditstream/drizzle`) |
| Kysely, TypeORM, Knex | With a wrapped `pg.Pool`; CI tests Kysely `0.28.20` and `0.29.9`, TypeORM `0.3.31` and `1.1.3`, and Knex `3.3.0` (the oldest that works) |
| Frameworks | Express `4.21` or newer within `4.x` and `5.x`, Hono `4.x`, Next.js `16.x` (CI tests Express `4.21.0`, `5.0.0` and the newest, Hono `4.0.0` and `4.13.20`, Next.js `16.0.0` and `16.4.6`) |
| Runtimes | Node.js (reference), Bun and Deno (CI imports every entry point and writes to PostgreSQL through `pg` and `postgres.js`), Cloudflare Workers (tested in CI with workerd except `/express`; needs the `nodejs_als` flag or compatibility date `2026-08-04` or later) |

`@auditstream/node` is ESM-only and uses `AsyncLocalStorage.run()` exclusively so all adapters share one scope.

## Context and limits

- **Unawaited lazy queries:** Always await ORM queries inside `audit.as()`, which awaits its callback before exiting the scope.
- **Next.js `proxy`:** `proxy` cannot carry `AsyncLocalStorage` into Route Handlers or Server Actions; wrap handlers with `withAudit()` or `auditAction()`.
- **Background jobs:** Work outside a request has no ambient scope; open a fresh `audit.as()` scope with a `service` or `system` actor.
- **AWS RDS Proxy (not tested):** [AWS documents](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html) that `set_config(..., true)` pins the session and names no rule about comments for PostgreSQL, so trailing comments are the default transport. A statement over 16 KB pins the session in any case.
- **Prisma Accelerate (not tested):** [Prisma documents](https://www.prisma.io/docs/orm/prisma-client/observability-and-logging/sql-comments) that comment plugins do not receive the SQL there, and does not say whether comments reach the database. `auditTransaction()` from `@auditstream/prisma` does not depend on comments. Accelerate [retires on December 1, 2026](https://www.prisma.io/docs/accelerate) for databases outside Prisma Postgres.

## Links

- [TypeScript SDK docs (auditstream.dev)](https://auditstream.dev/docs/typescript/)
- [Next.js guide](https://auditstream.dev/docs/typescript/nextjs/) · [Express & Hono guide](https://auditstream.dev/docs/typescript/http/)
- [Monorepo (auditstream-js)](https://github.com/auditstream/auditstream-js)
- [Rust Engine & CLI](https://github.com/auditstream/auditstream)
- [Security policy](https://github.com/auditstream/auditstream-js/security/policy)

[npm-badge]: https://img.shields.io/npm/v/%40auditstream%2Fnode?style=flat&label=%40auditstream%2Fnode
[npm-url]: https://www.npmjs.com/package/@auditstream/node
[ci-badge]: https://img.shields.io/github/actions/workflow/status/auditstream/auditstream-js/ci.yml?branch=main&style=flat&label=CI
[ci-url]: https://github.com/auditstream/auditstream-js/actions/workflows/ci.yml
[sonar-badge]: https://img.shields.io/sonar/quality_gate/auditstream_auditstream-js?server=https%3A%2F%2Fsonarcloud.io&style=flat&label=SonarCloud
[sonar-url]: https://sonarcloud.io/project/overview?id=auditstream_auditstream-js
[scorecard-badge]: https://img.shields.io/ossf-scorecard/github.com/auditstream/auditstream-js?style=flat&label=OpenSSF%20Scorecard
[scorecard-url]: https://scorecard.dev/viewer/?uri=github.com/auditstream/auditstream-js
