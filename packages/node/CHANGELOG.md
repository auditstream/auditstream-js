# @auditstream/node

## 0.7.5

No changes in this release.

## 0.7.4

### Patch Changes

- 1516ced: `encodeScope()`, `setConfigValue()` and `tagSql()` write integer-like unknown keys (`"9"`, `"10"`) of the actor, `onBehalfOf` and `context` where `spec/transport.md` puts them: after the known keys, in UTF-16 code-unit order with the other unknown keys. They came first, in numeric order, because JavaScript objects list integer-like keys that way. Decoders accept any key order, so the recorded actor does not change; the canonical bytes now match other encoders. Objects nested under an unknown key keep their own key order until auditstream/auditstream#322 decides it.

## 0.7.3

### Patch Changes

- 1214239: `decodeScope()`, `isTagged()` and `tagSql()` skip a final comment whose `/*` directly follows `*` (as in `RETURNING *` followed by a comment), as database readers do. `tagSql()` now appends the scope's tag after such a comment instead of keeping a tag that records no actor. Outside an `audit.as()` scope, `wrapPgPool()` drops `name` and `wrapPostgresJs()` disables prepared statements for every text whose tail may carry a tag, including a tag inside a final `--` comment, which the database reader reads and `decodeScope()` ignores.
- 1214239: `tagSql()` throws `INVALID_QUERY`, and `wrapPgPool()`, `wrapPostgresJs()` and `wrapNeonHttp()` send the text without a tag, when SQL text ends inside a quoted string, escape string, quoted identifier, dollar-quoted string or block comment. PostgreSQL rejects such text, but an appended tag closed the open string, and when the encoded actor held `--` the rest of the tag became a line comment and the statement ran without an actor. The SQL scanner that finds the trailing comment now also skips text between quotes, dollar signs and comments in one step.

## 0.7.2

### Patch Changes

- 6bb7337: `audit.history()`, and `audit.query()` with both `table` and `recordId`, repeat the key of `changes_record_idx`, the lookup index that the next CLI release creates. PostgreSQL then finds the events of one row without reading what other tables recorded under the same key. On installations without the index, the condition is a plain filter and the results are the same.

## 0.7.1

### Patch Changes

- 5401f3a: Documentation: CI writes to PostgreSQL through the adapters on Bun and Deno, and the runtime rows say what it tests.
- 753bd3c: Documentation: the support table names the framework versions, and CI tests the oldest of each (Express `4.21.0` and `5.0.0`, Hono `4.0.0`, Next.js `16.0.0`).
- b2ad7a4: Documentation: the statements about AWS RDS Proxy and Prisma Accelerate say that they are not tested and link to their source.
- 207ce96: The conformance tests pin `spec-v0.2.1`, whose test cases are the same as in 0.2.0. No behavior changes.

## 0.7.0

### Patch Changes

- b9b496b: Documentation: setup for Kysely, TypeORM and Knex (`3.3.0` or newer) on a wrapped `pg.Pool`, now tested in CI.
- b9b496b: Documentation: the support tables name the required engine (`0.2.0` or newer within `0.2.x`) and the versions that CI tests, oldest and newest.

## 0.6.0

### Minor Changes

- ccb0969: Added `createWithAudit(options)` and `createAuditAction(options)` to `@auditstream/node/next`, which return `withAudit()` and `auditAction()` with the options already set. A second argument of the wrapper replaces single options for one handler or action.
- cc3f136: `required: true` in the Express and Hono middleware, `withAudit()` and `auditAction()` denies a request whose `actor` resolves to `undefined`: the route or action does not run, and the error is an `AuditstreamError` with the code `INVALID_ACTOR`. The default stays `false`, so such a request runs with no actor as before.
- 6caa793: Added `safeRequestId(value, options?)`, which returns a client-supplied request ID when it is safe to use as `context.requestId` and `undefined` otherwise, without truncating. `AuditAsOptions.context` accepts an explicit `undefined`.
  
  A context with no populated keys (`{}` or `{ requestId: undefined }`) is now omitted: `audit.current()` has no `context`, and the event records `context = NULL` instead of `{}`.
- edba261: **BREAKING (types only):** the optional fields of `Actor`, `NestedActor` (`tenant`), `AuditContext` and `AuditScope` accept an explicit `undefined`, so `{ type: "user", id, tenant: user.tenantId }` and `{ requestId: safeRequestId(header) }` compile under `exactOptionalPropertyTypes`. `NestedActor.onBehalfOf` stays `never`.
  
  At run time nothing changes: a field set to `undefined` is the same as an omitted one. Projects with `exactOptionalPropertyTypes` that copy one of these fields, for example from `audit.current()` or `HistoryEntry`, to a property declared `name?: string` no longer compile. Declare the property as `name?: string | undefined`. Other projects compile as before.

