import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextRequest, NextResponse } from "next/server.js";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { type Actor, type AuditScope, AuditstreamError, audit } from "../src/index.js";
import {
  type AuditedActionWrapper,
  type AuditedRouteWrapper,
  auditAction,
  createAuditAction,
  createWithAudit,
  type NextAuditOptions,
  withAudit,
} from "../src/next.js";

class Semaphore {
  private available: number;
  private readonly queue: Array<() => void> = [];

  public constructor(permits: number) {
    this.available = permits;
  }

  public async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.available === 0) {
      await new Promise<void>((resolvePermit) => {
        this.queue.push(resolvePermit);
      });
    } else {
      this.available -= 1;
    }

    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next !== undefined) {
        next();
      } else {
        this.available += 1;
      }
    }
  }
}

// Compile-time type check: a Next.js 16 Route Handler with NextRequest, Promise params,
// and NextResponse compiles cleanly under the strict workspace tsconfig without runtime import.
type NextRouteContext = { params: Promise<{ id: string }> };
export const typedNextRouteHandler: (
  request: NextRequest,
  context: NextRouteContext,
) => Promise<NextResponse> = withAudit(
  async (request: NextRequest, context: NextRouteContext): Promise<NextResponse> => {
    await context.params;
    void request.nextUrl;
    return Response.json({ actor: audit.current()?.actor }) as unknown as NextResponse;
  },
  {
    actor: (request) => {
      const id = request.headers.get("x-actor-id");
      return id ? { type: "user", id } : undefined;
    },
    context: (request) => {
      const requestId = request.headers.get("x-request-id");
      return requestId ? { requestId, source: "web" } : undefined;
    },
  },
);

