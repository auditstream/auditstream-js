import { audit, encodeScope, tagSql } from "@auditstream/node";
import { isWrappedDispatch } from "./wrap.js";

export {
  auditTransaction,
  type PrismaRawExecutor,
  type PrismaTransactionRunner,
} from "./fallback.js";
export { wrapPrisma } from "./wrap.js";

/** Package identifier exported by `@auditstream/prisma`. */
export const PACKAGE_NAME: "@auditstream/prisma" = "@auditstream/prisma";

/**
 * Key-value map returned by a Prisma SQL comments plugin.
 * Keys with an `undefined` value are omitted by Prisma when building the trailing comment.
 */
export type SqlCommenterTags = {
  readonly [key: string]: string | undefined;
};

/**
 * Query metadata passed by Prisma to SQL comments plugins.
 *
 * Declared structurally so `@auditstream/prisma` carries no dependency on `@prisma/sqlcommenter`
 * and stays assignable across `@prisma/client` 7.1.0 through 7.x.
 */
export interface SqlCommenterContext {
  /** Metadata about the single or compacted Prisma query being executed. */
  readonly query?: unknown;
  /** Rendered SQL statement when available (omitted under Prisma Accelerate). */
  readonly sql?: string;
}

/**
 * Prisma 7 SQL comments plugin compatible with `new PrismaClient({ comments: [auditstream()] })`.
 */
export type SqlCommenterPlugin = (context?: SqlCommenterContext) => SqlCommenterTags;

/**
 * Creates a Prisma 7 SQL comments plugin that attaches the active `audit.as()` actor and
 * context as an `auditstream` sqlcommenter tag. Wrap the client with {@link wrapPrisma}.
 *
 * - **Needs `wrapPrisma()`:** Prisma sends the queries of concurrent transactions in the async
 *   context of one of them, so the plugin alone could read the actor of another request. Inside an
 *   `audit.as()` scope it throws unless the client is wrapped.
 * - **Supported versions:** Requires `@prisma/client` 7.1.0 or newer within Prisma 7.x
 *   (`>=7.1.0 <8`). Prisma 6 is not supported.
 * - **Empty outside scope:** Outside an active `audit.as()` scope, the plugin returns `{}`
 *   so no `auditstream` key is emitted.
 * - **SQL that ends inside a quote:** Inside a scope, the plugin throws `AuditstreamError`
 *   (`INVALID_QUERY`) when the SQL that Prisma gives it ends inside a quoted string, escape string,
 *   quoted identifier, dollar-quoted string or block comment, such as a `$executeRawUnsafe()`
 *   statement built by string concatenation. PostgreSQL rejects such SQL, but the first `'` of the
 *   comment that Prisma appends would close the open string and the rest would run as SQL.
 * - **Prisma Accelerate (not tested):** Prisma documents that plugins do not receive the SQL there,
 *   not whether comments reach PostgreSQL. Without the SQL, the plugin cannot refuse SQL that ends
 *   inside a quote and contributes its pair to it. {@link auditTransaction} does not depend on
 *   comments.
 * - **`statementNameGenerator` rule:** Never configure `PrismaPg`'s optional
 *   `statementNameGenerator` alongside SQL comments. Per-actor comments paired with named
 *   prepared statements grow `node-postgres`'s prepared-statement cache unboundedly and
 *   violate `spec/transport.md`.
 *
 * @example
 * ```ts
 * import { PrismaPg } from "@prisma/adapter-pg";
 * import { audit } from "@auditstream/node";
 * import { auditstream, wrapPrisma } from "@auditstream/prisma";
 * import { PrismaClient } from "./generated/prisma/client";
 *
 * const prisma = wrapPrisma(
 *   new PrismaClient({
 *     adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
 *     comments: [auditstream()],
 *   }),
 * );
 *
 * await audit.as({ type: "user", id: "usr_1" }, () =>
 *   prisma.invoice.update({ where: { id: 1 }, data: { status: "paid" } }),
 * );
 * ```
 */
export function auditstream(): SqlCommenterPlugin {
  return (context?: SqlCommenterContext): SqlCommenterTags => {
    const scope = audit.current();
    if (!scope) {
      return {};
    }
    if (!isWrappedDispatch()) {
      throw new Error(
        "auditstream(): wrap the Prisma client with wrapPrisma(); without it a transaction can be recorded with the actor of a concurrent one",
      );
    }
    if (context?.sql !== undefined) {
      // Throws INVALID_QUERY when the SQL ends inside a quoted token (spec/transport.md,
      // "Statements that end inside a quoted token"); its result is not used.
      tagSql(context.sql, scope);
    }
    return { auditstream: encodeScope(scope) };
  };
}
