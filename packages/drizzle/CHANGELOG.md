# @auditstream/drizzle

## 0.7.5

No changes in this release.

## 0.7.4

No changes in this release.

## 0.7.3

No changes in this release.

## 0.7.2

No changes in this release.

## 0.7.1

### Patch Changes

- 5401f3a: Documentation: CI writes to PostgreSQL through the adapters on Bun and Deno, and the runtime rows say what it tests.
- b2ad7a4: Documentation: the statements about AWS RDS Proxy and Prisma Accelerate say that they are not tested and link to their source.
- 502196f: Documentation: the adapters are now tested on Cloudflare Workers, on the Neon HTTP driver.

## 0.7.0

### Patch Changes

- b9b496b: Documentation: the support tables name the required engine (`0.2.0` or newer within `0.2.x`) and the versions that CI tests, oldest and newest.

## 0.6.0

No changes in this release.

## 0.5.0

No changes in this release.

## 0.4.1

### Patch Changes

- cdae95f: `wrapNeonHttp()` tags the queries of callback-form Neon HTTP transactions, `sql.transaction((txn) => [txn.query(...)])`. Before, they recorded `actor = NULL`. Tagged templates stay untouched.

## 0.4.0

### Patch Changes

- 6d698df: Target Auditstream Specification 0.2.0: pin the `spec-v0.2.0` conformance fixtures and run the active-scope cases through every driver wrapper and the Prisma comments plugin. The documentation comments name 0.2.0, and the message for an invalid actor in `parseExportRecord()` no longer names a version. No behavior changes.

## 0.3.0

### Minor Changes

- 66c4031: BREAKING: inside an `audit.as()` scope, `wrapPgPool()`, `wrapPostgresJs()`, and `wrapNeonHttp()` now replace an existing `auditstream` tag written for another actor with the active scope's tag instead of sending it unchanged (GHSA-vfwq-mx7g-cqqh). This covers a lazily prepared or reused Drizzle 1.x `.comment(auditComment())` query, a query built before entering a nested `audit.as()` scope, and any other trailing comment that names a different actor. Other sqlcommenter keys such as `traceparent` are kept and exactly one valid `auditstream` key ends the statement; a statement already tagged for the active scope, in a comment that follows whitespace, is sent unchanged. The scope is read when the driver call is made: a Drizzle query calls the driver when it is awaited. Outside any scope an existing tag is still kept, and tagged statements still drop `name` or use `prepare: false`. To attribute a statement to a different actor inside a scope, run it in a nested `audit.as()`. A trailing SQL comment is an assertion by the application, not authentication. `@auditstream/drizzle` re-exports these wrappers and now requires `@auditstream/node` `>=0.3.0 <1.0.0`.

## 0.2.2

### Patch Changes

- 438baf3: Export the ORM-agnostic PostgreSQL driver wrappers (`wrapPgPool`, `wrapPostgresJs`, and `wrapNeonHttp`) directly from `@auditstream/node/pg`, `@auditstream/node/postgres-js`, and `@auditstream/node/neon-http` with zero ORM peer dependencies, and re-export them from `@auditstream/drizzle/*` for 100% backwards compatibility. Fix the `@auditstream/node` README `audit.log()` example to tag outgoing SQL via `tagSql(sql)` so copy-pasted usage records the active actor instead of `NULL`.
- 10ec746: Prevent server-side prepared-statement cache leaks on pre-tagged queries (such as Drizzle 1.x `.comment(auditComment())`) by enforcing `prepare: false` in `wrapPostgresJs()` and dropping `name` in `wrapPgPool()` whenever `isTagged(query)` is true. Proxy `sql.reserve()` and support the 2-argument `sql.unsafe(query, options)` overload in `wrapPostgresJs()`, and document `postgres(url, { prepare: false })` for standalone `postgres.js` users of `auditComment()`.
- 8c9fb0a: Add npm `keywords` and describe each package as part of the Auditstream database audit trail engine, so searches such as "hono audit trail" or "prisma audit log" can find them.

## 0.2.1

### Patch Changes

- 4893f97: Fix `@auditstream/drizzle` README imports (`drizzle-orm` instead of internal `drizzle-orm-v1`), polish all published package READMEs with idiomatic examples and verified badges, and add `homepage` metadata pointing to `https://auditstream.dev/docs/typescript/`.
- 0bee515: Update package `homepage` URLs to point directly to the `/docs/typescript/` documentation routes.

## 0.2.0

### Minor Changes

- 4b6a185: Add `wrapPgPool()` in `@auditstream/drizzle/pg` to tag SQL statements on `node-postgres` (`pg.Pool`) and Neon WebSocket (`@neondatabase/serverless` `Pool`) with the caller's active `audit.as()` actor without leaking actors across pooled callbacks or creating per-actor named prepared statements.
- 135d59f: Add `wrapNeonHttp()` in `@auditstream/drizzle/neon-http` to tag Neon HTTP queries, plain string calls, HTTP transactions, and Drizzle `db.batch()` queries with the active actor.
- ca78099: Add `wrapPostgresJs()` in `@auditstream/drizzle/postgres-js` to tag Drizzle `postgres.js` `unsafe()` statements across root, `begin()`, and nested `savepoint()` clients while forcing `prepare: false` on tagged calls.
- 215f04b: Add `auditComment()` in `@auditstream/drizzle` for Drizzle 1.x `.comment()` query builders and relational queries, merging optional extra sqlcommenter keys without importing `drizzle-orm` in public types.
