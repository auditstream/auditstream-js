---
"@auditstream/prisma": patch
---

**Security:** inside `audit.as()`, the `auditstream()` plugin throws `AuditstreamError` (`INVALID_QUERY`) instead of contributing its pair when the SQL that Prisma gives it ends inside a quoted string, escape string, quoted identifier, dollar-quoted string or block comment, for example a `$executeRawUnsafe()` statement built by string concatenation. PostgreSQL rejects such SQL, but the first `'` of the comment that Prisma appends closed the open string, and when the encoded actor held `--` the rest of the comment became a line comment. This is the plugin side of GHSA-2v6g-8x42-w93m, which `@auditstream/node` 0.7.3 fixed for `tagSql()` and the driver wrappers. Under Prisma Accelerate the plugin gets no SQL and cannot refuse it. The plugin now needs `@auditstream/node` 0.7.3 or later.
