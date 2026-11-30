---
"@auditstream/node": minor
---

BREAKING: `audit.log()` applies the action rules of Auditstream Specification 0.2.0 before it calls the executor. An action with control characters or with leading or trailing white space now throws `AuditstreamError` with the code `INVALID_EVENT`; databases migrated with engine 0.2.0 reject it anyway, which aborts the caller's transaction. Trim the action before you pass it. Reserved names are compared by ASCII letters only, so `"\u0131nsert"` is accepted, as the database does.
