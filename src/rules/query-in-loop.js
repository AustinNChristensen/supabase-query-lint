/**
 * no-query-in-loop: a Supabase query sent once per item of a collection (N+1).
 *
 * A site is a `.from('<table>')` or `.rpc('<fn>')` call that sits, lexically,
 * inside the body of a `for` / `for...of` / `for...in` / `while` / `do` loop,
 * or inside a callback passed to `.map` / `.forEach` / `.flatMap` / `.filter`
 * / `.reduce` / `.some` / `.every` / `.find`. Each one is a round trip to the
 * database, so a list of 50 items costs 50 round trips.
 *
 * Paging and batching are not N+1s: a loop whose chain calls `.range(` reads
 * the next window of one result set, and one whose chain filters with
 * `.in(col, <computed ids>)` reads a batch per query. Both are skipped.
 *
 * Opt out with `n+1-ok: <reason>` on the line of the query or the line above.
 *
 * Static and lexical: a helper that queries, called from a loop in another
 * function, is not seen.
 */
import ts from 'typescript';
import { chainOf, isQueryCall, lineOf, optOutMarker, optedOut, parse } from './shared.js';

export const OPT_OUT = 'n+1-ok';
const MARKER = optOutMarker(OPT_OUT);

const LOOP_CALLBACK_METHODS = new Set(['map', 'forEach', 'flatMap', 'filter', 'reduce', 'some', 'every', 'find']);

function loopKind(node, child) {
  if (
    (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) ||
      ts.isWhileStatement(node) || ts.isDoStatement(node)) &&
    node.statement === child
  ) {
    return 'loop';
  }
  if (ts.isFunctionLike(node) && node.parent && ts.isCallExpression(node.parent)) {
    const call = node.parent;
    if (call.arguments.includes(node) && ts.isPropertyAccessExpression(call.expression)) {
      const method = call.expression.name.text;
      if (LOOP_CALLBACK_METHODS.has(method)) return `.${method}()`;
    }
  }
  return null;
}

/** Every per-item query in one file: `{ line, table, kind }`. */
export function queriesInLoops(source, filename = 'file.ts') {
  const file = parse(source, filename);
  const lines = source.split('\n');
  const sites = [];
  (function visit(node) {
    if (isQueryCall(node, { withRpc: true })) {
      const { calls } = chainOf(node);
      const pages = calls.some((call) => call.name === 'range');
      // `.in(col, ids)` with a computed list reads a batch in one query. A
      // literal list (`.in('status', ['a', 'b'])`) is just a filter.
      const batches = calls.some(
        ({ name, call }) =>
          name === 'in' && call.arguments[1] !== undefined && !ts.isArrayLiteralExpression(call.arguments[1]),
      );
      let child = node;
      let kind = null;
      for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
        kind = loopKind(parent, child);
        if (kind) break;
      }
      if (kind && !(kind === 'loop' && (pages || batches))) {
        const line = lineOf(file, node);
        if (!optedOut(lines, line, MARKER)) sites.push({ line, table: node.arguments[0].text, kind });
      }
    }
    ts.forEachChild(node, visit);
  })(file);
  return sites;
}

export const rule = {
  id: 'no-query-in-loop',
  description: 'A Supabase query sent once per item of a loop or array callback (N+1).',
  optOut: OPT_OUT,
  check(source, filename) {
    return queriesInLoops(source, filename).map((site) => ({
      line: site.line,
      message: `"${site.table}" is queried once per item (inside ${site.kind}). Read the batch once with .in(col, ids), an embed or an RPC, or add "${OPT_OUT}: <reason>".`,
    }));
  },
};
