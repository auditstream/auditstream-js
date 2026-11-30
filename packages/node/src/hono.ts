import type { Context, Env, MiddlewareHandler } from "hono";
import { type Actor, type AuditContext, audit, missingActorError } from "./context.js";

export type { Actor, ActorType, AuditContext, NestedActor } from "./context.js";

/**
 * Options for the Hono {@link auditstream} middleware.
 *
 * Auditstream never parses sessions, cookies, or JWTs on its own; pass an `actor`
 * resolver that maps the Hono `Context` to an {@link Actor} or `undefined`.
 *
 * `E` is the Hono `Env` of `actor`. `EContext` is the one of `context` and follows `E`
 * unless `context` is annotated with another `Env`.
 */
export interface HonoAuditOptions<
  // biome-ignore lint/suspicious/noExplicitAny: matches the defaults of Hono's Context and MiddlewareHandler, so untyped apps keep compiling.
  E extends Env = any,
  EContext extends Env = E,
> {
  /**
   * Resolves the actor for the incoming Hono request.
   *
   * Return `undefined` to run downstream middleware and route handlers with no active scope,
   * or to deny the request when `required` is set.
   */
  readonly actor: (c: Context<E>) => Actor | undefined | PromiseLike<Actor | undefined>;

  /**
   * Optional execution context resolver for the request (for example `requestId` or `source`).
   * Only called when `actor` resolves to an {@link Actor}.
   */
  readonly context?: (
    c: Context<EContext>,
  ) => AuditContext | undefined | PromiseLike<AuditContext | undefined>;

  /**
   * Denies the request when `actor` resolves to `undefined`, instead of running it with no
   * actor: the middleware throws an `AuditstreamError` (`INVALID_ACTOR`). Defaults to `false`.
   */
  readonly required?: boolean | undefined;
}

/**
 * Creates Hono middleware that opens one `audit.as()` actor scope per request and
 * awaits `next()` inside the scope so the actor remains active until downstream handlers settle.
 *
 * Pass a Hono `Env` (`auditstream<AppEnv>({ ... })`), annotate `(c: Context<AppEnv>)`, or wrap
 * with `createFactory<AppEnv>().createMiddleware(...)` for typed `c.get(...)`, `c.var` and
 * `c.env` in the resolvers. Without one of them `c.get("typo")` compiles and returns
 * `undefined`, which runs the request with no actor.
 *
 * **Cloudflare Workers:** requires the `nodejs_als` compatibility flag, or a compatibility
 * date of `2026-08-04` or later. `@auditstream/node` uses `AsyncLocalStorage.run()` only
 * (never `enterWith()`), so it runs cleanly on Node.js, Bun, Deno, and Cloudflare Workers.
 */
export function auditstream<
  // biome-ignore lint/suspicious/noExplicitAny: matches the defaults of Hono's Context and MiddlewareHandler, so untyped apps keep compiling.
  E extends Env = any,
  EContext extends Env = E,
>(options: HonoAuditOptions<E, EContext>): MiddlewareHandler<E> {
  return async (c, next) => {
    const actor = await options.actor(c);
    if (actor === undefined) {
      if (options.required) {
        throw missingActorError();
      }
      await next();
      return;
    }

    const context = options.context
      ? await options.context(c as unknown as Context<EContext>)
      : undefined;
    await audit.as(
      actor,
      async () => {
        await next();
      },
      context === undefined ? undefined : { context },
    );
  };
}
