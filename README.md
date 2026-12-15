# supabase-query-lint

Finds the Supabase query mistakes that tests with a mocked client cannot see, and ships `pgFilter`, a safe way to build PostgREST filter text.

A mocked Supabase client returns whatever the test told it to. It never cuts a result at 1,000 rows, never rejects an `onConflict` it has no index for, and never tells you a query reached another tenant's rows. These rules read your source code (no database connection, no type information needed) and report those shapes before they reach production.

| Rule | What it reports |
| --- | --- |
| `no-unsafe-filter-text` | `.or()`, `.filter()` or `.not()` text written by hand around a value. A search term like `x,ssn.like.*` becomes a second condition. Use `pgFilter`. |
| `require-tenant-filter` | A read, update or delete of a multi-tenant table that never filters by the tenant column. With the service-role key, that filter is the only thing that keeps tenants apart. |
| `no-discarded-error` | `const { data } = await db.from(...)` with no `error`, or a bare `await db.from(...).insert(...)`. supabase-js does not throw, so a failed query reads as "no rows". |
| `no-or-in-mutation` | `.or()` in an update/delete/insert/upsert chain. PostgREST applies it to the returned rows too: the call fails with 42703, or returns nothing for a row it just changed. |
| `no-unbounded-read` | A list read with no `.range()`, `.limit()`, `.single()` or primary-key filter. PostgREST stops at `max_rows` (1,000) and says nothing. Also `.limit(5000)`, which still returns 1,000. |
| `no-query-in-loop` | A query inside a `for` loop or a `.map()` / `.forEach()` callback (N+1). Paging with `.range()` and batching with `.in(col, ids)` are fine. |
| `no-same-table-fan-out` | One function that sends the same statement (verb + table) five or more times, even concurrently. Sentry reports this as an N+1. |
| `upsert-conflict-target` | An `upsert(..., { onConflict })` with no plain unique index on those columns. A partial unique index does not count, and every call fails with 42P10. |

## Install

```sh
npm install --save-dev supabase-query-lint
```

Node 20.11 or later. The rules parse code with the TypeScript 5 compiler, which comes with the package, so they work the same whatever TypeScript version your project uses.

## Run it

```sh
npx supabase-query-lint src
```

```
src/app/api/search/route.ts
    14  error  .or(): a template with ${} writes filter syntax around a value: use pgText(pgFilter`...`)  [no-unsafe-filter-text]
    22  error  This read of "invoices" has no limit: past 1000 rows PostgREST returns the first 1000 and says nothing. Page with .range(), add .limit(), or add "row-cap-ok: <reason>".  [no-unbounded-read]
```

Exit code 0 means no findings, 1 means findings, and 2 means a usage or config error. `--format github` prints workflow annotations and `--format json` prints the findings as JSON.

### Adopting it on an existing code base

```sh
npx supabase-query-lint --update-baseline   # record today's counts per file and rule
npx supabase-query-lint --baseline          # in CI: fail only where a count goes up
```

The baseline counts findings per file and rule. A run fails when a count goes up, and it tells you when a count went down so you can lower the baseline. Add `--strict` to fail until you do, so the baseline only ever goes down.

## Configure

`supabase-query-lint.config.json` in the project root:

```jsonc
{
  "include": ["src"],
  "ignore": ["**/*.test.ts"],
  "rules": { "no-same-table-fan-out": "warn", "no-query-in-loop": "error" },

  // require-tenant-filter is off until you name the column.
  "tenantColumn": "org_id",
  "typesFile": "src/types/database.types.ts",   // or "tenantTables": ["projects", "invoices"]

  "maxRows": 1000,          // your PostgREST max_rows
  "primaryKey": "id",
  "fanOutThreshold": 5,

  // Your own file that re-exports pgFilter/pgText, and import aliases, so
  // constants imported from other files can be followed.
  "filterModules": ["supabase-query-lint/filter", "@/lib/filter"],
  "paths": { "@/": "src/" },

  // Enables upsert-conflict-target in lint mode (see below for the database check).
  "uniqueKeys": { "invoices": ["org_id,number"] }
}
```

With `typesFile`, the tenant tables are every table and view in your generated `database.types.ts` whose `Row` has the tenant column.

### Opting out of one query

When a query is right as it is, say why on its line or the line above:

