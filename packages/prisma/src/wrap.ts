import { AsyncLocalStorage } from "node:async_hooks";

type Loader<TInput> = (input: TInput) => Promise<unknown>;

/** The part of Prisma's request batching that {@link wrapPrisma} changes. */
interface DataLoader {
  request(item: object): Promise<unknown>;
  readonly options: {
    singleLoader: Loader<object>;
    batchLoader: Loader<readonly object[]>;
  };
}

// One instance for all copies of this module, like the actor scope of @auditstream/node.
const DISPATCH_SYMBOL: unique symbol = Symbol.for("auditstream.prisma.dispatch.v1") as never;
const WRAPPED_SYMBOL: unique symbol = Symbol.for("auditstream.prisma.wrapped.v1") as never;

function getDispatchStorage(): AsyncLocalStorage<true> {
  const globalStore = globalThis as Record<PropertyKey, unknown>;
  const existing = globalStore[DISPATCH_SYMBOL];
  if (existing instanceof AsyncLocalStorage) {
    return existing as AsyncLocalStorage<true>;
  }
  const created = new AsyncLocalStorage<true>();
  globalStore[DISPATCH_SYMBOL] = created;
  return created;
}

const dispatchStorage = getDispatchStorage();

/** Whether the caller runs inside a request of a client that {@link wrapPrisma} wrapped. */
export function isWrappedDispatch(): boolean {
  return dispatchStorage.getStore() === true;
}

function isDataLoader(value: unknown): value is DataLoader {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { request, options } = value as Partial<DataLoader>;
  return (
    typeof request === "function" &&
    typeof options === "object" &&
    options !== null &&
    typeof options.singleLoader === "function" &&
    typeof options.batchLoader === "function"
  );
}

/**
 * Wraps a Prisma client so that every query runs in the async context of the code that started it.
 * Required by the {@link auditstream} plugin.
 *
 * Prisma collects the queries of all transactions that arrive in the same tick and sends them in
 * the async context of the first one. Without this wrapper a concurrent request could be recorded
 * as the author of another request's changes.
 *
 * - Returns the same client, and wrapping it again does nothing.
 * - Covers interactive and array transactions, raw queries, and clients made with `$extends()`
 *   before or after the call.
 * - Throws if the client has no request handler that it knows (`@prisma/client` `>=7.1.0 <8`).
 *
 * @example
 * ```ts
 * const prisma = wrapPrisma(
 *   new PrismaClient({
 *     adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
 *     comments: [auditstream()],
 *   }),
 * );
 * ```
 */
export function wrapPrisma<TClient extends object>(prisma: TClient): TClient {
  const handler = (prisma as { _requestHandler?: { dataloader?: unknown } })._requestHandler;
  const dataloader = handler?.dataloader;
  if (!isDataLoader(dataloader)) {
    throw new TypeError(
      "wrapPrisma(): this is not a Prisma client of a supported version (@prisma/client >=7.1.0 <8)",
    );
  }
  if (Object.hasOwn(dataloader, WRAPPED_SYMBOL)) {
    return prisma;
  }

  // The context of each queued query. AsyncLocalStorage.run() is the only way that the SDK opens
  // a scope, so the snapshot holds the actor of the caller.
  const contexts = new WeakMap<object, ReturnType<typeof AsyncLocalStorage.snapshot>>();
  const inContextOf = <T>(item: object | undefined, fn: () => T): T => {
    const context = item === undefined ? undefined : contexts.get(item);
    const dispatch = (): T => dispatchStorage.run(true, fn);
    return context === undefined ? dispatch() : context(dispatch);
  };

  const { request, options } = dataloader;
  const { singleLoader, batchLoader } = options;
  dataloader.request = function (this: DataLoader, item) {
    contexts.set(item, AsyncLocalStorage.snapshot());
    return request.call(this, item);
  };
  options.singleLoader = (item) => inContextOf(item, () => singleLoader(item));
  // A batch is one transaction, or reads that Prisma merges into one statement.
  options.batchLoader = (items) => inContextOf(items[0], () => batchLoader(items));
  Object.defineProperty(dataloader, WRAPPED_SYMBOL, { value: true });
  return prisma;
}
