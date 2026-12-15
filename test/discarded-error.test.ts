import { describe, expect, it } from 'vitest';
import { discardedErrors, discardedStatements } from '../src/rules/discarded-error.js';

describe('discarded Supabase query scanner', () => {
  it('follows chained and aliased builders, including let destructuring', () => {
    const source = `let query = supabase.from('goals').select('*');
      if (period) query = query.eq('period', period);
      const alias = query;
      let { data: goals } = await alias;
      const { data } = await query.maybeSingle();`;
    expect(discardedErrors(source).map(site => site.binding)).toEqual(['data: goals', 'data']);
  });
  it('recognizes handled errors and non-database helpers', () => {
    expect(discardedErrors(`const query = supabase.from('goals').select();
      const { data, error: failure } = await query;
      const { data: other } = await loadData();`)).toEqual([]);
  });
  it('respects lexical shadowing rather than query-like variable names', () => {
    expect(discardedErrors(`const query = supabase.from('goals').select();
      function work(query) { const { data } = await query; }
      { const query = loadData(); const { data } = await query; }`)).toEqual([]);
  });
  it('does not confuse a renamed data binding with handling the error property', () => {
    expect(discardedErrors(`const { data: error } = await supabase.from('goals').select();`)).toHaveLength(1);
  });
});

describe('parallel and conditional query results', () => {
  it('checks each destructured Promise.all result against its actual query', () => {
    const source = `const query = supabase.from('orgs').select();
      const [{ data: org }, { data: unrelated }, { data: users, error }] = await Promise.all([
        query, fetchProfile(), supabase.from('users').select()
      ]);`;
    expect(discardedErrors(source).map(site => site.binding)).toEqual(['data: org']);
  });
  it('preserves query positions when an array binding omits a result', () => {
    expect(discardedErrors(`const [, { data }] = await Promise.all([
      fetchProfile(), supabase.from('users').select()
    ]);`)).toHaveLength(1);
  });
  it('recognizes a database query on either side of a conditional', () => {
    expect(discardedErrors(`export {};
      const { data: a } = await (ids.length ? supabase.from('a').select() : { data: [] });
      const [{ data: b }] = await Promise.all([cached ? { data: [] } : supabase.from('b').select()]);
      const { data: ignored } = await (cached ? cachedProfile : fetchProfile());`).map(site => site.binding)).toEqual(['data: a', 'data: b']);
  });
});

describe('bare awaited query statements', () => {
  it('counts a bare awaited write, including aliased builders and rpc', () => {
    expect(discardedStatements(`export {};
      async function f() {
        await supabase.from('x').insert({});
        const q = supabase.from('y').update({}).eq('id', 1);
        await q;
        await supabase.rpc('do_thing');
      }`)).toHaveLength(3);
  });
  it('ignores handled results, throwOnError chains and non-database awaits', () => {
    expect(discardedStatements(`export {};
      async function f() {
        const { error } = await supabase.from('x').insert({});
        const result = await supabase.from('x').insert({});
        await supabase.from('x').insert({}).throwOnError();
        await sendEmail();
      }`)).toEqual([]);
  });
});

describe('throwOnError and non-query from()', () => {
  it('accepts a destructuring from a chain that throws on error', () => {
    expect(discardedErrors(`const { data } = await supabase.from('a').select().throwOnError();`)).toEqual([]);
  });
  it('ignores Array.from', () => {
    expect(discardedErrors(`const { data } = await Array.from(rows);`)).toEqual([]);
  });
});
