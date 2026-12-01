// Run by scripts/smoke-database.mjs on Node.js, Bun and Deno.
import { auditstream, auditTransaction, wrapPrisma } from "@auditstream/prisma";
import { PrismaPg } from "@prisma/adapter-pg";
import { checkWriter, POOL_SIZE } from "../../../node/smoke/database/harness.mjs";

export async function run(urls) {
  const { PrismaClient } = await import("./generated/client.ts");
  const data = { status: "paid" };
  const open = (url, transaction) => {
    const prisma = wrapPrisma(
      new PrismaClient({
        adapter: new PrismaPg({ connectionString: url, max: POOL_SIZE }),
        comments: [auditstream()],
        transactionOptions: { maxWait: 60_000, timeout: 60_000 },
      }),
    );
    return {
      insert: (id) => prisma.invoice.create({ data: { id, status: "new" } }),
      update: (id) => prisma.invoice.update({ where: { id }, data }),
      transaction: (ids) => transaction(prisma, ids),
      close: () => prisma.$disconnect(),
    };
  };
  const updateAll = (ids) => async (tx) => {
    for (const id of ids) {
      await tx.invoice.update({ where: { id }, data });
    }
  };
  await checkWriter(urls, "auditstream() plugin of Prisma on PrismaPg", (url) =>
    open(url, (prisma, ids) => prisma.$transaction(updateAll(ids))),
  );
  await checkWriter(
    urls,
    "auditTransaction() of Prisma on PrismaPg",
    (url) => open(url, (prisma, ids) => auditTransaction(prisma, updateAll(ids))),
    "set_config",
  );
}
