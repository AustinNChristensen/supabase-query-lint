import { describe, expect, it } from "vitest";
import { queriesWithoutTenantFilter, tablesWithColumn } from "../src/rules/tenant-filter.js";

const TABLES = new Set(["invoices", "customers", "projects", "payments", "export_jobs"]);

const sites = (source: string, tables: Set<string> = TABLES) =>
  queriesWithoutTenantFilter(source, "file.ts", { column: "org_id", tables }).map(
    (site: { table: string; operation: string }) => `${site.operation} ${site.table}`,
  );

describe("Supabase tenant-filter scanner", () => {
  it("flags reads that trust an id from the request", () => {
    const source = `
      // Every tenant's invoices from one import.
      const { data: invoicess, error } = await supabase
        .from('invoices')
        .select('id, amount, customers (first_name, last_name, email)', { count: 'exact' })
        .eq('import_id', importId)
        .limit(100);
      // The customer named in the request body, by id alone.
      const { data: customer, error: customerError } = await client
        .from('customers')
        .select('id, customer_name, entity_type')
        .eq('id', command.input.customer_id)
        .maybeSingle();
    `;
    expect(sites(source)).toEqual(["select invoices", "select customers"]);
  });

  it("accepts each way of naming the tenant", () => {
    const source = `
      await supabase.from('invoices').select('id').eq('org_id', orgId).eq('import_id', importId);
      await supabase.from('invoices').select('id').eq('id', id).in('org_id', orgIds);
      await supabase.from('customers').select('id').is('org_id', null);
      await supabase.from('customers').select('id').match({ id: customerId, org_id: orgId });
      await supabase.from('customers').select('id').match({ id, org_id });
      await supabase.from('customers').select('id').filter('org_id', 'eq', orgId);
      await supabase.from('customers').select('id').or(\`org_id.eq.\${orgId},org_id.is.null\`);
      await supabase.from('customers').select('id').or(pgText(pgFilter\`and(email.ilike.\${term},org_id.in.\${pgList(ids)})\`));
      await supabase.from('invoices').update({ notes }).eq('id', id).eq('org_id', orgId);
      await supabase.from('invoices').delete().eq('org_id', orgId).eq('id', id);
    `;
    expect(sites(source)).toEqual([]);
  });

  it("does not take a condition that reads the other tenants for the filter", () => {
    const source = `
      await supabase.from('customers').select('id').in('id', ids).neq('org_id', orgId);
      await supabase.from('customers').select('id').not('org_id', 'is', null);
      await supabase.from('customers').select('id').filter('org_id', 'neq', orgId);
      await supabase.from('customers').select('id').or('other_org_id.eq.5,email.is.null');
      await supabase.from('customers').select('id, org_id').eq('customers.org_id', orgId);
      await supabase.from('invoices').select('org_id').order('org_id');
    `;
    expect(sites(source)).toEqual([
      "select customers",
      "select customers",
      "select customers",
      "select customers",
      "select customers",
      "select invoices",
    ]);
  });

  it("checks reads, updates and deletes, and leaves inserts and upserts alone", () => {
    const source = `
      await supabase.from('invoices').select('id', { count: 'exact', head: true }).eq('customer_id', customerId);
      await supabase.from('invoices').update({ status }).eq('id', id).select('id');
      await supabase.from('invoices').delete().eq('id', id);
      await supabase.from('invoices').insert(rows).select('id');
      await supabase.from('invoices').upsert(rows, { onConflict: 'org_id,external_id' }).select('id');
    `;
    expect(sites(source)).toEqual(["select invoices", "update invoices", "delete invoices"]);
  });

  it("looks only at tables that have the tenant column", () => {
    const source = `
      await supabase.from('users').select('id').eq('id', userId);
      await supabase.from('orgs').select('name').eq('id', orgId);
      await supabase.storage.from('customers').remove(paths);
      await supabase.storage.from('invoices').update(path, file);
      const copy = Array.from(rows);
      await supabase.from(tableName).select('id').eq('id', id);
    `;
    expect(sites(source)).toEqual([]);
  });

  it("follows the query to the variable that gets the filter later", () => {
    const filtered = `
      let query = supabase.from('invoices').select(fields, { count: 'exact' });
      if (search) query = query.ilike('customer_name', pattern);
      query = query.eq('org_id', orgId);
      const { data, count } = await query.order('issued_on').range(from, to);
    `;
    const bare = `
      let query = supabase.from('invoices').select(fields);
      if (search) query = query.ilike('customer_name', pattern);
      const { data } = await query.order('issued_on').range(from, to);
    `;
    expect(sites(filtered)).toEqual([]);
    expect(sites(bare)).toEqual(["select invoices"]);
  });

  it("follows a builder to its calls, through filter helpers and conditionals", () => {
    const everyCall = `
      const base = () => applyStatus(client.from('invoices').select('amount::text,status'), PAID);
      const total = await sumPaged((from, to) =>
        (excludeCredited ? base().is('credit_note_id', null) : base()).eq('org_id', orgId).range(from, to),
      );
    `;
    const oneBareCall = `
      const build = () => supabase.from('invoices').select('id');
      const own = await build().eq('org_id', orgId);
      const everything = await build().limit(10);
    `;
    const exported = `
      export function invoicesOfCustomer(customerId) {
        return supabase.from('invoices').select('id').eq('customer_id', customerId);
      }
    `;
    expect(sites(everyCall)).toEqual([]);
    expect(sites(oneBareCall)).toEqual(["select invoices"]);
    expect(sites(exported)).toEqual(["select invoices"]);
  });

  it("reads a filter text kept in a constant, one step", () => {
    const source = `
      const ownRows = pgFilter\`org_id.eq.\${orgId},org_id.is.null\`;
      await supabase.from('customers').select('id').or(pgText(ownRows));
      const byName = pgFilter\`customer_name.ilike.\${pgContains(term)}\`;
      await supabase.from('customers').select('id').or(pgText(byName));
    `;
    expect(sites(source)).toEqual(["select customers"]);
  });

  it("honors a tenant-filter-ok reason on the query line or the line above", () => {
    const source = `
      // tenant-filter-ok: nightly job over every tenant
      const { data: due } = await supabase.from('export_jobs').select('task_id').eq('status', 'queued');
      await supabase.from('export_jobs').update({ status }).eq('task_id', taskId); // tenant-filter-ok: the id comes from the job this run started
      // tenant-filter-ok:
      await supabase.from('export_jobs').select('task_id').eq('status', 'failed');
      // unrelated comment
      await supabase.from('export_jobs').select('task_id').eq('status', 'done');
    `;
    expect(sites(source)).toEqual(["select export_jobs", "select export_jobs"]);
  });

  it("reports the line of the query", () => {
    const source = ["const a = 1;", "await supabase", "  .from('invoices')", "  .select('id')", "  .eq('id', id);"].join("\n");
    expect(queriesWithoutTenantFilter(source, "file.ts", { column: "org_id", tables: TABLES })).toEqual([
      { line: 2, table: "invoices", operation: "select" },
    ]);
  });

  it("finds the tables and views whose row has the column in generated types", () => {
    const types = `
      export type Database = {
        public: {
          Tables: {
            invoices: { Row: { id: string; org_id: number }; Insert: { org_id: number } };
            users: { Row: { id: string }; Insert: { id?: string } };
            "quoted_table": { Row: { "org_id": number | null } };
            only_insert: { Insert: { org_id: number } };
          };
          Views: {
            invoice_totals: { Row: { org_id: number | null; total: number | null } };
          };
        };
      };
    `;
    expect([...tablesWithColumn(types, "org_id")].sort()).toEqual(["invoice_totals", "invoices", "quoted_table"]);
    expect([...tablesWithColumn(types, "id")].sort()).toEqual(["invoices", "users"]);
  });
});
