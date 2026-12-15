/**
 * upsert-conflict-target: an `.upsert(rows, { onConflict })` with no plain
 * unique index to match it.
 *
 * PostgREST turns `onConflict` into `ON CONFLICT (<columns>)` with no WHERE
 * clause. Postgres accepts that only when a plain (not partial, not on an
 * expression, not deferrable) unique index or constraint covers exactly those
 * columns; otherwise every call fails with 42P10. A partial unique index looks
 * right in a migration and still fails, and a mocked test cannot see it.
 *
 * The source tells only half the story, so this rule works in two steps:
 * `upsertConflictTargets()` finds every upsert and its (table, columns) pair,
 * and the schema check compares them with the database: either the
 * `uniqueKeys` config option (`{ table: ["a,b", ...] }`) or, in a test against
 * a real database, `UPSERT_ARBITERS_SQL` and `checkUpsertTargets()` from the
 * package root. Without `uniqueKeys` the lint rule reports nothing; with it,
 * it also reports targets built at run time, which no check can follow.
 */
import ts from 'typescript';
import { lineOf, parse } from './shared.js';


function literalValues(node, resolve, seen = new Set()) {
  if (!node || seen.has(node)) return null;
  seen.add(node);
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return literalValues(node.expression, resolve, seen);
  if (ts.isConditionalExpression(node)) {
    const a = literalValues(node.whenTrue, resolve, seen);
    const b = literalValues(node.whenFalse, resolve, seen);
    return a && b ? [...a, ...b] : null;
  }
  if (ts.isIdentifier(node)) return literalValues(resolve(node), resolve, seen);
  return null;
}

/** The `.from(<table>)` call this upsert's chain starts from, if any. */
function fromCall(upsertCall) {
  let current = upsertCall.expression.expression;
  while (current) {
    if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
      if (current.expression.name.text === 'from') return current;
      current = current.expression.expression;
    } else if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current)) {
      current = current.expression;
    } else return null;
  }
  return null;
}

export function upsertConflictTargets(source, filename = 'source.ts') {
  const file = parse(source, filename);
  const declarations = new Map();
  (function collect(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      // Lexical, name-based: a shadowed name resolves to the last declaration.
      declarations.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, collect);
  })(file);
  const resolve = (identifier) => declarations.get(identifier.text);

  const sites = [];
  (function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'upsert'
    ) {
      const options = node.arguments[1];
      const line = lineOf(file, node);
      let conflictNode = null;
      if (options && ts.isObjectLiteralExpression(options)) {
        for (const property of options.properties) {
          if (
            ts.isPropertyAssignment(property) &&
            (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) &&
            property.name.text === 'onConflict'
          )
            conflictNode = property.initializer;
        }
      }
      const hasOptions = Boolean(options);
      // No onConflict: PostgREST targets the primary key, which always works.
      if (!conflictNode && (!hasOptions || ts.isObjectLiteralExpression(options))) {
        ts.forEachChild(node, visit);
        return;
      }
      const from = fromCall(node);
      const tables = from ? literalValues(from.arguments[0], resolve) : null;
      const conflicts = conflictNode ? literalValues(conflictNode, resolve) : null;
      const resolved = tables && conflicts && conflicts.length === 1;
      sites.push({
        line,
        dynamic: !resolved,
        tables: tables ?? [],
        columns: resolved
          ? conflicts[0]
              .split(',')
              .map((column) => column.trim())
              .filter(Boolean)
          : [],
      });
    }
    ts.forEachChild(node, visit);
  })(file);
  return sites;
}


/** `table:col_a,col_b` with the columns sorted. */
export const arbiterKey = (table, columns) => `${table}:${[...columns].map((c) => c.trim()).sort().join(',')}`;

export const rule = {
  id: 'upsert-conflict-target',
  description: 'An upsert whose onConflict columns have no plain unique index (fails with 42P10).',
  optOut: 'upsert-target-ok',
  check(source, filename, options = {}) {
    const lines = source.split('\n');
    const marker = /upsert-target-ok:\s*\S/;
    const ok = (line) => marker.test(lines[line - 1] ?? '') || marker.test(lines[line - 2] ?? '');
    const keys = options.uniqueKeys
      ? new Set(Object.entries(options.uniqueKeys).flatMap(([table, list]) => list.map((cols) => arbiterKey(table, cols.split(',')))))
      : null;
    const findings = [];
    for (const site of upsertConflictTargets(source, filename)) {
      if (ok(site.line)) continue;
      if (site.dynamic) {
        if (keys) {
          findings.push({ line: site.line, message: 'The table or onConflict columns of this upsert are built at run time, so no check can match them to a unique index. Use string literals, or add "upsert-target-ok: <reason>".' });
        }
        continue;
      }
      if (!keys) continue;
      for (const table of site.tables) {
        if (!keys.has(arbiterKey(table, site.columns))) {
          findings.push({ line: site.line, message: `No plain unique index on "${table}" (${site.columns.join(', ')}): this upsert fails with 42P10. A partial or expression index does not count.` });
        }
      }
    }
    return findings;
  },
};
