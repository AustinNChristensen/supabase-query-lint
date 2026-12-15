/**
 * The schema half of `upsert-conflict-target`: which (table, columns) pairs a
 * real database can use as an ON CONFLICT arbiter. Run `UPSERT_ARBITERS_SQL`
 * with your own client in a test against the real schema (for example the
 * local Supabase stack), then pass its rows to `checkUpsertTargets`.
 *
 *     const { rows } = await pg.query(UPSERT_ARBITERS_SQL, ['public']);
 *     const problems = checkUpsertTargets(findUpsertTargets(['src']), rows.map((r) => r.arbiter));
 *     expect(problems).toEqual([]);
 */
import { readFileSync } from 'node:fs';
import { arbiterKey, upsertConflictTargets } from './rules/upsert-conflict-target.js';
import { sourceFiles } from './files.js';

/**
 * Every plain unique index or constraint in schema `$1`, as `table:col_a,col_b`
 * (columns sorted). Partial, expression and deferrable ones are left out:
 * Postgres cannot infer them from a bare ON CONFLICT (columns).
 */
export const UPSERT_ARBITERS_SQL = `
SELECT c.relname || ':' || (
  SELECT string_agg(a.attname, ',' ORDER BY a.attname)
  FROM unnest(i.indkey) AS k(attnum)
  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
) AS arbiter
FROM pg_index i
JOIN pg_class c ON c.oid = i.indrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid
WHERE n.nspname = $1
  AND i.indisunique
  AND i.indpred IS NULL
  AND i.indexprs IS NULL
  AND coalesce(con.condeferrable, false) = false`;

/** Every upsert with an `onConflict` under `paths`: `{ file, line, dynamic, tables, columns }`. */
export function findUpsertTargets(paths, { cwd = process.cwd(), ignore } = {}) {
  return sourceFiles(paths, { cwd, ignore }).flatMap((file) =>
    upsertConflictTargets(readFileSync(file.absolute, 'utf8'), file.relative).map((site) => ({ file: file.relative, ...site })),
  );
}

/**
 * The upserts that no arbiter in `arbiters` (rows of `UPSERT_ARBITERS_SQL`)
 * covers, and the ones whose target is built at run time.
 */
export function checkUpsertTargets(sites, arbiters) {
  const usable = new Set(arbiters);
  const problems = [];
  for (const site of sites) {
    const where = `${site.file ?? 'file'}:${site.line}`;
    if (site.dynamic) {
      problems.push(`${where}: target built at run time; use string literals so it can be checked`);
      continue;
    }
    for (const table of site.tables) {
      if (!usable.has(arbiterKey(table, site.columns))) {
        problems.push(`${where}: no plain unique index on ${table} (${site.columns.join(', ')})`);
      }
    }
  }
  return problems;
}
