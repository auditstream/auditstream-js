// Runs the Hono middleware on the runtime that runs scripts/smoke-runtimes.mjs (Node.js, Bun and
// Deno in CI; Cloudflare Workers has its own smoke test). 40 concurrent requests with distinct
// actors wait at different times and send a query through wrapPgPool on a pool of 5; each query
// must carry the actor of its own request, and a request without an actor sends no tag.
import assert from "node:assert/strict";
import { Hono } from "hono";
import { auditstream } from "../dist/hono.mjs";
import { audit, decodeScope, isTagged } from "../dist/index.mjs";
import { wrapPgPool } from "../dist/pg.mjs";

const REQUESTS = 40;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A pool of 5 that queues the other queries, like pg.Pool, and returns the text it was sent.
let free = 5;
const waiting = [];
const pool = wrapPgPool({
  on() {},
  async query(config, values) {
    const text = typeof config === "string" ? config : config.text;
    const bound = typeof config === "string" ? values : (config.values ?? values);
    if (free === 0) await new Promise((resolve) => waiting.push(resolve));
    else free -= 1;
    try {
      await sleep(1 + (Number(bound?.[0]) % 4));
      return { rows: [{ text }], rowCount: 1 };
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    }
  },
});

const app = new Hono();
app.use(
  "*",
  auditstream({
    actor: (c) => {
      const id = c.req.header("x-actor-id");
      return id === undefined ? undefined : { type: "user", id };
    },
  }),
);
app.get("/invoices/:id", async (c) => {
  const id = c.req.param("id");
  const before = audit.current()?.actor.id ?? null;
  await sleep(Number(id) % 7);
  const { rows } = await pool.query("UPDATE invoice SET status = 'paid' WHERE id = $1", [id]);
  const text = rows[0].text;
  return c.json({
    before,
    after: audit.current()?.actor.id ?? null,
    tagged: isTagged(text),
    tag: isTagged(text) ? (decodeScope(text).actor?.id ?? null) : null,
  });
});

const results = await Promise.all(
  Array.from({ length: REQUESTS }, async (_, i) => {
    const response = await app.request(`/invoices/${i}`, { headers: { "x-actor-id": `usr_${i}` } });
    assert.equal(response.status, 200);
    return { expected: `usr_${i}`, ...(await response.json()) };
  }),
);
const wrong = results.filter(
  (r) => r.before !== r.expected || r.after !== r.expected || r.tag !== r.expected,
);
assert.deepEqual(wrong, [], "every request keeps its own actor and tags its own query");

const anonymous = await (await app.request("/invoices/99")).json();
assert.deepEqual(anonymous, { before: null, after: null, tagged: false, tag: null });
assert.equal(audit.current(), undefined, "no scope outside a request");

console.log(`hono: ${REQUESTS} concurrent requests on a pool of 5, 0 wrong actors`);
