import { describe, expect, it } from "vitest";
import { checkUpsertTargets } from "../src/upsert-arbiters.js";
import { rule, upsertConflictTargets } from "../src/rules/upsert-conflict-target.js";

type Site = { dynamic: boolean; tables: string[]; columns: string[] };
const scan = (source: string) =>
  (upsertConflictTargets(source) as Site[]).map(({ dynamic, tables, columns }) => ({
    dynamic,
    tables,
    columns,
  }));

describe("upsert conflict target scanner", () => {
  it("reads the table and columns of an upsert", () => {
    const source = `const { error } = await supabase.from("review_flags").upsert(rows,
      { onConflict: "invoice_id,kind", ignoreDuplicates: true });`;
    expect(scan(source)).toEqual([
      { dynamic: false, tables: ["review_flags"], columns: ["invoice_id", "kind"] },
    ]);
  });

  it("follows chained calls and literal identifiers", () => {
    const source = `const table = 'review_tasks'; const target = 'org_id, invoice_id, kind';
      await sb.from(table).upsert(rows, { onConflict: target }).select('id');`;
    expect(scan(source)).toEqual([
      { dynamic: false, tables: ["review_tasks"], columns: ["org_id", "invoice_id", "kind"] },
    ]);
  });

  it("skips primary-key upserts and marks runtime targets dynamic", () => {
    const source = `await supabase.from('a').upsert(row);
      await supabase.from('b').upsert(row, { ignoreDuplicates: true });
      const t = kind === 'invoices' ? 'invoices_tags' : 'payment_tags';
      await supabase.from(t).upsert(row, { onConflict: \`\${col},tag_id\` });
      await supabase.from('c').upsert(row, options);`;
    expect(scan(source)).toEqual([
      { dynamic: true, tables: ["invoices_tags", "payment_tags"], columns: [] },
      { dynamic: true, tables: ["c"], columns: [] },
    ]);
  });
});

describe("checking upserts against the schema", () => {
  const source = `await db.from("review_flags").upsert(rows, { onConflict: "invoice_id,kind" });
    await db.from("tags").upsert(rows, { onConflict: "name" });
    await db.from(table).upsert(rows, { onConflict: cols });`;

  it("lists the upserts no plain unique index covers", () => {
    const sites = upsertConflictTargets(source).map((site) => ({ file: "a.ts", ...site }));
    expect(checkUpsertTargets(sites, ["review_flags:invoice_id,kind"])).toEqual([
      "a.ts:2: no plain unique index on tags (name)",
      "a.ts:3: target built at run time; use string literals so it can be checked",
    ]);
  });

  it("reports nothing as a lint rule until uniqueKeys is set", () => {
    expect(rule.check(source, "a.ts", {})).toEqual([]);
    const findings = rule.check(source, "a.ts", { uniqueKeys: { review_flags: ["kind, invoice_id"], tags: [] } });
    expect(findings.map((f) => f.line)).toEqual([2, 3]);
  });
});
