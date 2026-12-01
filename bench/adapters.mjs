// Time of the operations that @auditstream/node runs per query, with the built package.
// Usage: pnpm bench
import { readFileSync } from "node:fs";
import os from "node:os";
import {
  audit,
  decodeScope,
  encodeScope,
  isTagged,
  parseExportRecord,
  setConfigValue,
  tagSql,
} from "../packages/node/dist/index.mjs";

const { version } = JSON.parse(
  readFileSync(new URL("../packages/node/package.json", import.meta.url), "utf8"),
);
const SAMPLES = 15;
const SAMPLE_MS = 100;
let sink = 0;

/** Median of SAMPLES samples, in nanoseconds per call. */
function time(fn) {
  const loop = (count) => {
    const start = process.hrtime.bigint();
    for (let i = 0; i < count; i += 1) sink += fn(i).length ?? 1;
    return Number(process.hrtime.bigint() - start);
  };
  let count = 1;
  while (loop(count) < SAMPLE_MS * 1e6) count *= 2;
  const samples = Array.from({ length: SAMPLES }, () => loop(count) / count);
  return samples.sort((a, b) => a - b)[SAMPLES >> 1];
}

/** The scope of audit.as(), which is frozen and cached, and a mutable copy, which is not cached. */
async function scopes(actor, context) {
  const frozen = await audit.as(actor, () => audit.current(), context ? { context } : undefined);
  return [frozen, structuredClone(frozen)];
}

const user = { type: "user", id: "usr_42" };
const agent = {
  type: "ai_agent",
  id: "billing-agent-".padEnd(250, "x"),
  onBehalfOf: { type: "user", id: "usr_42" },
  tenant: "org_acme",
};
const [userScope, userCopy] = await scopes(user);
const [agentScope, agentCopy] = await scopes(agent, { requestId: "req_1", source: "api" });
const sql = "UPDATE invoice SET status = $1 WHERE id = $2";
const long = `SELECT ${"column_name, ".repeat(400)}id FROM invoice`;
const invalid = `${sql} /*auditstream='${Buffer.from('{"type":"robot","id":"x"}').toString("base64url")}'*/`;
const record = JSON.stringify({
  event_id: "7ea73047-0989-4a0c-828e-531080ccc4b0",
  occurred_at: "2026-12-01T18:07:02.059849Z",
  source: "db",
  schema_name: "public",
  table_name: "invoice",
  op: "UPDATE",
  record_id: { id: 1 },
  before: { id: 1, status: "draft", total: 0 },
  after: { id: 1, status: "paid", total: 0 },
  changed: ["status"],
  actor: user,
  context: null,
  actor_source: "comment",
  db_user: "app_user",
  schema_version: 1,
}).replaceAll('"total":0', '"total":123456789012345678901234567.890');

if (!isTagged(tagSql(sql, agentScope)) || isTagged(long)) throw new Error("unexpected isTagged()");
if (
  decodeScope(tagSql(sql, agentScope)).actor?.id !== agent.id ||
  decodeScope(invalid).actorSource !== "invalid"
) {
  throw new Error("unexpected decodeScope()");
}

const tagged = { user: tagSql(sql, userScope), agent: tagSql(sql, agentScope) };
const rows = [
  ["encodeScope(), scope of audit.as()", () => encodeScope(agentScope)],
  ["encodeScope(), not cached", () => encodeScope(agentCopy)],
  ["setConfigValue(), scope of audit.as()", () => setConfigValue(agentScope)],
  ["setConfigValue(), not cached", () => setConfigValue(agentCopy)],
  ["tagSql(), user, scope of audit.as()", () => tagSql(sql, userScope)],
  ["tagSql(), user, not cached", () => tagSql(sql, userCopy)],
  ["tagSql(), agent, scope of audit.as()", () => tagSql(sql, agentScope)],
  ["isTagged(), untagged SQL", () => ({ length: isTagged(long) ? 1 : 0 })],
  ["decodeScope(), user", () => ({ length: decodeScope(tagged.user) ? 1 : 0 })],
  ["decodeScope(), agent and context", () => ({ length: decodeScope(tagged.agent) ? 1 : 0 })],
  ["decodeScope(), invalid actor type", () => ({ length: decodeScope(invalid) ? 1 : 0 })],
  ["parseExportRecord(), 30-digit numeric", () => ({ length: parseExportRecord(record) ? 1 : 0 })],
];

const payload = Buffer.byteLength(JSON.stringify(agentScope.actor));
console.log(
  `@auditstream/node ${version}, Node.js ${process.version}, ${os.cpus()[0].model}, ${new Date().toISOString().slice(0, 10)}`,
);
console.log(
  `agent actor of ${payload} bytes, untagged SQL of ${long.length} characters, median of ${SAMPLES} samples`,
);
console.log("\n| Operation | ns per call |\n| :--- | ---: |");
for (const [name, fn] of rows) {
  const ns = time(fn);
  console.log(`| ${name} | ${ns < 100 ? ns.toFixed(1) : Math.round(ns)} |`);
}
if (sink === 0) throw new Error("nothing ran");
