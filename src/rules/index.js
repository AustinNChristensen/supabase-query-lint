import { rule as noQueryInLoop } from './query-in-loop.js';
import { rule as noSameTableFanOut } from './same-table-fan-out.js';
import { rule as noDiscardedError } from './discarded-error.js';
import { rule as noUnboundedRead } from './unbounded-read.js';
import { rule as requireTenantFilter } from './tenant-filter.js';
import { rule as noUnsafeFilterText } from './unsafe-filter-text.js';
import { rule as noOrInMutation } from './or-in-mutation.js';
import { rule as upsertConflictTarget } from './upsert-conflict-target.js';

/** Every rule, in report order. */
export const rules = [
  noUnsafeFilterText,
  requireTenantFilter,
  noDiscardedError,
  noOrInMutation,
  noUnboundedRead,
  noQueryInLoop,
  noSameTableFanOut,
  upsertConflictTarget,
];

export const ruleIds = rules.map((rule) => rule.id);

/**
 * Rules on by default. `require-tenant-filter` and `upsert-conflict-target`
 * need configuration (a tenant column, the unique keys) and report nothing
 * without it, so they are on too: they wake up once configured.
 */
export const defaultRules = Object.fromEntries(ruleIds.map((id) => [id, 'error']));
