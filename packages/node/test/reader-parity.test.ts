import { describe, expect, it } from "vitest";
import { type AuditScope, decodeScope, encodeScope, isTagged, tagSql } from "../src/index.js";

const X: AuditScope = { actor: { type: "user", id: "usr_x" } };
const A: AuditScope = { actor: { type: "user", id: "usr_a" } };
const TAG_X = `/*auditstream='${encodeScope(X)}'*/`;
const UPDATE = "UPDATE invoice SET status = 'paid' WHERE id = 1 RETURNING ";

// Database readers skip a final comment whose `/*` directly follows `*` (spec/transport.md, reader
// extraction step 2): from the text alone, `*/*` may close one comment and open the next.
const AFTER_STAR: readonly string[] = [
  `${UPDATE}*${TAG_X}`,
  `${UPDATE}invoice.*${TAG_X} ;\n`,
  `SELECT 2 *${TAG_X}`,
  `${UPDATE}*/*traceparent='00-ab-cd-01',auditstream='${encodeScope(X)}'*/`,
];

describe("a final comment whose /* directly follows *", () => {
  it("is no tag for decodeScope() and isTagged(), as for the database reader", () => {
    for (const sql of AFTER_STAR) {
      expect(decodeScope(sql), sql).toEqual({ actor: null, context: null, actorSource: null });
      expect(isTagged(sql), sql).toBe(false);
    }
    // A malformed value there is not read either.
    expect(decodeScope(`${UPDATE}*/*auditstream='!!'*/`).actorSource).toBeNull();
  });

  it("gets the scope's tag appended by tagSql(), instead of keeping a tag that nothing reads", () => {
    for (const sql of AFTER_STAR) {
      const tagged = tagSql(sql, A);
      expect(tagged.startsWith(sql), sql).toBe(true);
      expect(decodeScope(tagged).actor, sql).toEqual(A.actor);
    }
  });

  it("is skipped at the start of the 4,096-character window too", () => {
    const padded = (gap: string) => `${UPDATE}${gap}${TAG_X}${" ".repeat(4096 - TAG_X.length)}`;
    // `/*` is the first character of the window, and the character before it lies outside.
    expect(decodeScope(padded("*")).actorSource).toBeNull();
    expect(decodeScope(padded("* ")).actor).toEqual(X.actor);
  });

  it("does not affect a comment that directly follows the end of another comment", () => {
    for (const sql of [
      `SELECT 1 /* a */${TAG_X}`,
      `SELECT 1 /**/${TAG_X}`,
      `SELECT 1 /* a **/${TAG_X}`,
    ]) {
      expect(decodeScope(sql).actor, sql).toEqual(X.actor);
      expect(tagSql(sql, A), sql).toBe(sql);
    }
  });
});
