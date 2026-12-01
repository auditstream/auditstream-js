// Cloudflare Workers smoke test of @auditstream/prisma, bundled from packages/prisma/dist and run
// inside workerd by scripts/smoke-workers.mjs: a Prisma client generated for workerd on the Neon
// HTTP adapter, whose requests a stub answers.
// biome-ignore assist/source/organizeImports: als-guard must evaluate before @auditstream/node constructs AsyncLocalStorage
import { getAlsTrapCounts } from "../../../node/smoke/workers/als-guard.mjs";
import { audit, decodeScope } from "@auditstream/node";
import { auditstream, auditTransaction, wrapPrisma } from "@auditstream/prisma";
import { neonConfig } from "@neondatabase/serverless";
import { PrismaNeonHttp } from "@prisma/adapter-neon";
import { PrismaClient } from "./generated/client.ts";

const TOTAL_REQUESTS = 40;
const URL = "postgresql://user:password@neon.test/app";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The statements that reached the driver, by the `invoice.id` among the parameters. */
const sent = new Map();

neonConfig.fetchFunction = async (_url, init) => {
  const { query, params } = JSON.parse(init.body);
  const id = params.map(Number).find((value) => value >= 10);
  sent.set(id, [...(sent.get(id) ?? []), query]);
  await sleep((id * 7) % 5);
  return Response.json({
    command: "UPDATE",
    rowCount: 1,
    fields: [
      { name: "id", dataTypeID: 23 },
      { name: "status", dataTypeID: 25 },
    ],
    rows: [[String(id), "paid"]],
    rowAsArray: true,
  });
};

function createClient() {
  return wrapPrisma(
    new PrismaClient({
      adapter: new PrismaNeonHttp(URL, {}),
      comments: [auditstream()],
    }),
  );
}

async function setConfigStatements(fn) {
  const statements = [];
  const tx = {
    $executeRaw: async (strings, ...values) => {
      statements.push({ text: strings.join("?"), values });
      return 1;
    },
  };
  await auditTransaction({ $transaction: (callback) => callback(tx) }, fn);
  return statements;
}

export default {
  async fetch(request) {
    const actorId = request.headers.get("x-actor-id");
    const id = Number(new globalThis.URL(request.url).searchParams.get("id"));
    const prisma = createClient();
    const write = () => prisma.invoice.update({ where: { id }, data: { status: "paid" } });
    const row = await (actorId === null
      ? write()
      : audit.as({ type: "user", id: actorId }, () => write()));
    return Response.json(row);
  },

  async test(_controller, env) {
    const failures = [];
    const check = (label, actual, expected) => {
      if (actual !== expected) {
        failures.push(
          `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
        );
      }
    };
    // Every fifth request has no actor.
    const actorOf = (n) => (n % 5 === 0 ? null : `usr_${n}`);
    const results = await Promise.all(
      Array.from({ length: TOTAL_REQUESTS }, async (_, index) => {
        const actor = actorOf(index + 1);
        const response = await env.SELF.fetch(`https://smoke.test/?id=${10 + index + 1}`, {
          headers: actor === null ? {} : { "x-actor-id": actor },
        });
        return { status: response.status, body: await response.text() };
      }),
    );
    for (const [index, { status, body }] of results.entries()) {
      const n = index + 1;
      check(`request ${n} status`, status === 200 ? 200 : `${status} ${body}`, 200);
      const writes = (sent.get(10 + n) ?? []).filter((text) => /^UPDATE/i.test(text));
      check(`request ${n} writes`, writes.length, 1);
      const decoded = decodeScope(writes[0] ?? "");
      check(`request ${n} actor`, decoded.actor?.id ?? null, actorOf(n));
    }

    const scoped = await audit.as({ type: "user", id: "usr_tx" }, () =>
      setConfigStatements(async () => undefined),
    );
    check("auditTransaction() statements", scoped.length, 1);
    check("auditTransaction() actor", scoped[0]?.values[0], '{"type":"user","id":"usr_tx"}');
    const unscoped = await setConfigStatements(async () => undefined);
    check("auditTransaction() without a scope", unscoped.length, 0);

    const traps = getAlsTrapCounts();
    check("enterWith() calls", traps.enterWithCalls, 0);
    check("disable() calls", traps.disableCalls, 0);
    if (failures.length > 0) {
      throw new Error(`${failures.length} failure(s):\n${failures.slice(0, 20).join("\n")}`);
    }
    console.log(`prisma: ${TOTAL_REQUESTS} concurrent requests, ${sent.size} invoices`);
  },
};
