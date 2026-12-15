import { describe, expect, it } from "vitest";
import {
  PG_FILTER_OPERATORS,
  pgColumn,
  pgContains,
  pgFilter,
  pgList,
  type PgSubstitution,
} from "../src/filter.js";
import { VALUE_OPERATORS, misplacedSubstitution, unsafeFilterText } from "../src/rules/unsafe-filter-text.js";

describe("the scanner's rules", () => {
  const IMPORTS = 'import { pgContains, pgFilter, pgList, pgText, type PgFilter } from "supabase-query-lint/filter";\n';
  const found = (code: string, constant?: (specifier: string, name: string) => boolean) =>
    unsafeFilterText(IMPORTS + code, "src/example.ts", { importedConstant: constant }).map(
      (site: { line: number; call: string; reason: string }) => `${site.call} ${site.reason}`,
    );

  it("accepts a plain string, pgText and constants that are one of the two", () => {
    expect(
      found(`
        const NOT_DELETED = "is_deleted.is.null,is_deleted.eq.false";
        const OWN = pgText(pgFilter\`org_id.eq.\${5}\`);
        export function run(query: any, term: string, wide: boolean, filter: PgFilter) {
          return query
            .or("is_deleted.is.null,is_deleted.eq.false")
            .or(\`is_voided.is.null,is_voided.eq.false\`)
            .or(NOT_DELETED)
            .or(OWN, { referencedTable: "owner" })
            .or(pgText(pgFilter\`name.ilike.\${pgContains(term)}\`))
            .or(pgText(filter))
            .or(wide ? "a.is.null" : pgText(filter))
            .or((NOT_DELETED as string)!);
        }
      `),
    ).toEqual([]);
  });

  it("reports filter text written around a value", () => {
    // A search box: a template around what the user typed.
    expect(found("export const a = (q: any, term: string) => q.or(`full_name.ilike.%${term}%,email.ilike.%${term}%`);")).toEqual([
      ".or() a template with ${} writes filter syntax around a value: use pgText(pgFilter`...`)",
    ]);
    // Arms collected in an array and joined.
    expect(found('export const b = (q: any, arms: string[]) => q.or(arms.join(","));')).toHaveLength(1);
    // Text joined with +.
    expect(found('export const c = (q: any, id: string) => q.or("a.eq." + id);')).toEqual([
      ".or() joined text writes filter syntax around a value: use pgText(pgFilter`...`)",
    ]);
    // A helper that takes the text as a parameter hides the same thing one call away.
    expect(found("export const d = (q: any, filters: string) => q.or(filters);")).toEqual([
      '.or() "filters" is a variable or a parameter: take a PgFilter and pass pgText(filter) at the call',
    ]);
    // Reached through a string key.
    expect(found('export const e = (q: any, t: string) => q["or"](`a.eq.${t}`);')).toHaveLength(1);
    // The builder's own text, taken without pgText.
    expect(found("export const f = (q: any, t: string) => q.or(String(pgFilter`a.eq.${t}`));")).toHaveLength(1);
    expect(found("export const g = (q: any, t: string) => q.or(pgFilter`a.eq.${t}`.text);")).toHaveLength(1);
  });

  it("does not take a constant on its name alone", () => {
    // Text built at run time and kept in a const is still built by hand.
    expect(found("export const a = (q: any, t: string) => { const text = `a.eq.${t}`; return q.or(text); };")).toHaveLength(1);
    // `let` can be reassigned.
    expect(found('let FILTER = "a.is.null"; export const b = (q: any) => q.or(FILTER);')).toHaveLength(1);
    // Two declarations of one name: the scanner does not guess which one is meant.
    expect(
      found('const FILTER = "a.is.null"; export const c = (q: any, FILTER: string) => q.or(FILTER);'),
    ).toEqual(['.or() "FILTER" is not one constant here (declared 2 times): pass pgText(filter) at the call']);
    // An imported name counts only when its module defines it as a constant.
    const code = 'import { SOME_FILTER } from "./somewhere";\nexport const d = (q: any) => q.or(SOME_FILTER);';
    expect(found(code)).toHaveLength(1);
    expect(found(code, () => false)).toHaveLength(1);
    expect(found(code, (specifier, name) => specifier === "./somewhere" && name === "SOME_FILTER")).toEqual([]);
  });

  it("takes pgText only from the filter module", () => {
    const local = "function pgText(text: string) { return text; }\nexport const a = (q: any, t: string) => q.or(pgText(`a.eq.${t}`));";
    expect(unsafeFilterText(local, "src/lib/example.ts").map((site: { reason: string }) => site.reason)).toEqual([
      "this pgText is not the one imported from the filter module",
    ]);
    const elsewhere = 'import { pgText } from "./other";\nexport const a = (q: any, t: string) => q.or(pgText(t));';
    expect(unsafeFilterText(elsewhere, "src/lib/example.ts")).toHaveLength(1);
    const renamed = 'import { pgText as text } from "supabase-query-lint/filter";\nexport const a = (q: any, f: any) => q.or(text(f));';
    expect(unsafeFilterText(renamed, "src/lib/example.ts")).toEqual([]);
    // A file of your own that re-exports the module counts once it is listed.
    const wrapper = 'import { pgText } from "@/lib/filter";\nexport const a = (q: any, f: any) => q.or(pgText(f));';
    expect(unsafeFilterText(wrapper, "src/lib/search/example.ts")).toHaveLength(1);
    expect(unsafeFilterText(wrapper, "src/lib/search/example.ts", { filterModules: ["@/lib/filter"] })).toEqual([]);
  });

  it("leaves zod schemas alone", () => {
    expect(
      found(`
        import { z } from "zod";
        export const a = z.string().or(z.number());
        export const b = z.object({ id: z.string() }).or(z.object({ key: z.string() }).passthrough());
      `),
    ).toEqual([]);
    // Two schemas by name look like a filter held in a variable: z.union says it better.
    expect(found("export const c = (first: any, second: any) => first.or(second);")).toHaveLength(1);
  });

  it("holds .filter() and .not() to a written operator, and a list operator to pgList", () => {
    expect(
      found(`
        export function run(q: any, id: string | null, ids: string[], rows: number[]) {
          rows.filter((row) => row > 1);
          rows.filter(Boolean);
          return q
            .filter("template_id", id ? "eq" : "is", id)
            .filter("metadata->>item_id", "eq", id)
            .not("owner_id", "is", null)
            .not("status", "in", "(draft,void)")
            .not("id", "in", pgText(pgList(ids)))
            .filter("tags", "cs", "{a,b}");
        }
      `),
    ).toEqual([]);
    expect(found("export const a = (q: any, op: string, v: string) => q.filter('name', op, v);")).toEqual([
      ".filter() the operator comes from a variable: write it as a plain string",
    ]);
    expect(found("export const b = (q: any, op: string) => q.not('name', op, null);")).toHaveLength(1);
    expect(found('export const c = (q: any, ids: string[]) => q.not("id", "in", `(${ids.join(",")})`);')).toHaveLength(1);
    expect(found('export const d = (q: any, ids: string[]) => q.filter("id", "not.in", `(${ids.join(",")})`);')).toHaveLength(1);
    expect(found('export const e = (q: any, tags: string) => q.filter("tags", "cs", `{${tags}}`);')).toHaveLength(1);
    expect(found('export const f = (q: any, any: boolean, v: string) => q.filter("n", any ? "eq(any)" : "eq", v);')).toHaveLength(1);
  });

  it("reports a cast to one of the module's types", () => {
    expect(found("export const a = (q: any, text: string) => q.or(pgText(text as unknown as PgFilter));")).toEqual([
      "as PgFilter a cast does not make filter text: only pgFilter, pgJoin, pgColumn, pgList and the pattern helpers do",
    ]);
  });

  it("reports a ${} that stands where pgFilter accepts none", () => {
    expect(found("export const a = (t: string) => pgFilter`name.ilike.%${t}%`;")).toEqual([
      'pgFilter`...` ${} #1 stands neither directly after ".operator." (a value) nor at the start of a condition (a column or a nested filter)',
    ]);
    expect(found("export const b = (t: string, u: string) => pgFilter`a.eq.${t}${u}`;")).toHaveLength(2);
    expect(found("export const c = (t: string) => pgFilter`a.eq.${t},b.gte.${t}-01-01`;")).toHaveLength(1);
    expect(found("export const d = (op: string, t: string) => pgFilter`a.${op}.${t}`;")).toHaveLength(2);
    expect(
      found(`
        export const e = (t: string, ids: string[], inner: PgFilter, column: any) =>
          pgFilter\`a.eq.\${t},b.not.in.\${pgList(ids)},and(\${inner}),\${column}.ilike.\${pgContains(t)},c.fts(english).\${t}\`;
      `),
    ).toEqual([]);
  });
});

