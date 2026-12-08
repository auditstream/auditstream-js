import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Actor, audit, decodeScope } from "@auditstream/node";
import { describe, expect, it } from "vitest";
import { auditstream } from "../src/index.js";
import { dispatched } from "./dispatch.js";

interface ActiveScopeCase {
  readonly name: string;
  readonly input: { readonly sql: string; readonly active_actor: Actor | null };
  readonly expected: {
    readonly actor: Record<string, unknown> | null;
    readonly actor_source: "comment" | "invalid" | null;
    readonly may_send_unchanged: boolean;
  };
}

const { cases } = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../conformance/transport/active-scope.json", import.meta.url)),
    "utf8",
  ),
) as { readonly cases: readonly ActiveScopeCase[] };

/** Appends the plugin's pairs as Prisma does: one final comment, none without pairs. */
async function appendComment(sql: string): Promise<string> {
  const plugin = auditstream();
  const pairs = Object.entries(await dispatched(() => plugin({ sql }))).map(
    ([key, value]) => `${encodeURIComponent(key)}='${encodeURIComponent(String(value))}'`,
  );
  return pairs.length === 0 ? sql : `${sql} /*${pairs.join(",")}*/`;
}

// The plugin only contributes pairs to the comment Prisma appends, so the rules for adapters that
// rewrite statement text (key count, kept pairs) do not apply.
describe("transport/active-scope.json", () => {
  it.each(cases)("comments plugin: $name", async ({ input, expected }) => {
    const sent =
      input.active_actor === null
        ? await appendComment(input.sql)
        : await audit.as(input.active_actor, () => appendComment(input.sql));

    const decoded = decodeScope(sent);
    expect(decoded.actor).toEqual(expected.actor);
    expect(decoded.actorSource).toBe(expected.actor_source);
    if (!expected.may_send_unchanged) {
      expect(sent).not.toBe(input.sql);
    }
  });
});
