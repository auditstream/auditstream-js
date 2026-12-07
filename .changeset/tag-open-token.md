---
"@auditstream/node": patch
---

`tagSql()` throws `INVALID_QUERY`, and `wrapPgPool()`, `wrapPostgresJs()` and `wrapNeonHttp()` send the text without a tag, when SQL text ends inside a quoted string, escape string, quoted identifier, dollar-quoted string or block comment. PostgreSQL rejects such text, but an appended tag closed the open string, and when the encoded actor held `--` the rest of the tag became a line comment and the statement ran without an actor. The SQL scanner that finds the trailing comment now also skips text between quotes, dollar signs and comments in one step.
