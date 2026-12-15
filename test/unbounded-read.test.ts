import { describe, expect, it } from "vitest";
import { unboundedReads } from "../src/rules/unbounded-read.js";

const sites = (source: string) =>
  unboundedReads(source).map(
    (site: { table: string; reason: string }) => `${site.table}: ${site.reason}`,
  );

describe("Supabase unbounded-read scanner", () => {
  it("flags list reads with no bound", () => {
    const source = `
      // A total over every invoice: summed at most 1,000 rows.
      const { data: invoices } = await supabase
        .from("invoices")
        .select("amount, issued_on")
        .eq("org_id", orgId)
        .gte("issued_on", start);
      // A lookup by source: rows past the cap look new.
      const [bySource, byState] = await Promise.all([
        client.from('companies').select(FIELDS).eq('source_id', datasetId),
        client.from('companies').select(FIELDS).or(filter),
      ]);
      // A filter built up on a variable, then awaited bare.
      let query = supabase.from("review_flags").select("*").eq("org_id", orgId);
      if (openOnly) query = query.eq("status", "open");
      const { data: flags } = await query.order("created_at");
    `;
    expect(sites(source)).toEqual([
      "invoices: no limit",
      "companies: no limit",
      "companies: no limit",
      "review_flags: no limit",
    ]);
  });

  it("accepts a bound on the chain: range, limit, single row, primary key", () => {
    const source = `
      await supabase.from('invoices').select('id').eq('org_id', id).order('id').range(from, to);
      await supabase.from('invoices').select('id').eq('org_id', id).limit(50);
      await supabase.from('invoices').select('id').eq('org_id', id).limit(pageSize);
      await supabase.from('orgs').select('*').eq('slug', slug).single();
      await supabase.from('org_settings').select('*').eq('org_id', id).maybeSingle();
      await supabase.from('customers').select('id, email').eq('id', customerId);
      await supabase.from('customers').select('id, email').in('id', customerIds);
    `;
    expect(sites(source)).toEqual([]);
  });

  it("ignores counts, writes that return rows, storage and Array.from", () => {
    const source = `
      await supabase.from('invoices').select('*', { count: 'exact', head: true }).eq('org_id', id);
      await supabase.from('invoices').insert(rows).select('id');
      await supabase.from('invoices').update({ status }).eq('org_id', id).select('id');
      await supabase.from('invoices').upsert(rows, { onConflict: 'source,external_id' }).select('id');
      await supabase.from('invoices').delete().eq('org_id', id).select('id');
      await supabase.storage.from('imports').list(prefix);
      const copy = Array.from(rows);
    `;
    expect(sites(source)).toEqual([]);
  });

  it("follows the query to the variable that is paged later", () => {
    const paged = `
      let query = supabase.from('invoices').select(fields, { count: 'exact' }).eq('org_id', id);
      if (search) query = query.ilike('customer_name', pattern);
      const { data, count } = await query.order('issued_on').range(offset, offset + limit - 1);
    `;
    const bare = `
      let query = supabase.from('invoices').select(fields).eq('org_id', id);
      if (search) query = query.ilike('customer_name', pattern);
      const { data } = await query.order('issued_on');
    `;
    expect(sites(paged)).toEqual([]);
    expect(sites(bare)).toEqual(["invoices: no limit"]);
  });

  it("accepts page factories for fetchAllPaged and fetchAllRowsPaged", () => {
    const source = `
      const direct = await fetchAllPaged((from, to) =>
        supabase.from('invoices').select('amount').eq('org_id', id).order('id').range(from, to),
      );
      const viaVariable = await fetchAllRowsPaged(async (from, to) => {
        let q = supabase.from('payments').select('amount').eq('org_id', id);
        if (since) q = q.gte('paid_on', since);
        return q.order('id').range(from, to);
      });
    `;
    expect(sites(source)).toEqual([]);
  });

  it("follows a builder to its calls, through filter helpers and conditionals", () => {
    const source = `
      const invoicesBase = () => {
        const q = applyStatus(
          client.from("invoices").select("amount::text,status").eq("org_id", orgId),
          PAID,
        );
        return (excludeCredited ? q.is("credit_note_id", null) : q).order("id");
      };
      const total = await sumPaged((from, to) =>
        applyWindow(invoicesBase(), window).range(from, to),
      );
    `;
    expect(sites(source)).toEqual([]);
  });

  it("flags a builder when any call of it is not bounded, or when it has none here", () => {
    const oneBareCall = `
      const build = () => supabase.from('invoices').select('id').eq('org_id', id);
      const page = await build().range(0, 49);
      const everything = await build();
    `;
    const exported = `
      export function allInvoices(orgId) {
        return supabase.from('invoices').select('id').eq('org_id', orgId);
      }
    `;
    expect(sites(oneBareCall)).toEqual(["invoices: no limit"]);
    expect(sites(exported)).toEqual(["invoices: no limit"]);
  });

  it("does not take a limit above PostgREST's 1,000 rows for a bound", () => {
    const source = `
      const BATCH_SIZE = 5_000;
      await supabase.from('sign_in_attempts').select('id').lt('attempted_at', cutoff).limit(BATCH_SIZE);
      await supabase.from('price_suggestions').select('tenant_id').limit(10000);
      await supabase.from('invoices').select('id').range(0, 9999);
      await supabase.from('invoices').select('id').limit(1000);
      await supabase.from('invoices').select('id').range(0, 999);
    `;
    expect(sites(source)).toEqual([
      "sign_in_attempts: limit above 1000",
      "price_suggestions: limit above 1000",
      "invoices: limit above 1000",
    ]);
  });

  it("honors a row-cap-ok reason on the query line or the line above", () => {
    const source = `
      // row-cap-ok: twelve fixed rows, one per calendar month
      const { data: months } = await supabase
        .from('calendar_months')
        .select('*');
      const { data: states } = await supabase.from('countries').select('code'); // row-cap-ok: about 200 countries
    `;
    expect(sites(source)).toEqual([]);
  });

  it("ignores a bare row-cap-ok with no reason", () => {
    const source = `
      // row-cap-ok:
      const { data } = await supabase.from('countries').select('code');
    `;
    expect(sites(source)).toEqual(["countries: no limit"]);
  });

  it("reports the line of the query", () => {
    const source = `const a = 1;\nconst { data } = await supabase\n  .from('invoices')\n  .select('*');\n`;
    expect(unboundedReads(source)).toEqual([{ line: 2, table: "invoices", reason: "no limit" }]);
  });
});

describe("options", () => {
  it("takes another max_rows and primary key", () => {
    const source = `
      await supabase.from('a').select('id').limit(2000);
      await supabase.from('a').select('id').eq('uuid', key);
    `;
    expect(unboundedReads(source).map((s) => s.reason)).toEqual(["limit above 1000", "no limit"]);
    expect(unboundedReads(source, "file.ts", { maxRows: 5000, primaryKey: "uuid" })).toEqual([]);
  });
});
