// Cloudflare Workers smoke test of @auditstream/drizzle, bundled from packages/drizzle/dist and
// run inside workerd by scripts/smoke-workers.mjs: Drizzle 0.45 and 1.x on the Neon HTTP driver,
// whose requests a stub answers.
// biome-ignore assist/source/organizeImports: als-guard must evaluate before @auditstream/node constructs AsyncLocalStorage
import { getAlsTrapCounts } from "../../../node/smoke/workers/als-guard.mjs";
import { auditComment } from "@auditstream/drizzle";
import { wrapNeonHttp } from "@auditstream/drizzle/neon-http";
import { audit, decodeScope } from "@auditstream/node";
import { neon, neonConfig } from "@neondatabase/serverless";
import { eq as eq045, sql as sql045 } from "drizzle-orm";
import { drizzle as drizzle045 } from "drizzle-orm/neon-http";
import { integer as integer045, pgTable as pgTable045, text as text045 } from "drizzle-orm/pg-core";
import { eq as eqV1 } from "drizzle-orm-v1";
import { drizzle as drizzleV1 } from "drizzle-orm-v1/neon-http";
import { integer as integerV1, pgTable as pgTableV1, text as textV1 } from "drizzle-orm-v1/pg-core";

const TOTAL_REQUESTS = 40;
const URL = "postgresql://user:password@neon.test/app";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The statements that reached the driver, by the bound `invoice.id`. */
const sent = new Map();

neonConfig.fetchFunction = async (_url, init) => {
  const { query, params, queries } = JSON.parse(init.body);
  const answers = [];
  for (const statement of queries ?? [{ query, params }]) {
    const id = Number(statement.params.at(-1));
    sent.set(id, [...(sent.get(id) ?? []), statement.query]);
    await sleep((id * 7) % 5);
    answers.push({ command: "UPDATE", rowCount: 1, rows: [], fields: [], rowAsArray: true });
  }
  return Response.json(queries === undefined ? answers[0] : { results: answers });
};

const invoice045 = pgTable045("invoice", {
  id: integer045("id").primaryKey(),
  status: text045("status"),
});
const invoiceV1 = pgTableV1("invoice", {
  id: integerV1("id").primaryKey(),
  status: textV1("status"),
});

const wrapped045 = drizzle045(wrapNeonHttp(neon(URL)));
const wrappedV1 = drizzleV1({ client: wrapNeonHttp(neon(URL)) });
const plainV1 = drizzleV1({ client: neon(URL) });

/** Four writes per request, with ids `n * 10` to `n * 10 + 3`. */
async function writes(n) {
  const id = n * 10;
  const set = { status: "paid" };
  await wrapped045.update(invoice045).set(set).where(eq045(invoice045.id, id));
  await wrapped045.execute(sql045`UPDATE invoice SET status = 'paid' WHERE id = ${id + 1}`);
  await wrappedV1
    .update(invoiceV1)
    .set(set)
    .where(eqV1(invoiceV1.id, id + 2));
  await plainV1
    .update(invoiceV1)
    .set(set)
    .where(eqV1(invoiceV1.id, id + 3))
    .comment(auditComment());
}

export default {
  async fetch(request) {
    const actorId = request.headers.get("x-actor-id");
    const n = Number(new globalThis.URL(request.url).searchParams.get("n"));
    if (actorId === null) {
      await writes(n);
    } else {
      await audit.as({ type: "user", id: actorId }, () => writes(n));
    }
    return new Response("ok");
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
    const statuses = await Promise.all(
      Array.from({ length: TOTAL_REQUESTS }, async (_, index) => {
        const actor = actorOf(index + 1);
        const response = await env.SELF.fetch(`https://smoke.test/?n=${index + 1}`, {
          headers: actor === null ? {} : { "x-actor-id": actor },
        });
        return response.status;
      }),
    );
    for (const [index, status] of statuses.entries()) {
      const n = index + 1;
      check(`request ${n} status`, status, 200);
      for (let write = 0; write < 4; write += 1) {
        const statements = sent.get(n * 10 + write) ?? [];
        check(`request ${n} write ${write} statements`, statements.length, 1);
        const decoded = decodeScope(statements[0] ?? "");
        check(`request ${n} write ${write} actor`, decoded.actor?.id ?? null, actorOf(n));
        check(
          `request ${n} write ${write} tags`,
          statements[0]?.match(/auditstream=/g)?.length ?? 0,
          actorOf(n) === null ? 0 : 1,
        );
      }
    }
    const traps = getAlsTrapCounts();
    check("enterWith() calls", traps.enterWithCalls, 0);
    check("disable() calls", traps.disableCalls, 0);
    if (failures.length > 0) {
      throw new Error(`${failures.length} failure(s):\n${failures.slice(0, 20).join("\n")}`);
    }
    console.log(`drizzle: ${TOTAL_REQUESTS} concurrent requests, ${sent.size} writes`);
  },
};
