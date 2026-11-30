// Call patterns that compile against @auditstream/node 0.2.1 and later (express and hono entry
// points, #144). `scripts/test-packed.mjs` compiles this file against the packed tarballs.
import { auditstream, type ExpressAuditOptions } from "@auditstream/node/express";
import { type HonoAuditOptions, auditstream as honoAudit } from "@auditstream/node/hono";
import type { Request } from "express";
import { type Context, Hono } from "hono";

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
