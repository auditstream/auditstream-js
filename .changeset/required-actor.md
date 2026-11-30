---
"@auditstream/node": minor
---

`required: true` in the Express and Hono middleware, `withAudit()` and `auditAction()` denies a request whose `actor` resolves to `undefined`: the route or action does not run, and the error is an `AuditstreamError` with the code `INVALID_ACTOR`. The default stays `false`, so such a request runs with no actor as before.
