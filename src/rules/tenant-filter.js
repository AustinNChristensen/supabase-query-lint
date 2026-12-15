/**
 * require-tenant-filter: a query on a multi-tenant table that never names the tenant.
 *
 * Code that talks to the database with the service-role key bypasses row-level
 * security, so the filter a query carries is the only thing that keeps one
 * tenant's rows from another's. A read, update or delete of a table that has
 * the tenant column (for example `org_id`) and no condition on it reaches
 * every tenant's rows that match the rest of the query. Often the id it
 * filters by was checked a moment earlier by a query that did name the
 * tenant; that check lives in another statement, and the next edit can remove
 * it without anyone noticing.
 *
 * Counts as naming the tenant: `.eq(col, x)`, `.in(col, ids)`, `.is(col, null)`,
 * `.match({ col })`, `.filter(col, 'eq' | 'in' | 'is', x)`, or an `.or(...)`
 * whose text holds `col.eq.`, `col.in.` or `col.is.` (also through a `const`
 * in the same file). `.neq` and `.not` do not count: they read the other
 * tenants. The condition may sit on the chain, on a later use of the variable
 * the chain was assigned to, or on every call of the in-file builder that
 * returns it. `insert` and `upsert` are not checked: their rows carry the
 * tenant themselves.
 *
 * Off until configured: set `tenantColumn` and either `tenantTables` or
 * `typesFile` (the generated `database.types.ts`, from which every table and
 * view whose row has the column is read).
 *
 * Opt out with `tenant-filter-ok: <reason>` (a job over every tenant, a lookup
 * that finds the tenant from the row) on the line of the query or the line above.
 */
import ts from 'typescript';
import {
  chainOf,
  isFromCall,
  isReference,
  isStorageFrom,
  lineOf,
  makeFlow,
  optOutMarker,
  optedOut,
  parse,
  propertyNameText,
} from './shared.js';

export const OPT_OUT = 'tenant-filter-ok';
const MARKER = optOutMarker(OPT_OUT);
const WRITE_METHODS = new Set(['insert', 'update', 'upsert', 'delete']);
const TENANT_OPERATORS = new Set(['eq', 'in', 'is']);

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Tables and views in generated Supabase types (`database.types.ts`) whose `Row` has `column`. */
export function tablesWithColumn(typesSource, column) {
  const file = ts.createSourceFile('database.types.ts', typesSource, ts.ScriptTarget.Latest, true);
  const tables = new Set();
  (function visit(node) {
    if (ts.isPropertySignature(node) && node.type && ts.isTypeLiteralNode(node.type)) {
      const row = node.type.members.find((m) => ts.isPropertySignature(m) && propertyNameText(m.name) === 'Row');
      if (row && row.type && ts.isTypeLiteralNode(row.type)) {
        const has = row.type.members.some((m) => ts.isPropertySignature(m) && propertyNameText(m.name) === column);
        const name = propertyNameText(node.name);
        if (has && name) tables.add(name);
      }
    }
    ts.forEachChild(node, visit);
  })(file);
  return tables;
}

/** Queries on tenant tables that never name the tenant: `{ line, table, operation }`. */
export function queriesWithoutTenantFilter(source, filename = 'file.ts', { column, tables }) {
  if (!column || !tables || tables.size === 0) return [];
  const file = parse(source, filename);
  const lines = source.split('\n');
  const inFilterText = new RegExp(`(?:^|[^A-Za-z0-9_.])${escape(column)}\\.(?:eq|in|is)\\.`);

  // `const own = pgFilter`org_id.eq.${id},...``, so `.or(pgText(own))` can be read.
  const constantText = new Map();
  (function collect(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      node.parent &&
      ts.isVariableDeclarationList(node.parent) &&
      (node.parent.flags & ts.NodeFlags.Const) !== 0
    ) {
      // Two constants of one name in different functions: keep neither.
      constantText.set(node.name.text, constantText.has(node.name.text) ? null : node.initializer.getText(file));
    }
    ts.forEachChild(node, collect);
  })(file);

  function filterTextNamesTenant(node) {
    if (!node) return false;
    if (inFilterText.test(node.getText(file))) return true;
    let found = false;
    (function visit(inner) {
      if (found) return;
      if (ts.isIdentifier(inner) && isReference(inner)) {
        const text = constantText.get(inner.text);
        if (text && inFilterText.test(text)) found = true;
      }
      ts.forEachChild(inner, visit);
    })(node);
    return found;
  }

  const isColumn = (node) => Boolean(node) && ts.isStringLiteralLike(node) && node.text === column;

  function namesTenant({ name, call }) {
    const [first, second] = call.arguments;
    if (TENANT_OPERATORS.has(name)) return isColumn(first);
    if (name === 'filter') {
      return isColumn(first) && Boolean(second) && ts.isStringLiteralLike(second) && TENANT_OPERATORS.has(second.text);
    }
    if (name === 'match') {
      return (
        Boolean(first) &&
        ts.isObjectLiteralExpression(first) &&
        first.properties.some(
          (p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && propertyNameText(p.name) === column,
        )
      );
    }
    if (name === 'or') return filterTextNamesTenant(first);
    return false;
  }

  const resolve = makeFlow(file, {
    test: (calls) => calls.some(namesTenant),
    none: false,
    best: true,
    pickVariable: (results) => results.some(Boolean),
    pickBuilder: (results) => results.every(Boolean),
  });

  const sites = [];
  (function visit(node) {
    if (isFromCall(node) && tables.has(node.arguments[0].text) && !isStorageFrom(node)) {
      const names = chainOf(node).calls.map((call) => call.name);
      const operation =
        ['update', 'delete'].find((m) => names.includes(m)) ??
        (names.includes('select') && !names.some((m) => WRITE_METHODS.has(m)) ? 'select' : null);
      if (operation && !resolve(node)) {
        const line = lineOf(file, node);
        if (!optedOut(lines, line, MARKER)) sites.push({ line, table: node.arguments[0].text, operation });
      }
    }
    ts.forEachChild(node, visit);
  })(file);
  return sites;
}

export const rule = {
  id: 'require-tenant-filter',
  description: 'A read, update or delete of a tenant-owned table that never filters by the tenant column.',
  optOut: OPT_OUT,
  check(source, filename, options = {}) {
    const column = options.tenantColumn;
    const tables = options.tenantTables instanceof Set ? options.tenantTables : new Set(options.tenantTables ?? []);
    return queriesWithoutTenantFilter(source, filename, { column, tables }).map((site) => ({
      line: site.line,
      message: `This ${site.operation} on "${site.table}" never filters by ${column}, so it can reach every tenant's rows. Add .eq('${column}', ...) or add "${OPT_OUT}: <reason>".`,
    }));
  },
};
