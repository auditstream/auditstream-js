import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import express5, {
  type ErrorRequestHandler,
  type Express,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import { afterAll, beforeAll, describe, expect, expectTypeOf, it, vi } from "vitest";
import { auditstream, type ExpressAuditOptions } from "../src/express.js";
import { type Actor, AuditstreamError, audit } from "../src/index.js";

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

async function startServer(app: Express): Promise<{ url: string; close: () => Promise<void> }> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("listening", () => resolveListen());
    server.once("error", rejectListen);
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      }),
  };
}

const load = createRequire(import.meta.url);
const versionOf = (name: string): string =>
  (load(`${name}/package.json`) as { version: string }).version;

const versions: ReadonlyArray<readonly [string, typeof express5]> = [
  [versionOf("express-v4"), load("express-v4") as typeof express5],
  [versionOf("express"), express5],
];

it("covers both supported Express majors", () => {
  expect(versions.map(([version]) => version)).toEqual([
    expect.stringMatching(/^4\.21\./),
    expect.stringMatching(/^5\./),
  ]);
});

describe.each(versions)("@auditstream/node/express on Express %s", (_version, express) => {
  const semaphore = new Semaphore(5);
  let serverUrl = "";
  let closeServer: () => Promise<void> = async () => {};
  const resolverCalls = new Map<string, number>();

  beforeAll(async () => {
    const app = express();

    app.use(
      auditstream({
        actor: async (req) => {
          const reqKey = req.header("x-request-key") ?? "unknown";
          resolverCalls.set(reqKey, (resolverCalls.get(reqKey) ?? 0) + 1);

          const actorId = req.header("x-actor-id");
          if (!actorId) {
            return undefined;
          }
          await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 1));
          return {
            type: "user",
            id: actorId,
            tenant: req.header("x-tenant") ?? undefined,
          } as Actor;
        },
        context: (req) => {
          const requestId = req.header("x-request-id");
          return requestId ? { requestId, source: "api" } : undefined;
        },
      }),
    );

    app.get("/check/:index", async (req, res) => {
      const index = Number(req.params.index);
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

      res.json({
        before,
        afterTimer,
        afterImmediate,
        insideSemaphore,
      });
    });

    const started = await startServer(app);
    serverUrl = started.url;
    closeServer = started.close;
  });

  afterAll(async () => {
    await closeServer();
  });

  it("isolates 40 concurrent HTTP requests across delays, setImmediate and a 5-slot semaphore", async () => {
    const total = 40;
    const responses = await Promise.all(
      Array.from({ length: total }, async (_, index) => {
        const expectedId = `usr_express_${index}`;
        const reqKey = `express_req_${index}`;
        const res = await fetch(`${serverUrl}/check/${index}`, {
          headers: {
            "x-actor-id": expectedId,
            "x-tenant": `org_${index % 4}`,
            "x-request-id": reqKey,
            "x-request-key": reqKey,
          },
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          before: { actor: Actor; context?: { requestId?: string; source?: string } };
          afterTimer: { actor: Actor };
          afterImmediate: { actor: Actor };
          insideSemaphore: { atEntry: { actor: Actor }; atExit: { actor: Actor } };
        };
        return { index, expectedId, reqKey, body };
      }),
    );

    for (const { index, expectedId, reqKey, body } of responses) {
      expect(resolverCalls.get(reqKey)).toBe(1);
      expect(body.before.actor.id).toBe(expectedId);
      expect(body.before.actor.tenant).toBe(`org_${index % 4}`);
      expect(body.before.context).toEqual({ requestId: reqKey, source: "api" });
      expect(body.afterTimer.actor.id).toBe(expectedId);
      expect(body.afterImmediate.actor.id).toBe(expectedId);
      expect(body.insideSemaphore.atEntry.actor.id).toBe(expectedId);
      expect(body.insideSemaphore.atExit.actor.id).toBe(expectedId);
    }
    expect(audit.current()).toBeUndefined();
  });

  it("runs the handler with no scope when the resolver returns undefined", async () => {
    const res = await fetch(`${serverUrl}/check/0`, {
      headers: { "x-request-key": "express_anonymous" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      before: unknown;
      afterTimer: unknown;
      insideSemaphore: { atEntry: unknown; atExit: unknown };
    };
    expect(resolverCalls.get("express_anonymous")).toBe(1);
    expect(body.before).toBeUndefined();
    expect(body.afterTimer).toBeUndefined();
    expect(body.insideSemaphore.atEntry).toBeUndefined();
    expect(body.insideSemaphore.atExit).toBeUndefined();
  });

  it("forwards synchronous resolver throws, async rejections, and invalid actors to Express error handler without calling the route handler", async () => {
    const handlerSpy = vi.fn();
    const receivedErrors: unknown[] = [];

    const app = express();
    app.use(
      auditstream({
        actor: (req) => {
          const mode = req.header("x-mode");
          if (mode === "sync-throw") {
            throw new Error("sync resolver boom");
          }
          if (mode === "async-reject") {
            return Promise.reject(new Error("async resolver boom"));
          }
          if (mode === "invalid-actor") {
            return { type: "bogus" as Actor["type"], id: "x" };
          }
          return { type: "user", id: "ok" };
        },
      }),
    );

    app.get("/target", (_req, res) => {
      handlerSpy();
      res.json({ ok: true });
    });

    const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
      receivedErrors.push(err);
      res.status(500).json({
        message: err instanceof Error ? err.message : String(err),
        code: err instanceof AuditstreamError ? err.code : undefined,
      });
    };
    app.use(errorHandler);

    const started = await startServer(app);
    try {
      for (const mode of ["sync-throw", "async-reject", "invalid-actor"]) {
        const res = await fetch(`${started.url}/target`, { headers: { "x-mode": mode } });
        expect(res.status).toBe(500);
      }
      expect(handlerSpy).not.toHaveBeenCalled();
      expect(receivedErrors).toHaveLength(3);
      expect((receivedErrors[0] as Error).message).toBe("sync resolver boom");
      expect((receivedErrors[1] as Error).message).toBe("async resolver boom");
      expect(receivedErrors[2]).toBeInstanceOf(AuditstreamError);
      expect((receivedErrors[2] as AuditstreamError).code).toBe("INVALID_ACTOR");
    } finally {
      await started.close();
    }
  });

  it("supports typed Express Request generics via explicit type arg, parameter annotation, and narrowed params", async () => {
    interface AuthedRequest extends Request {
      user?: { id: string; tenantId?: string };
      traceTag?: string;
    }

    type OrgRequest = Request<{ orgId: string }> & {
      user?: { id: string };
    };

    const app = express();

    // Upstream auth middleware populates typed properties on `req`.
    app.use("/api", (req, _res, next) => {
      const authed = req as AuthedRequest;
      const userId = req.header("x-user-id");
      const tenantId = req.header("x-tenant-id");
      if (userId) {
        authed.user = tenantId ? { id: userId, tenantId } : { id: userId };
      }
      const traceTag = req.header("x-trace-tag");
      if (traceTag) {
        authed.traceTag = traceTag;
      }
      next();
    });

    // 1. Explicit generic `auditstream<AuthedRequest>({ ... })` with zero casts in callbacks
    app.use(
      "/api/explicit",
      auditstream<AuthedRequest>({
        actor: (req) => {
          expectTypeOf(req.user).toEqualTypeOf<{ id: string; tenantId?: string } | undefined>();
          if (!req.user) {
            return undefined;
          }
          return req.user.tenantId
            ? { type: "user", id: req.user.id, tenant: req.user.tenantId }
            : { type: "user", id: req.user.id };
        },
        context: (req) => {
          expectTypeOf(req.traceTag).toEqualTypeOf<string | undefined>();
          return req.traceTag ? { requestId: req.traceTag, source: "express-explicit" } : undefined;
        },
      }),
    );

    // 2. Parameter-annotated inference propagates `AuthedRequest` into `context` automatically
    app.use(
      "/api/annotated",
      auditstream({
        actor: (req: AuthedRequest) => (req.user ? { type: "user", id: req.user.id } : undefined),
        context: (req) => {
          expectTypeOf(req.traceTag).toEqualTypeOf<string | undefined>();
          return req.traceTag
            ? { requestId: req.traceTag, source: "express-annotated" }
            : undefined;
        },
      }),
    );

    // 3. Narrowed route-params request subtype satisfies `TRequest extends Request`
    const orgMiddleware = auditstream<OrgRequest>({
      actor: (req) => {
        expectTypeOf(req.params.orgId).toEqualTypeOf<string>();
        return req.user ? { type: "user", id: req.user.id, tenant: req.params.orgId } : undefined;
      },
    });
    app.get("/api/orgs/:orgId", orgMiddleware, (_req, res) => {
      res.json({ scope: audit.current() ?? null });
    });

    app.get("/api/explicit", (_req, res) => {
      res.json({ scope: audit.current() ?? null });
    });
    app.get("/api/annotated", (_req, res) => {
      res.json({ scope: audit.current() ?? null });
    });

    const started = await startServer(app);
    try {
      const explicitRes = await fetch(`${started.url}/api/explicit`, {
        headers: { "x-user-id": "usr_exp_1", "x-tenant-id": "org_1", "x-trace-tag": "req_exp_1" },
      });
      expect(explicitRes.status).toBe(200);
      expect(await explicitRes.json()).toEqual({
        scope: {
          actor: { type: "user", id: "usr_exp_1", tenant: "org_1" },
          context: { requestId: "req_exp_1", source: "express-explicit" },
        },
      });

      const annotatedRes = await fetch(`${started.url}/api/annotated`, {
        headers: { "x-user-id": "usr_exp_2", "x-trace-tag": "req_exp_2" },
      });
      expect(annotatedRes.status).toBe(200);
      expect(await annotatedRes.json()).toEqual({
        scope: {
          actor: { type: "user", id: "usr_exp_2" },
          context: { requestId: "req_exp_2", source: "express-annotated" },
        },
      });

      const orgRes = await fetch(`${started.url}/api/orgs/org_77`, {
        headers: { "x-user-id": "usr_exp_3" },
      });
      expect(orgRes.status).toBe(200);
      expect(await orgRes.json()).toEqual({
        scope: { actor: { type: "user", id: "usr_exp_3", tenant: "org_77" } },
      });
    } finally {
      await started.close();
    }
  });

  it("supports typed Express res.locals generics and does not call next() when a resolver already sent a response", async () => {
    interface AuthLocals {
      user?: { id: string; tenantId?: string };
      requestTag?: string;
    }

    const blockedHandlerSpy = vi.fn();
    const app = express();

    app.use("/locals", (req, res, next) => {
      const userId = req.header("x-user-id");
      const tenantId = req.header("x-tenant-id");
      if (userId) {
        res.locals.user = tenantId ? { id: userId, tenantId } : { id: userId };
      }
      const tag = req.header("x-trace-tag");
      if (tag) {
        res.locals.requestTag = tag;
      }
      next();
    });

    // 1. Explicit <Request, AuthLocals>
    app.use(
      "/locals/explicit",
      auditstream<Request, AuthLocals>({
        actor: (_req, res) => {
          expectTypeOf(res.locals.user).toEqualTypeOf<
            { id: string; tenantId?: string } | undefined
          >();
          const user = res.locals.user;
          if (!user) {
            return undefined;
          }
          return user.tenantId
            ? { type: "user", id: user.id, tenant: user.tenantId }
            : { type: "user", id: user.id };
        },
        context: (_req, res) => {
          expectTypeOf(res.locals.requestTag).toEqualTypeOf<string | undefined>();
          return res.locals.requestTag
            ? { requestId: res.locals.requestTag, source: "locals-explicit" }
            : undefined;
        },
      }),
    );

    // 2. Parameter-annotated `res: Response<unknown, AuthLocals>` propagates into `context`
    app.use(
      "/locals/annotated",
      auditstream({
        actor: (_req, res: Response<unknown, AuthLocals>) =>
          res.locals.user ? { type: "user", id: res.locals.user.id } : undefined,
        context: (_req, res) => {
          expectTypeOf(res.locals.requestTag).toEqualTypeOf<string | undefined>();
          return res.locals.requestTag
            ? { requestId: res.locals.requestTag, source: "locals-annotated" }
            : undefined;
        },
      }),
    );

    // 3. Default unparameterized `res.locals` values are `unknown`, never `any`
    app.use(
      "/locals/default",
      auditstream({
        actor: (_req, res) => {
          expectTypeOf(res.locals.user).toEqualTypeOf<unknown>();
          const user = res.locals.user;
          if (
            typeof user === "object" &&
            user !== null &&
            "id" in user &&
            typeof user.id === "string"
          ) {
            return { type: "user", id: user.id };
          }
          return undefined;
        },
      }),
    );

    // 4. Short-circuit response inside sync/async actor or context must NOT invoke downstream handler
    app.use(
      "/locals/short-circuit-sync",
      auditstream<Request, AuthLocals>({
        actor: (req, res) => {
          if (req.header("x-short") === "sync-actor") {
            res.status(401).json({ error: "sync-denied" });
            return undefined;
          }
          return { type: "user", id: "usr_ctx_short" };
        },
        context: (req, res) => {
          if (req.header("x-short") === "sync-context") {
            res.status(403).json({ error: "sync-context-denied" });
            return undefined;
          }
          if (req.header("x-short") === "async-context") {
            return Promise.resolve().then(() => {
              res.status(403).json({ error: "async-context-denied" });
              return undefined;
            });
          }
          return { source: "locals" };
        },
      }),
    );

    app.use(
      "/locals/short-circuit-async",
      auditstream<Request, AuthLocals>({
        actor: async (req, res) => {
          await Promise.resolve();
          if (req.header("x-short") === "async-actor") {
            res.status(401).json({ error: "async-denied" });
            return undefined;
          }
          return { type: "user", id: "usr_async_ctx_short" };
        },
        context: async (req, res) => {
          await Promise.resolve();
          if (req.header("x-short") === "async-actor-context") {
            res.status(403).json({ error: "async-actor-context-denied" });
            return undefined;
          }
          return { source: "locals" };
        },
      }),
    );

    app.get("/locals/explicit", (_req, res) => {
      res.json({ scope: audit.current() ?? null });
    });
    app.get("/locals/annotated", (_req, res) => {
      res.json({ scope: audit.current() ?? null });
    });
    app.get("/locals/default", (_req, res) => {
      res.json({ scope: audit.current() ?? null });
    });
    app.get("/locals/short-circuit-sync", (_req, res) => {
      blockedHandlerSpy();
      res.json({ ok: true });
    });
    app.get("/locals/short-circuit-async", (_req, res) => {
      blockedHandlerSpy();
      res.json({ ok: true });
    });

    const started = await startServer(app);
    try {
      const explicitRes = await fetch(`${started.url}/locals/explicit`, {
        headers: { "x-user-id": "usr_loc_1", "x-tenant-id": "org_loc", "x-trace-tag": "req_loc_1" },
      });
      expect(explicitRes.status).toBe(200);
      expect(await explicitRes.json()).toEqual({
        scope: {
          actor: { type: "user", id: "usr_loc_1", tenant: "org_loc" },
          context: { requestId: "req_loc_1", source: "locals-explicit" },
        },
      });

      const annotatedRes = await fetch(`${started.url}/locals/annotated`, {
        headers: { "x-user-id": "usr_loc_2", "x-trace-tag": "req_loc_2" },
      });
      expect(annotatedRes.status).toBe(200);
      expect(await annotatedRes.json()).toEqual({
        scope: {
          actor: { type: "user", id: "usr_loc_2" },
          context: { requestId: "req_loc_2", source: "locals-annotated" },
        },
      });

      const defaultRes = await fetch(`${started.url}/locals/default`, {
        headers: { "x-user-id": "usr_loc_3" },
      });
      expect(defaultRes.status).toBe(200);
      expect(await defaultRes.json()).toEqual({
        scope: { actor: { type: "user", id: "usr_loc_3" } },
      });

      for (const [path, mode, expectedStatus] of [
        ["/locals/short-circuit-sync", "sync-actor", 401],
        ["/locals/short-circuit-sync", "sync-context", 403],
        ["/locals/short-circuit-sync", "async-context", 403],
        ["/locals/short-circuit-async", "async-actor", 401],
        ["/locals/short-circuit-async", "async-actor-context", 403],
      ] as const) {
        const res = await fetch(`${started.url}${path}`, {
          headers: { "x-short": mode },
        });
        expect(res.status).toBe(expectedStatus);
      }
      expect(blockedHandlerSpy).not.toHaveBeenCalled();
    } finally {
      await started.close();
    }
  });

  it("calls next() inside the scope when an earlier middleware already started the response (#142)", async () => {
    const app = express();
    const startStream: RequestHandler = (_req, res, next) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      next();
    };
    const finish: RequestHandler = (_req, res) => {
      res.end(`data: ${audit.current()?.actor.id ?? "none"}`);
    };
    const actor: Actor = { type: "user", id: "usr_stream" };
    app.get("/sync", startStream, auditstream({ actor: () => actor }), finish);
    app.get("/async", startStream, auditstream({ actor: async () => actor }), finish);
    app.get("/none", startStream, auditstream({ actor: () => undefined }), finish);

    const started = await startServer(app);
    try {
      for (const [path, id] of [
        ["/sync", "usr_stream"],
        ["/async", "usr_stream"],
        ["/none", "none"],
      ] as const) {
        const res = await fetch(`${started.url}${path}`, { signal: AbortSignal.timeout(5_000) });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(`data: ${id}`);
      }
    } finally {
      await started.close();
    }
  });

  it("reaches the handler when an earlier middleware flushes headers while the resolvers run (#142)", async () => {
    const app = express();
    const flushLater: RequestHandler = (_req, res, next) => {
      next();
      res.flushHeaders();
    };
    const finish: RequestHandler = (_req, res) => {
      res.end(`data: ${audit.current()?.actor.id ?? "none"}`);
    };
    const tick = (): Promise<void> => new Promise((resolveTick) => setImmediate(resolveTick));
    const actor: Actor = { type: "user", id: "usr_late" };
    app.get("/actor", flushLater, auditstream({ actor: () => tick().then(() => actor) }), finish);
    app.get(
      "/context",
      flushLater,
      auditstream({ actor: () => actor, context: () => tick().then(() => ({ source: "sse" })) }),
      finish,
    );

    const started = await startServer(app);
    try {
      for (const path of ["/actor", "/context"]) {
        const res = await fetch(`${started.url}${path}`, { signal: AbortSignal.timeout(5_000) });
        expect(await res.text()).toBe("data: usr_late");
      }
    } finally {
      await started.close();
    }
  });

  it("stops when a resolver ends a response that an earlier middleware started", async () => {
    const handler = vi.fn();
    const app = express();
    app.get(
      "/stream",
      (_req, res, next) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        next();
      },
      auditstream({
        actor: (_req, res) => {
          res.end("event: denied");
          return { type: "user", id: "usr_denied" };
        },
      }),
      handler,
    );

    const started = await startServer(app);
    try {
      const res = await fetch(`${started.url}/stream`, { signal: AbortSignal.timeout(5_000) });
      expect(await res.text()).toBe("event: denied");
      expect(handler).not.toHaveBeenCalled();
    } finally {
      await started.close();
    }
  });

  it("does not run the route when a timeout ends the response while the resolvers run", async () => {
    const handler = vi.fn();
    const app = express();
    app.get(
      "/slow",
      (_req, res, next) => {
        setImmediate(() => res.status(503).end("timeout"));
        next();
      },
      auditstream({
        actor: async () => {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
          return { type: "user", id: "usr_slow" };
        },
      }),
      handler,
    );

    const started = await startServer(app);
    try {
      const res = await fetch(`${started.url}/slow`, { signal: AbortSignal.timeout(5_000) });
      expect([res.status, await res.text()]).toEqual([503, "timeout"]);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 60));
      expect(handler).not.toHaveBeenCalled();
    } finally {
      await started.close();
    }
  });

  it("calls next() when an earlier middleware ended the response on purpose", async () => {
    const seen: Array<string | undefined> = [];
    const app = express();
    app.get(
      "/after",
      (_req, res, next) => {
        res.end("accepted");
        next();
      },
      auditstream({ actor: () => ({ type: "system", id: "worker" }) }),
      () => {
        seen.push(audit.current()?.actor.id);
      },
    );

    const started = await startServer(app);
    try {
      const res = await fetch(`${started.url}/after`, { signal: AbortSignal.timeout(5_000) });
      expect(await res.text()).toBe("accepted");
      expect(seen).toEqual(["worker"]);
    } finally {
      await started.close();
    }
  });

  it("does not detect a response that a resolver sends later (#143)", async () => {
    const seen: string[] = [];
    const app = express();
    app.get(
      "/later",
      auditstream({
        actor: (_req, res) => {
          // Like res.render() with an asynchronous engine, or res.sendFile().
          setImmediate(() => {
            if (!res.headersSent) {
              res.status(401).end("denied too late");
            }
          });
          return undefined;
        },
      }),
      (_req, res) => {
        seen.push(audit.current()?.actor.id ?? "no scope");
        res.json({ ok: true });
      },
    );

    const started = await startServer(app);
    try {
      const res = await fetch(`${started.url}/later`, { signal: AbortSignal.timeout(5_000) });
      expect(res.status).toBe(200);
      expect(seen).toEqual(["no scope"]);
    } finally {
      await started.close();
    }
  });

  it("denies a request when a resolver throws, and forwards errors thrown after a response (#143)", async () => {
    const handler = vi.fn();
    const errors: string[] = [];
    const app = express();
    const boom = (): never => {
      throw new Error("denied");
    };
    const answered = (res: Response): never => {
      res.status(401).json({ error: "denied" });
      throw new Error("after the response");
    };
    const actor: Actor = { type: "user", id: "usr_1" };
    app.get("/throw", auditstream({ actor: boom }), handler);
    app.get("/reject", auditstream({ actor: async () => boom() }), handler);
    app.get("/sync", auditstream({ actor: (_req, res) => answered(res) }), handler);
    app.get("/async", auditstream({ actor: async (_req, res) => answered(res) }), handler);
    app.get(
      "/context",
      auditstream({ actor: () => actor, context: (_req, res) => answered(res) }),
      handler,
    );
    app.get(
      "/async-context",
      auditstream({ actor: () => actor, context: async (_req, res) => answered(res) }),
      handler,
    );
    const onError: ErrorRequestHandler = (error: Error, _req, res, _next) => {
      errors.push(error.message);
      if (!res.headersSent) {
        res.status(403).json({ error: error.message });
      }
    };
    app.use(onError);

    const started = await startServer(app);
    try {
      for (const [path, status, message] of [
        ["/throw", 403, "denied"],
        ["/reject", 403, "denied"],
        ["/sync", 401, "after the response"],
        ["/async", 401, "after the response"],
        ["/context", 401, "after the response"],
        ["/async-context", 401, "after the response"],
      ] as const) {
        const res = await fetch(`${started.url}${path}`, { signal: AbortSignal.timeout(5_000) });
        expect([path, res.status]).toEqual([path, status]);
        expect(errors.splice(0)).toEqual([message]);
      }
      expect(handler).not.toHaveBeenCalled();
    } finally {
      await started.close();
    }
  });

  it("keeps the 0.4 option types (#144)", () => {
    const shared: ExpressAuditOptions = {
      actor: (req: Request) => {
        const id = req.header("x-user-id");
        return id ? { type: "user", id } : undefined;
      },
    };
    expectTypeOf(shared.actor).parameters.toEqualTypeOf<[req: Request]>();
    expectTypeOf(auditstream(shared)).toEqualTypeOf<RequestHandler>();
  });

  it("denies the request when required is set and no actor was resolved", async () => {
    const handler = vi.fn();
    const errors: unknown[] = [];
    const app = express();
    const resolve = (req: Request): Actor | undefined => {
      const id = req.header("x-id");
      return id === undefined ? undefined : { type: "user", id };
    };
    const respond: RequestHandler = (_req, res) => {
      handler();
      res.send(audit.current()?.actor.id ?? "no scope");
    };
    app.get("/sync", auditstream({ required: true, actor: resolve }), respond);
    app.get("/async", auditstream({ required: true, actor: async (req) => resolve(req) }), respond);
    app.get("/open", auditstream({ required: false, actor: resolve }), respond);
    app.get("/default", auditstream({ required: undefined, actor: resolve }), respond);
    app.get(
      "/answered",
      auditstream({
        required: true,
        actor: (_req, res) => {
          res.status(403).send("answered");
          return undefined;
        },
      }),
      respond,
    );
    const onError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
      errors.push(error);
      res.status(401).send("denied");
    };
    app.use(onError);

    const started = await startServer(app);
    const get = (path: string, id?: string): Promise<globalThis.Response> =>
      fetch(`${started.url}${path}`, {
        signal: AbortSignal.timeout(5_000),
        ...(id === undefined ? {} : { headers: { "x-id": id } }),
      });
    try {
      for (const path of ["/sync", "/async"]) {
        expect((await get(path)).status).toBe(401);
        const error = errors.pop();
        expect(error).toBeInstanceOf(AuditstreamError);
        expect((error as AuditstreamError).code).toBe("INVALID_ACTOR");
      }
      const answered = await get("/answered");
      expect([answered.status, await answered.text()]).toEqual([403, "answered"]);
      expect(handler).not.toHaveBeenCalled();
      expect(errors).toEqual([]);

      expect(await (await get("/sync", "usr_1")).text()).toBe("usr_1");
      expect(await (await get("/async", "usr_2")).text()).toBe("usr_2");
      expect(await (await get("/open")).text()).toBe("no scope");
      expect(await (await get("/default")).text()).toBe("no scope");
      expect(errors).toEqual([]);
    } finally {
      await started.close();
    }
  });
});
