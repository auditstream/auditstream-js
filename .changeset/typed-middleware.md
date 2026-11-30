---
"@auditstream/node": minor
---

The Hono and Express middleware take types, so resolvers read what your auth middleware set without casts.

- **Hono:** `auditstream<AppEnv>({ ... })`, an annotated `(c: Context<AppEnv>)`, or `createFactory<AppEnv>().createMiddleware(...)`. The default stays untyped.
- **Express:** `auditstream<AuthedRequest>({ ... })`, and resolvers receive `res`: `auditstream<Request, AuthLocals>({ actor: (_req, res) => ... })`. The options of such resolvers have the type `ExpressResponseAuditOptions`; `ExpressAuditOptions` keeps its shape.
- **Express:** a resolver that answers with a complete response, such as a `401`, stops the request. The README says how to deny a request and what is not detected.

**BREAKING (types only):** a Hono middleware whose `actor` is annotated with `Context<A>` now has the type `MiddlewareHandler<A>`. Assigning it to a `MiddlewareHandler` of another `Env` no longer compiles. Annotate the resolver with the `Env` of the app. Using it inline in `app.use(...)` or `app.get(...)` compiles as before.

**BREAKING (Express):** the route no longer runs when the response ended while the resolvers ran, for example by a timeout middleware. Before, it ran after the client had its answer. To answer first and still run the route, end the response in a middleware before this one.
