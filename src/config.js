import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { defaultRules, ruleIds } from './rules/index.js';
import { tablesWithColumn } from './rules/tenant-filter.js';
import { PACKAGE_NAME } from './name.js';

export const CONFIG_FILE = `${PACKAGE_NAME}.config.json`;
export const DEFAULT_BASELINE_FILE = `${PACKAGE_NAME}.baseline.json`;

/**
 * Configuration, as written in `supabase-query-lint.config.json`:
 *
 *   {
 *     "include": ["src"],                       // files or folders to scan
 *     "ignore": ["src/**\/*.test.ts"],          // globs relative to the config file
 *     "rules": { "no-query-in-loop": "error", "no-same-table-fan-out": "off" },
 *     "maxRows": 1000,                          // PostgREST max_rows
 *     "primaryKey": "id",
 *     "fanOutThreshold": 5,
 *     "tenantColumn": "org_id",
 *     "tenantTables": ["projects", "invoices"], // or:
 *     "typesFile": "src/types/database.types.ts",
 *     "filterModules": ["supabase-query-lint/filter", "@/lib/filter"],
 *     "paths": { "@/": "src/" },                // import aliases, for following constants across files
 *     "uniqueKeys": { "invoices": ["org_id,number"] },
 *     "baseline": "supabase-query-lint.baseline.json"
 *   }
 */
export function normalizeConfig(raw = {}, root = process.cwd()) {
  const rules = { ...defaultRules };
  for (const [id, level] of Object.entries(raw.rules ?? {})) {
    if (!ruleIds.includes(id)) throw new Error(`Unknown rule "${id}". Rules: ${ruleIds.join(', ')}`);
    if (!['error', 'warn', 'off'].includes(level)) throw new Error(`Rule "${id}": level must be "error", "warn" or "off"`);
    rules[id] = level;
  }
  let tenantTables = raw.tenantTables ? new Set(raw.tenantTables) : null;
  if (raw.tenantColumn && !tenantTables && raw.typesFile) {
    tenantTables = tablesWithColumn(readFileSync(path.resolve(root, raw.typesFile), 'utf8'), raw.tenantColumn);
  }
  if (raw.tenantColumn && !tenantTables) {
    throw new Error('tenantColumn needs tenantTables or typesFile, so the rule knows which tables carry it');
  }
  return {
    root,
    include: raw.include ?? ['.'],
    ignore: raw.ignore ?? [],
    rules,
    maxRows: raw.maxRows,
    primaryKey: raw.primaryKey,
    fanOutThreshold: raw.fanOutThreshold,
    tenantColumn: raw.tenantColumn,
    tenantTables: tenantTables ?? new Set(),
    filterModules: raw.filterModules,
    paths: raw.paths ?? {},
    uniqueKeys: raw.uniqueKeys,
    baseline: raw.baseline ?? DEFAULT_BASELINE_FILE,
  };
}

/** Reads `<root>/supabase-query-lint.config.json` (or `file`), if present. */
export function loadConfig({ root = process.cwd(), file } = {}) {
  const configPath = path.resolve(root, file ?? CONFIG_FILE);
  if (!existsSync(configPath)) {
    if (file) throw new Error(`Config file not found: ${configPath}`);
    return normalizeConfig({}, root);
  }
  return normalizeConfig(JSON.parse(readFileSync(configPath, 'utf8')), path.dirname(configPath));
}
