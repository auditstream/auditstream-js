import { audit, encodeScope } from "@auditstream/node";
import type { SqlCommenterPlugin as PrismaSqlCommenterPlugin } from "@prisma/sqlcommenter";
import { describe, expect, it } from "vitest";
import { auditstream, PACKAGE_NAME, wrapPrisma } from "../src/index.js";
import { dispatched } from "./dispatch.js";

describe("@auditstream/prisma comments plugin", () => {
  it("exports the package name", () => {
    expect(PACKAGE_NAME).toBe("@auditstream/prisma");
  });

  it("is structurally assignable to @prisma/sqlcommenter's SqlCommenterPlugin", () => {
    const plugin: PrismaSqlCommenterPlugin = auditstream();
    expect(typeof plugin).toBe("function");
  });

  it("returns an empty object with no auditstream key outside any audit.as() scope", () => {
    const plugin = auditstream();
    const tags = plugin();
    expect(tags).toEqual({});
    expect("auditstream" in tags).toBe(false);
    expect(Object.keys(tags)).toEqual([]);
  });

  it("returns { auditstream: encodeScope(scope) } inside an audit.as() scope", async () => {
    const plugin = auditstream();
    const actor = {
      type: "ai_agent" as const,
      id: "billing-agent",
      onBehalfOf: { type: "user" as const, id: "u_42" },
    };
    const context = { requestId: "req_1", source: "api" };

    const tags = await audit.as(actor, () => dispatched(plugin), { context });
    expect(tags).toEqual({
      auditstream: encodeScope({ actor, context }),
    });
  });

  it("isolates concurrent scopes and restores empty tags once a scope exits", async () => {
    const plugin = auditstream();

    const [a, b] = await Promise.all([
      audit.as({ type: "user", id: "alice" }, async () => {
        await Promise.resolve();
        return await dispatched(plugin);
      }),
      audit.as({ type: "user", id: "bob" }, async () => {
        await Promise.resolve();
        return await dispatched(plugin);
      }),
    ]);

    expect(a).toEqual({ auditstream: encodeScope({ actor: { type: "user", id: "alice" } }) });
    expect(b).toEqual({ auditstream: encodeScope({ actor: { type: "user", id: "bob" } }) });
    expect(plugin()).toEqual({});
  });

  // SQL that PostgreSQL rejects because it ends inside a token: no pair may be contributed to it.
  const OPEN = [
    "UPDATE invoice SET note = 'unpaid WHERE id = $1",
    "UPDATE invoice SET note = E'it\\'s unpaid WHERE id = $1",
    'UPDATE invoice SET "note = 1 WHERE id = $1',
    "UPDATE invoice SET note = $note$unpaid WHERE id = $1",
    "UPDATE invoice SET note = 'a' /* unpaid",
  ];
  const CLOSED = [
    "UPDATE invoice SET note = 'it''s paid' WHERE id = $1",
    "UPDATE invoice SET path = 'C:\\' WHERE id = $1",
    "UPDATE invoice SET note = $note$it's 'paid'$note$ WHERE id = $1",
    "UPDATE invoice SET status = $1 WHERE id = $2 -- it's paid",
  ];
  const query = { type: "single", modelName: "Invoice", action: "updateOne", query: {} };

  it.each(OPEN)(
    "throws INVALID_QUERY inside a scope for SQL that ends inside a token: %s",
    async (sql) => {
      const plugin = auditstream();
      await expect(
        audit.as({ type: "user", id: "alice" }, () => dispatched(() => plugin({ query, sql }))),
      ).rejects.toMatchObject({ name: "AuditstreamError", code: "INVALID_QUERY" });
      expect(plugin({ query, sql })).toEqual({});
    },
  );

  it.each(CLOSED)("contributes its pair for SQL whose tokens close: %s", async (sql) => {
    const plugin = auditstream();
    const actor = { type: "user" as const, id: "alice" };
    const tags = await audit.as(actor, () => dispatched(() => plugin({ query, sql })));
    expect(tags).toEqual({ auditstream: encodeScope({ actor }) });
  });

  it("contributes its pair when Prisma gives it no SQL, as under Prisma Accelerate", async () => {
    const plugin = auditstream();
    const actor = { type: "user" as const, id: "alice" };
    const tags = await audit.as(actor, () => dispatched(() => plugin({ query })));
    expect(tags).toEqual({ auditstream: encodeScope({ actor }) });
  });

  it("throws inside a scope when the client is not wrapped", async () => {
    const plugin = auditstream();
    await expect(audit.as({ type: "user", id: "alice" }, () => plugin())).rejects.toThrow(
      "wrapPrisma()",
    );
  });
});

describe("wrapPrisma()", () => {
  it("rejects what is not a Prisma client with a known request handler", () => {
    for (const value of [
      {},
      { _requestHandler: undefined },
      { _requestHandler: {} },
      { _requestHandler: { dataloader: {} } },
      { _requestHandler: { dataloader: { request() {}, options: {} } } },
      { _requestHandler: { dataloader: { request() {}, options: { singleLoader() {} } } } },
    ]) {
      expect(() => wrapPrisma(value)).toThrow(TypeError);
    }
  });
});