describe("@auditstream/node/next", () => {
  it("withAudit isolates 40 concurrent plain Request calls across delays, setImmediate and a 5-slot semaphore", async () => {
    const semaphore = new Semaphore(5);
    const resolverCalls = new Map<string, number>();

    const handler = withAudit(
      async (_request: Request, index: number) => {
        const before = audit.current();
        await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, (index * 7) % 19));
        const afterTimer = audit.current();
        await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
        const afterImmediate = audit.current();
        const insideSemaphore = await semaphore.run(async () => {
          const atEntry = audit.current();
          await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, (index * 3) % 11));
          return { atEntry, atExit: audit.current() };
        });

        return Response.json({
          before: before ?? null,
          afterTimer: afterTimer ?? null,
          afterImmediate: afterImmediate ?? null,
          insideSemaphore: {
            atEntry: insideSemaphore.atEntry ?? null,
            atExit: insideSemaphore.atExit ?? null,
          },
        });
      },
      {
        actor: async (request) => {
          const reqKey = request.headers.get("x-request-key") ?? "unknown";
          resolverCalls.set(reqKey, (resolverCalls.get(reqKey) ?? 0) + 1);
          const id = request.headers.get("x-actor-id");
          if (!id) return undefined;
          await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 1));
          const tenant = request.headers.get("x-tenant");
          return tenant ? { type: "user", id, tenant } : { type: "user", id };
        },
        context: (request) => {
          const requestId = request.headers.get("x-request-id");
          return requestId ? { requestId, source: "next-route" } : undefined;
        },
      },
    );

    const total = 40;
    const results = await Promise.all(
      Array.from({ length: total }, async (_, index) => {
        const expectedId = `usr_next_route_${index}`;
        const reqKey = `next_route_${index}`;
        const req = new Request(`https://example.test/api/orders/${index}`, {
          headers: {
            "x-actor-id": expectedId,
            "x-tenant": `org_${index % 4}`,
            "x-request-id": reqKey,
            "x-request-key": reqKey,
          },
        });
        const res = await handler(req, index);
        const body = (await res.json()) as {
          before: { actor: Actor; context?: { requestId?: string; source?: string } } | null;
          afterTimer: { actor: Actor } | null;
          afterImmediate: { actor: Actor } | null;
          insideSemaphore: { atEntry: { actor: Actor } | null; atExit: { actor: Actor } | null };
        };
        return { index, expectedId, reqKey, body };
      }),
    );

    for (const { index, expectedId, reqKey, body } of results) {
      expect(resolverCalls.get(reqKey)).toBe(1);
      expect(body.before?.actor.id).toBe(expectedId);
      expect(body.before?.actor.tenant).toBe(`org_${index % 4}`);
      expect(body.before?.context).toEqual({ requestId: reqKey, source: "next-route" });
      expect(body.afterTimer?.actor.id).toBe(expectedId);
      expect(body.afterImmediate?.actor.id).toBe(expectedId);
      expect(body.insideSemaphore.atEntry?.actor.id).toBe(expectedId);
      expect(body.insideSemaphore.atExit?.actor.id).toBe(expectedId);
    }

    // Undefined actor runs handler with no scope.
    const anonRes = await handler(
      new Request("https://example.test/api/orders/anon", {
        headers: { "x-request-key": "next_route_anon" },
      }),
      0,
    );
    const anonBody = (await anonRes.json()) as { before: unknown };
    expect(resolverCalls.get("next_route_anon")).toBe(1);
    expect(anonBody.before).toBeNull();
    expect(audit.current()).toBeUndefined();
  });

  it("auditAction isolates 40 concurrent plain Request calls across delays, setImmediate and a 5-slot semaphore", async () => {
    const semaphore = new Semaphore(5);
    const resolverCalls = new Map<string, number>();

    const action = auditAction(
      async (_request: Request, index: number) => {
        const before = audit.current();
        await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, (index * 5) % 17));
        const afterTimer = audit.current();
        await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
        const afterImmediate = audit.current();
        const insideSemaphore = await semaphore.run(async () => {
          const atEntry = audit.current();
          await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, (index * 3) % 9));
          return { atEntry, atExit: audit.current() };
        });

        return { before, afterTimer, afterImmediate, insideSemaphore };
      },
      {
        actor: async (request) => {
          const reqKey = request.headers.get("x-request-key") ?? "unknown";
          resolverCalls.set(reqKey, (resolverCalls.get(reqKey) ?? 0) + 1);
          const id = request.headers.get("x-actor-id");
          if (!id) return undefined;
          await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 1));
          return { type: "user", id };
        },
        context: (request) => {
          const requestId = request.headers.get("x-request-id");
          return requestId ? { requestId, source: "next-action" } : undefined;
        },
      },
    );

    const total = 40;
    const results = await Promise.all(
      Array.from({ length: total }, async (_, index) => {
        const expectedId = `usr_next_action_${index}`;
        const reqKey = `next_action_${index}`;
        const req = new Request(`https://example.test/actions/${index}`, {
          method: "POST",
          headers: {
            "x-actor-id": expectedId,
            "x-request-id": reqKey,
            "x-request-key": reqKey,
          },
        });
        const observed = await action(req, index);
        return { expectedId, reqKey, observed };
      }),
    );

    for (const { expectedId, reqKey, observed } of results) {
      expect(resolverCalls.get(reqKey)).toBe(1);
      expect(observed.before?.actor.id).toBe(expectedId);
      expect(observed.before?.context).toEqual({ requestId: reqKey, source: "next-action" });
      expect(observed.afterTimer?.actor.id).toBe(expectedId);
      expect(observed.afterImmediate?.actor.id).toBe(expectedId);
      expect(observed.insideSemaphore.atEntry?.actor.id).toBe(expectedId);
      expect(observed.insideSemaphore.atExit?.actor.id).toBe(expectedId);
    }

    const anonObserved = await action(
      new Request("https://example.test/actions/anon", {
        method: "POST",
        headers: { "x-request-key": "next_action_anon" },
      }),
      0,
    );
    expect(resolverCalls.get("next_action_anon")).toBe(1);
    expect(anonObserved.before).toBeUndefined();
    expect(audit.current()).toBeUndefined();
  });

  it("keeps the actor for lazy thenables and rejects invalid actors before running the handler/action", async () => {
    const lazyAction = auditAction(
      (_input: string): PromiseLike<AuditScope | undefined> => ({
        // biome-ignore lint/suspicious/noThenProperty: intentional lazy PromiseLike thenable test
        then<TResult1 = AuditScope | undefined, TResult2 = never>(
          onfulfilled?:
            | ((value: AuditScope | undefined) => TResult1 | PromiseLike<TResult1>)
            | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ): PromiseLike<TResult1 | TResult2> {
          return Promise.resolve(audit.current()).then(onfulfilled, onrejected);
        },
      }),
      { actor: () => ({ type: "user", id: "usr_lazy_action" }) },
    );
    expect(await lazyAction("go")).toEqual({ actor: { type: "user", id: "usr_lazy_action" } });

    const spy = vi.fn();
    const invalidRoute = withAudit(
      (_req: Request) => {
        spy();
        return Response.json({ ok: true });
      },
      { actor: () => ({ type: "bogus" as Actor["type"], id: "x" }) },
    );
    await expect(invalidRoute(new Request("https://example.test"))).rejects.toBeInstanceOf(
      AuditstreamError,
    );
    expect(spy).not.toHaveBeenCalled();
  });

  it("does not import next at runtime in the built @auditstream/node/next bundle", () => {
    const pkgRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
    const builtNext = readFileSync(resolve(pkgRoot, "dist/next.mjs"), "utf8");
    expect(builtNext).not.toMatch(/from\s+["']next(?:\/[^"']*)?["']/);
    expect(builtNext).not.toMatch(/import\s*\(\s*["']next(?:\/[^"']*)?["']\s*\)/);
    expect(builtNext).not.toMatch(/require\s*\(\s*["']next(?:\/[^"']*)?["']\s*\)/);
  });

  it("denies the request or the call when required is set and no actor was resolved", async () => {
    const ran = vi.fn();
    const who = (): string => {
      ran();
      return audit.current()?.actor.id ?? "no scope";
    };
    const byHeader = (req: Request): Actor | undefined => {
      const id = req.headers.get("x-id");
      return id === null ? undefined : { type: "user", id };
    };
    const byArg = (id: string | undefined): Actor | undefined =>
      id === undefined ? undefined : { type: "user", id };
    const anonymous = new Request("https://example.test/");
    const signedIn = new Request("https://example.test/", { headers: { "x-id": "usr_1" } });

    const routes = [
      withAudit((_req: Request) => who(), { required: true, actor: byHeader }),
      withAudit((_req: Request) => who(), { required: true, actor: async (req) => byHeader(req) }),
    ];
    const actions = [
      auditAction((_id: string | undefined) => who(), { required: true, actor: byArg }),
      auditAction((_id: string | undefined) => who(), {
        required: true,
        actor: async (id) => byArg(id),
      }),
    ];
    for (const denied of [
      ...routes.map((route) => route(anonymous)),
      ...actions.map((action) => action(undefined)),
    ]) {
      const error = await denied.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(AuditstreamError);
      expect((error as AuditstreamError).code).toBe("INVALID_ACTOR");
    }
    expect(ran).not.toHaveBeenCalled();

    expect(await Promise.all(routes.map((route) => route(signedIn)))).toEqual(["usr_1", "usr_1"]);
    expect(await Promise.all(actions.map((action) => action("usr_2")))).toEqual(["usr_2", "usr_2"]);
    for (const required of [false, undefined]) {
      expect(
        await withAudit((_req: Request) => who(), { required, actor: byHeader })(anonymous),
      ).toBe("no scope");
      expect(
        await auditAction((_id: string | undefined) => who(), { required, actor: byArg })(
          undefined,
        ),
      ).toBe("no scope");
    }
  });
});

