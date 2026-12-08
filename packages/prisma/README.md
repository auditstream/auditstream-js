# @auditstream/prisma

[![npm version][npm-badge]][npm-url]
[![CI][ci-badge]][ci-url]
[![SonarCloud Quality Gate][sonar-badge]][sonar-url]
[![OpenSSF Scorecard][scorecard-badge]][scorecard-url]

Prisma 7 SQL comments plugin and transaction-local `set_config` fallback for [Auditstream](https://auditstream.dev).

`@auditstream/prisma` reads the active actor from `@auditstream/node` and sends it to database capture triggers without altering your Prisma schema. Full guides and API reference live at **[auditstream.dev/docs/typescript/prisma](https://auditstream.dev/docs/typescript/prisma/)**.

## Install

```sh
pnpm add @auditstream/prisma @auditstream/node @prisma/client@7
pnpm add -D prisma@7
```

Name the version of the `prisma` CLI: without it, npm installs the Prisma 8 pre-release, which has no `prisma generate` and no `prisma migrate deploy`. The CLI is never a peer dependency.

> **Prerequisite:** Generate the capture migration with `auditstream init --migrations prisma` from the [`auditstream` CLI](https://auditstream.dev/docs/getting-started/), then apply it on a direct (non-pooled) PostgreSQL connection with `prisma migrate deploy`. `auditstream init` only writes migration files; run `auditstream verify` to confirm the audit schema and capture triggers are installed.

## Quick start

### SQL comments plugin (`auditstream`)

Register `auditstream()` in your Prisma 7 client `comments` array and wrap the client with `wrapPrisma()`. Every write inside `audit.as()` receives one trailing `auditstream` tag:

```ts
import { audit } from "@auditstream/node";
import { auditstream, wrapPrisma } from "@auditstream/prisma";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client.js";

const adapter = new PrismaPg({ connectionString: "postgres://localhost/app" });
const prisma = wrapPrisma(
  new PrismaClient({
    adapter,
    comments: [auditstream()],
  }),
);

await audit.as({ type: "user", id: "usr_42" }, () =>
  prisma.invoice.update({
    where: { id: 1 },
    data: { status: "paid" },
  }),
);
```

**Why the wrapper:** Prisma sends the queries of concurrent transactions that arrive in the same tick together, in the async context of the first one. Without `wrapPrisma()` a transaction could be recorded with the actor of another request, so inside an `audit.as()` scope the plugin throws if the client is not wrapped. The wrapper returns the same client and also covers clients made with `$extends()`. It uses the request handler of the client, which is internal to Prisma: CI tests it on the oldest and the newest Prisma 7, and it throws when it does not find that handler.

### Transaction fallback (`auditTransaction`)

Use `auditTransaction()` when SQL comments do not reach PostgreSQL, for example behind a proxy that strips them. It sets `auditstream.actor` with `set_config(..., true)` inside the transaction:

```ts
import { audit } from "@auditstream/node";
import { auditTransaction } from "@auditstream/prisma";
import { PrismaClient } from "./generated/prisma/client.js";

const prisma = new PrismaClient();

await audit.as({ type: "user", id: "usr_42" }, () =>
  auditTransaction(
    prisma,
    async (tx) => {
      await tx.invoice.update({
        where: { id: 1 },
        data: { status: "paid" },
      });
    },
    { timeout: 5000 },
  ),
);
```

## Supported versions

| Dependency | Supported versions |
| --- | --- |
| Node.js | `22.12` or newer (CI tests `22.12.0` and the newest `22`, `24`, and `26`) |
| Engine ([`auditstream` CLI](https://auditstream.dev/docs/getting-started/)) | `0.2.0` or newer within `0.2.x` (tested with `0.2.4`) |
| PostgreSQL | `15` to `19` |
| Prisma | `@prisma/client` `7.1` or newer within `7.x` (CI tests `7.1.0` and `7.10.1`) |
| Runtimes | Node.js (reference), Bun and Deno (CI writes to PostgreSQL through `PrismaPg`, also in transactions), Cloudflare Workers (tested in CI with workerd, on the Neon HTTP driver; needs the `nodejs_als` flag or compatibility date `2026-08-04` or later) |

Prisma 6 is not supported. Prisma 8 support follows its stable release. The `prisma` CLI is never a peer dependency.

## Context and limits

- **Unawaited lazy queries:** Prisma queries execute only when awaited. Always await them inside `audit.as()`, which awaits your callback before closing the scope.
- **No `statementNameGenerator`:** Never configure `PrismaPg`'s optional `statementNameGenerator` alongside SQL comments; per-actor comments with named prepared statements grow caches unboundedly.
- **Next.js `proxy`:** `AsyncLocalStorage` does not cross Next.js `proxy`. Pass actor data through headers, cookies, rewrites, redirects, or URLs, and wrap handlers with `@auditstream/node/next`.
- **Background jobs:** Code running outside a request has no active actor. Open a scope with a `service` or `system` actor.
- **SQL that ends inside a quote:** Inside `audit.as()`, the plugin throws `AuditstreamError` (`INVALID_QUERY`) when the SQL ends inside a quoted string, escape string, quoted identifier, dollar-quoted string or block comment, for example a `$executeRawUnsafe()` statement built by string concatenation. PostgreSQL rejects such SQL, but the first `'` of the comment that Prisma appends would close the open string and the rest would run as SQL.
- **Prisma Accelerate (not tested):** [Prisma documents](https://www.prisma.io/docs/orm/prisma-client/observability-and-logging/sql-comments) that comment plugins do not receive the SQL there, and does not say whether comments reach the database. Without the SQL, the plugin cannot refuse SQL that ends inside a quote, and contributes its pair to it. `auditTransaction()` does not depend on comments. Accelerate [retires on December 1, 2026](https://www.prisma.io/docs/accelerate) for databases outside Prisma Postgres.
- **Nested `audit.as()` inside `auditTransaction()`:** `auditTransaction()` captures the active actor once at transaction entry and sets transaction-local `set_config('auditstream.actor', $1, true)`. Because `set_config` takes precedence over SQL comments (`spec/transport.md`), nested `audit.as(innerActor, ...)` calls inside `fn(tx)` still attribute writes on `tx` to the outer actor; use a separate transaction (or explicitly update and restore `auditstream.actor` via `setConfigValue()` and `set_config(..., true)` on `tx`) when an inner step needs a different actor.
- **AWS RDS Proxy (not tested):** [AWS documents](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html) that `set_config(..., true)` pins the session and names no rule about comments for PostgreSQL, so trailing comments are the default transport. A statement over 16 KB pins the session in any case. `auditTransaction()` uses `set_config(..., true)`.

## Links

- [Prisma guide (auditstream.dev)](https://auditstream.dev/docs/typescript/prisma/)
- [Monorepo (auditstream-js)](https://github.com/auditstream/auditstream-js)
- [Rust Engine & CLI](https://github.com/auditstream/auditstream)
- [Security policy](https://github.com/auditstream/auditstream-js/security/policy)

[npm-badge]: https://img.shields.io/npm/v/%40auditstream%2Fprisma?style=flat&label=%40auditstream%2Fprisma
[npm-url]: https://www.npmjs.com/package/@auditstream/prisma
[ci-badge]: https://img.shields.io/github/actions/workflow/status/auditstream/auditstream-js/ci.yml?branch=main&style=flat&label=CI
[ci-url]: https://github.com/auditstream/auditstream-js/actions/workflows/ci.yml
[sonar-badge]: https://img.shields.io/sonar/quality_gate/auditstream_auditstream-js?server=https%3A%2F%2Fsonarcloud.io&style=flat&label=SonarCloud
[sonar-url]: https://sonarcloud.io/project/overview?id=auditstream_auditstream-js
[scorecard-badge]: https://img.shields.io/ossf-scorecard/github.com/auditstream/auditstream-js?style=flat&label=OpenSSF%20Scorecard
[scorecard-url]: https://scorecard.dev/viewer/?uri=github.com/auditstream/auditstream-js
