import { describe, expect, it } from "vitest";
import {
  type AuditScope,
  AuditstreamError,
  decodeScope,
  encodeScope,
  isTagged,
  tagSql,
} from "../src/index.js";
import { retagSql } from "../src/transport.js";

// Its tag holds `--`, which turns the rest of the tag into a line comment once the tag's first `'`
// has closed a string that the statement left open.
const DASHES: AuditScope = { actor: { type: "user", id: "௾" } };
const B: AuditScope = { actor: { type: "user", id: "bob" } };

// Text that PostgreSQL rejects because it ends inside a token: no tag may be appended to it.
const OPEN: readonly string[] = [
  "SELECT 'abc",
  "SELECT 'it''s",
  "SELECT 'abc''",
  "SELECT E'abc\\'",
  "SELECT e'a\\\\' || E'b",
  "SELECT E'a'\n'b",
  "SELECT U&'abc",
  "SELECT X'0f",
  'SELECT "abc',
  'SELECT "a""b',
  "SELECT $$abc",
  "SELECT $$abc$",
  "SELECT $q$abc$Q$",
  "SELECT $q$abc$q",
  "SELECT 1 /* abc",
  "SELECT 1 /* a /* b */",
  "SELECT 1 /* a */ /* b",
  "SELECT 1 -- note\n'abc",
  "UPDATE t SET a = 1 /*auditstream='x'*/ || 'open",
];

// Text that ends outside every token: tagged as before.
const CLOSED: readonly string[] = [
  "SELECT 'abc'",
  "SELECT 'it''s'",
  "SELECT E'a\\'b'",
  "SELECT E'a'\n'b'",
  'SELECT "a""b"',
  "SELECT $$a$$",
  "SELECT $q$a$Q$b$q$",
  "SELECT a$b$c FROM t",
  "SELECT $1, $2::text",
  "SELECT 1 /* a /* b */ */",
  "SELECT 1 -- it's",
  "SELECT 'a' -- \"open",
  "SELECT '/*'",
  "SELECT 1;",
];

describe("tagging SQL text that ends inside a token", () => {
  it("has a tag with -- for the scope these tests use", () => {
    expect(encodeScope(DASHES)).toContain("--");
  });

  it("tagSql() throws INVALID_QUERY instead of appending the tag", () => {
    for (const sql of OPEN) {
      let thrown: unknown;
      try {
        tagSql(sql, DASHES);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, sql).toBeInstanceOf(AuditstreamError);
      expect((thrown as AuditstreamError).code, sql).toBe("INVALID_QUERY");
    }
  });

  it("tagSql() returns the text unchanged outside a scope", () => {
    for (const sql of OPEN) {
      expect(tagSql(sql, undefined)).toBe(sql);
    }
  });

  it("retagSql() returns the text unchanged, so the driver sends it and PostgreSQL rejects it", () => {
    for (const sql of OPEN) {
      expect(retagSql(sql, DASHES), sql).toBe(sql);
      expect(retagSql(sql, B), sql).toBe(sql);
    }
  });

  it("still tags text that ends outside every token", () => {
    for (const sql of CLOSED) {
      for (const tagged of [tagSql(sql, DASHES), retagSql(sql, DASHES)]) {
        expect(tagged.startsWith(sql), sql).toBe(true);
        expect(isTagged(tagged), sql).toBe(true);
        expect(decodeScope(tagged).actor, sql).toEqual(DASHES.actor);
      }
    }
  });

  it("retagSql() leaves an open token alone when the text also carries an earlier tag", () => {
    const tagged = tagSql("SELECT 1", B);
    for (const tail of [" || 'open", " /* open", ' "open', " $$open"]) {
      const sql = `${tagged}${tail}`;
      expect(retagSql(sql, DASHES), sql).toBe(sql);
    }
  });
});
