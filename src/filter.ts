/**
 * PostgREST filter text in which a value can never become filter syntax.
 *
 * supabase-js sends the text given to `.or()` to PostgREST as a logic tree.
 * Inside that text `,` separates conditions, `(` `)` group them, `"` quotes,
 * and each condition names its own column and operator. A value pasted in as
 * text can therefore write conditions of its own:
 *
 *     .or(`name.ilike.%${term}%`)        // term = 'x,ssn.like.123*'
 *
 * searches the `ssn` column too, although the code never offered that.
 * Escaping `%` and `_` does not help, and stripping `,()` is not enough
 * either: a quoted column name reaches columns whose name holds an escaped
 * character.
 *
 * So filter text is never written by hand around a value. It is built here:
 *
 *     query.or(pgText(pgFilter`name.ilike.${pgContains(term)},id.eq.${id}`))
 *
 * `pgFilter` keeps the template's own text as syntax and encodes every `${}`:
 * a string becomes one value (quoted, unless it holds only letters, digits,
 * `_` and `-`), a number or boolean is written as is, and anything it cannot
 * encode safely throws. Only objects made in this file are ever spliced in as
 * syntax (`pgColumn`, `pgList`, the pattern helpers and nested filters), and
 * `pgText` hands out text only for those objects, so a plain string cannot
 * reach `.or()` as syntax by any path.
 *
 * The `no-unsafe-filter-text` rule holds every `.or()`, `.filter()` and
 * `.not()` call in a code base to this.
 *
 * This file imports nothing and reads no clock and no environment.
 */

export class PgFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PgFilterError";
  }
}

type PieceKind = "filter" | "column" | "list" | "pattern";

/** Never exported: only this file can construct a piece. */
const MAKE: unique symbol = Symbol("postgrest-filter");

/** Every object this file has built. A look-alike made elsewhere is not in it. */
const BUILT = new WeakSet<object>();

abstract class Piece<Kind extends PieceKind> {
  readonly kind: Kind;
  readonly text: string;
  /** Makes the class nominal for the type checker: a look-alike object is not assignable. */
  private declare readonly nominal: Kind;

  constructor(key: typeof MAKE, kind: Kind, text: string) {
    if (key !== MAKE) throw new PgFilterError("Build filter text with pgFilter, not by constructing its classes");
    this.kind = kind;
    this.text = text;
    BUILT.add(this);
    Object.freeze(this);
  }

  toString(): string {
    return this.text;
  }
}

/** One or more conditions, ready for `pgText` or for nesting in `pgFilter`. */
export class PgFilter extends Piece<"filter"> {}
/** A checked column name. */
export class PgColumn extends Piece<"column"> {}
/** A list of values for `in`. */
export class PgList extends Piece<"list"> {}
/** A LIKE pattern for `like` and `ilike`. */
export class PgPattern extends Piece<"pattern"> {}

type AnyPiece = PgFilter | PgColumn | PgList | PgPattern;

function isBuilt(value: unknown): value is AnyPiece {
  return typeof value === "object" && value !== null && BUILT.has(value);
}

/** A single value a condition compares against. */
export type PgScalar = string | number | bigint | boolean | Date;

/** Anything `pgFilter` accepts inside `${}`. */
export type PgSubstitution = PgScalar | PgFilter | PgColumn | PgList | PgPattern;

/**
 * A quoted PostgREST value. Inside the quotes only `\` and `"` are special,
 * and PostgREST reads `\x` as the character `x`, so both are written with a
 * backslash in front. `,` `(` `)` `.` `:` are plain characters there.
 */
