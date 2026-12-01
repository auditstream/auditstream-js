import { wrapPrisma } from "../src/index.js";

/** Calls `fn` as a wrapped Prisma client calls its SQL comments plugins. */
export async function dispatched<T>(fn: () => T): Promise<T> {
  const dataloader = {
    options: {
      singleLoader: async (_item: object): Promise<unknown> => fn(),
      batchLoader: async (_items: readonly object[]): Promise<unknown> => fn(),
    },
    request(item: object): Promise<unknown> {
      return this.options.singleLoader(item);
    },
  };
  wrapPrisma({ _requestHandler: { dataloader } });
  return (await dataloader.request({})) as T;
}
