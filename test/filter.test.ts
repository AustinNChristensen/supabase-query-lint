import { describe, expect, it } from "vitest";
import {
  PgFilter,
  PgFilterError,
  pgAnd,
  pgAnyColumnContains,
  pgColumn,
  pgContains,
  pgEndsWith,
  pgFilter,
  pgJoin,
  pgLikeExact,
  pgList,
  pgOr,
  pgStartsWith,
  pgText,
} from "../src/filter.js";

/**
 * A small reading of PostgREST's logic-tree grammar (QueryParams.hs), enough
 * to prove what the built text MEANS to the server: how many conditions it
 * holds, which column and operator each has, and what value each compares to.
 * A real PostgREST server is the final proof; this parser follows its grammar.
 */
type Condition = { column: string; negated: boolean; operator: string; value: string | string[] };
type Tree = Condition | { logic: "and" | "or"; negated: boolean; items: Tree[] };

function parseLogic(text: string): Tree[] {
  let at = 0;
  const peek = () => text[at];
  const fail = (what: string): never => {
    throw new Error(`PostgREST would reject this at ${at} (${what}): ${text}`);
  };
  const quoted = (): string => {
    at += 1; // opening quote
    let out = "";
    while (at < text.length && peek() !== '"') {
      if (peek() === "\\") at += 1;
      if (at >= text.length) fail("dangling backslash");
      out += text[at];
      at += 1;
    }
    if (peek() !== '"') fail("unterminated quote");
    at += 1;
    return out;
  };
  const bare = (): string => {
    let out = "";
    while (at < text.length && peek() !== "," && peek() !== ")") {
      out += text[at];
      at += 1;
    }
    return out;
  };
  const value = (): string => {
    if (peek() === '"') {
      const out = quoted();
      if (at < text.length && peek() !== "," && peek() !== ")") fail("text after a quoted value");
      return out;
    }
    return bare();
  };
  const word = (): string => {
    const match = /^[A-Za-z0-9_ ]+/.exec(text.slice(at));
    if (!match) return fail("name");
    at += match[0].length;
    return match[0];
  };
  const dot = () => {
    if (peek() !== ".") fail("expected a dot");
    at += 1;
  };
  const tree = (): Tree => {
    while (peek() === " ") at += 1;
    const group = /^(not\.)?(and|or)\(/.exec(text.slice(at));
    if (group) {
      at += group[0].length;
      const items = [tree()];
      while (peek() === ",") {
        at += 1;
        items.push(tree());
      }
      if (peek() !== ")") fail("unclosed group");
      at += 1;
      return { logic: group[2] as "and" | "or", negated: Boolean(group[1]), items };
    }
    const column = peek() === '"' ? quoted() : word();
    dot();
    let operator = word();
    let negated = false;
    if (operator === "not") {
      negated = true;
      dot();
      operator = word();
    }
    dot();
    if (operator === "in") {
      if (peek() !== "(") fail("in needs a list");
      at += 1;
      const items = [value()];
      while (peek() === ",") {
        at += 1;
        items.push(value());
      }
      if (peek() !== ")") fail("unclosed list");
      at += 1;
      return { column, negated, operator, value: items };
    }
    return { column, negated, operator, value: value() };
  };
  const items = [tree()];
  while (peek() === ",") {
    at += 1;
    items.push(tree());
  }
  if (at !== text.length) fail("trailing text");
  return items;
}

const HOSTILE = [
  "x,phone.like.515*",
  'x",phone.like."515',
  "x),or(phone.like.515*",
  'x\\",phone.like.515*,a.eq."',
  '%",email.ilike."%',
  "a,b(c)d\"e\\f",
  '"date_of_birth".eq.1961-03-09',
  "\\",
  '"',
  '\\"',
  ",",
  ")",
  "and(a.eq.1,b.eq.2)",
  "not.and(a.is.null)",
  "50% off_today*now",
];

describe("pgFilter: a value stays one value", () => {
  it.each(HOSTILE)("a contains-search for %j is one condition on one column", (term) => {
    const text = pgText(pgFilter`full_name.ilike.${pgContains(term)}`);
    const parsed = parseLogic(text);
    expect(parsed).toHaveLength(1);
    const literal = term.replace(/[\\%_]/g, "\\$&").replace(/\*/g, "_");
    expect(parsed[0]).toEqual({ column: "full_name", negated: false, operator: "ilike", value: `%${literal}%` });
  });

  it.each(HOSTILE)("an equality on %j is one condition holding exactly that text", (term) => {
    const parsed = parseLogic(pgText(pgFilter`notes.eq.${term},id.eq.${7}`));
    expect(parsed).toEqual([
      { column: "notes", negated: false, operator: "eq", value: term },
      { column: "id", negated: false, operator: "eq", value: "7" },
    ]);
  });

  it.each(HOSTILE)("a list holding %j keeps its length", (term) => {
    const parsed = parseLogic(pgText(pgFilter`code.in.${pgList([term, "plain", 3])}`));
    expect(parsed).toEqual([{ column: "code", negated: false, operator: "in", value: [term, "plain", "3"] }]);
  });

  it("writes an injection attempt as text to search for, not as a second condition", () => {
    const text = pgText(
      pgJoin(
        ["full_name", "email"].map(
          (column) => pgFilter`${pgColumn(column)}.ilike.${pgContains("zzz,phone.like.515*,email.ilike.*zzz")}`,
        ),
      ),
    );
    expect(text).toBe(
      'full_name.ilike."%zzz,phone.like.515_,email.ilike._zzz%",email.ilike."%zzz,phone.like.515_,email.ilike._zzz%"',
    );
    expect(parseLogic(text).map((item) => "column" in item && item.column)).toEqual(["full_name", "email"]);
  });
});

describe("pgFilter: encoding", () => {
  it("writes numbers, bigints and booleans as they are and quotes text and dates", () => {
    expect(
      pgText(
        pgFilter`a.eq.${5},b.gte.${-1.5},c.lt.${12n},d.is.${true},e.eq.${false},f.eq.${"x y"},g.lte.${new Date("2025-01-15T00:00:00.000Z")}`,
      ),
    ).toBe('a.eq.5,b.gte.-1.5,c.lt.12,d.is.true,e.eq.false,f.eq."x y",g.lte."2025-01-15T00:00:00.000Z"');
  });

  it("writes text of letters, digits, _ and - bare, and quotes everything else", () => {
    const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
    expect(pgText(pgFilter`a.eq.${id},b.eq.${"US"},c.gte.${"2026-01-01"},d.eq.${"snake_case"}`)).toBe(
      `a.eq.${id},b.eq.US,c.gte.2026-01-01,d.eq.snake_case`,
    );
    expect(pgText(pgList([id, "50310", "a b"]))).toBe(`(${id},50310,"a b")`);
    // Every character outside that small alphabet gets quotes, the empty text too.
    for (const value of ["", " ", "a.b", "a:b", "a@b", "a,b", "a(b", "a)b", "{a}", "a*b", "a%b", "é", "a\nb", "null "]) {
      expect(pgText(pgFilter`a.eq.${value}`).startsWith('a.eq."'), JSON.stringify(value)).toBe(true);
    }
  });

  it("keeps a template with no substitution as written", () => {
    expect(pgText(pgFilter`is_deleted.is.null,is_deleted.eq.false`)).toBe("is_deleted.is.null,is_deleted.eq.false");
  });

  it("escapes LIKE wildcards, and reads a star as one character because PostgREST has no literal star", () => {
    expect(pgContains("50%_a\\b*c").text).toBe('"%50\\\\%\\\\_a\\\\\\\\b_c%"');
    expect(pgStartsWith("ab").text).toBe('"ab%"');
    expect(pgEndsWith("ab").text).toBe('"%ab"');
    expect(pgLikeExact("a_b").text).toBe('"a\\\\_b"');
    expect(pgContains("").text).toBe('"%%"');
  });

  it("allows negation, quantifiers and a language after the operator name", () => {
    expect(pgText(pgFilter`a.not.ilike.${pgContains("x")},b.not.in.${pgList([1, 2])},c.fts(english).${"cat"}`)).toBe(
      'a.not.ilike."%x%",b.not.in.(1,2),c.fts(english).cat',
    );
  });

  it("nests filters, groups and joined lists", () => {
    const day = pgFilter`d.gte.${"2026-01-01"},d.lt.${"2026-01-02"}`;
    expect(pgText(pgFilter`and(${day}),x.is.null`)).toBe("and(d.gte.2026-01-01,d.lt.2026-01-02),x.is.null");
    expect(pgText(pgAnd([pgFilter`a.eq.${1}`, pgFilter`b.eq.${2}`]))).toBe("and(a.eq.1,b.eq.2)");
    expect(pgText(pgOr([pgFilter`a.eq.${1}`, pgAnd([pgFilter`b.eq.${2}`, pgFilter`c.is.null`])]))).toBe(
      "or(a.eq.1,and(b.eq.2,c.is.null))",
    );
    expect(pgText(pgFilter`a.is.null, ${pgFilter`b.eq.${1}`}`)).toBe("a.is.null, b.eq.1");
    expect(pgText(pgList([]))).toBe("()");
    expect(String(pgFilter`a.eq.${1}`)).toBe("a.eq.1");
  });

  it("builds the usual any-column search", () => {
    expect(pgText(pgAnyColumnContains(["name", "buyer_email"], "a,b"))).toBe(
      'name.ilike."%a,b%",buyer_email.ilike."%a,b%"',
    );
    expect(() => pgAnyColumnContains([], "x")).toThrow(/at least one filter/);
    expect(() => pgAnyColumnContains(["name", "email.ilike.*"], "x")).toThrow(/not a plain column name/);
  });
});

describe("pgFilter: what it refuses", () => {
  const refuses = (build: () => unknown, message: RegExp) => {
    expect(build).toThrow(PgFilterError);
    expect(build).toThrow(message);
  };

  it("refuses a value that is not directly after an operator and before a separator", () => {
    refuses(() => pgFilter`name.ilike.%${"x"}%`, /directly after an operator/);
    refuses(() => pgFilter`name.ilike.${"x"}%`, /directly after an operator/);
    refuses(() => pgFilter`${"name"}.eq.${1}`, /directly after an operator/);
    refuses(() => pgFilter`a.eq.${1}${2}`, /directly after an operator/);
    refuses(() => pgFilter`a.${"eq"}.1`, /directly after an operator/);
    refuses(() => pgFilter`a.eq.1,${"b.eq.2"}`, /directly after an operator/);
    refuses(() => pgFilter`period.gte.${2026}-01-01`, /directly after an operator/);
  });

  it("refuses the wrong kind for an operator", () => {
    refuses(() => pgFilter`a.in.${"(1,2)"}`, /needs pgList/);
    refuses(() => pgFilter`a.ilike.${"x"}`, /needs pgContains/);
    refuses(() => pgFilter`a.eq.${pgList([1])}`, /a list goes with "in"/);
    refuses(() => pgFilter`a.eq.${pgContains("x")}`, /a pattern goes with/);
    refuses(() => pgFilter`a.is.${"null"}`, /"is" takes true or false/);
  });

  it("refuses a column or a nested filter in the wrong place", () => {
    refuses(() => pgFilter`a.eq.${pgColumn("b")}`, /a column belongs at the start/);
    refuses(() => pgFilter`${pgColumn("a")}eq.1`, /a column belongs at the start/);
    refuses(() => pgFilter`a.eq.${pgFilter`b.eq.${1}`}`, /a nested filter belongs/);
    refuses(() => pgFilter`${pgFilter`b.eq.${1}`}.x`, /a nested filter belongs/);
  });

  it("refuses values it cannot write", () => {
    for (const value of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, {}, [1, 2], Symbol("s"), () => 1])
      refuses(() => pgFilter`a.eq.${value as never}`, /cannot write|not a number|was not built/);
    refuses(() => pgFilter`a.eq.${new Date("nope")}`, /invalid date/);
    refuses(() => pgList([null as never]), /cannot write null/);
    refuses(() => pgList("1,2" as never), /expected an array/);
    refuses(() => pgContains(5 as never), /expected text/);
    refuses(() => pgFilter``, /empty filter/);
  });

  it("refuses a column name that is more than an identifier", () => {
    for (const name of ["a.b", "a,b", "a b", '"a"', "a->>b", "a::text", "", "1a", "a)", "email.ilike.*"])
      refuses(() => pgColumn(name), /not a plain column name/);
    expect(pgColumn("date_of_birth").text).toBe("date_of_birth");
  });

  it("refuses an empty group, which PostgREST would reject", () => {
    refuses(() => pgJoin([]), /at least one filter/);
    refuses(() => pgAnd([]), /at least one filter/);
    refuses(() => pgOr([]), /at least one filter/);
  });

  it("gives text only for what this module built", () => {
    const lookAlike = Object.create(PgFilter.prototype, {
      kind: { value: "filter" },
      text: { value: "a.eq.1,phone.like.515*" },
    }) as PgFilter;
    expect(lookAlike instanceof PgFilter).toBe(true);
    refuses(() => pgText(lookAlike), /expected a filter built by pgFilter/);
    refuses(() => pgText("a.eq.1" as never), /expected a filter built by pgFilter/);
    refuses(() => pgText({ kind: "filter", text: "a.eq.1" } as never), /expected a filter built by pgFilter/);
    refuses(() => pgText(pgContains("x") as never), /expected a filter built by pgFilter/);
    refuses(() => pgText(pgColumn("a") as never), /expected a filter built by pgFilter/);
    refuses(() => pgFilter`a.is.null,${lookAlike}`, /was not built by this module/);
    refuses(() => pgJoin([lookAlike]), /is not a filter built by pgFilter/);
    refuses(() => pgJoin(["a.eq.1" as never]), /is not a filter built by pgFilter/);
    refuses(
      () => new (PgFilter as unknown as new (...args: unknown[]) => PgFilter)(Symbol("postgrest-filter"), "filter", "x"),
      /not by constructing/,
    );
    expect(pgText(pgList(["a,b", 2]))).toBe('("a,b",2)');
  });

  it("cannot be changed after it is built", () => {
    const filter = pgFilter`a.eq.${1}`;
    expect(Object.isFrozen(filter)).toBe(true);
    expect(() => {
      (filter as { text: string }).text = "a.eq.1,b.eq.2";
    }).toThrow(TypeError);
  });
});
