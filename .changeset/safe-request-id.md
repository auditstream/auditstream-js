---
"@auditstream/node": minor
---

Added `safeRequestId(value, options?)`, which returns a client-supplied request ID when it is safe to use as `context.requestId` and `undefined` otherwise, without truncating. `AuditAsOptions.context` accepts an explicit `undefined`.

A context with no populated keys (`{}` or `{ requestId: undefined }`) is now omitted: `audit.current()` has no `context`, and the event records `context = NULL` instead of `{}`.
