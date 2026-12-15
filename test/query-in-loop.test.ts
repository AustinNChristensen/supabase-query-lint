import { describe, expect, it } from "vitest";
import { queriesInLoops } from "../src/rules/query-in-loop.js";
import { sameTableFanOut } from "../src/rules/same-table-fan-out.js";

const tables = (source: string) =>
  queriesInLoops(source).map((site: { table: string; kind: string }) => `${site.table}@${site.kind}`);

describe("Supabase query-in-loop scanner", () => {
  it("flags two counts per list inside .map()", () => {
    const source = `const items = await Promise.all(lists.map(async (list) => {
      const { count } = await supabase.from('list_items').select('*', { count: 'exact', head: true }).eq('list_id', list.id);
      const { count: done } = await supabase.from('list_items').select('*', { count: 'exact', head: true })
        .eq('list_id', list.id).in('status', ['Completed', 'completed']);
      return { count, done };
    }));`;
    expect(tables(source)).toEqual(["list_items@.map()", "list_items@.map()"]);
  });

  it("flags per-item reads and RPCs in for/while loops", () => {
    const source = `for (const invoices of invoices) {
      await supabase.from('review_flags').select('id').eq('invoice_id', invoices.id).maybeSingle();
    }
    let i = 0;
    while (i < ids.length) { await client.rpc('read_thing', { id: ids[i++] }); }`;
    expect(tables(source)).toEqual(["review_flags@loop", "read_thing@loop"]);
  });

  it("does not flag paging, id batches, or a single batched read", () => {
    const source = `for (let from = 0; ; from += 1000) {
      const { data } = await supabase.from('invoices').select('id').order('id').range(from, from + 999);
      if (!data || data.length < 1000) break;
    }
    for (let i = 0; i < ids.length; i += 50) {
      await supabase.from('customers').select('id').in('id', ids.slice(i, i + 50));
    }
    const { data } = await supabase.from('list_items').select('list_id,status').in('list_id', listIds);
    const copy = Array.from(rows);
    rows.map((row) => Array.from(row));`;
    expect(tables(source)).toEqual([]);
  });

  it("honors an n+1-ok reason on the query line or the line above", () => {
    const source = `for (const row of rows) {
      // n+1-ok: each row is its own audited write
      await supabase.from('audit_log').insert(row);
      await supabase.from('audit_log').insert(row); // n+1-ok: same
    }`;
    expect(tables(source)).toEqual([]);
  });

  it("ignores a bare n+1-ok with no reason", () => {
    const source = `for (const row of rows) {
      // n+1-ok:
      await supabase.from('audit_log').insert(row);
    }`;
    expect(tables(source)).toEqual(["audit_log@loop"]);
  });
});

describe("same-table fan-out scanner", () => {
  const shapes = (source: string) =>
    sameTableFanOut(source).map((group: { shape: string; count: number }) => `${group.shape} x${group.count}`);

  it("flags five reads of one table in one handler, even run concurrently", () => {
    const source = `export async function GET() {
      const list = supabase.from('bank_deposits').select('*').range(0, 49);
      await Promise.all([
        supabase.from('bank_deposits').select('*', { count: 'exact', head: true }),
        supabase.from('bank_deposits').select('amount'),
        supabase.from('bank_deposits').select('*', { count: 'exact', head: true }),
        supabase.from('bank_deposits').select('*', { count: 'exact', head: true }),
      ]);
    }`;
    expect(shapes(source)).toEqual(["select bank_deposits x5"]);
  });

  it("counts each call of a local query builder (five scans from two bases)", () => {
    const source = `export async function totals() {
      const paidBase = () => client.from('invoices').select('amount');
      const draftBase = () => client.from('invoices').select('amount');
      await Promise.all([
        page(() => paidBase().not('issued_on', 'is', null)),
        page(() => paidBase().is('issued_on', null)),
        page(() => paidBase().is('invoices_reported_date', null)),
        page(() => draftBase().not('issued_on', 'is', null)),
        page(() => draftBase().is('issued_on', null)),
      ]);
    }`;
    expect(shapes(source)).toEqual(["select invoices x5"]);
  });

  it("does not flag four reads, other verbs, other tables, or opted-out functions", () => {
    const source = `export async function ok() {
      await supabase.from('payments').select('id');
      await supabase.from('payments').select('id');
      await supabase.from('payments').select('id');
      await supabase.from('payments').select('id');
      await supabase.from('payments').update({ a: 1 });
      await supabase.from('invoices').select('id');
    }
    // n+1-ok: one switch case runs per call
    async function onWebhook(code) {
      switch (code) {
        case 'a': await supabase.from('bank_links').update({}); break;
        case 'b': await supabase.from('bank_links').update({}); break;
        case 'c': await supabase.from('bank_links').update({}); break;
        case 'd': await supabase.from('bank_links').update({}); break;
        case 'e': await supabase.from('bank_links').update({}); break;
      }
    }`;
    expect(shapes(source)).toEqual([]);
  });
});

describe("fan-out threshold", () => {
  it("is configurable", () => {
    const source = `export async function f() {
      await supabase.from('a').select('id');
      await supabase.from('a').select('id');
      await supabase.from('a').select('id');
    }`;
    expect(sameTableFanOut(source)).toEqual([]);
    expect(sameTableFanOut(source, "file.ts", { threshold: 3 })).toHaveLength(1);
  });
});
