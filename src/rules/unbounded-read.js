/**
 * no-unbounded-read: a Supabase list read that never says how many rows it expects.
 *
 * PostgREST answers every read with at most `max_rows` rows (1,000 on
 * Supabase by default) and says nothing when it cut the answer short. A read
 * that neither pages nor limits is right until the table grows past the cap,
 * and silently wrong afterwards: totals come out low, "not found" rows get
 * created twice, filters lose matches.
 *
 * A site is a `.from('<table>')...select(...)` chain that is not a write, does
 * not ask for the count only (`select(..., { head: true })`), and is never
 * given a bound: `.range(`, `.limit(`, `.single()`, `.maybeSingle()`, or a
 * lookup by primary key (`.eq('id', x)`, `.in('id', ids)`). The bound may sit
 * on the chain, on a later use of the variable the chain was assigned to, or
 * on every call of the in-file builder function that returns it.
 *
 * A literal bound above the cap (`.limit(5000)`, `.range(0, 9999)`) is
 * reported too: PostgREST still returns `max_rows` rows.
 *
 * Opt out with `row-cap-ok: <reason>` on the line of the query or the line above.
 */
import ts from 'typescript';
import { chainOf, isFromCall, isStorageFrom, lineOf, makeFlow, optOutMarker, optedOut, parse } from './shared.js';

export const OPT_OUT = 'row-cap-ok';
const MARKER = optOutMarker(OPT_OUT);
/** Supabase's default `max_rows`. */
export const DEFAULT_MAX_ROWS = 1000;

const WRITE_METHODS = new Set(['insert', 'update', 'upsert', 'delete']);
const RANK = { none: 0, over: 1, bounded: 2 };

function asksForCountOnly(calls) {
  return calls.some(({ name, call }) => {
    if (name !== 'select') return false;
    const options = call.arguments[1];
    if (!options || !ts.isObjectLiteralExpression(options)) return false;
    return options.properties.some(
      (property) =>
        ts.isPropertyAssignment(property) &&
        (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) &&
        property.name.text === 'head' &&
        property.initializer.kind === ts.SyntaxKind.TrueKeyword,
    );
  });
}

/** Unbounded list reads in one file: `{ line, table, reason }`. */
export function unboundedReads(source, filename = 'file.ts', { maxRows = DEFAULT_MAX_ROWS, primaryKey = 'id' } = {}) {
  const file = parse(source, filename);
  const lines = source.split('\n');

  // `const MAX = 5000` style constants, so `.limit(MAX)` is read as a number.
  const constants = new Map();
  (function collect(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isNumericLiteral(node.initializer) &&
      node.parent &&
      ts.isVariableDeclarationList(node.parent) &&
      (node.parent.flags & ts.NodeFlags.Const) !== 0
    ) {
      constants.set(node.name.text, Number(node.initializer.text.replace(/_/g, '')));
    }
    ts.forEachChild(node, collect);
  })(file);

  const numeric = (node) => {
    if (!node) return null;
    if (ts.isNumericLiteral(node)) return Number(node.text.replace(/_/g, ''));
    if (ts.isIdentifier(node) && constants.has(node.text)) return constants.get(node.text);
    return null;
  };

  function overCap(name, call) {
    if (name === 'limit') {
      const count = numeric(call.arguments[0]);
      return count !== null && count > maxRows;
    }
    const from = numeric(call.arguments[0]);
    const to = numeric(call.arguments[1]);
    return from !== null && to !== null && to - from + 1 > maxRows;
  }

  function boundOf(calls) {
    let over = false;
    for (const { name, call } of calls) {
      if (name === 'single' || name === 'maybeSingle') return 'bounded';
      if ((name === 'eq' || name === 'in') && call.arguments[0] && ts.isStringLiteralLike(call.arguments[0]) && call.arguments[0].text === primaryKey) {
        return 'bounded';
      }
      if (name === 'limit' || name === 'range') {
        if (!overCap(name, call)) return 'bounded';
        over = true;
      }
    }
    return over ? 'over' : 'none';
  }

  const best = (results) => results.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'none');
  const resolve = makeFlow(file, {
    test: boundOf,
    none: 'none',
    best: 'bounded',
    pickVariable: best,
    pickBuilder: (results) =>
      results.every((r) => r === 'bounded') ? 'bounded' : results.includes('none') ? 'none' : 'over',
  });

  const sites = [];
  (function visit(node) {
    if (isFromCall(node) && !isStorageFrom(node)) {
      const { calls } = chainOf(node);
      const names = new Set(calls.map((call) => call.name));
      const isRead = names.has('select') && ![...names].some((name) => WRITE_METHODS.has(name));
      if (isRead && !asksForCountOnly(calls)) {
        const bound = resolve(node);
        const line = lineOf(file, node);
        if (bound !== 'bounded' && !optedOut(lines, line, MARKER)) {
          sites.push({ line, table: node.arguments[0].text, reason: bound === 'over' ? `limit above ${maxRows}` : 'no limit' });
        }
      }
    }
    ts.forEachChild(node, visit);
  })(file);
  return sites;
}

export const rule = {
  id: 'no-unbounded-read',
  description: 'A list read with no limit, which PostgREST silently cuts at max_rows (1,000 by default).',
  optOut: OPT_OUT,
  check(source, filename, options = {}) {
    const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
    return unboundedReads(source, filename, { maxRows, primaryKey: options.primaryKey ?? 'id' }).map((site) => ({
      line: site.line,
      message:
        site.reason === 'no limit'
          ? `This read of "${site.table}" has no limit: past ${maxRows} rows PostgREST returns the first ${maxRows} and says nothing. Page with .range(), add .limit(), or add "${OPT_OUT}: <reason>".`
          : `This read of "${site.table}" asks for more than ${maxRows} rows; PostgREST still returns ${maxRows}. Page with .range().`,
    }));
  },
};