## 0.5.0

### Minor Changes

- e8a2666: The Hono and Express middleware take types, so resolvers read what your auth middleware set without casts.
  
  - **Hono:** `auditstream<AppEnv>({ ... })`, an annotated `(c: Context<AppEnv>)`, or `createFactory<AppEnv>().createMiddleware(...)`. The default stays untyped.
  - **Express:** `auditstream<AuthedRequest>({ ... })`, and resolvers receive `res`: `auditstream<Request, AuthLocals>({ actor: (_req, res) => ... })`. The options of such resolvers have the type `ExpressResponseAuditOptions`; `ExpressAuditOptions` keeps its shape.
  - **Express:** a resolver that answers with a complete response, such as a `401`, stops the request. The README says how to deny a request and what is not detected.
  
  **BREAKING (types only):** a Hono middleware whose `actor` is annotated with `Context<A>` now has the type `MiddlewareHandler<A>`. Assigning it to a `MiddlewareHandler` of another `Env` no longer compiles. Annotate the resolver with the `Env` of the app. Using it inline in `app.use(...)` or `app.get(...)` compiles as before.
  
  **BREAKING (Express):** the route no longer runs when the response ended while the resolvers ran, for example by a timeout middleware. Before, it ran after the client had its answer. To answer first and still run the route, end the response in a middleware before this one.

## 0.4.1

### Patch Changes

- cdae95f: `wrapNeonHttp()` tags the queries of callback-form Neon HTTP transactions, `sql.transaction((txn) => [txn.query(...)])`. Before, they recorded `actor = NULL`. Tagged templates stay untouched.

## 0.4.0

### Minor Changes

- a3cf71c: BREAKING: `audit.log()` applies the action rules of Auditstream Specification 0.2.0 before it calls the executor. An action with control characters or with leading or trailing white space now throws `AuditstreamError` with the code `INVALID_EVENT`; databases migrated with engine 0.2.0 reject it anyway, which aborts the caller's transaction. Trim the action before you pass it. Reserved names are compared by ASCII letters only, so `"\u0131nsert"` is accepted, as the database does.

### Patch Changes

- 6d698df: Target Auditstream Specification 0.2.0: pin the `spec-v0.2.0` conformance fixtures and run the active-scope cases through every driver wrapper and the Prisma comments plugin. The documentation comments name 0.2.0, and the message for an invalid actor in `parseExportRecord()` no longer names a version. No behavior changes.

## 0.3.0

### Minor Changes

- 66c4031: BREAKING: inside an `audit.as()` scope, `wrapPgPool()`, `wrapPostgresJs()`, and `wrapNeonHttp()` now replace an existing `auditstream` tag written for another actor with the active scope's tag instead of sending it unchanged (GHSA-vfwq-mx7g-cqqh). This covers a lazily prepared or reused Drizzle 1.x `.comment(auditComment())` query, a query built before entering a nested `audit.as()` scope, and any other trailing comment that names a different actor. Other sqlcommenter keys such as `traceparent` are kept and exactly one valid `auditstream` key ends the statement; a statement already tagged for the active scope, in a comment that follows whitespace, is sent unchanged. The scope is read when the driver call is made: a Drizzle query calls the driver when it is awaited. Outside any scope an existing tag is still kept, and tagged statements still drop `name` or use `prepare: false`. To attribute a statement to a different actor inside a scope, run it in a nested `audit.as()`. A trailing SQL comment is an assertion by the application, not authentication. `@auditstream/drizzle` re-exports these wrappers and now requires `@auditstream/node` `>=0.3.0 <1.0.0`.

## 0.2.2

### Patch Changes