```ts
// tenant-filter-ok: nightly job over every tenant
const { data, error } = await db.from('invoices').select('id').eq('status', 'queued').limit(500);
```

| Rule | Comment |
| --- | --- |
| `require-tenant-filter` | `// tenant-filter-ok: <reason>` |
| `no-unbounded-read` | `// row-cap-ok: <reason>` |
| `no-query-in-loop`, `no-same-table-fan-out` | `// n+1-ok: <reason>` |
| `upsert-conflict-target` | `// upsert-target-ok: <reason>` |

A comment with no reason does not count. `no-unsafe-filter-text`, `no-discarded-error` and `no-or-in-mutation` have no opt-out, because there is always a safe way to write the query.

## ESLint

```js
// eslint.config.js
import supabaseQueryLint from 'supabase-query-lint/eslint';

export default [
  supabaseQueryLint.configs.recommended,
  {
    settings: {
      'supabase-query-lint': { tenantColumn: 'org_id', typesFile: 'src/types/database.types.ts' },
    },
  },
];
```

The plugin works with any parser and needs no type information. `eslint-disable` comments work as usual.

## pgFilter: filter text a value cannot break out of

supabase-js sends `.or()` text to PostgREST as a small language. `,` separates conditions and every condition names its own column, so a value pasted into that text can add conditions of its own:

```ts
db.from('users').select('id').or(`name.ilike.%${term}%,email.ilike.%${term}%`);
// term = "x,ssn.like.123*"  ->  also searches the ssn column
```

Escaping `%` and `_` does not fix this. `pgFilter` does, because the template's own text is the syntax and every `${}` is one value:

```ts
import { pgFilter, pgText, pgContains, pgList, pgAnyColumnContains } from 'supabase-query-lint/filter';

db.from('users').select('id').or(pgText(pgAnyColumnContains(['name', 'email'], term)));
db.from('users').select('id').or(pgText(pgFilter`status.eq.${status},id.in.${pgList(ids)}`));
db.from('users').select('id').or(pgText(pgFilter`name.ilike.${pgContains(term)},archived.is.${false}`));
```

- A value goes directly after an operator (`col.eq.${v}`). Strings are quoted when they need to be, and numbers, booleans, bigints and dates are written exactly.
- `pgList` builds the list for `in`. `pgContains`, `pgStartsWith`, `pgEndsWith` and `pgLikeExact` build LIKE patterns that match the text literally. `pgColumn` checks a column name taken from a variable.
- `pgAnd`, `pgOr` and `pgJoin` combine filters.
- Anything placed where it does not belong throws a `PgFilterError`, for example `%${v}%`, a list after `eq`, or an object it did not build. `no-unsafe-filter-text` reports most of these before the code runs.
- `pgText` only hands out text for objects `pgFilter` built, so a plain string can never reach `.or()` as syntax.

`supabase-query-lint/filter` imports nothing and runs in the browser, Node, Deno and edge runtimes.

## Checking upserts against the real schema

`upsert-conflict-target` needs to know your unique indexes. In a test that runs against a real database (for example the local Supabase stack), ask Postgres directly:

```ts
import { UPSERT_ARBITERS_SQL, checkUpsertTargets, findUpsertTargets } from 'supabase-query-lint';

const { rows } = await pg.query(UPSERT_ARBITERS_SQL, ['public']);
const problems = checkUpsertTargets(findUpsertTargets(['src']), rows.map((r) => r.arbiter));
expect(problems).toEqual([]);
```

`npx supabase-query-lint --upserts` prints every upsert's table and `onConflict` columns as JSON.

## Limits

The rules are static and lexical. They follow a query through variables, ternaries, helpers that hand the query back, and builder functions in the same file. They do not follow a query into another file, a table name held in a variable, or a condition added on only one branch. They catch most of these mistakes cheaply, but they don't prove a query is correct. A test against a real database is still the proof.

## API

```ts
import { lintSource, lintFiles, loadConfig, rules } from 'supabase-query-lint';

lintSource(code, 'file.ts', { rules: { 'no-query-in-loop': 'error' }, tenantColumn: 'org_id', tenantTables: new Set(['invoices']) });
```

Each rule is also exported as a function that returns its sites, for example `unboundedReads`, `queriesInLoops`, `queriesWithoutTenantFilter`, `unsafeFilterText`, `discardedErrors`, `orInMutation`, `sameTableFanOut` and `upsertConflictTargets`.

## License

MIT
