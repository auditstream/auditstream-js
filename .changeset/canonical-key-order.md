---
"@auditstream/node": patch
---

`encodeScope()`, `setConfigValue()` and `tagSql()` write integer-like unknown keys (`"9"`, `"10"`) of the actor, `onBehalfOf` and `context` where `spec/transport.md` puts them: after the known keys, in UTF-16 code-unit order with the other unknown keys. They came first, in numeric order, because JavaScript objects list integer-like keys that way. Decoders accept any key order, so the recorded actor does not change; the canonical bytes now match other encoders. Objects nested under an unknown key keep their own key order until auditstream/auditstream#322 decides it.
