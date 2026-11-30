---
"@auditstream/node": patch
"@auditstream/drizzle": patch
---

`wrapNeonHttp()` tags the queries of callback-form Neon HTTP transactions, `sql.transaction((txn) => [txn.query(...)])`. Before, they recorded `actor = NULL`. Tagged templates stay untouched.
