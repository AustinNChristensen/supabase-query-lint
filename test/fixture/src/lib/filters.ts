import { pgFilter, pgText } from "supabase-query-lint/filter";
export const NOT_DELETED = "deleted.is.null,deleted.eq.false";
export const OWN = pgText(pgFilter`org_id.eq.${1}`);
export { NOT_DELETED as ALSO_NOT_DELETED };
