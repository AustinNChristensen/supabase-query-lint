import { Linter } from "eslint";
import { describe, expect, it } from "vitest";
import plugin from "../src/eslint.js";

describe("ESLint plugin", () => {
  it("reports through ESLint with the recommended config and per-rule options", () => {
    const linter = new Linter({ configType: "flat" });
    const code = [
      "export async function f(db, ids) {",
      "  for (const id of ids) {",
      "    await db.from('invoices').update({ a: 1 }).eq('id', id);",
      "  }",
      "  const { data } = await db.from('invoices').select('id').eq('org_id', 1).limit(5);",
      "  return data;",
      "}",
    ].join("\n");
    const messages = linter.verify(
      code,
      [
        plugin.configs.recommended,
        {
          settings: { "supabase-query-lint": { tenantColumn: "org_id", tenantTables: ["invoices"] } },
        },
      ],
      "src/a.js",
    );
    expect(messages.map((m) => `${m.line} ${m.ruleId}`).sort()).toEqual([
      "3 supabase-query-lint/no-discarded-error",
      "3 supabase-query-lint/no-query-in-loop",
      "3 supabase-query-lint/require-tenant-filter",
      "5 supabase-query-lint/no-discarded-error",
    ]);
  });

  it("honors eslint-disable comments", () => {
    const linter = new Linter({ configType: "flat" });
    const code = "// eslint-disable-next-line supabase-query-lint/no-unbounded-read\nconst { data, error } = await db.from('a').select('id');";
    const messages = linter.verify(code, [plugin.configs.recommended], "a.mjs");
    expect(messages).toEqual([]);
  });
});