- 438baf3: Export the ORM-agnostic PostgreSQL driver wrappers (`wrapPgPool`, `wrapPostgresJs`, and `wrapNeonHttp`) directly from `@auditstream/node/pg`, `@auditstream/node/postgres-js`, and `@auditstream/node/neon-http` with zero ORM peer dependencies, and re-export them from `@auditstream/drizzle/*` for 100% backwards compatibility. Fix the `@auditstream/node` README `audit.log()` example to tag outgoing SQL via `tagSql(sql)` so copy-pasted usage records the active actor instead of `NULL`.
- b000660: Validate `occurred_at` calendar dates and clock ranges in `parseExportRecord()` using the shared proleptic Gregorian date validator.
- 892ad3b: Prevent prototype hijacking via `__proto__`, `constructor`, and `prototype` keys (and custom object prototypes) across `audit.as()`, `encodeScope()`, `setConfigValue()`, `tagSql()`, and `decodeScope()`. Harden `isTagged()`, `tagSql()`, and `decodeScope()` with a PostgreSQL-aware SQL lexer and strict sqlcommenter parser so trailing `--` line comments receive a newline before `/*auditstream='...'*/`, malformed or embedded `,auditstream='...'` comments never suppress tagging, and `decodeScope()` rejects NUL and unpaired UTF-16 surrogates even inside shadowed duplicate JSON keys.
- a359bc3: Reject NUL and unpaired UTF-16 surrogates in actor and context payloads (including `decodeScope()` for PostgreSQL parity), `audit.log()` events (`INVALID_EVENT`), and `audit.query()` / `audit.history()` text filters and record IDs (`INVALID_QUERY`) before executing SQL. Also reject malformed pagination cursors and out-of-range `since`/`until` timestamp bounds (`24:00:00`, timezone offsets beyond `±15:59`, and `Date` years outside `0001`–`9999`) with `INVALID_QUERY`.
- 8c9fb0a: Add npm `keywords` and describe each package as part of the Auditstream database audit trail engine, so searches such as "hono audit trail" or "prisma audit log" can find them.
- e161cda: Table-qualify `ORDER BY changes.occurred_at DESC, changes.id DESC` in `audit.history()` and `audit.query()` so PostgreSQL orders by native `timestamptz`/`bigint` columns instead of the `to_char(...)` and `id::text` SELECT aliases, fixing index usage and keyset pagination across power-of-10 `id` ties.

## 0.2.1

### Patch Changes

- 4893f97: Fix `@auditstream/drizzle` README imports (`drizzle-orm` instead of internal `drizzle-orm-v1`), polish all published package READMEs with idiomatic examples and verified badges, and add `homepage` metadata pointing to `https://auditstream.dev/docs/typescript/`.
- 0bee515: Update package `homepage` URLs to point directly to the `/docs/typescript/` documentation routes.

## 0.2.0

### Minor Changes

- 6b96a3c: Add `audit.query()` with validated filters (`table`, `schemaName`, `recordId`, `actor`, `tenant`, `source`, `op`, `opPrefix` via `pg_catalog.starts_with`, `since`, `until`), `app` event support, bounding-filter guardrails, and partition-pruning microsecond keyset pagination while keeping `audit.history()` backwards-compatible.
- 8c8e630: Add `audit.log(exec, event)` to record application-level audit events through `auditstream.log_event($1::text, $2::jsonb, $3::jsonb)` with Specification 0.1.0 validation and `AsyncLocalStorage` actor context propagation.
- 639b175: Add typed audit history helpers (`HistoryEntry`, `ExportRecord`, `parseExportRecord()` with arbitrary-precision `numeric` preservation, and `audit.history()` parameterized record lookup).

### Patch Changes

- 699521c: Align `decodeScope()`, `parseExportRecord()`, and `audit.history()` actor/context validation with the hardened Auditstream Specification 0.1.0 rules (closed 5-value `actor.type` enum, non-empty `tenant`, depth-1 `onBehalfOf`, and `context` object/known-field validation while preserving unknown keys) and sync conformance fixtures.
- a453cf6: Preserve full PostgreSQL microsecond precision for `occurred_at` in `audit.history()` using `pg_catalog.to_char(..., 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` and harden `@auditstream/node` middleware README examples against header spoofing.
- 4b4cc7a: Pass an explicit locale-independent comparator when sorting extra actor and context keys during canonical JSON serialization.
- cebe2a6: Share the internal `AsyncLocalStorage` store via `globalThis[Symbol.for("auditstream.node.scopeStorage.v1")]` so separate server chunks (such as Next.js 16 Turbopack Route Handlers and Server Actions sharing a `globalThis` Prisma client) always observe the same active actor scope.
- 46cf7bb: Add `audit.as()`, `audit.current()`, and `AuditstreamError` with spec 0.1.0 validation and `AsyncLocalStorage` (`run()`-only) scope isolation.
- 6ee0af1: Add spec 0.1.0 actor transport codec (`encodeScope`, `decodeScope`, `tagSql`, `isTagged`, `setConfigValue`) and pin `spec-v0.1.0` conformance fixtures.
- efc4b30: Add Express (`/express`), Hono (`/hono`), and Next.js (`/next`) request actor scope helpers.
- f567c21: Cache canonical JSON and encoded tags for `audit.as()` scopes in a process-wide `WeakMap`, and add an O(1) trailing-character fast path to `isTagged()` and `decodeScope()`.
