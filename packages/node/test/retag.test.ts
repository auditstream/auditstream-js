import { describe, expect, it } from "vitest";
import { type AuditScope, decodeScope, encodeScope, tagSql } from "../src/index.js";
import { retagSql } from "../src/transport.js";

const A: AuditScope = { actor: { type: "user", id: "alice" } };
const B: AuditScope = { actor: { type: "user", id: "bob" } };
const encA = encodeScope(A);
const encB = encodeScope(B);
const countKeys = (sql: string): number => sql.split("auditstream='").length - 1;

describe("retagSql() (internal, used by the driver wrappers inside a scope)", () => {
  it("tags untagged SQL exactly like tagSql()", () => {
    for (const sql of [
      "SELECT 1",
      "SELECT 1;",
      "SELECT 1 -- note",
      "SELECT 1 /*traceparent='t'*/",
    ]) {
      expect(retagSql(sql, B)).toBe(tagSql(sql, B));
    }
  });

  it("returns SQL already tagged for the active scope unchanged", () => {
    for (const sql of [
      tagSql("SELECT 1", B),
      `SELECT 1 /*traceparent='00-ab-cd-01',auditstream='${encB}'*/;`,
      `SELECT 1 /*route='a\\'b',auditstream='${encB}'*/`,
    ]) {
      expect(retagSql(sql, B)).toBe(sql);
    }
  });

  it("replaces another actor's tag with the active scope's tag and keeps other sqlcommenter keys", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [tagSql("SELECT 1", A), tagSql("SELECT 1", B)],
      [tagSql("SELECT 1;", A), tagSql("SELECT 1;", B)],
      [tagSql("SELECT 1 -- note", A), tagSql("SELECT 1 -- note", B)],
      [
        `SELECT 1 /*auditstream='${encA}',traceparent='00-ab-cd-01'*/`,
        `SELECT 1 /*traceparent='00-ab-cd-01'*/ /*auditstream='${encB}'*/`,
      ],
      [
        `SELECT 1 /*traceparent='00-ab-cd-01',auditstream='${encA}'*/;`,
        `SELECT 1 /*traceparent='00-ab-cd-01'*/; /*auditstream='${encB}'*/`,
      ],
      [
        `SELECT 1 /*auditstream='${encA}',route='a\\'b'*/`,
        `SELECT 1 /*route='a\\'b'*/ /*auditstream='${encB}'*/`,
      ],
      [
        `SELECT 1 /*auditstream='${encA}'*/ /*traceparent='t',auditstream='${encA}'*/;`,
        `SELECT 1 /*traceparent='t'*/; /*auditstream='${encB}'*/`,
      ],
    ];
    for (const [input, expected] of cases) {
      const out = retagSql(input, B);
      expect(out).toBe(expected);
      expect(decodeScope(out).actor).toEqual(B.actor);
      expect(countKeys(out)).toBe(1);
    }
  });

  it("keeps the line break that ends a -- comment so later comments stay outside it", () => {
    const tp = "/*traceparent='00-ab-cd-01'*/";
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        `UPDATE invoice SET status = 'paid' -- note\n/*auditstream='${encA}'*/ ${tp}`,
        `UPDATE invoice SET status = 'paid' -- note\n${tp} /*auditstream='${encB}'*/`,
      ],
      [
        `SELECT 1 -- note\r\n/*auditstream='${encA}'*/ ${tp}`,
        `SELECT 1 -- note\r\n${tp} /*auditstream='${encB}'*/`,
      ],
      [
        `SELECT 1 -- note\n  /*auditstream='${encA}'*/ ${tp}`,
        `SELECT 1 -- note\n${tp} /*auditstream='${encB}'*/`,
      ],
      [
        `SELECT 1 -- note\n/*auditstream='${encA}'*/;`,
        `SELECT 1 -- note\n; /*auditstream='${encB}'*/`,
      ],
      [
        `SELECT 1 -- note\n/*auditstream='${encA}'*/ -- more`,
        `SELECT 1 -- note\n-- more\n/*auditstream='${encB}'*/`,
      ],
      [
        `SELECT 1 -- note\n/*auditstream='${encA}'*/ /*auditstream='${encA}'*/`,
        `SELECT 1 -- note\n /*auditstream='${encB}'*/`,
      ],
    ];
    for (const [input, expected] of cases) {
      const out = retagSql(input, B);
      expect(out, input).toBe(expected);
      expect(decodeScope(out).actor).toEqual(B.actor);
      expect(countKeys(out)).toBe(1);
      expect(retagSql(out, B)).toBe(out);
    }
  });

  it("tags like tagSql() when auditstream text appears near the end but no comment follows the last token", () => {
    for (const sql of [
      "SELECT 'auditstream=''x''' AS note",
      `UPDATE invoice SET note = '/*auditstream=''${encA}''*/' WHERE id = 1`,
      `INSERT INTO invoice (note) VALUES ('/*auditstream=''${encA}''*/');`,
      `SELECT $$ /*auditstream='${encA}'*/ $$ AS q`,
      "SELECT 1 -- earlier line\n, 'auditstream=''x''' AS note",
      "SELECT 'a--b', 'auditstream=''x''' AS note",
    ]) {
      const out = retagSql(sql, B);
      expect(out).toBe(tagSql(sql, B));
      expect(decodeScope(out).actor).toEqual(B.actor);
    }
  });

  it("removes a tag that is followed by a terminated -- comment", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      [
        `SELECT 1 /*auditstream='${encA}'*/ -- note\n`,
        `SELECT 1 -- note\n /*auditstream='${encB}'*/`,
      ],
      [
        `SELECT 1 /*auditstream='${encA}'*/ -- note\n;`,
        `SELECT 1 -- note\n; /*auditstream='${encB}'*/`,
      ],
      [
        `SELECT 1 /*auditstream='${encA}'*/\n-- note\r\n`,
        `SELECT 1\n-- note\r\n /*auditstream='${encB}'*/`,
      ],
    ];
    for (const [input, expected] of cases) {
      const out = retagSql(input, B);
      expect(out, input).toBe(expected);
      expect(countKeys(out)).toBe(1);
    }
  });

  it("replaces and re-appends a final tag comment that does not follow whitespace, so readers can extract it", () => {
    const update = "UPDATE invoice SET status = 'paid' WHERE id = 1 RETURNING *";
    const cases: ReadonlyArray<readonly [string, string]> = [
      // Readers skip a comment whose `/*` directly follows `*`, even when it holds the active tag.
      [`${update}/*auditstream='${encB}'*/`, `${update} /*auditstream='${encB}'*/`],
      [`${update}/*auditstream='${encA}'*/`, `${update} /*auditstream='${encB}'*/`],
      [
        `${update}/*traceparent='00-ab-cd-01',auditstream='${encB}'*/`,
        `${update}/*traceparent='00-ab-cd-01'*/ /*auditstream='${encB}'*/`,
      ],
      [`SELECT 1/*auditstream='${encB}'*/;`, `SELECT 1; /*auditstream='${encB}'*/`],
    ];
    for (const [input, expected] of cases) {
      const out = retagSql(input, B);
      expect(out, input).toBe(expected);
      expect(countKeys(out)).toBe(1);
      expect(retagSql(out, B)).toBe(out);
    }
    // A tag that starts the statement, or follows whitespace, is already readable.
    for (const sql of [`/*auditstream='${encB}'*/`, `SELECT 1\n/*auditstream='${encB}'*/`]) {
      expect(retagSql(sql, B)).toBe(sql);
    }
  });

  it("removes invalid, duplicate, and earlier trailing auditstream keys so exactly one is sent", () => {
    for (const sql of [
      "SELECT 1 /*auditstream='!!!'*/",
      `SELECT 1 /*auditstream='${encB}',auditstream='${encA}'*/`,
      `SELECT 1 /*auditstream='${encA}'*/ /*auditstream='${encB}'*/`,
      `SELECT 1 /*auditstream='${encB}'*/ /*auditstream='${encA}'*/`,
      `SELECT 1 /*auditstream='${encA}'*/ -- note`,
    ]) {
      const out = retagSql(sql, B);
      expect(decodeScope(out).actor, out).toEqual(B.actor);
      expect(countKeys(out), out).toBe(1);
    }
  });

  it("leaves look-alike, mid-statement, and quoted comment text untouched and appends the active tag last", () => {
    for (const sql of [
      `SELECT 1 /* auditstream='${encA}' */`,
      `SELECT 1 /*note: auditstream='${encA}'*/`,
      `SELECT 1 /*route='/a',auditstream='${encA}'*/`,
      `SELECT /*auditstream='${encA}'*/ 1`,
      `SELECT '/*auditstream=''${encA}''*/'`,
    ]) {
      const out = retagSql(sql, B);
      expect(out).toBe(tagSql(sql, B));
      expect(decodeScope(out).actor).toEqual(B.actor);
    }
  });
});
