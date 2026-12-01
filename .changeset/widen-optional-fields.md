---
"@auditstream/node": minor
---

**BREAKING (types only):** the optional fields of `Actor`, `NestedActor` (`tenant`), `AuditContext` and `AuditScope` accept an explicit `undefined`, so `{ type: "user", id, tenant: user.tenantId }` and `{ requestId: safeRequestId(header) }` compile under `exactOptionalPropertyTypes`. `NestedActor.onBehalfOf` stays `never`.

At run time nothing changes: a field set to `undefined` is the same as an omitted one. Projects with `exactOptionalPropertyTypes` that copy one of these fields, for example from `audit.current()` or `HistoryEntry`, to a property declared `name?: string` no longer compile. Declare the property as `name?: string | undefined`. Other projects compile as before.