describe("the scanner and the module agree", () => {
  it("on the operators a value may follow", () => {
    expect([...VALUE_OPERATORS].sort()).toEqual([...PG_FILTER_OPERATORS].sort());
  });

  it("on where a ${} may stand", () => {
    const template = (chunks: string[]) => Object.assign([...chunks], { raw: [...chunks] }) as unknown as TemplateStringsArray;
    // One of each kind of thing a `${}` can hold.
    const kinds: PgSubstitution[] = [
      "text",
      7,
      true,
      pgList(["a", "b"]),
      pgContains("text"),
      pgColumn("name"),
      pgFilter`x.is.null`,
    ];
    const befores = [
      "", "a.eq.", "a.not.eq.", "a.ilike.", "a.not.ilike.", "a.in.", "a.is.", "a.fts(english).", "a.cs.",
      "a.eq.%", "a.eq.x", "and(", "or( ", "a.is.null,", "a.is.null, ", "a.unknown.", "a.", "(", "a.eq.1)", "not.and(",
      "a.eq", "eq.",
    ];
    const afters = ["", ",b.is.null", ")", "),c.is.null", ".eq.1", ".is.null,c.eq.1", "%", " ", "x", "-01-01"];
    const disagreements: string[] = [];
    for (const before of befores) {
      for (const after of afters) {
        const chunks = [before, after];
        const scanner = misplacedSubstitution(chunks, 0) === null;
        const module = kinds.some((value) => {
          try {
            pgFilter(template(chunks), value);
            return true;
          } catch {
            return false;
          }
        });
        if (scanner !== module) disagreements.push(`${JSON.stringify(chunks)}: scanner ${scanner}, module ${module}`);
      }
    }
    expect(disagreements).toEqual([]);
  });
});
