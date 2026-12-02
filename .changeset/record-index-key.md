---
"@auditstream/node": patch
---

`audit.history()`, and `audit.query()` with both `table` and `recordId`, repeat the key of `changes_record_idx`, the lookup index that the next CLI release creates. PostgreSQL then finds the events of one row without reading what other tables recorded under the same key. On installations without the index, the condition is a plain filter and the results are the same.
