import type { NextFunction, Request, RequestHandler, Response } from "express";
import { type Actor, type AuditContext, audit, missingActorError } from "./context.js";

export type { Actor, ActorType, AuditContext, NestedActor } from "./context.js";

/**
 * Options for the Express {@link auditstream} middleware whose resolvers only read the request.
 *
 * Auditstream never parses sessions, cookies, or JWTs on its own; pass an `actor`
 * resolver that maps the incoming Express request to an {@link Actor} or `undefined`.
 *
 * Use {@link ExpressResponseAuditOptions} for resolvers that also read `res.locals`.
 */
export interface ExpressAuditOptions<TRequest extends Request = Request> {
  /**
   * Resolves the actor for the incoming request.
   *
   * Return `undefined` to run downstream handlers with no active Auditstream scope, or to
   * deny the request when `required` is set.
   * Throw (or reject) to deny the request: the error is forwarded to Express via
   * `next(err)` and downstream route handlers do not run.
   */
  readonly actor: (req: TRequest) => Actor | undefined | PromiseLike<Actor | undefined>;

  /**
   * Optional execution context resolver for the request (for example `requestId` or `source`).
   * Only called when `actor` resolves to an {@link Actor}.
   */
  readonly context?: (
    req: TRequest,
  ) => AuditContext | undefined | PromiseLike<AuditContext | undefined>;

  /**
   * Denies the request when `actor` resolves to `undefined`, instead of running it with no
   * actor: `next(err)` receives an `AuditstreamError` (`INVALID_ACTOR`). Defaults to `false`.
   */
  readonly required?: boolean | undefined;
}

/**
 * Options for the Express {@link auditstream} middleware whose resolvers also receive the
 * response, for auth middleware that stores the identity in `res.locals`.
 *
 * **Denying a request:** throw, or reject the returned promise. A resolver may also answer
 * with a complete response (`res.status(401).json(...)`): when `res` ended while the
 * resolvers ran, `next()` is not called. A response that finishes later, such as
 * `res.render()` with an asynchronous engine, `res.sendFile()` or a stream, is not detected,
 * and the downstream handlers run.
 */
export interface ExpressResponseAuditOptions<
  TRequest extends Request = Request,
  // biome-ignore lint/suspicious/noExplicitAny: matches the Locals constraint of @types/express, so interfaces satisfy it.
  TLocals extends Record<string, any> = Record<string, unknown>,
> {
  /**
   * Resolves the actor for the incoming request.
   *
   * Return `undefined` to run downstream handlers with no active Auditstream scope, or to
   * deny the request when `required` is set.
   */
  readonly actor: (
    req: TRequest,
    res: Response<unknown, TLocals>,
  ) => Actor | undefined | PromiseLike<Actor | undefined>;

  /**
   * Optional execution context resolver for the request (for example `requestId` or `source`).
   * Only called when `actor` resolves to an {@link Actor}.
   */
  readonly context?: (
    req: TRequest,
    res: Response<unknown, TLocals>,
  ) => AuditContext | undefined | PromiseLike<AuditContext | undefined>;

  /**
   * Denies the request when `actor` resolves to `undefined`, instead of running it with no
   * actor: `next(err)` receives an `AuditstreamError` (`INVALID_ACTOR`). Defaults to `false`.
   */
  readonly required?: boolean | undefined;
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Creates Express middleware that opens one `audit.as()` actor scope per request.
 *
 * Pass request and locals types (`auditstream<AuthedRequest>({ ... })` or
 * `auditstream<Request, AuthLocals>({ ... })`), or annotate the resolver parameters, to read
 * properties set by upstream auth middleware without casts. Keep them optional
 * (`user?: ...`), because a misplaced middleware runs without them.
 *
 * Uses `AsyncLocalStorage.run()` exclusively via `@auditstream/node` (no `enterWith()`).
 * Resolver errors and invalid actor payloads (`AuditstreamError`) are forwarded to
 * Express's error handler via `next(err)` without invoking downstream route handlers, also
 * when a resolver already answered; check `res.headersSent` in error handlers.
 */
export function auditstream<
  TRequest extends Request = Request,
  // biome-ignore lint/suspicious/noExplicitAny: matches the Locals constraint of @types/express, so interfaces satisfy it.
  TLocals extends Record<string, any> = Record<string, unknown>,
>(options: ExpressResponseAuditOptions<TRequest, TLocals>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const typedReq = req as TRequest;
    const typedRes = res as Response<unknown, TLocals>;
    // An earlier middleware may have ended the response on purpose and called next().
    const endedBefore = res.writableEnded;
    const endedSince = (): boolean => !endedBefore && res.writableEnded;

    const enterScope = (
      actor: Actor,
      context: AuditContext | undefined,
    ): Promise<void> | undefined => {
      if (endedSince()) {
        return undefined;
      }
      return audit.as(
        actor,
        () => {
          next();
        },
        context === undefined ? undefined : { context },
      );
    };

    const withActor = (actor: Actor | undefined): Promise<void> | undefined => {
      if (endedSince()) {
        return undefined;
      }
      if (actor === undefined) {
        if (options.required) {
          throw missingActorError();
        }
        next();
        return undefined;
      }
      const context = options.context?.(typedReq, typedRes);
      return isPromiseLike(context)
        ? Promise.resolve(context).then((resolved) => enterScope(actor, resolved))
        : enterScope(actor, context);
    };

    try {
      const actor = options.actor(typedReq, typedRes);
      const done = isPromiseLike(actor) ? Promise.resolve(actor).then(withActor) : withActor(actor);
      void done?.catch(next);
    } catch (error: unknown) {
      next(error);
    }
  };
}
