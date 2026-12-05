---
"@auditstream/node": patch
---

`decodeScope()`, `isTagged()` and `tagSql()` skip a final comment whose `/*` directly follows `*` (as in `RETURNING *` followed by a comment), as database readers do. `tagSql()` now appends the scope's tag after such a comment instead of keeping a tag that records no actor. Outside an `audit.as()` scope, `wrapPgPool()` drops `name` and `wrapPostgresJs()` disables prepared statements for every text whose tail may carry a tag, including a tag inside a final `--` comment, which the database reader reads and `decodeScope()` ignores.