describe("createWithAudit() and createAuditAction()", () => {
  const byHeader = (req: Request): Actor | undefined => {
    const id = req.headers.get("x-id");
    return id === null ? undefined : { type: "user", id };
  };
  const anonymous = new Request("https://example.test/");
  const signedIn = new Request("https://example.test/", { headers: { "x-id": "usr_1" } });
  const scope = (): AuditScope | undefined => audit.current();

  it("runs every wrapped handler and action with the options of the factory", async () => {
    const withAppAudit = createWithAudit({
      actor: byHeader,
      context: (req) => ({ source: new URL(req.url).pathname }),
    });
    const auditAppAction = createAuditAction({
      actor: async () => ({ type: "user", id: "usr_2" }),
      context: () => ({ source: "action" }),
    });
    const expected = { actor: { type: "user", id: "usr_1" }, context: { source: "/" } };
    const first = withAppAudit(() => scope());
    const second = withAppAudit(async (_req: Request, extra: { readonly n: number }) => [
      extra.n,
      scope(),
    ]);
    expect(await first(signedIn)).toEqual(expected);
    expect(await second(signedIn, { n: 7 })).toEqual([7, expected]);
    expect(await first(anonymous)).toBeUndefined();

    const add = auditAppAction((a: number, b: number) => [a + b, scope()] as const);
    const none = auditAppAction(async () => scope());
    const action = { actor: { type: "user", id: "usr_2" }, context: { source: "action" } };
    expect(await add(2, 3)).toEqual([5, action]);
    expect(await none()).toEqual(action);
  });

  it("denies with required and lets one handler or action override single options", async () => {
    const ran = vi.fn();
    const who = (): AuditScope | undefined => {
      ran();
      return scope();
    };
    const withAppAudit = createWithAudit({
      required: true,
      actor: byHeader,
      context: () => ({ source: "app" }),
    });
    const actor = vi.fn((): Actor | undefined => undefined);
    const auditAppAction = createAuditAction({
      required: true,
      actor,
      context: () => ({ source: "app" }),
    });

    // Omitted and undefined overrides keep the options of the factory.
    const keep = [undefined, {}, { required: undefined }, { actor: undefined, context: undefined }];
    for (const overrides of keep as (Partial<NextAuditOptions> | undefined)[]) {
      await expect(withAppAudit(who, overrides)(anonymous)).rejects.toMatchObject({
        code: "INVALID_ACTOR",
      });
      await expect(auditAppAction(who, overrides as object | undefined)()).rejects.toMatchObject({
        code: "INVALID_ACTOR",
      });
      expect(ran).not.toHaveBeenCalled();
      expect(await withAppAudit(who, overrides)(signedIn)).toEqual({
        actor: { type: "user", id: "usr_1" },
        context: { source: "app" },
      });
      ran.mockClear();
    }
    expect(actor).toHaveBeenCalledTimes(keep.length);

    expect(await withAppAudit(who, { required: false })(anonymous)).toBeUndefined();
    expect(await auditAppAction(who, { required: false })()).toBeUndefined();
    expect(await withAppAudit(who, { context: () => ({ source: "route" }) })(signedIn)).toEqual({
      actor: { type: "user", id: "usr_1" },
      context: { source: "route" },
    });
    expect(
      await auditAppAction((_id: string) => who(), {
        actor: (id) => ({ type: "service", id }),
        context: (id) => ({ source: `action-${id}` }),
      })("svc_1"),
    ).toEqual({ actor: { type: "service", id: "svc_1" }, context: { source: "action-svc_1" } });

    // An override does not change the next handler.
    await expect(withAppAudit(who)(anonymous)).rejects.toBeInstanceOf(AuditstreamError);
    await expect(auditAppAction(who)()).rejects.toBeInstanceOf(AuditstreamError);
  });

  it("keeps the inferred types of each handler and action", () => {
    type RouteContext = { readonly params: Promise<{ id: string }> };
    const withAppAudit = createWithAudit({ actor: byHeader });
    expectTypeOf(withAppAudit).toEqualTypeOf<AuditedRouteWrapper>();

    expectTypeOf(withAppAudit(() => new Response())).toEqualTypeOf<
      (request: Request) => Promise<Response>
    >();
    expectTypeOf(withAppAudit((req) => req.url)).toEqualTypeOf<
      (request: Request) => Promise<string>
    >();
    expectTypeOf(
      withAppAudit(
        async (req: NextRequest, ctx: RouteContext): Promise<NextResponse<{ path: string }>> => {
          throw new Error(req.nextUrl.pathname + (await ctx.params).id);
        },
      ),
    ).toEqualTypeOf<
      (request: NextRequest, ctx: RouteContext) => Promise<NextResponse<{ path: string }>>
    >();
    expectTypeOf(
      withAppAudit((req: NextRequest) => req.nextUrl.pathname, {
        context: (req) => ({ source: req.nextUrl.pathname }),
      }),
    ).toEqualTypeOf<(request: NextRequest) => Promise<string>>();

    const withNextAudit = createWithAudit<NextRequest>({
      actor: (req) => ({ type: "user", id: req.nextUrl.pathname }),
    });
    expectTypeOf(withNextAudit(() => new Response())).toEqualTypeOf<
      (request: NextRequest) => Promise<Response>
    >();
    expectTypeOf(withNextAudit((req) => req.nextUrl.pathname)).toEqualTypeOf<
      (request: NextRequest) => Promise<string>
    >();
    // @ts-expect-error A plain Request has no nextUrl, which the resolver of the factory reads.
    void (() => withNextAudit(() => new Response())(anonymous));

    const auditAppAction = createAuditAction({ actor: () => ({ type: "user", id: "usr_1" }) });
    expectTypeOf(auditAppAction).toEqualTypeOf<AuditedActionWrapper>();
    expectTypeOf(auditAppAction(async (id: number, note?: string) => ({ id, note }))).toEqualTypeOf<
      (id: number, note?: string) => Promise<{ id: number; note: string | undefined }>
    >();
    expectTypeOf(auditAppAction((form: FormData) => form.has("id"))).toEqualTypeOf<
      (form: FormData) => Promise<boolean>
    >();
    expectTypeOf(auditAppAction(() => undefined)).toEqualTypeOf<() => Promise<undefined>>();
    const byText = (id: string): Actor => ({ type: "user", id });
    // @ts-expect-error An override is checked against the arguments of its action.
    void (() => auditAppAction((_id: number) => 1, { actor: byText }));
  });
});
