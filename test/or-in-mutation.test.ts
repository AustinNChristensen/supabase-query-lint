import { describe, expect, it } from "vitest";
import { orInMutation } from "../src/rules/or-in-mutation.js";

const sites = (source: string) => orInMutation(source).map((s) => `${s.mutation} ${s.table}`);

describe("no-or-in-mutation", () => {
  it("flags .or() in update, delete, insert and upsert chains", () => {
    const source = `
      await db.from('posts').update({ title }).eq('id', id).or('deleted.is.null,deleted.eq.false').select('id').single();
      await db.from('posts').delete().or('a.eq.1,b.eq.2');
      await db.from('users').update({ step }).eq('id', id).or(\`last_step.is.null,last_step.lt.\${step}\`);
    `;
    expect(sites(source)).toEqual(["update posts", "delete posts", "update users"]);
  });

  it("leaves reads, plain filters and storage alone", () => {
    const source = `
      await db.from('posts').select('id').or('deleted.is.null,deleted.eq.false');
      await db.from('posts').update({ title }).eq('id', id).not('deleted', 'is', true);
      await db.storage.from('files').update(path, file);
      const schema = z.string().or(z.number());
    `;
    expect(sites(source)).toEqual([]);
  });

  it("reports the line of the .or() call", () => {
    const source = ["await db", "  .from('posts')", "  .update({ a: 1 })", "  .or('a.is.null')"].join("\n");
    expect(orInMutation(source)).toEqual([{ line: 4, table: "posts", mutation: "update" }]);
  });
});
