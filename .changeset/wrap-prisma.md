---
"@auditstream/prisma": minor
---

**Security, BREAKING:** wrap the Prisma client with `wrapPrisma()`. Prisma sends the queries of concurrent transactions that arrive in the same tick in the async context of the first one, so the `auditstream()` plugin could record a change made in `$transaction(fn)` or `$transaction([...])` with the actor of a concurrent request. Writes outside a transaction and `auditTransaction()` were not affected.

```ts
const prisma = wrapPrisma(new PrismaClient({ adapter, comments: [auditstream()] }));
```

Inside an `audit.as()` scope the plugin now throws if the client is not wrapped.
