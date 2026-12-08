# @auditstream/prisma

## 0.7.5

### Patch Changes

- 6174ef5: **Security:** inside `audit.as()`, the `auditstream()` plugin throws `AuditstreamError` (`INVALID_QUERY`) instead of contributing its pair when the SQL that Prisma gives it ends inside a quoted string, escape string, quoted identifier, dollar-quoted string or block comment, for example a `$executeRawUnsafe()` statement built by string concatenation. PostgreSQL rejects such SQL, but the first `'` of the comment that Prisma appends closed the open string, and when the encoded actor held `--` the rest of the comment became a line comment. This is the plugin side of GHSA-2v6g-8x42-w93m, which `@auditstream/node` 0.7.3 fixed for `tagSql()` and the driver wrappers. Under Prisma Accelerate the plugin gets no SQL and cannot refuse it. The plugin now needs `@auditstream/node` 0.7.3 or later.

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

### Minor Changes

- 9d45fe3: **Security, BREAKING:** wrap the Prisma client with `wrapPrisma()`. Prisma sends the queries of concurrent transactions that arrive in the same tick in the async context of the first one, so the `auditstream()` plugin could record a change made in `$transaction(fn)` or `$transaction([...])` with the actor of a concurrent request. Writes outside a transaction and `auditTransaction()` were not affected.
  
  ```ts
  const prisma = wrapPrisma(new PrismaClient({ adapter, comments: [auditstream()] }));
  ```
  
  Inside an `audit.as()` scope the plugin now throws if the client is not wrapped.

### Patch Changes

- b9b496b: Documentation: the README installs `prisma@7`. Without a version, npm installs a pre-release of the Prisma 8 CLI, which has no `prisma generate` and no `prisma migrate deploy`.
- b9b496b: Documentation: the support tables name the required engine (`0.2.0` or newer within `0.2.x`) and the versions that CI tests, oldest and newest.

## 0.6.0

No changes in this release.

## 0.5.0

No changes in this release.

## 0.4.1

No changes in this release.

## 0.4.0

### Patch Changes

- 6d698df: Target Auditstream Specification 0.2.0: pin the `spec-v0.2.0` conformance fixtures and run the active-scope cases through every driver wrapper and the Prisma comments plugin. The documentation comments name 0.2.0, and the message for an invalid actor in `parseExportRecord()` no longer names a version. No behavior changes.

## 0.3.0

No changes in this release.

## 0.2.2

### Patch Changes

- e077e39: Document transaction-local `set_config` precedence for nested `audit.as()` scopes inside `auditTransaction()` in JSDoc and README.
- 8c9fb0a: Add npm `keywords` and describe each package as part of the Auditstream database audit trail engine, so searches such as "hono audit trail" or "prisma audit log" can find them.

## 0.2.1

### Patch Changes

- 4893f97: Fix `@auditstream/drizzle` README imports (`drizzle-orm` instead of internal `drizzle-orm-v1`), polish all published package READMEs with idiomatic examples and verified badges, and add `homepage` metadata pointing to `https://auditstream.dev/docs/typescript/`.
- 0bee515: Update package `homepage` URLs to point directly to the `/docs/typescript/` documentation routes.

## 0.2.0

### Minor Changes

- 22e355e: Implement the `auditstream()` Prisma 7 SQL comments plugin with local structural types, end-to-end integration tests across `PrismaPg` (and optional `NEON_TEST_URL` cells for `PrismaNeon` and `PrismaNeonHttp`), and JC2 rules in `packages/prisma/AGENTS.md`.
- b3f019d: Add the `auditTransaction()` transaction-local `set_config` fallback (`SELECT set_config('auditstream.actor', $1, true)` via `setConfigValue()`) for Prisma Accelerate and finalize `@auditstream/prisma` TSDoc and API report.
