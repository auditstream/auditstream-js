// Call patterns that compile against @auditstream/node 0.2.1 and later (express and hono entry
// points, #144). `scripts/test-packed.mjs` compiles this file against the packed tarballs.
import { auditstream, type ExpressAuditOptions } from "@auditstream/node/express";
import { type HonoAuditOptions, auditstream as honoAudit } from "@auditstream/node/hono";
import express, { type Request, type RequestHandler } from "express";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { createFactory } from "hono/factory";

// 1. Shared options object whose resolver is also called directly (a WebSocket upgrade, a job).
const shared: ExpressAuditOptions = {
  actor: (req: Request) => {
    const id = req.header("x-user-id");
    return id ? { type: "user", id } : undefined;
  },
};
export const mw = auditstream(shared);
export const direct = shared.actor({} as Request);

// 2. Hono: actor and context resolvers annotated with two Env types.
type A = { Variables: { user: string } };
type B = { Variables: { requestId: string } };
export const h = honoAudit({
  actor: (c: Context<A>) => ({ type: "user", id: c.get("user") }),
  context: (c: Context<B>) => ({ requestId: c.get("requestId") }),
});

// 3. Hono: options typed separately, then passed in.
const options: HonoAuditOptions = {
  actor: (c) => ({ type: "user", id: String(c.get("user")) }),
};
export const app = new Hono().use(honoAudit(options));
export const viaHonoOptions = (o: HonoAuditOptions): MiddlewareHandler => honoAudit(o);
export const directHono = options.actor({} as Context);

// 4. Hono: untyped resolvers, and resolvers annotated with part of the Env of the app.
type AppEnv = { Variables: { user: string; requestId: string }; Bindings: { DB: string } };
const untyped = honoAudit({ actor: (c) => ({ type: "user", id: c.get("user") }) });
export const anywhere: MiddlewareHandler<AppEnv> = untyped;
export const untypedApp = new Hono<AppEnv>()
  .use("/api/*", untyped)
  .get("/api/:orgId", (c) => c.text(c.req.param("orgId") + c.get("requestId") + c.env.DB));
export const partly = new Hono<AppEnv>()
  .use(honoAudit({ actor: (c: Context<A>) => ({ type: "user", id: c.get("user") }) }))
  .get("/:id", (c) => c.text(c.req.param("id") + c.get("requestId") + c.env.DB));
export const onUntypedApp = new Hono().use(
  honoAudit({ actor: (c: Context<A>) => ({ type: "user", id: c.get("user") }) }),
);
export const fromFactory = createFactory<AppEnv>().createMiddleware(untyped);

// 5. Express: resolvers annotated with two request types, and options passed through.
interface WithUser extends Request {
  user?: { id: string };
}
interface WithTrace extends Request {
  traceId?: string;
}
export const two = auditstream({
  actor: (req: WithUser) => (req.user ? { type: "user", id: req.user.id } : undefined),
  context: (req: WithTrace) => (req.traceId ? { requestId: req.traceId } : undefined),
});
export const viaOptions = (o: ExpressAuditOptions): RequestHandler => auditstream(o);
export const expressApp = express().use(two, viaOptions(shared));
