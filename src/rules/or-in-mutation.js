/**
 * no-or-in-mutation: `.or(...)` in an insert, update, upsert or delete chain.
 *
 * PostgREST applies a logical-operator filter (`or=`) to a mutation's WHERE
 * clause and then again to the RETURNING projection, against the values the
 * statement has just written. So the same chain does one of two wrong things:
 *
 * - if a column named inside `or=` is not in the `.select(...)` list, the
 *   request fails with 42703 "column does not exist";
 * - if it is, the write happens and the representation comes back empty when
 *   the row no longer matches, so `.single()` or a length check reads "not
 *   found" for a row it has just changed.
 *
 * Adding a `.select()` to a working chain flips it from one to the other, so
 * the combination is reported outright. Use a plain filter instead:
 * `.or('deleted.is.null,deleted.eq.false')` is `.not('deleted', 'is', true)`.
 * Reads are not affected.
 */
import ts from 'typescript';
import { chainOf, isFromCall, isStorageFrom, lineOf, parse } from './shared.js';

const MUTATIONS = new Set(['insert', 'update', 'upsert', 'delete']);

/** `.or()` calls in a mutation chain: `{ line, table, mutation }`. */
export function orInMutation(source, filename = 'file.ts') {
  const file = parse(source, filename);
  const sites = [];
  (function visit(node) {
    if (isFromCall(node) && !isStorageFrom(node)) {
      const { calls } = chainOf(node);
      const mutation = calls.find((call) => MUTATIONS.has(call.name));
      if (mutation) {
        for (const call of calls) {
          if (call.name === 'or') {
            sites.push({ line: lineOf(file, call.call.expression.name), table: node.arguments[0].text, mutation: mutation.name });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  })(file);
  return sites;
}

export const rule = {
  id: 'no-or-in-mutation',
  description: '.or() in an insert/update/upsert/delete chain, which PostgREST also applies to the returned rows.',
  optOut: null,
  check(source, filename) {
    return orInMutation(source, filename).map((site) => ({
      line: site.line,
      message: `.or() on this ${site.mutation} of "${site.table}" is applied again to the returned rows: it fails with 42703 or returns no rows for a row it just changed. Use plain filters (.not(col, 'is', true), .eq, .in) or an RPC.`,
    }));
  },
};