function quote(value: string): string {
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

/**
 * Text that means the same with or without quotes: letters, digits, `_` and
 * `-` have no role in PostgREST's filter grammar. A uuid, a date or a state
 * code is therefore written bare, which keeps long id lists inside the size a
 * URL may have. Everything else, the empty string included, is quoted.
 */
const BARE_VALUE = /^[A-Za-z0-9_-]+$/;

function text(value: string): string {
  return BARE_VALUE.test(value) ? value : quote(value);
}

function describe(value: unknown): string {
  if (isBuilt(value)) return `a ${value.kind}`;
  if (value === null) return "null";
  if (value instanceof Date) return "a date";
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

function scalar(value: unknown, where: string): string {
  if (typeof value === "string") return text(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new PgFilterError(`${where}: ${String(value)} is not a number PostgREST can compare`);
    return String(value);
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new PgFilterError(`${where}: invalid date`);
    return quote(value.toISOString());
  }
  throw new PgFilterError(
    `${where}: cannot write ${describe(value)} as a filter value. Write "is.null" in the template for a null test, pgList(...) for a list and pgColumn(...) for a column name.`,
  );
}

const COLUMN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A column name that comes from a variable. Only a plain identifier passes, so
 * the name cannot carry an operator, an embed, a cast or a JSON path.
 */
export function pgColumn(name: string): PgColumn {
  if (typeof name !== "string" || !COLUMN_NAME.test(name))
    throw new PgFilterError(`pgColumn: ${JSON.stringify(name)} is not a plain column name`);
  return new PgColumn(MAKE, "column", name);
}

/**
 * The operand of `in`: `col.in.${pgList(ids)}`. Every item is written as one
 * value. An empty list matches no row. So does a list whose only item is the
 * empty text: PostgREST reads `in.("")` as `in.()`, as it does for supabase-js
 * `.in(column, [""])`; inside a longer list the empty text is an item like any
 * other.
 */
export function pgList(values: readonly PgScalar[]): PgList {
  if (!Array.isArray(values)) throw new PgFilterError("pgList: expected an array");
  const items = values.map((value, index) => scalar(value, `pgList[${index}]`));
  return new PgList(MAKE, "list", `(${items.join(",")})`);
}

/**
 * The text of `term` as a LIKE pattern that matches it literally: `\`, `%` and
 * `_` are escaped for LIKE. PostgREST turns every `*` of a `like`/`ilike`
 * value into `%` and offers no way to write a literal `*`, so a `*` becomes
 * `_` (any one character): the closest match that does not widen into "any
 * run of characters".
 */
function likeLiteral(term: string, helper: string): string {
  if (typeof term !== "string") throw new PgFilterError(`${helper}: expected text, got ${describe(term)}`);
  return term.replace(/[\\%_]/g, "\\$&").replace(/\*/g, "_");
}

/** `col.ilike.${pgContains(term)}`: the column holds `term` somewhere. */
export function pgContains(term: string): PgPattern {
  return new PgPattern(MAKE, "pattern", quote(`%${likeLiteral(term, "pgContains")}%`));
}

/** `col.ilike.${pgStartsWith(term)}`: the column starts with `term`. */
export function pgStartsWith(term: string): PgPattern {
  return new PgPattern(MAKE, "pattern", quote(`${likeLiteral(term, "pgStartsWith")}%`));
}

/** `col.ilike.${pgEndsWith(term)}`: the column ends with `term`. */
export function pgEndsWith(term: string): PgPattern {
  return new PgPattern(MAKE, "pattern", quote(`%${likeLiteral(term, "pgEndsWith")}`));
}

/**
 * `col.ilike.${pgLikeExact(term)}`: the whole column equals `term`, ignoring
 * case. A `*` in `term` matches any one character (see `likeLiteral`), so do
 * not use this to decide identity for text that may hold a `*`.
 */
export function pgLikeExact(term: string): PgPattern {
  return new PgPattern(MAKE, "pattern", quote(likeLiteral(term, "pgLikeExact")));
}

// PostgREST's operators: https://docs.postgrest.org/en/stable/references/api/tables_views.html#operators
const SCALAR_OPERATORS = [
  "eq", "neq", "gt", "gte", "lt", "lte", "match", "imatch", "isdistinct",
  "fts", "plfts", "phfts", "wfts", "cs", "cd", "ov", "sl", "sr", "nxr", "nxl", "adj",
];
const SCALAR_OPERATOR_SET = new Set(SCALAR_OPERATORS);
/**
 * Every operator a `${}` may follow. The `no-unsafe-filter-text` rule checks
 * the same placement rule before the code runs and knows the same operators.
 */
export const PG_FILTER_OPERATORS: readonly string[] = [...SCALAR_OPERATORS, "like", "ilike", "in", "is"];
/** The operator a `${}` follows: `.eq.`, `.not.ilike.`, `.fts(english).` at the end of the text before it. */
const OPERATOR_BEFORE = new RegExp(`\\.(?:not\\.)?(${PG_FILTER_OPERATORS.join("|")})(?:\\([a-z_]+\\))?\\.$`);

/**
 * Build filter text from a template. The template's own characters are the
 * syntax; every `${}` is data, unless it is an object made by this file.
 *
 * Each `${}` must sit where its kind belongs, or the call throws:
 * - a value, list or pattern directly after an operator (`col.eq.${v}`) and
 *   directly before `,`, `)` or the end. `%${v}%` therefore throws: use
 *   `pgContains(v)`.
 * - `pgColumn(...)` at the start of a condition, directly before `.`.
 * - a nested filter where a whole condition may stand.
 * A list goes with `in`, a pattern with `like`/`ilike`, a boolean with `is`
 * or a comparison, everything else with a comparison operator.
 */
export function pgFilter(strings: TemplateStringsArray, ...values: readonly PgSubstitution[]): PgFilter {
  const chunk = (index: number): string => {
    const part = strings[index];
    if (typeof part !== "string") throw new PgFilterError("pgFilter: the template holds an invalid escape sequence");
    return part;
  };
  if (!Array.isArray(strings) || strings.length !== values.length + 1)
    throw new PgFilterError("pgFilter is a template tag: pgFilter`col.eq.${value}`");

  let text = chunk(0);
  for (let index = 0; index < values.length; index += 1) {
    const value: unknown = values[index];
    const before = chunk(index);
    const after = chunk(index + 1);
    const where = `pgFilter \${} #${index + 1}`;
    const startsCondition = (index === 0 && before === "") || /[,(][ \t]*$/.test(before);
    const endsCondition = (index === values.length - 1 && after === "") || /^[,)]/.test(after);

    if (typeof value === "object" && value !== null && !(value instanceof Date) && !isBuilt(value)) {
      throw new PgFilterError(
        `${where}: ${describe(value)} was not built by this module. Only pgFilter, pgJoin, pgColumn, pgList and the pattern helpers make filter syntax.`,
      );
    }

    if (isBuilt(value) && value.kind === "column") {
      if (!startsCondition || !after.startsWith("."))
        throw new PgFilterError(`${where}: a column belongs at the start of a condition, directly before ".operator."`);
      text += value.text + after;
      continue;
    }

    if (isBuilt(value) && value.kind === "filter") {
      if (!startsCondition || !endsCondition)
        throw new PgFilterError(`${where}: a nested filter belongs where a whole condition may stand`);
      text += value.text + after;
      continue;
    }

    const operator = OPERATOR_BEFORE.exec(before)?.[1];
    if (!operator || !endsCondition) {
      throw new PgFilterError(
        `${where}: ${describe(value)} must come directly after an operator ("col.eq.\${value}") and directly before "," or ")". For a LIKE pattern use pgContains, pgStartsWith, pgEndsWith or pgLikeExact; for a column name use pgColumn.`,
      );
    }

    if (isBuilt(value) && value.kind === "list") {
      if (operator !== "in") throw new PgFilterError(`${where}: a list goes with "in", not "${operator}"`);
      text += value.text + after;
      continue;
    }
    if (isBuilt(value) && value.kind === "pattern") {
      if (operator !== "like" && operator !== "ilike")
        throw new PgFilterError(`${where}: a pattern goes with "like" or "ilike", not "${operator}"`);
      text += value.text + after;
      continue;
    }

    if (operator === "in") throw new PgFilterError(`${where}: "in" needs pgList(...)`);
    if (operator === "like" || operator === "ilike")
      throw new PgFilterError(`${where}: "${operator}" needs pgContains, pgStartsWith, pgEndsWith or pgLikeExact`);
    if (operator === "is" && typeof value !== "boolean")
      throw new PgFilterError(`${where}: "is" takes true or false here; write "is.null" in the template itself`);
    if (operator !== "is" && !SCALAR_OPERATOR_SET.has(operator))
      throw new PgFilterError(`${where}: unknown operator "${operator}"`);
    text += scalar(value, where) + after;
  }
  if (text.trim() === "") throw new PgFilterError("pgFilter: empty filter");
  return new PgFilter(MAKE, "filter", text);
}

function joined(filters: readonly PgFilter[], helper: string): string {
  if (!Array.isArray(filters) || filters.length === 0)
    throw new PgFilterError(`${helper}: needs at least one filter (PostgREST rejects an empty group)`);
  return filters
    .map((filter: unknown, index) => {
      if (!isBuilt(filter) || filter.kind !== "filter")
        throw new PgFilterError(`${helper}[${index}]: ${describe(filter)} is not a filter built by pgFilter`);
      return filter.text;
    })
    .join(",");
}

/** Conditions side by side: `a,b,c`. In `.or()` any may hold; inside `and(...)` all must. */
export function pgJoin(filters: readonly PgFilter[]): PgFilter {
  return new PgFilter(MAKE, "filter", joined(filters, "pgJoin"));
}

/** One condition that holds when every filter holds: `and(a,b)`. */
export function pgAnd(filters: readonly PgFilter[]): PgFilter {
  return new PgFilter(MAKE, "filter", `and(${joined(filters, "pgAnd")})`);
}

/** One condition that holds when any filter holds: `or(a,b)`. */
export function pgOr(filters: readonly PgFilter[]): PgFilter {
  return new PgFilter(MAKE, "filter", `or(${joined(filters, "pgOr")})`);
}

/**
 * The usual search: any of `columns` holds `term` somewhere, ignoring case.
 * `query.or(pgText(pgAnyColumnContains(["name", "email"], typed)))`.
 */
export function pgAnyColumnContains(columns: readonly string[], term: string): PgFilter {
  const pattern = pgContains(term);
  if (!Array.isArray(columns)) throw new PgFilterError("pgAnyColumnContains: expected an array of column names");
  return pgJoin(columns.map((column) => pgFilter`${pgColumn(column)}.ilike.${pattern}`));
}

/**
 * The text for supabase-js: `query.or(pgText(filter))`, or
 * `query.filter(column, "in", pgText(pgList(ids)))`. Only an object built by
 * this file has text to give, so this is the one door to `.or()`.
 */
export function pgText(piece: PgFilter | PgList): string {
  if (!isBuilt(piece) || (piece.kind !== "filter" && piece.kind !== "list")) {
    throw new PgFilterError(
      `pgText: expected a filter built by pgFilter or a list built by pgList, got ${describe(piece)}. A pattern or a column only has meaning inside pgFilter.`,
    );
  }
  return piece.text;
}
